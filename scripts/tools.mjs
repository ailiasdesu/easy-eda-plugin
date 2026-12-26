import { dirname, isAbsolute, join, normalize } from 'node:path';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { callMethods, context, editorScript, inspectEditor, openDocument } from './editor.mjs';
import { failure } from './rpc.mjs';
import { repairFile } from './repair.mjs';

const str = description => ({ type: 'string', minLength: 1, description });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const anyObject = { type: 'object', additionalProperties: true };
const windowId = str('多窗口时指定，或先 select');
const timeoutMs = { type: 'integer', minimum: 1, maximum: 86400000 };
const target = { windowId, timeoutMs };
const tool = (name, description, properties, required = [], readOnly = false) => ({
  name: 'easyeda_' + name, description, inputSchema: obj(properties, required),
  ...(readOnly ? { annotations: { readOnlyHint: true } } : {}),
});

export const tools = [
  tool('session', 'status 列窗口与版本，select 选窗口，open 按路径打开或复用工程，document 激活图页/PCB/面板，context 读工程与当前文档。', {
    action: { type: 'string', enum: ['status', 'select', 'open', 'document', 'context'] },
    ...target, path: str('工程文件绝对路径'), uuid: str('文档或图页 UUID'),
    headless: { type: 'boolean' }, mode: { type: 'string', enum: ['offline', 'half_offline', 'online'] },
  }),
  tool('api', '查本机签名、枚举、格式或扩展。runtime 读实际方法。search 搜索或按类和方法查询。details 展开完整索引。', {
    namespace: { type: 'string', enum: ['api', 'format', 'external', 'runtime'] }, windowId,
    search: str('关键词'), className: str('如 PCB_Drc'), methodName: str('如 check'), details: { type: 'boolean' },
  }, [], true),
  tool('call', '按序执行 API，失败停止，不回滚。单个文件接口可指定 outputPath 导出并验大小。', {
    ...target, outputPath: str('新文件的绝对路径'),
    calls: { type: 'array', minItems: 1, items: obj({
      module: { type: 'string', pattern: '^[A-Za-z]+_[A-Za-z0-9_]+$' },
      method: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]*$' },
      args: { type: 'array', items: {} }, expectTrue: { type: 'boolean' },
    }, ['module', 'method']) },
  }, ['calls']),
  tool('execute', '执行异步 JS 函数体。用 eda、external、__CLI__.args 和 return。检查实际返回值。', {
    ...target, code: str('如 return await eda.sys_Environment.getEditorCurrentVersion()'), args: anyObject,
  }, ['code']),
  tool('cli', '查原生命令。query 搜索，path 查用法，传 path 和 input 才执行（无参用 {}）。会话命令需 input.session。', {
    path: str('如 mode.query、extension.install'), query: str('关键词'), input: anyObject, timeoutMs,
  }),
  tool('validate', '严格校验源文件或工程目录。默认只读。仅在明确要求且工程已关闭时用 repairMissing 补齐已知缺字段并复验。', {
    path: str('绝对路径'), maxProblems: { type: 'integer', minimum: 1 },
    repairMissing: { type: 'boolean', default: false },
  }, ['path']),
];

const invalid = msg => { throw failure('INVALID_ARGUMENT', msg); };
export function validate(value, schema, path = 'arguments') {
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(path + ' must be an object');
    for (const k of schema.required || []) if (!Object.hasOwn(value, k)) invalid(path + '.' + k + ' is required');
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(schema.properties || {}, k)) validate(v, schema.properties[k], path + '.' + k);
      else if (schema.additionalProperties === false) invalid('Unknown argument ' + path + '.' + k);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < schema.minItems) invalid(path + ' must be an array of at least ' + (schema.minItems || 0));
    value.forEach((v, i) => validate(v, schema.items, path + '[' + i + ']'));
  } else if (schema.type === 'integer') {
    if (!Number.isSafeInteger(value) || value < schema.minimum || value > schema.maximum) invalid('Invalid integer ' + path);
  } else if (schema.type && typeof value !== schema.type) invalid('Invalid type ' + path);
  if (schema.enum && !schema.enum.includes(value)) invalid('Invalid choice ' + path);
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) invalid('Invalid name ' + path);
  if (schema.minLength && !value.trim()) invalid('Blank ' + path);
}

const property = name => name?.replace(/^[A-Za-z]+_/, prefix => prefix.toLowerCase());
const docClass = name => name?.replace(/^(dmt|pcb|sch|sys|lib|pnl)_/, prefix => prefix.toUpperCase());
const keyForPath = path => process.platform === 'win32' ? normalize(path).toLowerCase() : normalize(path);

async function validateFiles(backend, { path, maxProblems = 20, repairMissing = false }, signal) {
  if (!isAbsolute(path)) invalid('Expected an absolute path');
  const stat = await lstat(path);
  const files = [];
  async function collect(dir) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const child = join(dir, item.name);
      if (item.isDirectory()) await collect(child);
      if (item.isFile() && /\.(esch2|epcb2|epan2|ecfg)$/i.test(item.name)) files.push(child);
    }
  }
  if (stat.isDirectory()) await collect(path);
  else if (!stat.isFile()) invalid('Expected a source file or directory');
  else if (/\.eprj3$/i.test(path)) await collect(dirname(path));
  else files.push(path);
  if (!files.length) invalid('未找到可校验的工程源文件');
  const reports = [], repairs = [];
  const check = async file => (await backend.command('format.validate', { file, maxProblems }, signal)).data;
  for (const file of files.sort()) {
    signal?.throwIfAborted();
    try {
      let data = await check(file);
      if (repairMissing && data.ok === false) {
        const edits = await repairFile(file, data, check, backend, signal);
        if (edits) {
          repairs.push(...edits.map(edit => ({ file, ...edit })));
          data = await check(file);
        }
      }
      reports.push({ file, ok: data.ok === true, summary: data.summary, problems: data.problems });
    } catch (e) {
      signal?.throwIfAborted();
      reports.push({ file, ok: false, error: e.message });
    }
  }
  const failed = reports.filter(r => !r.ok).length;
  return { ok: !failed, total: files.length, failed, reports, ...(repairMissing ? { repairs } : {}) };
}

export class Bridge {
  opening = new Set();
  constructor(backend) {
    this.backend = backend;
  }
  async openProject({ path, mode, headless = true, timeoutMs = 60000 }, signal) {
    if (!isAbsolute(path) || !/\.eprj[23]?$/i.test(path)) invalid('请输入工程文件的绝对路径');
    const file = await realpath(path);
    if (!(await lstat(file)).isFile()) invalid('Expected a project file');
    const key = keyForPath(file);
    if (this.opening.has(key)) throw failure('OPEN_PENDING', '该工程正在打开，请检查会话列表。');
    this.opening.add(key);
    let windowId;
    try {
      const deadline = Date.now() + timeoutMs;
      const health = await this.backend.health(signal);
      const sessions = health.connected ? await this.backend.list(signal) : [];
      const matches = sessions.filter(s => s.path && keyForPath(s.path) === key);
      if (matches.length > 1) throw failure('AMBIGUOUS_WINDOW', '同一工程已有多个窗口，请手动选择。');
      if (matches.length && mode && matches[0].mode?.toLowerCase() !== mode)
        throw failure('MODE_MISMATCH', '该工程已在其他模式打开，请核对会话。');
      const normalized = file.replaceAll('\\', '/');
      windowId = matches[0]?.windowId;
      if (!windowId) {
        if (Date.now() >= deadline) throw failure('REQUEST_TIMEOUT', '打开前已超时。');
        const { data } = await this.backend.command('open', { path: normalized, headless, mode }, signal, deadline - Date.now());
        if (!data?.sessionId) throw failure('OPEN_FAILED', '未取得窗口 ID，请先查询会话。');
        windowId = String(data.sessionId);
      }
      // Only poll a read. Opening twice may create two editors for the same disk project.
      const code = 'const p=eda.dmt_Project; if(!p.waitForReady) return null; return await p.waitForReady(__CLI__.args.path, 2000);';
      while (Date.now() < deadline) {
        const { result } = await this.backend.execute({ windowId, code, args: { path: normalized }, timeoutMs: deadline - Date.now() }, signal);
        if (result === true || result === null) return { windowId, path: file, reused: !!matches.length, ready: result };
        await delay(300, undefined, { signal });
      }
      throw failure('PROJECT_NOT_READY', '工程仍未就绪。请检查此窗口，不要重复打开。');
    } catch (e) {
      if (windowId) e.details = { windowId, cause: e.details };
      throw e;
    } finally { this.opening.delete(key); }
  }
  async windows(signal, selected = this.selected) {
    const windows = await this.backend.list(signal);
    const ready = windows.filter(w => w.connected);
    const activeWindowId = selected ? ready.find(w => w.windowId === selected)?.windowId : ready.length === 1 ? ready[0].windowId : null;
    return { count: windows.length, activeWindowId: activeWindowId ?? null,
      windows: windows.map(w => ({ ...w, active: w.windowId === activeWindowId })) };
  }
  async target(id, signal) {
    const selected = id || this.selected;
    const { windows, activeWindowId } = await this.windows(signal, selected);
    if (activeWindowId) return activeWindowId;
    if (selected) throw failure('WINDOW_UNAVAILABLE', '窗口已失效或未就绪，请重新选定。', { windowId: selected });
    if (!windows.some(w => w.connected)) throw failure('NO_WINDOW', '没有就绪窗口。请通过 easyeda_session open 打开工程。');
    throw failure('AMBIGUOUS_WINDOW', '存在多个窗口。请指定 windowId 或调用 easyeda_session select。');
  }
  async run(name, a, signal) {
    const spec = tools.find(t => t.name === name);
    if (!spec) throw failure('UNKNOWN_TOOL', '未知工具 ' + name);
    validate(a, spec.inputSchema);
    signal?.throwIfAborted();
    const backend = this.backend;
    const timeoutMs = a.timeoutMs ?? 60000;
    if (name === 'easyeda_validate') return validateFiles(backend, a, signal);
    if (name === 'easyeda_cli') {
      if (a.query) {
        if (a.path || a.input) invalid('query 不能和 path 或 input 同用');
        return backend.native('discover', { query: a.query }, signal, timeoutMs);
      }
      if (!a.input) return backend.native('help', { path: a.path }, signal, timeoutMs);
      if (!a.path) invalid('执行命令需要 path');
      const input = { ...a.input };
      if (a.path === 'invoke') {
        input.timeout ??= timeoutMs;
        validate(input.timeout, target.timeoutMs, 'input.timeout');
      }
      return backend.command(a.path, input, signal, a.timeoutMs ?? (a.path === 'invoke' ? input.timeout : timeoutMs));
    }
    if (name === 'easyeda_session') {
      const action = a.action || 'status';
      if (action === 'open') {
        if (!a.path || a.windowId || a.uuid) invalid('open 需要 path，不能指定窗口或文档');
        return this.openProject(a, signal);
      }
      if (a.path || a.mode || a.headless !== undefined) invalid('仅 open 使用 path、mode、headless');
      if (!!a.uuid !== (action === 'document')) invalid('document 操作需要 uuid，其他操作请省略');
      if (action === 'status') {
        const health = await backend.health(signal);
        const state = health.connected ? await this.windows(signal) : { windows: [], activeWindowId: null, count: 0 };
        return { ...health, ...state, edaConnected: state.windows.some(w => w.connected) };
      }
      if (action === 'select') {
        if (!a.windowId) invalid('select 需要 windowId');
        this.selected = await this.target(a.windowId, signal);
        return { activeWindowId: this.selected };
      }
    }
    // Explicit and pinned session IDs go directly to invoke. The native client rejects
    // invalid IDs, so a failed request can never silently fall through to another editor.
    const resolveId = () => a.windowId || this.selected || this.target(undefined, signal);
    const namespace = a.namespace || 'api';
    if (name === 'easyeda_api') {
      if (a.search && (a.className || a.methodName || namespace === 'external')) invalid('search 与指定类型、方法和 external 互斥');
      if (a.methodName && (!a.className || !['api', 'external'].includes(namespace))) invalid('methodName 需要 API 类名');
      if (namespace !== 'runtime') {
        if (a.windowId && namespace !== 'external') invalid('静态文档无需 windowId');
        const className = namespace === 'api' ? docClass(a.className) : a.className;
        const session = namespace === 'external' ? await resolveId() : undefined;
        const { data } = await backend.command('doc.' + namespace, { session, search: a.search, className, methodName: a.methodName }, signal);
        if (!a.details && !className && !a.search && Array.isArray(data?.types)) {
          const names = data.callConventions?.classToProperty;
          return { count: data.types.length, ...(names ? { modules: Object.values(names) } : { types: data.types.map(t => t.name) }) };
        }
        return data;
      }
    }
    const windowId = await resolveId();
    let code;
    switch (name) {
      case 'easyeda_execute': code = a.code; break;
      case 'easyeda_session':
        code = a.action === 'document' ? editorScript(openDocument, { uuid: a.uuid, budget: Math.max(1, timeoutMs - 2000) })
          : editorScript(context, { budget: Math.min(1300, Math.max(1, (timeoutMs - 700) / 3)) });
        break;
      case 'easyeda_api':
        code = editorScript(inspectEditor, { search: a.search, details: a.details, module: property(a.className) });
        break;
      case 'easyeda_call':
        if (a.outputPath) {
          if (a.calls.length !== 1 || !isAbsolute(a.outputPath)) invalid('导出仅接受一个调用和绝对路径');
          try { await lstat(a.outputPath); invalid('Output already exists'); }
          catch (e) { if (e.code !== 'ENOENT') throw e; }
        }
        code = editorScript(callMethods, {
          calls: a.calls.map(c => ({ ...c, module: property(c.module) })), outputPath: a.outputPath?.replaceAll('\\', '/'),
        });
        break;
      default: invalid('Unknown tool');
    }

    const executed = await backend.execute({ windowId, timeoutMs, code, args: name === 'easyeda_execute' ? a.args : undefined }, signal);
    if (name === 'easyeda_execute') return executed;
    const data = executed.result;
    if (!data || typeof data !== 'object') throw failure('INVALID_RESULT', '编辑器未返回预期结果，请回读状态。');
    if (data.failedAt !== undefined) throw failure('API_ERROR', data.module + '.' + data.method + ': ' + data.message, data);
    if (a.outputPath) {
      const info = await lstat(a.outputPath);
      if (!info.isFile() || info.size !== data.bytes || !info.size) throw failure('EXPORT_MISMATCH', '文件大小与编辑器返回值不一致。');
    }
    return { ...data, windowId };
  }
}
