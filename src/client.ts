import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaults, missingExecutable, record } from './config.ts';
import type { ServerConfig, NamedServer, Warn } from './config.ts';
import { endOf } from './coordinates.ts';
import type { AppProcessV2, DiagnosticV2 } from './host-diagnostics.ts';
import { DeadlineError, Rpc, within } from './rpc.ts';

type Document = { file: string; uri: string; content: string; version: number; diagnostics: DiagnosticV2[]; received: boolean };

export type Launch = { file: string; args: string[] };

/**
 * With the Permission Model on, Node writes the AppHost's permission flags into
 * NODE_OPTIONS of every child process, so a language server written in Node
 * inherits the AppHost's file-read limits and cannot load its own modules.
 * `app/process.spawn` already lets the App run any local program with the
 * user's permissions (APPS.md, "API 授权、Node 限制与操作系统隔离"), so a non-Node
 * `env` that drops the variable grants nothing new; it only makes Node-based
 * servers behave like native ones. Windows has no `env`; Node-based servers
 * there are not verified.
 */
export function launchFor(executable: string, args: readonly string[], envLauncher: string | null): Launch {
  return envLauncher
    ? { file: envLauncher, args: ['-u', 'NODE_OPTIONS', executable, ...args] }
    : { file: executable, args: [...args] };
}
const severities = ['error', 'warning', 'information', 'hint'] as const;
function position(value: unknown): value is DiagnosticV2['range']['start'] {
  return record(value) && ['line', 'character'].every(key => typeof value[key] === 'number' && Number.isSafeInteger(value[key]) && value[key] >= 0);
}
function parseDiagnostics(values: unknown): DiagnosticV2[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap(value => {
    if (!record(value) || typeof value.message !== 'string' || !record(value.range) || !position(value.range.start) || !position(value.range.end)) return [];
    const { start, end } = value.range;
    const severity = typeof value.severity === 'number' ? severities[value.severity - 1] : undefined;
    return [{ range: { start: { ...start }, end: { ...end } }, severity: severity ?? 'error', message: value.message,
      ...(typeof value.source === 'string' ? { source: value.source } : {}),
      ...(typeof value.code === 'number' || typeof value.code === 'string' ? { code: value.code } : {}),
    }];
  });
}

export class LanguageClient {
  readonly documents = new Map<string, Document>();
  readonly rpc: Rpc;
  readonly #config: ServerConfig;
  readonly #root: string;
  readonly #folder: { uri: string; name: string };
  #capabilities: Record<string, unknown> = {};
  #pull: Record<string, unknown> | undefined;
  #updated = new Set<() => void>();
  #queue: Promise<unknown> = Promise.resolve();
  #version = 0;

  constructor(launch: Launch, root: string, config: ServerConfig) {
    this.#config = config;
    this.#root = root;
    this.#folder = { uri: pathToFileURL(root).href, name: path.basename(root) || root };
    const env = { ...process.env, ...config.env };
    const key = process.platform === 'win32' ? Object.keys(config.env ?? {}).find(v => /^path$/i.test(v)) ?? Object.keys(env).find(v => /^path$/i.test(v)) ?? 'PATH' : 'PATH';
    env[key] = [env[key], path.dirname(process.execPath)].filter(Boolean).join(path.delimiter);
    if (process.platform === 'win32') for (const name of Object.keys(env)) if (name !== key && /^path$/i.test(name)) delete env[name];
    const child = spawn(launch.file, launch.args, { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    this.rpc = new Rpc(child, msg => this.#onMessage(msg));
  }

  async initialize() {
    const result = await this.rpc.request('initialize', {
      processId: process.pid, rootPath: this.#root, rootUri: this.#folder.uri, workspaceFolders: [this.#folder],
      initializationOptions: this.#config.initializationOptions,
      capabilities: {
        general: { positionEncodings: ['utf-16'] },
        workspace: { workspaceFolders: true, configuration: true },
        textDocument: {
          diagnostic: { dynamicRegistration: true, relatedDocumentSupport: true }, publishDiagnostics: { versionSupport: true },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true }, hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: { linkSupport: true }, implementation: { linkSupport: true },
        },
      },
    }, Date.now() + (this.#config.startupTimeout ?? defaults.startupTimeout));
    if (!record(result) || !record(result.capabilities)) throw new Error('Language server did not return initialize capabilities.');
    this.#capabilities = result.capabilities;
    if (this.#capabilities.positionEncoding != null && this.#capabilities.positionEncoding !== 'utf-16') throw new Error('Language server did not negotiate UTF-16.');
    if (record(this.#capabilities.diagnosticProvider)) this.#pull = this.#capabilities.diagnosticProvider;
    this.rpc.notify('initialized', {});
    if (this.#config.settings) this.rpc.notify('workspace/didChangeConfiguration', { settings: this.#config.settings });
  }

  #onMessage(msg: Record<string, unknown>) {
    const params = record(msg.params) ? msg.params : {};
    if (msg.method === 'textDocument/publishDiagnostics' && typeof params.uri === 'string') {
      const doc = this.documents.get(params.uri);
      if (doc && (params.version == null || params.version === doc.version)) {
        doc.diagnostics = parseDiagnostics(params.diagnostics);
        doc.received = true;
        for (const updated of this.#updated) updated();
      }
    }
    if (msg.id == null) return;
    let result: unknown = null;
    switch (msg.method) {
      case 'workspace/workspaceFolders': result = [this.#folder]; break;
      case 'workspace/configuration': {
        const settings = this.#config.settings;
        result = (Array.isArray(params.items) ? params.items : []).map(item => {
          if (!record(item) || typeof item.section !== 'string' || !item.section) return settings ?? null;
          if (settings && Object.hasOwn(settings, item.section)) return settings[item.section];
          return item.section.split('.').reduce<unknown>((v, key) => record(v) && Object.hasOwn(v, key) ? v[key] : null, settings) ?? null;
        });
        break;
      }
      case 'client/registerCapability':
        if (Array.isArray(params.registrations)) for (const registration of params.registrations) {
          if (record(registration) && registration.method === 'textDocument/diagnostic') this.#pull = record(registration.registerOptions) ? registration.registerOptions : {};
        }
        break;
      case 'client/unregisterCapability':
        if (Array.isArray(params.unregisterations) && params.unregisterations.some(v => record(v) && v.method === 'textDocument/diagnostic')) {
          this.#pull = record(this.#capabilities.diagnosticProvider) ? this.#capabilities.diagnosticProvider : undefined;
        }
        break;
      case 'workspace/diagnostic/refresh': case 'window/workDoneProgress/create': break;
      default:
        this.rpc.send({ id: msg.id, error: { code: -32601, message: 'Unsupported client method.' } });
        return;
    }
    this.rpc.send({ id: msg.id, result });
  }

  sync(file: string, languageId: string, content: string, force = false): Document {
    const uri = pathToFileURL(file).href;
    const old = this.documents.get(uri);
    if (old && !force && old.content === content) return old;
    const version = ++this.#version;
    const doc = { file, uri, version, content, diagnostics: old?.diagnostics ?? [], received: false };
    if (!old) this.rpc.notify('textDocument/didOpen', { textDocument: { uri, languageId, version, text: content } });
    else {
      const sync = this.#capabilities.textDocumentSync;
      const incremental = sync === 2 || (record(sync) && sync.change === 2);
      const change = incremental ? { range: { start: { line: 0, character: 0 }, end: endOf(old.content) }, text: content } : { text: content };
      this.rpc.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [change] });
    }
    this.documents.set(uri, doc);
    return doc;
  }

  run<T>(action: (client: LanguageClient) => Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
    const result = this.#queue.then(() => {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw new DeadlineError();
      if (this.rpc.error) throw this.rpc.error;
      return action(this);
    });
    this.#queue = result.catch(() => {});
    return within(result, deadline, signal);
  }

  request(method: string, params: unknown, deadline: number, signal?: AbortSignal) {
    return this.rpc.request(method, params, Math.min(deadline, Date.now() + (this.#config.requestTimeout ?? defaults.requestTimeout)), signal);
  }

  #report(doc: Document, report: unknown) {
    if (!record(report) || this.documents.get(doc.uri) !== doc) return;
    if (report.kind === 'full' && Array.isArray(report.items)) doc.diagnostics = parseDiagnostics(report.items);
    else if (report.kind !== 'unchanged') return;
    doc.received = true;
  }

  async waitForDiagnostics(changed: Document[], deadline: number, signal: AbortSignal) {
    if (this.#pull) {
      const identifier = this.#pull.identifier;
      const documents = new Map(this.documents);
      const pull = async (doc: Document) => {
        const report = await this.request('textDocument/diagnostic', { textDocument: { uri: doc.uri }, identifier }, deadline, signal);
        this.#report(doc, report);
        if (record(report) && record(report.relatedDocuments)) for (const [uri, related] of Object.entries(report.relatedDocuments)) {
          const other = documents.get(uri);
          if (other) this.#report(other, related);
        }
      };
      await Promise.all(changed.map(pull));
      // Servers with inter-file dependencies may also update already-open files.
      if (this.#pull?.interFileDependencies) {
        const changedUris = new Set(changed.map(doc => doc.uri));
        await Promise.all([...documents.values()].filter(doc => !changedUris.has(doc.uri)).map(pull));
      }
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let update!: () => void;
    const quiet = new Promise<void>(resolve => {
      update = () => {
        clearTimeout(timer);
        if (changed.every(doc => doc.received)) timer = setTimeout(resolve, 150);
      };
      this.#updated.add(update);
      update();
    });
    const closed = new AbortController();
    // Scope the close handler to this wait; do not accumulate waiters on a long-lived client.
    const off = this.rpc.listenClose(error => closed.abort(error));
    try { await within(quiet, deadline, AbortSignal.any([signal, closed.signal])); }
    finally { off(); clearTimeout(timer); this.#updated.delete(update); }
  }

  async stop() {
    try {
      await this.rpc.request('shutdown', undefined, Date.now() + (this.#config.shutdownTimeout ?? defaults.shutdownTimeout));
      this.rpc.notify('exit');
    } catch { this.rpc.kill(); }
    finally {
      // Give the server time to receive exit; kill servers that fail to exit.
      const timer = setTimeout(() => this.rpc.kill(), this.#config.shutdownTimeout ?? defaults.shutdownTimeout);
      timer.unref();
      this.rpc.listenClose(() => clearTimeout(timer));
    }
  }
}

export class MissingExecutable extends Error {}

type Slot = { server: NamedServer; root: string; starting?: Promise<LanguageClient>; launching?: LanguageClient; client?: LanguageClient; failures: number; lastError?: Error; disposed: boolean };

export class ClientPool {
  #slots = new Map<string, Slot>();
  #resolve: AppProcessV2['resolveExecutable'];
  #warn: Warn;
  #closed = false;
  #envLauncher: Promise<string | null> | undefined;
  readonly #platform: NodeJS.Platform;

  constructor(resolve: AppProcessV2['resolveExecutable'], warn: Warn, platform: NodeJS.Platform = process.platform) {
    this.#resolve = resolve;
    this.#warn = warn;
    this.#platform = platform;
  }

  #launcher(): Promise<string | null> {
    if (this.#platform === 'win32') return Promise.resolve(null);
    this.#envLauncher ??= this.#resolve({ candidates: ['/usr/bin/env'] }).then(found => {
      if (!found) this.#warn('LSP: /usr/bin/env not found; language servers written in Node may fail to start.');
      return found?.path ?? null;
    }, error => {
      this.#warn(`LSP: /usr/bin/env lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
    return this.#envLauncher;
  }

  #start(slot: Slot): Promise<LanguageClient> {
    if (slot.starting) return slot.starting;
    if (slot.client && !slot.client.rpc.error) return Promise.resolve(slot.client);
    const { config } = slot.server;
    if (slot.lastError && (!(config.restartOnCrash ?? defaults.restartOnCrash) || slot.failures > (config.maxRestarts ?? defaults.maxRestarts))) return Promise.reject(slot.lastError);
    slot.starting = (async () => {
      const executable = await this.#resolve({ candidates: [config.command] });
      if (!executable) {
        const reason = missingExecutable(config.command);
        this.#warn(reason);
        throw new MissingExecutable(reason);
      }
      if (slot.disposed) throw new Error('Language server configuration changed.');
      let client: LanguageClient | undefined;
      try {
        client = new LanguageClient(launchFor(executable.path, config.args ?? [], await this.#launcher()), slot.root, config);
        slot.launching = client;
        await client.initialize();
        if (slot.disposed) throw new Error('Language server configuration changed.');
        const started = client;
        slot.client = started;
        started.rpc.listenClose(error => {
          if (slot.disposed || slot.client !== started) return;
          slot.lastError = error;
          slot.failures++;
        });
        return started;
      } catch (error) {
        client?.rpc.kill();
        slot.lastError = error instanceof Error ? error : new Error(String(error));
        slot.failures++;
        throw slot.lastError;
      }
    })().finally(() => { slot.starting = undefined; slot.launching = undefined; });
    return slot.starting;
  }

  async get(root: string, server: NamedServer, deadline: number, signal?: AbortSignal): Promise<LanguageClient> {
    if (this.#closed) throw new Error('Language server pool closed.');
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new DeadlineError();
    const key = JSON.stringify([root, server.name]);
    let slot = this.#slots.get(key);
    if (slot && JSON.stringify(slot.server.config) !== JSON.stringify(server.config)) {
      this.#dispose(slot);
      slot = undefined;
    }
    if (!slot) {
      slot = { server, root, failures: 0, disposed: false };
      this.#slots.set(key, slot);
    }
    return within(this.#start(slot), deadline, signal);
  }

  #dispose(slot: Slot) {
    slot.disposed = true;
    slot.launching?.rpc.kill();
    if (slot.client) void slot.client.stop();
  }

  retain(servers: NamedServer[]) {
    const current = new Map(servers.map(server => [server.name, JSON.stringify(server.config)]));
    for (const [key, slot] of this.#slots) if (current.get(slot.server.name) !== JSON.stringify(slot.server.config)) {
      this.#dispose(slot);
      this.#slots.delete(key);
    }
  }

  close() {
    this.#closed = true;
    for (const slot of this.#slots.values()) this.#dispose(slot);
    this.#slots.clear();
  }
}
