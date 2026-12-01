import path from 'node:path';
import { fileURLToPath } from 'node:url';
import manifest from '../manifest.json' with { type: 'json' };
import type { ClientPool } from './client.ts';
import { defaults, errorText, findBinding, record } from './config.ts';
import type { Catalog } from './config.ts';
import { fromLsp, linesOf, toLsp } from './coordinates.ts';
import type { Position } from './coordinates.ts';
import type { HostContext, ToolContext } from './host-diagnostics.ts';
import { within } from './rpc.ts';
import { workspaceRoot } from './workspace.ts';

export const toolDeclaration = manifest.activation.tools[0];
const operations = toolDeclaration.parameters.properties.operation.enum;
const LIMIT = 50;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : value == null ? [] : [value];

function response(text: string, isError = false) {
  return { content: [{ type: 'text', text }], details: {}, ...(isError ? { isError: true } : {}) };
}

function positionOf(value: unknown): Position | undefined {
  if (!record(value)) return;
  const { line, character } = value;
  if (typeof line === 'number' && Number.isSafeInteger(line) && line >= 0
    && typeof character === 'number' && Number.isSafeInteger(character) && character >= 0) return { line, character };
}
const startOf = (range: unknown) => record(range) ? positionOf(range.start) : undefined;
type Target = { uri: string; at?: Position; label?: string };

function location(value: unknown, fallback?: string): Target | undefined {
  if (!record(value)) return;
  const loc = record(value.location) ? value.location : value;
  const uri = loc.targetUri ?? loc.uri ?? fallback;
  if (typeof uri !== 'string') return;
  return { uri, at: startOf(loc.targetSelectionRange ?? loc.targetRange ?? loc.selectionRange ?? loc.range), label: typeof value.name === 'string' ? value.name : undefined };
}

type NamedTarget = Target & { names: string[] };
function symbols(value: unknown, uri: string, parent: string[] = []): NamedTarget[] {
  return list(value).flatMap(item => {
    if (!record(item) || typeof item.name !== 'string') return [];
    const prefix = !parent.length && typeof item.containerName === 'string' ? [item.containerName] : parent;
    const names = [...prefix, item.name];
    const target = location(item, uri);
    return [...(target ? [{ ...target, names, label: names.join('/') }] : []), ...symbols(item.children, uri, names)];
  });
}

function hoverText(value: unknown): string {
  return list(value).map(item => {
    if (typeof item === 'string') return item;
    if (!record(item) || typeof item.value !== 'string') return '';
    return typeof item.language === 'string' ? `\`\`\`${item.language}\n${item.value}\n\`\`\`` : item.value;
  }).filter(Boolean).join('\n\n');
}

function inLine(text: string, line: number, name: string): Position[] {
  const source = linesOf(text)[line - 1];
  if (source === undefined || line < 1) throw new Error('Line is out of range.');
  return [...source.matchAll(/[$_\p{ID_Start}][$_\p{ID_Continue}\u200c\u200d]*/gu)].filter(match => match[0] === name)
    .map(match => ({ line: line - 1, character: match.index }));
}

export function lspTool(options: {
  pool: ClientPool;
  catalog: () => Promise<Catalog>;
  resources: Pick<HostContext['resources'], 'read'>;
  remind: (sessionPath: string | null, catalog: Catalog) => void;
}) {
  return async (input: Record<string, unknown> & { context: ToolContext }) => {
    const { operation, file, line, character, symbol, occurrence, query, context } = input;
    try {
      if (typeof operation !== 'string' || !operations.includes(operation)) throw new Error('Unknown LSP operation.');
      if (typeof file !== 'string' || !file.trim() || file.includes('\0')) throw new Error('file must be a non-empty path.');
      if (symbol !== undefined && (typeof symbol !== 'string' || !symbol.trim())) throw new Error('symbol must be a non-empty name.');
      if (query !== undefined && typeof query !== 'string') throw new Error('query must be a string.');
      for (const [name, value] of Object.entries({ line, character, occurrence })) {
        if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)) throw new Error(`${name} must be a positive integer.`);
      }
      if (occurrence !== undefined && (symbol === undefined || line === undefined)) throw new Error('occurrence requires symbol and line.');
      const workspace = context.workspace;
      if (!path.isAbsolute(file) && !workspace.cwd) throw new Error('No session working directory. Please provide an absolute path.');
      const absolute = path.isAbsolute(file) ? path.normalize(file) : path.resolve(workspace.cwd!, file);
      const catalog = await options.catalog();
      const binding = findBinding(catalog, absolute);
      options.remind(context.sessionPath, catalog);
      if (!binding) throw new Error('No language server is configured for this file.');
      const deadline = Date.now() + (binding.config.startupTimeout ?? defaults.startupTimeout) + (binding.config.requestTimeout ?? defaults.requestTimeout);
      const texts = new Map<string, Promise<string>>();
      const read = (name: string) => {
        let pending = texts.get(name);
        if (!pending) {
          // The isolated SDK binds the current execution callToken to this RPC automatically.
          pending = within(options.resources.read({ kind: 'local-file', path: name }, { reason: 'lsp-tool' }), deadline).then(result => {
            if (!record(result) || !Buffer.isBuffer(result.content)) throw new Error('Resource did not return file content.');
            return new TextDecoder('utf-8', { fatal: true }).decode(result.content);
          });
          texts.set(name, pending);
        }
        return pending;
      };
      const text = await read(absolute);
      const client = await options.pool.get(workspaceRoot(absolute, workspace, binding.config.workspaceFolder), binding, deadline);
      return await client.run(async () => {
        const doc = client.sync(absolute, binding.languageId, text);
        const textDocument = { uri: doc.uri };
        const req = (method: string, params: unknown) => client.request(method, params, deadline);
        const render = async (target: Target) => {
          let name: string;
          try { name = fileURLToPath(target.uri); }
          catch { return `${target.label ? `${target.label} · ` : ''}${target.uri} (not a local file)`; }
          const prefix = target.label ? `${target.label} · ` : '';
          if (!target.at) return `${prefix}${name} (no location range)`;
          try {
            const pos = fromLsp(await read(name), target.at);
            return `${prefix}${name}:${pos.line}:${pos.character}\n  ${pos.source}`;
          } catch { return `${prefix}${name}:${target.at.line + 1} (source or Unicode column unavailable)`; }
        };
        const renderList = async (targets: Target[], heading?: string) => {
          if (!targets.length) return response('No results.');
          const visible = await Promise.all(targets.slice(0, LIMIT).map(render));
          if (targets.length > LIMIT) visible.push(`Showing ${LIMIT} of ${targets.length} results.`);
          return response([...(heading ? [heading] : []), ...visible].join('\n'));
        };
        const documentSymbols = async () => symbols(await req('textDocument/documentSymbol', { textDocument }), doc.uri);
        if (operation === 'documentSymbol') return renderList(await documentSymbols());
        if (operation === 'workspaceSymbol') {
          return renderList(list(await req('workspace/symbol', { query: query ?? '' })).flatMap(item => location(item) ?? []));
        }
        let position: Position | undefined;
        if (typeof symbol === 'string') {
          if (typeof line === 'number') {
            const candidates = inLine(text, line, symbol.split('/').at(-1)!);
            if (typeof occurrence === 'number') position = candidates[occurrence - 1];
            else if (candidates.length === 1) position = candidates[0];
            else if (candidates.length > 1) return renderList(candidates.map(at => ({ uri: doc.uri, at })), 'Multiple matches. Specify occurrence:');
          } else {
            const names = symbol.split('/');
            const candidates = (await documentSymbols()).filter(item => item.names.slice(-names.length).join('/') === symbol && item.at);
            if (candidates.length > 1) return renderList(candidates, 'Multiple matches. Specify line and character:');
            position = candidates[0]?.at;
          }
          if (!position) throw new Error('Symbol or occurrence not found.');
        } else if (typeof line === 'number' && typeof character === 'number') position = toLsp(text, line, character);
        else throw new Error('Specify line and character, or symbol.');
        const at = { textDocument, position };
        if (operation === 'hover') {
          const hover = await req('textDocument/hover', at);
          return response(record(hover) ? hoverText(hover.contents) || 'No results.' : 'No results.');
        }
        if (operation === 'incomingCalls' || operation === 'outgoingCalls') {
          const items = list(await req('textDocument/prepareCallHierarchy', at)).filter(record);
          if (items.length > 1) return renderList(items.flatMap(item => location(item) ?? []), 'Multiple call hierarchy roots. Specify line and character:');
          if (!items.length) return response('No results.');
          const incoming = operation === 'incomingCalls';
          const result = list(await req(`callHierarchy/${operation}`, { item: items[0] }));
          return renderList(result.flatMap(item => {
            if (!record(item)) return [];
            return location(incoming ? item.from : item.to) ?? [];
          }));
        }
        const method = operation === 'goToDefinition' ? 'definition' : operation === 'goToImplementation' ? 'implementation' : 'references';
        const params = method === 'references' ? { ...at, context: { includeDeclaration: true } } : at;
        return renderList(list(await req(`textDocument/${method}`, params)).flatMap(item => location(item) ?? []));
      }, deadline);
    } catch (error) {
      return response(errorText(error), true);
    }
  };
}
