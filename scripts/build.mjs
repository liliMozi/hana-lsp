import { build } from 'esbuild';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = path.join(root, 'dist', 'hana-lsp');
const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
if (manifest.id !== 'hana-lsp' || manifest.manifestVersion !== 2 || manifest.entry !== 'index.js' || manifest.version !== pkg.version) {
  throw new Error('Expected the v2 hana-lsp manifest with compiled index.js entry and matching version.');
}
await mkdir(path.join(root, '.cache'), { recursive: true });
const staging = await mkdtemp(path.join(root, '.cache', 'build-'));
try {
  const common = { absWorkingDir: root, bundle: true, format: 'esm', legalComments: 'inline', metafile: true };
  const server = await build({ ...common, entryPoints: ['src/index.ts'], outfile: path.join(staging, 'index.js'), platform: 'node', target: 'node24' });
  const ui = await build({ ...common, entryPoints: ['src/ui/settings.ts'], outfile: path.join(staging, 'ui', 'settings.js'), platform: 'browser', target: 'es2022', define: { 'process.env.NODE_ENV': '"production"' } });
  const inputs = [...new Set([...Object.keys(server.metafile.inputs), ...Object.keys(ui.metafile.inputs)])];
  if (inputs.some(file => path.isAbsolute(file) || file.split(/[\\/]/).includes('..'))) {
    throw new Error('Build input escaped this repository; install the vendored SDK without host links.');
  }
  if ([...Object.values(server.metafile.outputs), ...Object.values(ui.metafile.outputs)].some(output => output.imports.some(entry => entry.external && !entry.path.startsWith('node:') && !entry.path.startsWith('data:')))) {
    throw new Error('The App output must be self-contained, without external package imports.');
  }
  const forbid = ['/Users/', 'C:\\Users\\'];
  for (const rel of ['index.js', 'ui/settings.js']) {
    const code = await readFile(path.join(staging, rel), 'utf8');
    const hit = forbid.find(token => code.includes(token));
    if (hit) throw new Error(`Local path prefix "${hit}" leaked into ${rel}.`);
  }
  for (const file of ['manifest.json', 'LICENSE']) await cp(path.join(root, file), path.join(staging, file));
  await cp(path.join(root, 'assets'), path.join(staging, 'assets'), { recursive: true });
  await cp(path.join(root, 'vendor', 'Hana-SDK-APACHE-2.0.txt'), path.join(staging, 'Hana-SDK-APACHE-2.0.txt'));
  await cp(path.join(root, 'src/ui/settings.html'), path.join(staging, 'ui/settings.html'));
  await mkdir(path.dirname(destination), { recursive: true });
  await rm(destination, { recursive: true, force: true });
  await rename(staging, destination);
  await writeFile(path.join(root, '.cache', 'build-inputs.json'), JSON.stringify({ inputs: inputs.sort() }, null, 2) + '\n');
  console.log(destination);
} finally { await rm(staging, { recursive: true, force: true }); }
