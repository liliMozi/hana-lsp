import path from 'node:path';

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export type ServerConfig = {
  command: string;
  extensionToLanguage: Record<string, string>;
  args?: string[];
  env?: Record<string, string>;
  initializationOptions?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  workspaceFolder?: string;
  transport?: 'stdio';
  startupTimeout?: number;
  shutdownTimeout?: number;
  requestTimeout?: number;
  restartOnCrash?: boolean;
  maxRestarts?: number;
  diagnostics?: boolean;
  install?: { command: string; note?: string };
};

export const defaults = { startupTimeout: 30_000, shutdownTimeout: 5_000, requestTimeout: 60_000, restartOnCrash: true, maxRestarts: 3 };
const builtin = {
  typescript: { command: 'typescript-language-server', args: ['--stdio'], extensionToLanguage: { '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript', '.mts': 'typescript', '.cts': 'typescript' }, install: { command: 'npm install -g typescript-language-server typescript' } },
  pyright: { command: 'pyright-langserver', args: ['--stdio'], extensionToLanguage: { '.py': 'python', '.pyi': 'python' }, install: { command: 'npm install -g pyright' } },
  'rust-analyzer': { command: 'rust-analyzer', extensionToLanguage: { '.rs': 'rust' }, install: { command: 'rustup component add rust-analyzer' } },
  gopls: { command: 'gopls', args: ['serve'], extensionToLanguage: { '.go': 'go' }, install: { command: 'go install golang.org/x/tools/gopls@latest' } },
  json: { command: 'vscode-json-language-server', args: ['--stdio'], extensionToLanguage: { '.json': 'json', '.jsonc': 'jsonc' }, install: { command: 'npm install -g vscode-langservers-extracted' } },
  css: { command: 'vscode-css-language-server', args: ['--stdio'], extensionToLanguage: { '.css': 'css', '.scss': 'scss', '.less': 'less' }, install: { command: 'npm install -g vscode-langservers-extracted' } },
} satisfies Record<string, ServerConfig>;

const text = (v: unknown): v is string => typeof v === 'string';
const nonempty = (v: unknown): v is string => text(v) && !!v.trim() && !v.includes('\0');
const strings = (v: unknown): v is Record<string, string> => record(v) && Object.values(v).every(text);
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v <= 2_147_483_647;
const positive = (v: unknown) => integer(v) && v > 0;
const boolean = (v: unknown) => typeof v === 'boolean';
const fields: Record<keyof ServerConfig, (v: unknown) => boolean> = {
  command: v => nonempty(v) && (path.isAbsolute(v) || !/[\\/\s]/.test(v)),
  extensionToLanguage: v => record(v) && Object.keys(v).length > 0 && Object.entries(v).every(([key, lang]) => /^\.[A-Za-z0-9][A-Za-z0-9_.+-]*$/.test(key) && nonempty(lang)),
  args: v => Array.isArray(v) && v.every(arg => text(arg) && !arg.includes('\0')),
  env: v => strings(v) && Object.entries(v).every(([key, val]) => !!key && !/[=\0]/.test(key) && !val.includes('\0')),
  initializationOptions: record, settings: record, workspaceFolder: nonempty,
  transport: v => v === 'stdio', startupTimeout: positive, shutdownTimeout: positive, requestTimeout: positive,
  restartOnCrash: boolean, maxRestarts: v => integer(v) && v >= 0, diagnostics: boolean,
  install: v => record(v) && nonempty(v.command) && Object.entries(v).every(([key, val]) => key === 'command' || (key === 'note' && text(val))),
};

export type NamedServer = { name: string; config: ServerConfig };
export type Binding = NamedServer & { languageId: string; extension: string };
export type Catalog = { servers: NamedServer[]; bindings: Map<string, Binding>; error?: string };
export type Warn = (reason: string) => void;
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export const missingExecutable = (command: string) => `Executable not found in $PATH: ${JSON.stringify(command)}`;

function parse(raw: unknown): Array<[string, ServerConfig]> {
  if (typeof raw !== 'string') throw new Error('语言服务配置必须是 JSON 字符串。');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('不是有效的 JSON。'); }
  if (!record(parsed)) throw new Error('顶层必须是「名称 → 配置」对象。');
  return Object.entries(parsed).map(([name, value]) => {
    if (!nonempty(name) || !record(value)) throw new Error(`${JSON.stringify(name)}：服务器配置必须是对象，且名称不能为空。`);
    for (const required of ['command', 'extensionToLanguage']) {
      if (!Object.hasOwn(value, required)) throw new Error(`${JSON.stringify(name)}：缺少 ${required}。`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(fields, key)) throw new Error(`${JSON.stringify(name)}：未知字段 ${JSON.stringify(key)}。`);
      if (!fields[key as keyof ServerConfig](item)) throw new Error(`${JSON.stringify(name)}：${key} 的格式或值不合格。`);
    }
    return [name, value as ServerConfig];
  });
}

export function loadCatalog(raw: unknown, warn: Warn = () => {}): Catalog {
  const merged = new Map<string, ServerConfig>(Object.entries(builtin));
  let error: string | undefined;
  try { for (const [name, config] of parse(raw)) merged.set(name, config); }
  catch (cause) { error = errorText(cause); warn(`Invalid LSP server config: ${error}`); }
  const servers = [...merged].map(([name, config]) => ({ name, config }));
  const bindings = new Map<string, Binding>();
  for (const server of servers) {
    for (const [suffix, languageId] of Object.entries(server.config.extensionToLanguage)) {
      const extension = suffix.toLowerCase();
      if (bindings.has(extension)) warn(`LSP server "${server.name}" is not used for ${extension} files`);
      else bindings.set(extension, { ...server, languageId, extension });
    }
  }
  return { servers, bindings, error };
}

export function findBinding(catalog: Catalog, file: string): Binding | undefined {
  const name = path.basename(file).toLowerCase();
  return [...catalog.bindings.values()].filter(binding => name.endsWith(binding.extension))
    .sort((a, b) => b.extension.length - a.extension.length)[0];
}

export function onceWarn(log: Warn): Warn {
  const seen = new Set<string>();
  return reason => {
    if (seen.has(reason)) return;
    seen.add(reason);
    log(reason);
  };
}
