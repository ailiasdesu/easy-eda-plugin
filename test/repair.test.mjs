import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { restoreFields } from '../scripts/repair.mjs';
import { Bridge } from '../scripts/tools.mjs';

const row = (type, id, value) => JSON.stringify({ type, ticket: 7, id }) + '||' + JSON.stringify(value) + '|';
const head = (docType, uuid = 'sheet') => row('DOCHEAD', undefined, { docType, uuid });
const issue = (docType, type, field, id, fileLine = 2) => ({
  code: 'SCHEMA_REQUIRED', severity: 'error', docType, type, field, id, fileLine, docUuid: 'sheet',
});

test('uses only the missing properties, preserves Unicode, ticket, lexemes and deletion records', () => {
  const text = '\uFEFF' + head('SCH_PAGE') + '\r\n' +
    '{"type":"TEXT","id":"a","ticket":8}||{"value":"测试||文字😀","x":23.00000100000}|\r\n' +
    '{"type":"TEXT","id":"b","ticket":9}||';
  const err = issue('SCH_PAGE', 'TEXT', 'strikeout', 'a');
  const patch = restoreFields(text, [err]);
  assert.equal(patch.text, text.replace('00000}|', '00000,"strikeout":null}|'));
  assert.equal(restoreFields(patch.text, [err]), undefined);
  assert.equal(restoreFields(text, [{ ...err, id: 'b', fileLine: 3 }]), undefined);
  for (const value of [true, false, null]) {
    assert.equal(restoreFields(head('SCH_PAGE') + '\n' + row('TEXT', 'a', {strikeout: value}), [err]), undefined);
  }
});

test('separate PCB switches, per-layer inheritance and existing false values are preserved', () => {
  const id = (name, layer) => JSON.stringify(['PRIMITIVE', name, ...(layer === undefined ? [] : [layer])]);
  for (const visible of [true, false]) {
    const names = ['PARTITION', 'PROHIBITEDREGION', 'DRC'];
    const text = [head('PCB'), row('PRIMITIVE', id('PARTITION'), {display: !visible}),
      row('PRIMITIVE', id('ALL', 0), {display: visible}),
      ...names.map(n => row('PRIMITIVE', id(n, 0), {color: '#ABCD00'})),
      row('PREFERENCE', 'PREFERENCE', {snap: true})].join('\n');
    const errors = names.map((n,i) => issue('PCB', 'PRIMITIVE', 'display', id(n, 0), 4+i));
    errors.push(issue('PCB', 'PREFERENCE', 'preferenceConfig', 'PREFERENCE', 7));
    const got = restoreFields(text, errors);
    assert.deepEqual(got.edits.map(e => e.value), [visible, visible, visible, 'user']);
    assert.ok(got.text.includes(row('PRIMITIVE', id('PARTITION'), {display: !visible})));
    assert.equal(restoreFields(text.replace('ALL','OTHER'), errors), undefined);
  }
});

test('no changes for foreign documents, unrecognized errors or stale line numbers', () => {
  const err = issue('PANEL', 'CANVAS', 'desc', 'CANVAS');
  const text = head('PANEL') + '\n' + row('CANVAS','CANVAS',{width:'393mm'});
  for (const bad of [{docType:'PCB'}, {fileLine:3}, {docUuid:'other'}, {type:'TEXT'}, {field:'originX'}, {code:'INVALID_JSON'}])
    assert.equal(restoreFields(text, [{ ...err, ...bad }]), undefined);
  assert.equal(restoreFields(text, [err, {...err, field:'height'}]), undefined);
  assert.equal(restoreFields(text, [{...err, severity:'warning'}]), undefined);
});

async function sample(t, { open = false, refuse = false, race = false, truncated = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'EDA 复验-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root,'a.epan2');
  const text = head('PANEL') + '\n' + row('CANVAS','CANVAS',{width:'393mm'});
  await writeFile(file,text);
  const paths = [];
  const backend = {
    health: async () => ({connected: open}),
    list: async () => [{path:join(root,'x.eprj3')}],
    async command(name, input) {
      assert.equal(name, 'format.validate');
      assert.deepEqual(Object.keys(input).sort(), ['file','maxProblems']);
      paths.push(input.file);
      const content = await readFile(input.file,'utf8');
      const ok = !refuse && content.includes('"desc":""');
      if (race && input.file !== file) await writeFile(file, 'other edit');
      return {data:{ok, summary:{error:ok?0:truncated?2:1},problems:ok?[]:[issue('PANEL','CANVAS','desc','CANVAS')]}};
    },
  };
  const b = new Bridge(backend);
  return { root, text, file, paths, run: (repairMissing = false) => b.run('easyeda_validate',{path:file,repairMissing}) };
}
test('ordinary validation is read only, explicit repair verifies the candidate and final file and is idempotent',async t=>{
  const f = await sample(t);
  assert.equal((await f.run()).ok,false);
  assert.equal(await readFile(f.file,'utf8'),f.text);
  const result = await f.run(true);
  assert.equal(result.ok,true);
  assert.equal(result.repairs.length,1);
  assert.equal(f.paths.length,4);
  assert.notEqual(f.paths[2],f.file);
  assert.equal(f.paths[3],f.file);
  assert.equal((await f.run(true)).repairs.length,0);
  assert.deepEqual(await readdir(f.root),['a.epan2']);
});
test('failed staging, truncated results, open projects and concurrent edits never replace source files',async t=>{
  for (const option of ['refuse','truncated','open','race']) {
    const f = await sample(t,{[option]:true});
    assert.equal((await f.run(true)).ok,false);
    assert.equal(await readFile(f.file,'utf8'),option==='race'?'other edit':f.text);
    assert.deepEqual(await readdir(f.root),['a.epan2']);
  }
});
