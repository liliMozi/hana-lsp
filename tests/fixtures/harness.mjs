import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { ClientPool } from '../../src/client.ts';
import { loadCatalog } from '../../src/config.ts';
import { diagnosticsProvider } from '../../src/diagnostics.ts';

const fixture = fileURLToPath(new URL('./server.mjs', import.meta.url));
export const settings = (config, name = 'fixture') => JSON.stringify({ [name]: { command: 'fixture-lsp', extensionToLanguage: { '.fixture': 'typescript' }, ...config } });
export function request(root, files, extras = {}) {
  return {
    providerId: 'lsp', trigger: { kind: 'tool-write', toolName: 'edit', toolCallId: 'test' },
    session: { sessionId: 'session', sessionPath: '/example/session.jsonl', agentId: 'agent' },
    workspace: { cwd: root, folders: [] },
    files: Object.entries(files).map(([file, content]) => ({ path: path.join(root, file), content, previousContent: null })),
    deadline: Date.now() + 3000, signal: new AbortController().signal, ...extras,
  };
}

export async function harness(t, mode, config = {}, executable = process.execPath, name = 'fixture') {
  const root = await mkdtemp(path.join(tmpdir(), 'hana-lsp-test-'));
  const starts = [];
  const warns = [];
  const reminders = [];
  const parsed = loadCatalog(settings({ args: [fixture, mode, path.join(root, 'crash-marker')], ...config }, name));
  const catalog = async () => parsed;
  const pool = new ClientPool(async ({ candidates }) => {
    // The launcher lookup is real so the tests spawn through the same `env` the App uses.
    if (candidates.length === 1 && candidates[0] === '/usr/bin/env') return { path: '/usr/bin/env', size: 0, mtimeMs: 0 };
    starts.push(...candidates);
    return executable ? { path: executable, size: 0, mtimeMs: 0 } : null;
  }, reason => warns.push(reason));
  t.after(async () => { pool.close(); await rm(root, { recursive: true, force: true }); });
  const diagnose = diagnosticsProvider({ pool, catalog, remind: (...input) => reminders.push(input), warn: reason => warns.push(reason) });
  return { root, starts, warns, reminders, pool, catalog, diagnose, write: (files, extras) => diagnose(request(root, files, extras)) };
}
