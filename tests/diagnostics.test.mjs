import assert from 'node:assert/strict';
import { access, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { harness } from './fixtures/harness.mjs';

for (const mode of ['push', 'pull']) {
  test(`${mode}：首次整集、旧基线、安静窗口和其他打开文件的变化`, async t => {
    const app = await harness(t, mode, { env: { FIXTURE_CHECK_PATH: '1', PATH: 'fixture-path' } });
    const first = await app.write({ 'a.fixture': 'bad first', 'b.fixture': 'clean' });
    assert.equal(first.files.length, 2);
    assert.equal(first.files[0].diagnostics[0].message, 'bad first');
    assert.equal(first.files[0].diagnostics[0].severity, 'warning');
    assert.equal(first.files[0].diagnostics[0].source, 'fixture');
    assert.equal(first.files[0].diagnostics[0].code, 'test1');
    assert.equal('baseline' in first.files[0], false);
    assert.deepEqual(first.files[1].diagnostics, []);
    const second = await app.write({ 'a.fixture': 'bad cross' });
    assert.equal(second.files.length, 2);
    assert.deepEqual(second.files[0].baseline, first.files[0].diagnostics);
    assert.equal(second.files[0].diagnostics[0].message, 'bad cross');
    assert.equal(second.files[1].path, path.join(app.root, 'b.fixture'));
    assert.equal(second.files[1].diagnostics[0].message, 'related');
    assert.deepEqual(second.files[1].baseline, []);
    const third = await app.write({ 'a.fixture': 'same cross, now clean' });
    assert.equal(third.files.length, 1);
    assert.deepEqual(third.files[0].diagnostics, []);
    assert.deepEqual(third.files[0].baseline, second.files[0].diagnostics);
  });
}

test('ClientPool 同一项目并发首启合流，不同项目分别启动', async t => {
  const app = await harness(t, 'pull');
  const file = path.join(app.root, 'a.fixture');
  const binding = (await app.catalog()).bindings.get('.fixture');
  const [a, b] = await Promise.all([app.write({ 'a.fixture': 'bad first' }), app.write({ 'a.fixture': 'bad second' })]);
  assert.equal(a.files[0].path, file);
  assert.equal(b.files[0].baseline[0].message, 'bad first');
  assert.equal(app.starts.length, 1);
  await app.pool.get(path.dirname(app.root), binding, Date.now() + 1000);
  assert.equal(app.starts.length, 2);
});

test('崩溃后按配置在下一次调用重启；禁止重启或预算耗尽时不再启动', async t => {
  const restart = await harness(t, 'crash-once', { maxRestarts: 1 });
  assert.equal(await restart.write({ 'a.fixture': 'bad' }), undefined);
  const recovered = await restart.write({ 'a.fixture': 'bad' });
  assert.equal(recovered.files[0].diagnostics[0].message, 'bad');
  assert.equal('baseline' in recovered.files[0], false);
  assert.equal(restart.starts.length, 2);
  for (const [config, expected] of [[{ restartOnCrash: false }, 1], [{ maxRestarts: 0 }, 1], [{ maxRestarts: 1 }, 2]]) {
    const broken = await harness(t, 'crash', config);
    for (let i = 0; i < 3; i++) assert.equal(await broken.write({ 'a.fixture': 'bad' }), undefined);
    assert.equal(broken.starts.length, expected);
  }
});

test('push 静默、启动未完成和信号取消都不能卡住写入', async t => {
  const app = await harness(t, 'silent');
  await app.pool.get(app.root, (await app.catalog()).bindings.get('.fixture'), Date.now() + 1000);
  const start = Date.now();
  assert.equal(await app.write({ 'a.fixture': 'bad' }, { deadline: start + 180 }), undefined);
  assert.ok(Date.now() - start < 500);
  const hanging = await harness(t, 'startup-hang', { startupTimeout: 550 });
  assert.equal(await hanging.write({ 'a.fixture': 'bad' }, { deadline: Date.now() + 90 }), undefined);
  assert.equal(hanging.starts.length, 1);
  const ac = new AbortController();
  const written = app.write({ 'a.fixture': 'bad' }, { signal: ac.signal });
  await delay(20);
  ac.abort();
  assert.equal(await written, undefined);
});

test('无配置、diagnostics:false 和缺可执行文件时跳过，不附模型文本', async t => {
  const disabled = await harness(t, 'pull', { diagnostics: false });
  assert.equal(await disabled.write({ 'a.fixture': 'bad', 'b.unknown': 'x' }), undefined);
  assert.equal(disabled.starts.length, 0);
  const missing = await harness(t, 'pull', {}, null);
  assert.equal(await missing.write({ 'a.fixture': 'bad' }), undefined);
  assert.equal(missing.reminders[0][2].config.command, 'fixture-lsp');
  assert.equal(missing.warns[0], 'Executable not found in $PATH: "fixture-lsp"');
});

test('真实冒烟：PATH 上的 typescript-language-server 返回 TS2322', { timeout: 20_000 }, async t => {
  let executable;
  for (const folder of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(folder, process.platform === 'win32' ? 'typescript-language-server.cmd' : 'typescript-language-server');
    try { await access(candidate, constants.X_OK); executable = await realpath(candidate); break; } catch { /* Not in this PATH entry. */ }
  }
  if (!executable) { t.skip('typescript-language-server is not present on PATH'); return; }
  const app = await harness(t, 'real', { command: 'typescript-language-server', args: ['--stdio'], extensionToLanguage: { '.ts': 'typescript' }, startupTimeout: 10_000 }, executable, 'typescript');
  const file = 'sample.ts';
  const contents = 'export const count: number = "not a number";\n';
  await writeFile(path.join(app.root, file), contents);
  await writeFile(path.join(app.root, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}');
  // A real project needs TypeScript; reuse the locked dev dependency without installing anything.
  const typescript = path.dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
  await mkdir(path.join(app.root, 'node_modules'));
  await symlink(typescript, path.join(app.root, 'node_modules', 'typescript'), 'junction');
  const result = await app.write({ [file]: contents }, { deadline: Date.now() + 12_000 });
  assert.ok(result?.files[0]?.diagnostics.some(item => Number(item.code) === 2322 && item.severity === 'error'), JSON.stringify({ result, warnings: app.warns }));
});
