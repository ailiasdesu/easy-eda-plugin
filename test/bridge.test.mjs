import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { asciiJson, serve, StdioClient } from '../scripts/rpc.mjs';
import { Bridge, tools } from '../scripts/tools.mjs';
import { detectNative, unpack } from '../scripts/native.mjs';
import { callMethods, inspectEditor, context, openDocument } from '../scripts/editor.mjs';

const entry = fileURLToPath(new URL('../scripts/easyeda-bridge-mcp.mjs', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const packet = id => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: '测试🔌' } });

test('native pipe preserves Chinese, astral characters and escaped code at 64 KiB boundaries', () => {
  const message = { code: '验证🔌读写'.repeat(12000), args: { text: '\\u8888\n"电路"' } };
  const bytes = Buffer.from(asciiJson(JSON.stringify(message)));
  assert.ok(bytes.every(b => b < 128));
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 65536) chunks.push(bytes.subarray(i, i + 65536).toString());
  assert.deepEqual(JSON.parse(chunks.join('')), message);
});

test('installed stdio entry initializes and lists tools without starting EDA', async t => {
  const c = new StdioClient(process.execPath, [entry], { env: { ...process.env, EASYEDA_CLI: 'invalid' } });
  t.after(() => c.close());
  await c.initialize();
  assert.equal(c.info.version, pkg.version);
  assert.deepEqual(c.tools.map(t => t.name), tools.map(t => t.name));
  assert.equal(new Set(c.tools.map(t => t.name)).size, c.tools.length);
  const res = await c.tool('easyeda_session', {});
  assert.equal(res.isError, true);
  assert.equal(res.structuredContent.error.code, 'CLI_NOT_FOUND');
  assert.deepEqual(await c.request('ping'), {});
  await assert.rejects(c.request('unknown'), { code: -32601 });
});

test('split multibyte UTF-8 and multiple messages survive EOF', async () => {
  const input = Buffer.from([JSON.stringify(packet(1)), JSON.stringify(packet(2)), '{bad}', JSON.stringify(packet(3))].join('\n'));
  const messages = [];
  await serve(Readable.from([...input].map(n => Buffer.from([n]))),
    new Writable({ write(chunk, enc, cb) { messages.push(JSON.parse(chunk)); cb(); } }),
    async (method, params) => { await new Promise(r => setTimeout(r, 4)); return params; });
  assert.equal(messages.length, 4);
  assert.equal(messages.filter(s => s.result?.name === '测试🔌').length, 3);
  assert.equal(messages.filter(s => s.error?.code === -32700).length, 1);
});

test('invalid requests, notifications and cancelled operations do not leak responses', async () => {
  const packets = [null, { jsonrpc: '2.0', method: 'notifications/initialized' }, packet(7),
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }];
  const output = [];
  await serve(Readable.from([Buffer.from(packets.map(v => JSON.stringify(v)).join('\n') + '\n')]),
    new Writable({ write(chunk, enc, cb) { output.push(JSON.parse(chunk)); cb(); } }),
    async (_, params, signal) => { signal.throwIfAborted(); return {}; });
  assert.equal(output.length, 1);
  assert.equal(output[0].error.code, -32600);
});

test('official envelopes: nested failures, raw false and invalid output', () => {
  const wrap = b => ({ content: [{ type: 'text', text: JSON.stringify(b) }] });
  assert.throws(() => unpack(wrap({ ok: false, error: 'Unknown path' })), /Unknown path/);
  assert.throws(() => unpack(wrap({ ok: false, error: { code: 'REQUEST_TIMEOUT', message: 'timed out' } })), /先回读/);
  assert.equal(unpack(wrap({ ok: true, data: false })).data, false);
  assert.throws(() => unpack({ content: [] }), { code: 'BAD_RESPONSE' });
  assert.throws(() => detectNative({ EASYEDA_CLI: 'no.exe' }), { code: 'CLI_NOT_FOUND' });
});

function fake() {
  return {
    kind: 'native', sent: [], ids: ['一', '二'],
    async list() { return this.ids.map(windowId => ({ windowId, connected: true })); },
    async execute(input) { if (!this.ids.includes(input.windowId)) throw Object.assign(Error('closed'), { code: 'WINDOW_UNAVAILABLE' }); this.sent.push(input); return { success: true, result: input.args, windowId: input.windowId }; },
    async command(path, input) { this.sent.push({ path, input }); return { ok: true, data: input }; },
  };
}
test('selections are connection-local, stale sessions never drift, explicit IDs override', async () => {
  const b = fake(), first = new Bridge(b), other = new Bridge(b);
  const execute = (bridge, windowId) => bridge.run('easyeda_execute', { code: 'return true', ...(windowId && { windowId }) });
  await assert.rejects(execute(first), { code: 'AMBIGUOUS_WINDOW' });
  await first.run('easyeda_session', { action: 'select', windowId: '一' });
  await assert.rejects(execute(other), { code: 'AMBIGUOUS_WINDOW' });
  assert.equal((await execute(first, '二')).windowId, '二');
  assert.equal((await execute(first)).windowId, '一');
  b.ids = ['二'];
  await assert.rejects(execute(first), { code: 'WINDOW_UNAVAILABLE' });
  assert.equal((await execute(other)).windowId, '二');
  assert.equal(b.sent.length, 3);
});
test('never replays writes on errors or timeouts', async () => {
  const backend = fake();
  backend.execute = async function (input) { this.sent.push(input); throw Error('timeout'); };
  const client = new Bridge(backend);
  await assert.rejects(client.run('easyeda_execute', { windowId: '一', code: 'write()', timeoutMs: 137 }), /timeout/);
  assert.equal(backend.sent.length, 1);
  assert.equal(backend.sent[0].timeoutMs, 137);
});
test('invalid input is rejected before dispatch', async () => {
  const b = fake(), bridge = new Bridge(b);
  for (const [tool, args] of [['execute', { code: '   ' }], ['execute', { code: 'write()', timeoutMs: -2 }],
    ['execute', { code: 'write()', windowId: '' }], ['call', { calls: [] }],
    ['call', { calls: [{ module: 'sys_Test', method: 'x();' }] }],
    ['api', { search: 'x', className: 'PCB_Document' }], ['api', { methodName: 'get' }],
    ['cli', { path: 'invoke', input: { timeout: 1.5 } }], ['session', { action: 'select' }], ['session', { extra: true }]]) {
    await assert.rejects(bridge.run('easyeda_' + tool, args), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(b.sent.length, 0);
});
test('command passthrough covers new paths and docs without a session', async () => {
  const b = fake(), bridge = new Bridge(b);
  b.ids = [];
  await bridge.run('easyeda_cli', { path: 'future.example', input: { alpha: '中文' } });
  assert.deepEqual(b.sent[0], { path: 'future.example', input: { alpha: '中文' } });
  const doc = await bridge.run('easyeda_api', { className: 'pcb_Drc', methodName: 'check' });
  assert.equal(doc.className, 'PCB_Drc');
  assert.equal(b.sent[1].path, 'doc.api');
});
test('detects prototype methods and avoids invoking getters', async () => {
  class Api { get bad() { throw Error('should not read'); } getAll() {} }
  const obj = { pcb_Document: new Api(), sys_Dialog: { show() {} } };
  assert.deepEqual((await inspectEditor(obj, {})).modules, { pcb_Document: 1, sys_Dialog: 1 });
  assert.deepEqual((await inspectEditor(obj, { search: 'all' })).modules, { pcb_Document: ['getAll'] });
});
test('batch preserves this, validates upfront and reports partial completion', async () => {
  const eda = { pcb_Test: { count: 0, add(n) { this.count += n; return this.count; }, fail() { return false; } } };
  const add = { module: 'pcb_Test', method: 'add', args: [2] };
  await assert.rejects(callMethods(eda, { calls: [add, { ...add, method: 'constructor' }] }), /unavailable/);
  assert.equal(eda.pcb_Test.count, 0);
  const res = await callMethods(eda, { calls: [add, { ...add, method: 'fail', expectTrue: true }, add] });
  assert.equal(res.failedAt, 1);
  assert.deepEqual(res.results, [2]);
  assert.equal(eda.pcb_Test.count, 2);
});
test('context on an empty or unresponsive editor stays bounded', async () => {
  const eda = { sys_Environment: { getEditorCurrentVersion: () => '4' }, dmt_Project: { getCurrentProjectInfo: () => null },
    dmt_EditorControl: { getSplitScreenTree: () => ({ tabs: [{ group: 'start_blank' }] }) },
    dmt_SelectControl: { getCurrentDocumentInfo: () => new Promise(() => {}) } };
  assert.deepEqual((await context(eda, { budget: 30 })).warnings, []);
  delete eda.dmt_EditorControl;
  assert.deepEqual((await context(eda, { budget: 30 })).warnings, ['document: no response']);
});
test('document activation precedes readiness, failed activation fails the call', async () => {
  const steps = [];
  const eda = { dmt_EditorControl: {
    openDocument(uuid) { steps.push(uuid); return 'tab'; },
    activateDocument(id) { steps.push(id); return true; },
    waitForDocumentReady(id) { steps.push(id + 'Ready'); return true; },
  } };
  assert.equal((await openDocument(eda, { uuid: 'page', budget: 50 })).ready, true);
  assert.deepEqual(steps, ['page', 'tab', 'tabReady']);
  eda.dmt_EditorControl.activateDocument = () => false;
  await assert.rejects(openDocument(eda, { uuid: 'page', budget: 50 }), /activateDocument/);
});
