// Runs inside `node --permission` like the AppHost: only `src/` and this
// directory are readable. It starts a language server through ClientPool and
// prints the diagnostics result as JSON on stdout.
import path from 'node:path';
import { ClientPool } from '../../src/client.ts';
import { loadCatalog } from '../../src/config.ts';
import { diagnosticsProvider } from '../../src/diagnostics.ts';

const [wrapper, root, launcher] = process.argv.slice(2);
const settings = JSON.stringify({ fixture: { command: 'fixture-lsp', args: [wrapper, 'push', path.join(root, 'crash-marker')], extensionToLanguage: { '.fixture': 'typescript' }, maxRestarts: 0 } });
const catalog = loadCatalog(settings);
const warns = [];
const pool = new ClientPool(async ({ candidates }) => {
  if (candidates[0] === '/usr/bin/env') return launcher === 'env' ? { path: '/usr/bin/env', size: 0, mtimeMs: 0 } : null;
  return { path: process.execPath, size: 0, mtimeMs: 0 };
}, reason => warns.push(reason));
const diagnose = diagnosticsProvider({ pool, catalog: async () => catalog, remind: () => {}, warn: reason => warns.push(reason) });
const result = await diagnose({
  providerId: 'lsp', trigger: { kind: 'tool-write', toolName: 'write', toolCallId: 'permission' },
  session: { sessionId: 'session', sessionPath: null, agentId: 'agent' },
  workspace: { cwd: root, folders: [root] },
  files: [{ path: path.join(root, 'a.fixture'), content: 'bad permission', previousContent: null }],
  deadline: Date.now() + 8000, signal: new AbortController().signal,
});
pool.close();
process.stdout.write(JSON.stringify({ result: result ?? null, warns }));
