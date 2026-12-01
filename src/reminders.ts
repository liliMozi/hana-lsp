import { createHash } from 'node:crypto';
import { errorText, missingExecutable, record } from './config.ts';
import type { Binding, Catalog, NamedServer, Warn } from './config.ts';
import type { HostContext } from './host-diagnostics.ts';

export const bannerEvent = 'plugin-v2:hana-lsp:banner';
const titles = new Map(Object.entries({ typescript: 'TypeScript', pyright: 'Python', 'rust-analyzer': 'Rust', gopls: 'Go', json: 'JSON', css: 'CSS' }));
export const serverTitle = (name: string) => titles.get(name) ?? name;
const digest = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 32);
const languageId = (name: string) => `language-${digest(name)}`;
const clamp = (str: string, max: number) => str.length > max ? `${str.slice(0, max - 1)}…` : str;

export function createProber(ctx: Pick<HostContext, 'process'>, warn: Warn) {
  return async ({ name, config }: NamedServer) => {
    const base = { name, title: serverTitle(name), extensions: Object.keys(config.extensionToLanguage) };
    const install = config.install;
    try {
      const resolved = await ctx.process.resolveExecutable({ candidates: [config.command] });
      if (resolved) return { ...base, status: '已就绪' as const, path: resolved.path };
      warn(missingExecutable(config.command));
      return { ...base, status: '未安装' as const, install };
    } catch (error) {
      warn(`LSP executable detection: ${errorText(error)}`);
      return { ...base, status: '配置有误' as const, reason: errorText(error) };
    }
  };
}
export type ServerStatus = Awaited<ReturnType<ReturnType<typeof createProber>>>;

export function createReminders(ctx: Pick<HostContext, 'inputBanner' | 'storage' | 'config'>, probe: ReturnType<typeof createProber>, warn: Warn) {
  const store = ctx.storage.global;
  const key = (bannerId: string) => `install-reminder:${bannerId}`;
  const summaryKey = 'install-reminder:summary';
  const muted = 'install-reminder:muted';
  const active = new Map<string, string>();
  let tail = Promise.resolve();
  const enqueue = (task: () => Promise<void>) => {
    const next = tail.then(task).catch(error => { warn(`LSP installation reminder: ${errorText(error)}`); });
    tail = next;
    return next;
  };

  const show = async (sessionPath: string, bannerId: string, text: string, muteTitle: string) => {
    await ctx.inputBanner.set({ sessionPath, bannerId, text: clamp(text, 200), buttons: [
      { id: 'ack', title: '知道了', action: { kind: 'notify-plugin' } },
      { id: 'mute', title: clamp(muteTitle, 40), action: { kind: 'notify-plugin' } },
    ] });
    active.set(sessionPath, bannerId);
  };

  return {
    notify(sessionPath: string | null, catalog: Catalog, missing?: Binding) {
      if (!sessionPath) return Promise.resolve();
      return enqueue(async () => {
        if (await ctx.config.get('remindInstall') === false || await store.get(muted) === true) return;
        if (!(await store.get(summaryKey))) {
          const statuses = await Promise.all(catalog.servers.map(probe));
          const ready = statuses.filter(row => row.status === '已就绪').map(row => row.title);
          const absent = statuses.filter(row => row.status === '未安装').map(row => row.title);
          if (absent.length) {
            const ending = ' 还没装语言服务，编辑这些文件时没有诊断。安装方法见 设置 → LSP。';
            const detail = `${ready.length ? `${clamp(ready.join('、'), 46)} 已就绪，` : ''}${clamp(absent.join('、'), 85)}`;
            await show(sessionPath, `summary-${digest(sessionPath)}`, `LSP：${detail}${ending}`, '不再提醒');
            await store.set(summaryKey, 'shown');
            // A banner would immediately replace the summary. Offer the per-language
            // reminder on a subsequent edit instead of consuming it unseen.
            return;
          }
        }
        if (!missing) return;
        const id = languageId(missing.name);
        if (await store.get(key(id))) return;
        const command = clamp(missing.config.command, 92);
        const text = missing.config.install
          ? `编辑 ${clamp(missing.extension, 30)} 文件时看不到诊断：没有找到 ${command}。安装方法见 设置 → LSP。`
          : `没有找到 ${command}`;
        await show(sessionPath, id, text, `不再提醒 ${serverTitle(missing.name)}`);
        await store.set(key(id), 'shown');
      });
    },
    interact(event: unknown) {
      if (!record(event) || event.type !== bannerEvent || typeof event.sessionPath !== 'string'
          || typeof event.bannerId !== 'string' || !/^(summary|language)-[0-9a-f]{32}$/.test(event.bannerId)) return;
      const { sessionPath, bannerId, kind, buttonId } = event;
      return enqueue(async () => {
        if (kind === 'dismissed') {
          if (active.get(sessionPath) === bannerId) active.delete(sessionPath);
          return;
        }
        if (kind !== 'button' || (buttonId !== 'ack' && buttonId !== 'mute')) return;
        if (buttonId === 'mute') {
          if (bannerId.startsWith('summary-')) await store.set(muted, true);
          else await store.set(key(bannerId), 'muted');
        }
        await ctx.inputBanner.dismiss({ sessionPath, bannerId });
        if (active.get(sessionPath) === bannerId) active.delete(sessionPath);
      });
    },
    clear() {
      return enqueue(async () => {
        for (const [sessionPath, bannerId] of active) {
          await ctx.inputBanner.dismiss({ sessionPath, bannerId });
          active.delete(sessionPath);
        }
      });
    },
  };
}
