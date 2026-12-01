import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { findBinding, loadCatalog, onceWarn } from '../src/config.ts';
import { endOf, fromLsp, toLsp } from '../src/coordinates.ts';
import { workspaceRoot } from '../src/workspace.ts';

const server = { command: 'language-server', extensionToLanguage: { '.example': 'example' } };
const encode = extra => JSON.stringify({ local: { ...server, ...extra } });

test('严格配置：未知字段、类型与 transport 不合格时整段拒绝，保留内置项', () => {
  const reasons = [];
  const warn = onceWarn(reason => reasons.push(reason));
  for (const extra of [{ arbitrary: true }, { transport: 'socket' }, { args: 'a' }, { env: { VAR: 1 } }, { startupTimeout: 0 },
    { maxRestarts: -1 }, { extensionToLanguage: { ts: 'ts' } }, { extensionToLanguage: {} }, { install: { command: 'a', run: true } }, { diagnostics: 'false' }]) {
    const raw = JSON.stringify({ valid: { ...server, extensionToLanguage: { '.valid': 'example' } }, bad: { ...server, ...extra } });
    const catalog = loadCatalog(raw, warn);
    assert.ok(catalog.error);
    assert.equal(findBinding(catalog, 'x.valid'), undefined);
    assert.equal(findBinding(catalog, 'x.example'), undefined);
    assert.equal(findBinding(catalog, 'x.ts').name, 'typescript');
    loadCatalog(raw, warn);
  }
  assert.equal(reasons.length, 9); // invalid extension field cases share one reason
  assert.ok(reasons.every(reason => reason.startsWith('Invalid LSP server config')));
  for (const raw of ['{', '[]', '{"x":{"command":"x"}}']) assert.ok(loadCatalog(raw).error);
  assert.equal(findBinding(loadCatalog(encode({})), 'x.example').name, 'local');
});

test('同名替换内置整项，扩展名大小写不敏感且先注册者生效', () => {
  const warnings = [];
  const catalog = loadCatalog(JSON.stringify({ typescript: { ...server, extensionToLanguage: { '.TS': 'custom' }, transport: 'stdio' },
    duplicate: { ...server, extensionToLanguage: { '.ts': 'ignored', '.other': 'other' } } }), reason => warnings.push(reason));
  assert.equal(findBinding(catalog, 'a.Ts').config.command, 'language-server');
  assert.equal(findBinding(catalog, 'a.ts').config.install, undefined);
  assert.equal(findBinding(catalog, 'a.tsx'), undefined);
  assert.equal(findBinding(catalog, 'a.other').name, 'duplicate');
  assert.deepEqual(warnings, ['LSP server "duplicate" is not used for .ts files']);
});

test('坐标按 Unicode 码点换算，保留 ZWJ、组合字符，CRLF 不计 CR', () => {
  const source = '中👩‍💻e\u0301\r\n末\r\n';
  const columns = [0, 1, 3, 4, 6, 7, 8];
  for (const [index, character] of columns.entries()) {
    assert.deepEqual(toLsp(source, 1, index + 1), { line: 0, character });
    assert.deepEqual(fromLsp(source, { line: 0, character }), { line: 1, character: index + 1, source: '中👩‍💻e\u0301' });
  }
  assert.equal(fromLsp(source, { line: 0, character: 2 }).character, 2);
  assert.deepEqual(toLsp(source, 2, 2), { line: 1, character: 1 });
  assert.deepEqual(endOf(source), { line: 2, character: 0 });
  assert.throws(() => toLsp(source, 1, 8), /Character/);
  assert.throws(() => toLsp(source, 0, 1), /Line/);
  assert.throws(() => toLsp(source, 4, 1), /Line/);
  assert.throws(() => fromLsp(source, { line: 1, character: 2 }), /character/);
  assert.throws(() => fromLsp(source, { line: -1, character: 0 }), /line/);
});

test('项目根选最长真实祖先（包括 cwd）、显式覆盖、无工作区退回文件目录', () => {
  const base = path.resolve('example');
  const nested = path.join(base, 'nested');
  const file = path.join(nested, 'src', 'test.ts');
  const parent = { cwd: base, folders: [`${base}-other`, nested, base] };
  assert.equal(workspaceRoot(file, parent), nested);
  assert.equal(workspaceRoot(file, { cwd: nested, folders: [base] }), nested);
  assert.equal(workspaceRoot(file, parent, base), base);
  assert.equal(workspaceRoot(file, parent, 'src'), path.join(nested, 'src'));
  assert.equal(workspaceRoot(file, { cwd: null, folders: [] }), path.dirname(file));
  assert.equal(workspaceRoot(path.join(`${base}-other`, 'src', 'b.ts'), { cwd: base, folders: [] }), path.join(`${base}-other`, 'src'));
});
