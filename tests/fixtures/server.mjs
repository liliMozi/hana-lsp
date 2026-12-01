import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers';

const mode = process.argv[2];
const documents = new Map();
let buffer = Buffer.alloc(0);
let auxiliary = false;
const point = (line, character) => ({ line, character });
const range = (line, character) => ({ start: point(line, character), end: point(line, character + 1) });
const diag = message => ({ range: range(0, 0), message, severity: 2, code: 'test1', source: 'fixture' });
const send = message => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
const loc = (uri, line = 0, character = 2) => ({ uri, range: range(line, character) });

function processMessage({ id, method, params }) {
  const answer = result => send({ id, result });
  const uri = params?.textDocument?.uri;
  if (method === 'initialize') {
    assert.ok(Number.isInteger(params.processId));
    assert.deepEqual(params.capabilities.general.positionEncodings, ['utf-16']);
    assert.equal(params.workspaceFolders[0].uri, params.rootUri);
    if (process.env.FIXTURE_CHECK_PATH) assert.equal(process.env.PATH, ['fixture-path', path.dirname(process.execPath)].join(path.delimiter));
    if (mode === 'startup-hang') return;
    return answer({ capabilities: { textDocumentSync: 2, ...(mode === 'pull' ? { diagnosticProvider: { identifier: 'fixture' } } : {}) } });
  }
  if (method === 'shutdown') return answer(null);
  if (method === 'exit') return process.exit(0);
  if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
    if (mode === 'crash' || (mode === 'crash-once' && !existsSync(process.argv[3]))) {
      if (mode === 'crash-once') writeFileSync(process.argv[3], 'crashed');
      return process.exit(19);
    }
    const { version } = params.textDocument;
    const old = documents.get(uri);
    const content = params.textDocument.text ?? params.contentChanges[0].text;
    if (old) {
      assert.ok(version > old.version);
      assert.deepEqual(params.contentChanges[0].range.start, point(0, 0));
    }
    documents.set(uri, { version, content });
    auxiliary ||= content.includes('cross');
    if (mode === 'pull' || mode === 'silent') return;
    const publish = (target, diagnostics, version) => send({ method: 'textDocument/publishDiagnostics', params: { uri: target, version, diagnostics } });
    if (old) publish(uri, [diag('stale')], old.version);
    if (mode === 'push') publish(uri, [diag('unstable')], version);
    setTimeout(() => {
      publish(uri, content.includes('bad') ? [diag(content)] : [], version);
      if (content.includes('cross')) for (const [key, doc] of documents) if (key !== uri) publish(key, [diag('related')], doc.version);
    }, 30);
    return;
  }
  if (method === 'textDocument/diagnostic') {
    assert.equal(params.identifier, 'fixture');
    const content = documents.get(uri).content;
    const relatedDocuments = Object.fromEntries([...documents.keys()].filter(key => key !== uri && auxiliary)
      .map(key => [key, { kind: 'full', items: [diag('related')] }]));
    return answer({ kind: 'full', items: content.includes('bad') ? [diag(content)] : [], relatedDocuments });
  }
  if (method === 'textDocument/definition') return answer({ targetUri: uri, targetSelectionRange: range(params.position.line, params.position.character) });
  if (method === 'textDocument/implementation') return answer(loc(uri));
  if (method === 'textDocument/references') return answer(Array.from({ length: 52 }, () => loc(uri)));
  if (method === 'textDocument/hover') return answer({ contents: { kind: 'markdown', value: `offset=${params.position.character}` } });
  if (method === 'textDocument/documentSymbol') return answer([
    { name: 'Foo', range: range(1, 0), selectionRange: range(1, 0), children: [{ name: 'bar', selectionRange: range(1, 4) }] },
    { name: 'Baz', range: range(2, 0), selectionRange: range(2, 0), children: [{ name: 'bar', selectionRange: range(2, 4) }] },
  ]);
  if (method === 'workspace/symbol') {
    const first = documents.keys().next().value;
    return answer(Array.from({ length: 55 }, () => ({ name: params.query, location: loc(first) })));
  }
  if (method === 'textDocument/prepareCallHierarchy') return answer([{ name: 'root', ...loc(uri), selectionRange: range(0, 2) }]);
  if (method === 'callHierarchy/incomingCalls') return answer([{ from: { name: 'caller', ...loc(params.item.uri, 1, 4) } }]);
  if (method === 'callHierarchy/outgoingCalls') return answer([{ to: { name: 'callee', ...loc(params.item.uri, 2, 4) } }]);
  if (id !== undefined) send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
}

process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const header = buffer.indexOf('\r\n\r\n');
    if (header < 0) return;
    const size = Number(buffer.subarray(0, header).toString().split(':')[1]);
    if (buffer.length < header + 4 + size) return;
    const message = JSON.parse(buffer.subarray(header + 4, header + 4 + size).toString());
    buffer = buffer.subarray(header + 4 + size);
    processMessage(message);
  }
});
