import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { apply } from '../dist/hana-lsp/index.js';

const dist = new URL('../dist/hana-lsp/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', dist), 'utf8'));

function host(t) {
  const observed = { routes: new Map(), tools: [], providers: [], subscriptions: [], warnings: [], config: {} };
  const storage = new Map();
  const off = () => {};
  const dispose = apply({
    tools: { register: registration => { observed.tools.push(registration); return off; } },
    diagnostics: { register: (id, handler) => { observed.providers.push({ id, handler }); return off; } },
    bus: { subscribe: (fn, filter) => { observed.subscriptions.push({ fn, filter }); return off; } },
    config: {
      get: async key => observed.config[key], getAll: async () => observed.config,
      setMany: async patch => { Object.assign(observed.config, patch); },
    },
    process: { resolveExecutable: async ({ candidates: [command] }) => command === 'typescript-language-server' ? { path: '/fake/tslsp' } : null },
    logger: { warn: async message => { observed.warnings.push(message); } },
    routes: { register: registrar => {
      registrar({
        get: (path, fn) => observed.routes.set(`GET ${path}`, fn),
        put: (path, fn) => observed.routes.set(`PUT ${path}`, fn),
      });
      return off;
    } },
    storage: { global: storage },
  });
  t.after(dispose);
  const request = async (method, body) => {
    const response = await observed.routes.get(`${method} /settings`)({ req: { json: async () => body }, json: (value, status) => Response.json(value, { status }) });
    return { status: response.status, body: await response.json() };
  };
  return { ...observed, request };
}

test('构建产物注册同一静态只读工具、提供方、提示条频道和自定义设置页', async t => {
  const app = host(t);
  assert.equal(manifest.manifestVersion, 2);
  assert.equal(manifest.activation.mode, 'on-demand');
  assert.equal(manifest.activation.idleTimeoutMs, 1_800_000);
  assert.equal(manifest.entry, 'index.js');
  assert.equal(manifest.icon, 'assets/icon.svg');
  await access(new URL(manifest.icon, dist));
  assert.equal(manifest.network, undefined);
  const [{ execute, invocationStyle, ...tool }] = app.tools;
  assert.equal(typeof execute, 'function');
  assert.equal(invocationStyle, 'sdk_tool');
  assert.deepEqual(tool, manifest.activation.tools[0]);
  assert.deepEqual(app.providers.map(provider => provider.id), ['lsp']);
  assert.deepEqual(new Set(manifest.contributes.diagnosticsProviders[0].extensions), new Set('.ts .tsx .js .jsx .mjs .cjs .mts .cts .py .pyi .rs .go .json .jsonc .css .scss .less .c .h .cc .cpp .cxx .hpp .hh .cs .java .kt .kts .lua .php .rb .swift'.split(' ')));
  assert.deepEqual(app.subscriptions[0].filter, { types: ['plugin-v2:hana-lsp:banner'] });
  for (const path of ['ui/settings.html', 'ui/settings.js', 'ui/settings.css']) await access(new URL(path, dist));
  assert.equal(manifest.contributes.settings.ui.route, '/settings.html');
});

test('设置路由探测、保存；无效 JSON 整段不加载，错误可见，重复检测原因只记一次', async t => {
  const app = host(t);
  const first = await app.request('GET');
  assert.equal(first.status, 200);
  assert.equal(first.body.remindInstall, true);
  assert.equal(first.body.servers.find(server => server.name === 'typescript').path, '/fake/tslsp');
  assert.equal(first.body.servers.find(server => server.name === 'pyright').install.command, 'npm install -g pyright');
  assert.equal(first.body.servers.find(server => server.name === 'pyright').status, '未安装');
  const raw = '{"custom":{"command":"python-lsp","extensionToLanguage":{".local":"local"}},"bad":{"x":1}}';
  assert.equal((await app.request('PUT', { lspServers: raw, remindInstall: 'false' })).status, 400);
  const saved = await app.request('PUT', { lspServers: raw, remindInstall: false });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.lspServers, raw);
  assert.equal(saved.body.remindInstall, false);
  assert.match(saved.body.configError, /缺少 command/);
  assert.deepEqual(saved.body.servers, first.body.servers);
  assert.deepEqual((await app.request('GET')).body, saved.body);
  assert.equal(app.warnings.filter(reason => reason.startsWith('Invalid LSP server config')).length, 1);
  assert.equal(app.warnings.filter(reason => reason === 'Executable not found in $PATH: "gopls"').length, 1);
});
