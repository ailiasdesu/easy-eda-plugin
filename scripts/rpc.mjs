import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const uncertain = '操作可能仍在执行，请先回读状态，勿直接重试。';

export function failure(code, message, details) {
  return Object.assign(new Error(message), { code, details });
}

// 4.1.140 decodes individual input chunks. A UTF-8 code point spanning a pipe
// boundary becomes U+FFFD. Escape UTF-16 code units on that hop, including pairs.
export function asciiJson(json) {
  return json.replace(/[^\x00-\x7f]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

// A single long-lived native MCP connection. Never replay a request after writing it.
export class StdioClient {
  constructor(command, args, { env, cwd, ascii = false } = {}) {
    this.ascii = ascii;
    this.next = 0;
    this.pending = new Map();
    const cp = this.child = spawn(command, args, { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stop = e => {
      if (this.dead) return;
      this.dead = true;
      for (const req of this.pending.values()) req.finish(failure('BACKEND_CLOSED', e.message + ' ' + uncertain));
      if (cp.exitCode === null && !cp.killed) cp.kill();
    };
    this.stop = stop;
    cp.once('error', stop);
    cp.stdin.on('error', stop);
    cp.stdout.on('error', stop);
    cp.stderr.on('data', b => { this.diagnostic = (this.diagnostic || '').slice(-512) + b.toString().slice(-512); });
    const lines = createInterface({ input: cp.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); }
      catch { return stop(new Error('Invalid JSON from MCP backend')); }
      if (msg?.method === 'ping' && msg.id != null) {
        this.send({ id: msg.id, result: {} });
        return;
      }
      if (!msg || msg.method) return;
      const err = msg.error;
      this.pending.get(msg.id)?.finish(err ? failure(err.code, err.message, err.data) : null, msg.result);
    });
    cp.once('close', code => stop(new Error('MCP backend exited (' + code + ') ' + (this.diagnostic || '').slice(-300))));
  }

  send(message) {
    const line = JSON.stringify({ jsonrpc: '2.0', ...message });
    this.child.stdin.write((this.ascii ? asciiJson(line) : line) + '\n');
  }

  async initialize() {
    const hello = await this.request('initialize', {
      protocolVersion: PROTOCOLS[0], capabilities: {}, clientInfo: { name: 'easyeda-bridge', version: '2' },
    }, 15000);
    if (!hello?.capabilities?.tools) throw failure('INVALID_BACKEND', 'MCP backend has no tools capability');
    this.info = hello.serverInfo;
    this.send({ method: 'notifications/initialized' });
    this.tools = [];
    let cursor;
    do {
      const result = await this.request('tools/list', cursor ? { cursor } : {}, 15000);
      this.tools.push(...result.tools);
      cursor = result.nextCursor;
    } while (cursor);
    return this;
  }

  request(method, params, timeoutMs = 60000, signal) {
    return new Promise((resolve, reject) => {
      if (this.dead || this.closing) return reject(failure('BACKEND_CLOSED', 'MCP backend disconnected'));
      signal?.throwIfAborted();
      const id = ++this.next;
      const finish = (error, result) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      };
      const cancel = code => {
        finish(failure(code, code + ' ' + uncertain));
        if (!this.dead) this.send({ method: 'notifications/cancelled', params: { requestId: id, reason: code } });
      };
      const abort = () => cancel('CANCELLED');
      const timer = setTimeout(() => cancel('REQUEST_TIMEOUT'), timeoutMs);
      this.pending.set(id, { finish });
      signal?.addEventListener('abort', abort, { once: true });
      try { this.send({ id, method, params }); } catch (e) { finish(e); }
    });
  }

  tool(name, args, timeoutMs, signal) {
    return this.request('tools/call', { name, arguments: args }, timeoutMs, signal);
  }

  close() {
    if (this.dead || this.closing) return;
    this.closing = true;
    this.child.stdin.end();
    const timer = setTimeout(() => this.stop(new Error('Closing MCP backend')), 2000);
    timer.unref();
    this.child.once('close', () => clearTimeout(timer));
  }
}

// MCP stdio is newline-delimited UTF-8. Readline handles multibyte chunk boundaries.
export async function serve(input, output, handler) {
  const pending = new Map();
  function reply(id, value) {
    output.write(JSON.stringify({ jsonrpc: '2.0', id, ...value }) + '\n');
  }
  async function dispatch(body) {
    let msg;
    const error = (id, code, message) => reply(id, { error: { code, message } });
    try { msg = JSON.parse(body); } catch { return error(null, -32700, 'Parse error'); }
    if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
        (msg.id != null && !['number', 'string'].includes(typeof msg.id))) return error(null, -32600, 'Invalid request');
    if (msg.method === 'notifications/cancelled') {
      pending.get(msg.params?.requestId)?.controller.abort();
      return;
    }
    const { id, method, params } = msg;
    if (id == null) return;
    if (pending.has(id)) return error(id, -32600, 'Duplicate request id');
    const controller = new AbortController();
    const work = Promise.resolve().then(() => handler(method, params ?? {}, controller.signal));
    pending.set(id, { work, controller });
    try {
      const result = await work;
      if (!controller.signal.aborted) reply(id, { result });
    } catch (e) {
      if (!controller.signal.aborted) error(id, Number.isInteger(e.code) ? e.code : -32603, e.message);
    } finally { pending.delete(id); }
  }
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (line.trim()) void dispatch(line);
  }
  await Promise.allSettled([...pending.values()].map(p => p.work));
}
