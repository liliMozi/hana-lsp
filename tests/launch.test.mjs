import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { promisify } from 'node:util';
import { ClientPool, launchFor } from '../src/client.ts';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '../src');
const fixtures = path.join(here, 'fixtures');
const server = path.join(fixtures, 'server.mjs');

test('launchFor：有 env 时经它去掉 NODE_OPTIONS 再启动，没有时直接启动', () => {
  assert.deepEqual(launchFor('/bin/tsls', ['--stdio'], '/usr/bin/env'), { file: '/usr/bin/env', args: ['-u', 'NODE_OPTIONS', '/bin/tsls', '--stdio'] });
  assert.deepEqual(launchFor('/bin/tsls', ['--stdio'], null), { file: '/bin/tsls', args: ['--stdio'] });
});

test('Windows 不查找 env', async () => {
  const lookups = [];
  const pool = new ClientPool(async ({ candidates }) => { lookups.push(...candidates); return null; }, () => {}, 'win32');
  const server = { name: 'x', config: { command: 'x-lsp', extensionToLanguage: { '.x': 'x' } } };
  await assert.rejects(pool.get(tmpdir(), server, Date.now() + 1000));
  pool.close();
  assert.deepEqual(lookups, ['x-lsp']);
});

if (process.platform !== 'win32') {
  test('在开着 --permission 的父进程里，Node 编写的 server 经 env 启动能返回诊断；直接启动则读不到依赖', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'hana-lsp-perm-'));
    const parentDir = await mkdtemp(path.join(tmpdir(), 'hana-lsp-perm-parent-'));
    t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(parentDir, { recursive: true, force: true }); });
    // The wrapper is the server's entry point. Node always lets a process read its
    // own entry, so the server must import a module outside the readable roots
    // for the inherited restriction to show.
    const wrapper = path.join(root, 'server-entry.mjs');
    await writeFile(wrapper, `await import(${JSON.stringify(pathToFileURL(server).href)});\n`);
    const parent = new URL('./fixtures/permission-parent.mjs', import.meta.url);
    const start = launcher => run(process.execPath, [
      '--permission', `--allow-fs-read=${src}`, `--allow-fs-read=${fileURLToPath(parent)}`, '--allow-child-process',
      fileURLToPath(parent), wrapper, root, launcher,
    ], { cwd: parentDir, timeout: 20_000 }).then(({ stdout }) => JSON.parse(stdout));

    const viaEnv = await start('env');
    assert.equal(viaEnv.result?.files?.[0]?.diagnostics?.[0]?.message, 'bad permission');

    const direct = await start('direct');
    assert.equal(direct.result, null);
    assert.ok(direct.warns.some(reason => /exited|ERR_ACCESS_DENIED|closed/i.test(reason)), JSON.stringify(direct.warns));
  });
}
