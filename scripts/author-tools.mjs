import fs from "node:fs";
import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const TOOLS = new Set(["validate-app.mjs", "extension-pack.mjs", "extension-index-build.mjs"]);

/** Resolve one installed toolchain; explicit invalid selections never fall back. */
export function resolveAuthorTools({ env = process.env, start = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const selected = env.HANA_APP_TOOLS_ROOT?.trim() || env.HANA_ROOT?.trim();
  let root = selected ? path.resolve(selected) : path.resolve(start);
  while (true) {
    if (fs.existsSync(path.join(root, "APPS.md")) && [...TOOLS].every((name) => fs.existsSync(path.join(root, "scripts", name)))) {
      const binary = path.join(root, process.platform === "win32" ? "hana-server.exe" : "node");
      return { root, node: fs.existsSync(binary) ? binary : process.execPath };
    }
    if (selected || path.dirname(root) === root) break;
    root = path.dirname(root);
  }
  throw new Error("App author tools unavailable. Set HANA_APP_TOOLS_ROOT to the installed Hana Server directory or a Hana checkout containing APPS.md and scripts/{validate-app,extension-pack,extension-index-build}.mjs. No validation or packaging has run.");
}

export function runAuthorTool(name, args = process.argv.slice(2)) {
  if (!TOOLS.has(name)) throw new Error(`Unknown App author tool: ${name}`);
  try {
    const { root, node } = resolveAuthorTools();
    const result = spawnSync(node, [path.join(root, "scripts", name), ...args], {
      stdio: "inherit", env: { ...process.env, HANA_ROOT: root },
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
