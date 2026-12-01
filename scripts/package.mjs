import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { resolveAuthorTools } from './author-tools.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--tools-root' || !args[1].trim())) {
  throw new Error('Usage: npm run pack -- [--tools-root <installed Hana Server toolchain>]');
}
const env = args.length ? { ...process.env, HANA_APP_TOOLS_ROOT: path.resolve(args[1]) } : process.env;
const tools = resolveAuthorTools({ env, start: root });
const result = spawnSync(tools.node, [
  path.join(tools.root, 'scripts', 'extension-pack.mjs'),
  '--kind', 'app', '--dir', path.join(root, 'dist', 'hana-lsp'),
  '--out', path.join(root, 'release'), '--publisher', 'liliMozi',
], { cwd: root, stdio: 'inherit', env: { ...env, HANA_ROOT: tools.root } });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
