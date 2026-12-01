import '@hana/app-sdk/app-ui.css';
import { appUi, mountAppUi } from '@hana/app-sdk/app-ui';
import { hana } from '@hana/app-sdk/ui';
import type { ServerStatus } from '../reminders.ts';
import './settings.css';

type Values = { lspServers: string; remindInstall: boolean };
type Snapshot = Values & { configError?: string; servers: ServerStatus[] };
type SaveStatus = 'idle' | 'saving' | 'saved';

async function request(values?: Values): Promise<Snapshot> {
  const response = await hana.api.fetch('/settings', values ? {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values),
  } : undefined);
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new Error(typeof body?.error === 'string' ? body.error : `请求失败（${response.status}），请重试。`);
  }
  return await response.json() as Snapshot;
}

const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

const rootEl = document.getElementById('root')!;
const pageHost = document.createElement('div');
rootEl.append(pageHost);
const page = mountAppUi(pageHost, 'SettingsStack', { gap: 'lg', children: null });

let snapshot: Snapshot | undefined;
let draft: Values | undefined;
let busy = false;
let failure = '';
let feedback = '';
let saveStatus: SaveStatus = 'idle';

function serverDescription(server: ServerStatus): string {
  if (server.status === '已就绪') return server.path || '';
  if (server.status === '配置有误') return server.reason || '';
  if (server.install) {
    return `${server.install.command}${server.install.note ? `（${server.install.note}）` : ''}`;
  }
  return '—';
}

function render() {
  const serverChildren = [
    appUi('Inline', {
      children: appUi('Button', {
        children: '重新检测',
        disabled: busy,
        onClick: () => { void load(); },
      }),
    }),
    snapshot?.configError
      ? appUi('ErrorState', { title: '配置有误，未加载自定义语言服务', message: snapshot.configError })
      : null,
    failure ? appUi('ErrorState', { message: failure }) : null,
    !failure && feedback ? appUi('ListRow', { title: feedback, density: 'compact' }) : null,
    busy && !snapshot ? appUi('Busy', { label: '正在检测语言服务…' }) : null,
    ...(snapshot
      ? snapshot.servers.map((server) =>
        appUi('ListRow', {
          title: server.title,
          meta: `${server.extensions.join(' ') || '—'} · ${server.status}`,
          description: serverDescription(server),
          trailing:
            server.status !== '已就绪' && server.status !== '配置有误' && server.install
              ? appUi('Button', {
                size: 'sm',
                children: '复制',
                'aria-label': `复制 ${server.title} 的安装命令`,
                onClick: () => { void copy(server.install!.command, server.title); },
              })
              : undefined,
        }))
      : []),
  ];

  const currentDraft = draft;
  const sections = [
    appUi('SettingsSection', {
      title: '语言服务',
      children: appUi('SettingsStack', { gap: 'md', children: serverChildren }),
    }),
    currentDraft
      ? appUi('SettingsSection', {
        title: '语言服务配置',
        children: appUi('SettingsStack', {
          gap: 'md',
          children: [
            appUi('SettingsRow', {
              label: '语言服务配置',
              layout: 'stacked',
              control: appUi('TextArea', {
                'aria-label': '语言服务配置',
                rows: 10,
                value: currentDraft.lspServers,
                spellCheck: false,
                disabled: busy,
                onChange: (event) => {
                  saveStatus = 'idle';
                  draft = { ...currentDraft, lspServers: event.target.value };
                  render();
                },
              }),
            }),
            appUi('SettingsRow', {
              label: '提醒我安装语言服务',
              control: appUi('Toggle', {
                checked: currentDraft.remindInstall,
                ariaLabel: '提醒我安装语言服务',
                disabled: busy,
                onChange: (checked) => {
                  saveStatus = 'idle';
                  draft = { ...currentDraft, remindInstall: checked };
                  render();
                },
              }),
            }),
            appUi('Inline', {
              children: appUi('SaveButton', {
                status: saveStatus,
                disabled: busy,
                labels: { idle: '保存', saving: '保存中…', saved: '已保存' },
                onSavedFeedbackEnd: () => {
                  saveStatus = 'idle';
                  render();
                },
                onClick: () => { void load(currentDraft); },
              }),
            }),
          ],
        }),
      })
      : null,
  ];

  page.update({ gap: 'lg', children: sections });
}

async function copy(command: string, title: string) {
  feedback = '';
  failure = '';
  try {
    await hana.clipboard.writeText({ text: command });
    feedback = `已复制 ${title} 的安装命令。`;
  } catch (error) {
    failure = `复制失败：${describe(error)}`;
  }
  render();
}

async function load(values?: Values) {
  busy = true;
  failure = '';
  feedback = '';
  if (values) saveStatus = 'saving';
  render();
  try {
    const next = await request(values);
    snapshot = next;
    if (values || !draft) draft = { remindInstall: next.remindInstall, lspServers: next.lspServers };
    saveStatus = values ? 'saved' : 'idle';
  } catch (error) {
    failure = `${values ? '保存失败' : '检测失败'}：${describe(error)}`;
    saveStatus = 'idle';
  } finally {
    busy = false;
    render();
  }
}

void load();
