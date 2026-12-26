import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, dirname, delimiter, isAbsolute } from 'node:path';
import { StdioClient, failure, uncertain, asciiJson } from './rpc.mjs';

// The desktop client JSON-decodes MCP and serializes it again on its editor
// pipe. Protect the inner hop as well. Only the editor executes user code.
export function prepareInvocation(input) {
  const args = input.args === undefined ? undefined : { json: asciiJson(JSON.stringify(input.args)) };
  const context = args ? '{ ...__CLI__, args: JSON.parse(__CLI__.args.json) }' : '__CLI__';
  const source = Buffer.byteLength(input.code) > 32000 ? asciiJson(input.code) : input.code;
  const code = 'const value = await (async (__CLI__) => {\n' + source + '\n})(' + context + ');\n' +
    'return (' + asciiJson.toString() + ')(JSON.stringify([value]));';
  return { ...input, code, args };
}

export function detectNative(env = process.env) {
  if (env.EASYEDA_CLI) {
    if (!isAbsolute(env.EASYEDA_CLI) || !existsSync(env.EASYEDA_CLI))
      throw failure('CLI_NOT_FOUND', 'EASYEDA_CLI 必须指向客户端可执行文件的绝对路径');
    return env.EASYEDA_CLI;
  }
  const roots = [env.ProgramFiles, env.ProgramW6432, env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')].filter(Boolean);
  const paths = (env.PATH || '').split(delimiter).filter(isAbsolute);
  for (const name of ['lceda-pro', 'easyeda-pro']) {
    const exe = process.platform === 'win32' ? name + '.exe' : name;
    for (const dir of [...roots.map(root => join(root, name)), ...paths]) {
      const file = join(dir, exe);
      if (!existsSync(file)) continue;
      // Older Windows clients launch a GUI even for --mcp. Inspect package metadata first.
      try {
        const meta = JSON.parse(readFileSync(join(dirname(file), 'resources', 'app', 'package.json'), 'utf8'));
        const [major, minor, patch] = meta.version.split('.').map(Number);
        if (major > 4 || (major === 4 && (minor > 1 || (minor === 1 && patch >= 70)))) return file;
      } catch {
        if (process.platform !== 'win32') return file;
      }
    }
  }
}

export function unpack(result) {
  const text = result?.content?.find(c => c.type === 'text')?.text;
  let body = result?.structuredContent;
  if (!body) {
    try { body = JSON.parse(text); }
    catch { throw failure('BAD_RESPONSE', text?.slice(0, 400) || 'Missing native MCP response'); }
  }
  if (result.isError || body?.ok === false) {
    const error = body?.error ?? body;
    const code = String(error?.code || 'CLIENT_ERROR');
    let message = error?.message || (typeof error === 'string' ? error : JSON.stringify(error));
    if (code.includes('TIMEOUT')) message += ' ' + uncertain;
    throw failure(code, message, error);
  }
  return body;
}

export class Native {
  docs = new Map();
  constructor(executable) {
    this.executable = executable;
  }
  async connect() {
    if (!this.client || this.client.dead) {
      this.docs.clear();
      const client = this.client = new StdioClient(this.executable, ['--mcp', 'stdio'], { ascii: true });
      this.ready = client.initialize().then(peer => {
        for (const suffix of ['call', 'help', 'discover']) {
          const matched = peer.tools.find(t => t.name.endsWith('.' + suffix));
          if (!matched) throw failure('UNSUPPORTED_MCP', '客户端缺少 MCP .' + suffix + ' 工具');
          peer[suffix + 'Name'] = matched.name;
        }
        return peer;
      }).catch(e => { client.stop(e); throw e; });
    }
    return this.ready;
  }
  close() { this.client?.close(); }

  async native(suffix, args, signal, timeoutMs = 60000) {
    signal?.throwIfAborted();
    const peer = await this.connect();
    return unpack(await peer.tool(peer[suffix + 'Name'], args, timeoutMs + 3000, signal));
  }
  async command(path, input, signal, timeoutMs) {
    // Only static, version-bound reference data is cached. Never cache live state.
    const cacheable = path === 'doc.api' || path === 'doc.format';
    const key = cacheable && JSON.stringify([path, input]);
    if (key && !this.client?.dead && this.docs.has(key)) return this.docs.get(key);
    if (path === 'invoke' && input.code === undefined && typeof input.codeFile === 'string' &&
        input.codeFile !== '-' && !input.extUuid && !input.fn) {
      const { codeFile, ...rest } = input;
      input = { ...rest, code: await readFile(codeFile, { encoding: 'utf8', signal }) };
    }
    const wrapped = path === 'invoke' && typeof input.code === 'string' && !input.codeFile &&
      !input.extUuid && !input.fn && (input.args === undefined ||
        (input.args !== null && typeof input.args === 'object' && !Array.isArray(input.args)));
    if (wrapped) input = prepareInvocation(input);
    let envelope;
    try {
      envelope = await this.native('call', { path, input }, signal, timeoutMs);
    } catch (e) {
      // 4.1.140 can expose the extension registry in the editor but not the CLI command space.
      if (path !== 'doc.external' || !input.session || e.code !== 'COMMAND_SPACE_NOT_READY') throw e;
      const { result } = await this.execute({
        windowId: input.session, timeoutMs: timeoutMs ?? 10000,
        args: { group: input.className, method: input.methodName },
        code: "return await eda.sys_Help.help('external', __CLI__.args.group, __CLI__.args.method);",
      }, signal);
      if (result == null) throw e;
      return { ok: true, path, data: result, source: 'sys_Help.help' };
    }
    if (envelope.ok !== true) throw failure('BAD_RESPONSE', '原生命令缺少 ok 标识');
    if (wrapped) {
      try {
        const values = JSON.parse(envelope.data);
        if (!Array.isArray(values) || values.length !== 1) throw new Error();
        envelope.data = values[0];
      } catch { throw failure('BAD_RESULT', '编辑器返回值损坏。' + uncertain); }
    }
    if (key && JSON.stringify(envelope).length < 131072) {
      if (this.docs.size >= 64) this.docs.delete(this.docs.keys().next().value);
      this.docs.set(key, envelope);
    }
    return envelope;
  }
  async list(signal) {
    const { data } = await this.command('session.list', {}, signal);
    if (!Array.isArray(data)) throw failure('BAD_RESPONSE', 'Invalid session.list response');
    // session.list retains tombstones after session.close --destroy.
    return data.filter(s => s.status !== 'closed').map(s => ({
      ...s, windowId: String(s.sessionId),
      connected: ['alive', 'ready'].includes(s.status),
    }));
  }
  async health(signal) {
    const { data } = await this.command('doctor', {}, signal);
    return { ...data, clientVersion: this.client.info?.version,
      status: data.connected ? (data.versionMatch === false ? 'version_mismatch' : 'ok') : 'offline' };
  }
  async execute({ code, args, timeoutMs, windowId }, signal) {
    const res = await this.command('invoke', { session: windowId, code, args, timeout: timeoutMs }, signal, timeoutMs);
    return { success: true, result: res.data, windowId, ...(res.logs?.length ? { logs: res.logs } : {}) };
  }
}
