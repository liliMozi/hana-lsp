import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { errorText, record } from './config.ts';

export class DeadlineError extends Error {
  constructor() { super('Language server request timed out.'); }
}

export function within<T>(promise: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => finish(() => reject(signal?.reason ?? new DeadlineError()));
    const finish = (done: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      done();
    };
    const timer = setTimeout(() => finish(() => reject(new DeadlineError())), Math.max(0, deadline - Date.now()));
    promise.then(value => finish(() => resolve(value)), cause => finish(() => reject(cause)));
    if (signal?.aborted) abort();
    else if (Date.now() >= deadline) finish(() => reject(new DeadlineError()));
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

export class Rpc {
  #child: ChildProcessWithoutNullStreams;
  #buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  #length: number | undefined;
  #id = 0;
  #pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  #onMessage: (message: Record<string, unknown>) => void;
  #listeners = new Set<(error: Error) => void>();
  error?: Error;

  constructor(child: ChildProcessWithoutNullStreams, onMessage: (message: Record<string, unknown>) => void) {
    this.#child = child;
    this.#onMessage = onMessage;
    child.on('error', error => this.close(error));
    child.on('exit', (code, signal) => this.close(new Error(`Language server exited (${signal ?? code}).`)));
    child.stdin.on('error', error => this.close(error));
    child.stdout.on('error', error => this.close(error));
    child.stderr.resume(); // Drain without logging server output, which can contain source text.
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.error) return;
      try { this.#receive(chunk); }
      catch (error) {
        this.close(new Error(`Invalid language server message: ${errorText(error)}`));
        this.kill();
      }
    });
  }

  close(error: Error) {
    if (this.error) return;
    this.error = error;
    for (const listener of this.#listeners) listener(error);
    this.#listeners.clear();
    for (const request of this.#pending.values()) request.reject(error);
    this.#pending.clear();
  }

  listenClose(callback: (error: Error) => void) {
    if (this.error) callback(this.error);
    else this.#listeners.add(callback);
    return () => { this.#listeners.delete(callback); };
  }
  kill() {
    this.#child.stdin.destroy();
    if (this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill('SIGKILL');
  }

  send(message: Record<string, unknown>) {
    if (this.error) throw this.error;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
    this.#child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
  }

  notify(method: string, params?: unknown) { this.send({ method, params }); }

  async request(method: string, params: unknown, deadline: number, signal?: AbortSignal): Promise<unknown> {
    if (this.error) throw this.error;
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new DeadlineError();
    const id = ++this.#id;
    const response = new Promise((resolve, reject) => this.#pending.set(id, { resolve, reject }));
    try {
      this.send({ id, method, params });
      return await within(response, deadline, signal);
    } finally {
      if (this.#pending.delete(id) && !this.error) this.notify('$/cancelRequest', { id });
    }
  }

  #receive(chunk: Buffer) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (true) {
      if (this.#length === undefined) {
        const end = this.#buffer.indexOf('\r\n\r\n');
        if (end === -1 && this.#buffer.length < 8192) return;
        if (end < 0 || end >= 8192) throw new Error('Invalid framing header.');
        const match = /^Content-Length:[\t ]*(\d+)[\t ]*\r?$/im.exec(this.#buffer.subarray(0, end).toString('ascii'));
        const length = Number(match?.[1]);
        if (!Number.isSafeInteger(length) || length < 1 || length > 64 * 1024 * 1024) throw new Error('Invalid Content-Length.');
        this.#length = length;
        this.#buffer = this.#buffer.subarray(end + 4);
      }
      if (this.#buffer.length < this.#length) return;
      const message: unknown = JSON.parse(this.#buffer.subarray(0, this.#length).toString('utf8'));
      this.#buffer = this.#buffer.subarray(this.#length);
      this.#length = undefined;
      if (!record(message)) throw new Error('Expected a JSON-RPC object.');
      if (!message.method && typeof message.id === 'number') {
        const pending = this.#pending.get(message.id);
        if (!pending) continue;
        this.#pending.delete(message.id);
        if (record(message.error)) pending.reject(new Error(typeof message.error.message === 'string' ? message.error.message : 'Language server request failed.'));
        else pending.resolve(message.result);
      } else this.#onMessage(message);
    }
  }
}