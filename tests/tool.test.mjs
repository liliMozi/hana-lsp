import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { lspTool } from '../src/tool.ts';
import { harness } from './fixtures/harness.mjs';

const source = '👩bar bar\r\nFoo bar\nBaz bar';
const text = result => result.content[0].text;
function setup(app) {
  const reads = [];
  const resources = { async read(ref, options) {
    reads.push([ref, options]);
    return { content: Buffer.from(source) };
  } };
  const execute = lspTool({ pool: app.pool, catalog: app.catalog, resources, remind: () => {} });
  const context = { workspace: { cwd: app.root, folders: [] }, sessionPath: null };
  const file = path.join(app.root, 'a.fixture');
  const call = (operation, params = { line: 1, character: 2 }) => execute({ operation, file: 'a.fixture', context, ...params });
  return { call, reads, file, context };
}

test('八个 LSP 操作经 stdio 执行，位置含源码、列表固定上限与实际总数', async t => {
  const app = await harness(t, 'pull');
  const { call, file, reads } = setup(app);
  const definition = text(await call('goToDefinition'));
  assert.equal(definition, `${file}:1:2\n  👩bar bar`);
  const references = text(await call('findReferences'));
  assert.equal(references.split(file).length - 1, 50);
  assert.match(references, /Showing 50 of 52 results/);
  assert.equal(text(await call('hover')), 'offset=2');
  assert.ok(text(await call('documentSymbol', {})).includes(`Baz/bar · ${file}:3:5`));
  const workspace = text(await call('workspaceSymbol', { query: 'Needle' }));
  assert.equal(workspace.split('Needle').length - 1, 50);
  assert.match(workspace, /Showing 50 of 55 results/);
  assert.equal(text(await call('goToImplementation')), definition);
  assert.ok(text(await call('incomingCalls')).includes(`caller · ${file}:2:5\n  Foo bar`));
  assert.ok(text(await call('outgoingCalls')).includes(`callee · ${file}:3:5\n  Baz bar`));
  assert.equal(reads.length, 8);
  assert.ok(reads.every(([ref, options]) => ref.kind === 'local-file' && ref.path === file && options.reason === 'lsp-tool'));
});

test('symbol path、指定行与 occurrence，不猜歧义', async t => {
  const app = await harness(t, 'pull');
  const { call, file } = setup(app);
  assert.ok(text(await call('goToDefinition', { symbol: 'Foo/bar' })).includes(`${file}:2:5`));
  const ambiguous = text(await call('goToDefinition', { symbol: 'bar' }));
  assert.match(ambiguous, /Multiple matches/);
  assert.ok(ambiguous.includes(`Foo/bar · ${file}:2:5`));
  assert.ok(ambiguous.includes(`Baz/bar · ${file}:3:5`));
  const sameLine = text(await call('goToDefinition', { symbol: 'bar', line: 1 }));
  assert.match(sameLine, /Specify occurrence/);
  assert.ok(sameLine.includes(`${file}:1:2`));
  assert.ok(sameLine.includes(`${file}:1:6`));
  assert.ok(text(await call('goToDefinition', { symbol: 'bar', line: 1, occurrence: 2 })).includes(`${file}:1:6`));
  assert.equal((await call('goToDefinition', { symbol: 'bar', line: 1, occurrence: 3 })).isError, true);
});

test('缺 cwd 要绝对路径；启动错误只给原因，不给安装命令', async t => {
  const app = await harness(t, 'pull', { command: 'gopls', install: { command: 'do not run' } }, null);
  const { call, file } = setup(app);
  const context = { sessionPath: null, workspace: { cwd: null, folders: [] } };
  const relative = await call('documentSymbol', { context });
  assert.equal(relative.isError, true);
  assert.match(text(relative), /provide an absolute path/);
  assert.equal(app.starts.length, 0);
  const absolute = await call('documentSymbol', { context, file });
  assert.equal(absolute.isError, true);
  assert.equal(text(absolute), 'Executable not found in $PATH: "gopls"');
});
