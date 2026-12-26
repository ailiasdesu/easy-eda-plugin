import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '../scripts/tools.mjs';
import { Native } from '../scripts/native.mjs';
import { callMethods, context } from '../scripts/editor.mjs';

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'EDA 测试-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, '工程.eprj3');
  await writeFile(path, '{}');
  return { path, root };
}

test('native external help falls back only for the missing command space', async () => {
  const n = new Native('unused');
  const seen = [];
  n.native = async (suffix, { path, input }) => {
    seen.push(path);
    if (path === 'invoke') {
      assert.equal(input.session, 'window-2');
      assert.equal(JSON.parse(input.args.json).group, 'pcb_Document');
      return { ok: true, data: JSON.stringify([{ methods: ['example'] }]) };
    }
    throw Object.assign(Error('No command space'), { code: 'COMMAND_SPACE_NOT_READY' });
  };
  const result = await n.command('doc.external', { session: 'window-2', className: 'pcb_Document' });
  assert.equal(result.source, 'sys_Help.help');
  assert.deepEqual(result.data.methods, ['example']);
  await assert.rejects(n.command('extension.install', { session: 'window-2' }));
  assert.deepEqual(seen, ['doc.external', 'invoke', 'extension.install']);
});

test('closed CLI tombstones are not counted as open editor windows', async () => {
  const n = new Native('unused');
  n.command = async () => ({ data: [{ sessionId: 1, status: 'closed' }, { sessionId: 2, status: 'alive' }] });
  assert.deepEqual((await n.list()).map(w => w.windowId), ['2']);
});

test('open waits on the same session and reuses it without another open', async t => {
  const { path } = await workspace(t);
  let opens = 0, polls = 0;
  const bridge = new Bridge({
    kind: 'native', async health() { return { connected: true }; },
    async list() { return opens ? [{ windowId: 'id', path, mode: 'OFFLINE' }] : []; },
    async command(name, input) {
      assert.equal(name, 'open');
      assert.equal(input.headless, true);
      assert.ok(!input.path.includes('\\'));
      opens++;
      return { data: { sessionId: 'id' } };
    },
    async execute(input) {
      assert.equal(input.windowId, 'id');
      assert.ok(input.code.includes('waitForReady'));
      return { result: ++polls > 1 };
    },
  });
  const a = await bridge.run('easyeda_session', { action: 'open', path, mode: 'offline' });
  const b = await bridge.run('easyeda_session', { action: 'open', path });
  assert.equal(a.reused, false);
  assert.equal(b.reused, true);
  assert.equal(opens, 1);
  await assert.rejects(bridge.run('easyeda_session', { action: 'open', path, mode: 'online' }), { code: 'MODE_MISMATCH' });
});

test('folder validation skips index JSON, keeps all strict errors and verifies other streams', async t => {
  const { path, root } = await workspace(t);
  for (const file of ['pcb.epcb2', 'page.esch2', 'panel.epan2', 'settings.ecfg', 'notes.txt']) await writeFile(join(root, file), '');
  const b = new Bridge({
    kind: 'native', async command(name, args) {
      assert.equal(name, 'format.validate');
      assert.equal(args.lenient, undefined);
      assert.equal(args.noSchema, undefined);
      const ok = !args.file.endsWith('.epcb2');
      return { data: { ok, problems: ok ? [] : [{ field: 'display', fileLine: 4 }] } };
    },
  });
  const check = await b.run('easyeda_validate', { path });
  assert.equal(check.ok, false);
  assert.equal(check.total, 4);
  assert.equal(check.failed, 1);
  assert.equal(check.reports.find(r => !r.ok).problems[0].field, 'display');
});

test('headless context uses document header and does not leak raw design content', async () => {
  const stuck = () => new Promise(() => {});
  const r = await context({
    sys_Environment: { getEditorCurrentVersion: () => '4.1.140' },
    dmt_Project: { getCurrentProjectInfo: stuck, getProjectInfo: () => ({ friendlyName: 'Example' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: stuck }, dmt_EditorControl: { getSplitScreenTree: stuck },
    dmt_Board: { getAllBoardsInfo: () => [{ name: 'B', uuid: 'board', parentProjectUuid: 'p', pcb: { uuid: 'document', name: 'Layout' } }] },
    sys_FileManager: { getDocumentSource: () => '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"document"}|\nPRIVATE' },
  }, { budget: 12 });
  assert.equal(r.document.name, 'Layout');
  assert.equal(r.project.uuid, 'p');
  assert.ok(!JSON.stringify(r).includes('PRIVATE'));
  assert.deepEqual(r.warnings, []);
});

test('exports reject mismatched archives, existing files, empty data and false saves', async t => {
  const { path, root } = await workspace(t);
  const calls = [{ module: 'sch_ManufactureData', method: 'getSvgFile' }];
  let saved = 0;
  const eda = {
    sch_ManufactureData: { getSvgFile: () => new Blob(['svg'], { type: 'application/zip' }) },
    sys_FileSystem: { existsPathInFileSystem: () => false, saveFileToFileSystem: () => { saved++; return false; } },
  };
  assert.match((await callMethods(eda, { calls, outputPath: 'a.svg' })).message, /ZIP/);
  const b = new Bridge({ list: async () => [{ windowId: 'w', connected: true }] });
  await assert.rejects(b.run('easyeda_call', { calls, outputPath: path }), /already exists/);
  assert.equal(saved, 0);
  assert.match((await callMethods(eda, { calls, outputPath: join(root, 'a.zip') })).message, /false/);
  eda.sch_ManufactureData.getSvgFile = () => new Blob([]);
  assert.match((await callMethods(eda, { calls, outputPath: 'a.zip' })).message, /non-empty/);
  assert.equal(saved, 1);
});
