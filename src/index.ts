import { ClientPool } from './client.ts';
import { errorText, loadCatalog, onceWarn, record } from './config.ts';
import type { Catalog } from './config.ts';
import { diagnosticsProvider } from './diagnostics.ts';
import type { HostContext } from './host-diagnostics.ts';
import { bannerEvent, createProber, createReminders } from './reminders.ts';
import { lspTool, toolDeclaration } from './tool.ts';

type RouteContext = { req: { json(): Promise<unknown> }; json(body: unknown, status?: number): Response };
type Routes = { get(path: string, call: (context: RouteContext) => Promise<Response>): void; put: Routes['get'] };

export function apply(ctx: HostContext) {
  const warn = onceWarn(reason => { void Promise.resolve(ctx.logger.warn(reason)).catch(() => {}); });
  const pool = new ClientPool(input => ctx.process.resolveExecutable(input), warn);
  const probe = createProber(ctx, warn);
  const reminders = createReminders(ctx, probe, warn);
  let cached: { raw: unknown; catalog: Catalog } | undefined;
  const readCatalog = (raw: unknown) => {
    if (cached && cached.raw === raw) return cached.catalog;
    const catalog = loadCatalog(raw, warn);
    pool.retain(catalog.servers);
    cached = { raw, catalog };
    return catalog;
  };
  const catalog = async () => readCatalog((await ctx.config.get('lspServers')) ?? '{}');
  const snapshot = async () => {
    const values = await ctx.config.getAll();
    const lspServers = values.lspServers ?? '{}';
    const parsed = readCatalog(lspServers);
    return {
      lspServers, remindInstall: values.remindInstall !== false,
      configError: parsed.error,
      servers: await Promise.all(parsed.servers.map(async server => {
        const row = await probe(server);
        const extensions = [...parsed.bindings.values()].filter(binding => binding.name === server.name).map(binding => binding.extension);
        return { ...row, extensions };
      })),
    };
  };
  const offBus = ctx.bus.subscribe((event: unknown) => reminders.interact(event), { types: [bannerEvent] });
  const offTool = ctx.tools.register({ ...toolDeclaration, invocationStyle: 'sdk_tool', execute: lspTool({ pool, catalog, resources: ctx.resources, remind: reminders.notify }) });
  const offDiagnostics = ctx.diagnostics.register('lsp', diagnosticsProvider({ pool, catalog, remind: reminders.notify, warn }));
  const offRoutes = ctx.routes.register((registered) => {
    const app = registered as Routes;
    app.get('/settings', async c => {
      try { return c.json(await snapshot()); }
      catch (error) { return c.json({ error: errorText(error) }, 500); }
    });
    app.put('/settings', async c => {
      try {
        const body = await c.req.json();
        if (!record(body) || typeof body.lspServers !== 'string' || typeof body.remindInstall !== 'boolean'
          || Object.keys(body).some(key => key !== 'lspServers' && key !== 'remindInstall')) {
          return c.json({ error: '语言服务设置的格式不正确。' }, 400);
        }
        await ctx.config.setMany({ lspServers: body.lspServers, remindInstall: body.remindInstall });
        readCatalog(body.lspServers);
        if (!body.remindInstall) await reminders.clear();
        return c.json(await snapshot());
      } catch (error) { return c.json({ error: errorText(error) }, 500); }
    });
  });
  return () => { offRoutes(); offDiagnostics(); offTool(); offBus(); pool.close(); };
}
