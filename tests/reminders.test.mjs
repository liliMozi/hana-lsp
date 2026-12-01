import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCatalog, findBinding } from '../src/config.ts';
import { bannerEvent, createProber, createReminders } from '../src/reminders.ts';

function setup() {
  const state = new Map();
  const banners = [];
  const dismissed = [];
  const lookups = [];
  const ctx = {
    storage: { global: state },
    config: new Map([['remindInstall', true]]),
    process: { async resolveExecutable({ candidates: [command] }) {
      lookups.push(command);
      return command === 'pyright-langserver' || command === 'custom-lsp' ? null : { path: `/path/${command}` };
    } },
    inputBanner: { set: async value => { banners.push(value); }, dismiss: async value => { dismissed.push(value); } },
  };
  const warn = reason => assert.match(reason, /Executable not found in \$PATH/);
  const newRuntime = () => createReminders(ctx, createProber(ctx, warn), warn);
  const click = (service, { sessionPath, bannerId }, buttonId) => service.interact({ type: bannerEvent, kind: 'button', buttonId, sessionPath, bannerId });
  return { newRuntime, click, ctx, banners, dismissed, lookups };
}
const catalog = loadCatalog('{}');
const python = findBinding(catalog, 'example.py');
const session = '/session/a.jsonl';

test('无 sessionPath 或关闭开关时不探测、不挂条、不消耗一次提醒', async () => {
  const { newRuntime, ctx, banners, lookups } = setup();
  const service = newRuntime();
  await service.notify(null, catalog, python);
  ctx.config.set('remindInstall', false);
  await service.notify(session, catalog, python);
  assert.deepEqual(banners, []);
  assert.deepEqual(lookups, []);
  assert.equal(ctx.storage.global.size, 0);
  ctx.config.set('remindInstall', true);
  await service.notify(session, catalog, python);
  assert.equal(banners.length, 1);
  ctx.config.set('remindInstall', false);
  await service.clear();
});

test('按语言全局一次；跨 App 重启仍生效，所有按钮只 notify-plugin', async () => {
  const { newRuntime, click, banners, dismissed } = setup();
  let service = newRuntime();
  await Promise.all([service.notify(session, catalog), service.notify(session, catalog)]);
  assert.equal(banners.length, 1);
  assert.match(banners[0].text, /^LSP：TypeScript.*已就绪，Python 还没装语言服务，编辑这些文件时没有诊断。安装方法见 设置 → LSP。$/);
  assert.deepEqual(banners[0].buttons.map(button => button.title), ['知道了', '不再提醒']);
  await click(service, banners[0], 'ack');
  assert.equal(dismissed[0].bannerId, banners[0].bannerId);
  service = newRuntime();
  await service.notify(session, catalog, python);
  assert.equal(banners[1].text, '编辑 .py 文件时看不到诊断：没有找到 pyright-langserver。安装方法见 设置 → LSP。');
  assert.deepEqual(banners[1].buttons.map(button => button.title), ['知道了', '不再提醒 Python']);
  await click(service, banners[1], 'mute');
  await newRuntime().notify(session, catalog, python);
  assert.equal(banners.length, 2);
  assert.ok(banners.flatMap(banner => banner.buttons).every(button => button.action.kind === 'notify-plugin' && Object.keys(button.action).length === 1));
  await service.notify('/session/b.jsonl', catalog, python);
  await service.notify('/session/b.jsonl', catalog, python);
  assert.equal(banners.length, 2);
});

test('会话 A 显示汇总后，会话 B 无缺失时不挂条，有缺失时只显示按语言提醒', async () => {
  const { newRuntime, banners } = setup();
  await newRuntime().notify(session, catalog, python);
  assert.equal(banners.length, 1);
  assert.match(banners[0].bannerId, /^summary-/);
  const otherSession = '/session/b.jsonl';
  const service = newRuntime();
  await service.notify(otherSession, catalog);
  assert.equal(banners.length, 1);
  await service.notify(otherSession, catalog, python);
  assert.equal(banners.length, 2);
  assert.equal(banners[1].sessionPath, otherSession);
  assert.match(banners[1].bannerId, /^language-/);
  assert.equal(banners[1].text, '编辑 .py 文件时看不到诊断：没有找到 pyright-langserver。安装方法见 设置 → LSP。');
});

test('汇总「不再提醒」全局生效；用户自配且无 install 时按需仅说缺什么', async () => {
  const { newRuntime, click, banners, dismissed } = setup();
  const service = newRuntime();
  const custom = loadCatalog('{"custom":{"command":"custom-lsp","extensionToLanguage":{".local":"custom"}}}');
  const binding = findBinding(custom, 'doc.local');
  await service.notify(session, custom, binding);
  await service.notify('/session/b.jsonl', custom, binding);
  assert.equal(banners[1].text, '没有找到 custom-lsp');
  await click(service, banners[0], 'mute');
  assert.equal(dismissed[0].bannerId, banners[0].bannerId);
  await newRuntime().notify('/session/c.jsonl', catalog, python);
  assert.equal(banners.length, 2);
});
