import path from 'node:path';
import type { Workspace } from './host-diagnostics.ts';

export function workspaceRoot(file: string, workspace: Workspace, override?: string): string {
  const folders = [...workspace.folders, workspace.cwd].filter((dir): dir is string => !!dir && path.isAbsolute(dir));
  const containing = folders.map(dir => path.resolve(dir)).filter(dir => {
    const relative = path.relative(dir, file);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  }).sort((a, b) => b.length - a.length)[0];
  const root = containing ?? path.dirname(file);
  return override ? path.resolve(root, override) : root;
}
