import path from 'node:path';
import { ClientPool, MissingExecutable } from './client.ts';
import { errorText, findBinding } from './config.ts';
import type { Binding, Catalog, Warn } from './config.ts';
import type { DiagnosticV2, DiagnosticsHandler, WriteDiagnosticsRequestV2, WriteDiagnosticsResultV2 } from './host-diagnostics.ts';
import { DeadlineError, within } from './rpc.ts';
import { workspaceRoot } from './workspace.ts';

type FileResult = NonNullable<WriteDiagnosticsResultV2>['files'][number];
// Compare the complete diagnostic sets for *other* documents, including their ranges.
// Computing new issues in these results is exclusively the host's responsibility.
const fingerprints = (items: DiagnosticV2[]) => JSON.stringify(items.map(item => JSON.stringify(item)).sort());

type Group = { root: string; binding: Binding; files: Array<WriteDiagnosticsRequestV2['files'][number] & { binding: Binding }> };

export function diagnosticsProvider(options: {
  pool: ClientPool;
  catalog: () => Promise<Catalog>;
  remind: (sessionPath: string | null, catalog: Catalog, missing?: Binding) => void;
  warn: Warn;
}): DiagnosticsHandler {
  const { pool, warn, remind } = options;
  return async request => {
    const { deadline, signal, workspace, session } = request;
    if (signal.aborted || Date.now() >= deadline) return undefined;
    let catalog: Catalog;
    try { catalog = await within(options.catalog(), deadline, signal); }
    catch (error) {
      if (signal.aborted || error instanceof DeadlineError) return undefined;
      throw error;
    }
    if (signal.aborted || Date.now() >= deadline) return undefined;
    const groups = new Map<string, Group>();
    const written = new Set(request.files.map(file => path.normalize(file.path)));
    for (const file of request.files) {
      if (!path.isAbsolute(file.path)) continue;
      const absolute = path.normalize(file.path);
      const binding = findBinding(catalog, absolute);
      if (!binding || binding.config.diagnostics === false) continue;
      const root = workspaceRoot(absolute, workspace, binding.config.workspaceFolder);
      const key = JSON.stringify([root, binding.name]);
      let group = groups.get(key);
      if (!group) groups.set(key, group = { root, binding, files: [] });
      group.files.push({ ...file, path: absolute, binding });
    }
    if (!groups.size) return undefined;
    const missing: Binding[] = [];
    const results = await Promise.all([...groups.values()].map(async group => {
      try {
        const client = await pool.get(group.root, group.binding, deadline, signal);
        return await client.run(async () => {
          const previous = new Map([...client.documents].map(([uri, doc]) => [uri, doc.diagnostics]));
          const changed = group.files.map(file => client.sync(file.path, file.binding.languageId, file.content, true));
          await client.waitForDiagnostics(changed, deadline, signal);
          const files: FileResult[] = changed.filter(doc => doc.received).map(doc => ({
            path: doc.file, diagnostics: doc.diagnostics,
            ...(previous.has(doc.uri) ? { baseline: previous.get(doc.uri) } : {}),
          }));
          for (const [uri, baseline] of previous) {
            const doc = client.documents.get(uri);
            if (doc && !written.has(doc.file) && fingerprints(baseline) !== fingerprints(doc.diagnostics)) {
              files.push({ path: doc.file, diagnostics: doc.diagnostics, baseline });
            }
          }
          return files;
        }, deadline, signal);
      } catch (error) {
        if (error instanceof MissingExecutable) missing.push(group.binding);
        else if (!signal.aborted && !(error instanceof DeadlineError)) warn(`LSP diagnostics: ${errorText(error)}`);
        return [];
      }
    }));
    if (!signal.aborted && Date.now() < deadline) remind(session.sessionPath, catalog, missing[0]);
    if (signal.aborted || Date.now() >= deadline) return undefined;
    const all = new Map<string, FileResult>();
    for (const file of results.flat()) if (!all.has(file.path)) all.set(file.path, file);
    return all.size ? { files: [...all.values()] } : undefined;
  };
}
