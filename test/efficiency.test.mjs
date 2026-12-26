import test from 'node:test';
import assert from 'node:assert/strict';
import { Native } from '../scripts/native.mjs';
import { Bridge, tools } from '../scripts/tools.mjs';

test('only static references are cached, bounded and discarded on disconnect', async () => {
  const native = new Native('unused');
  let calls = 0;
  native.native = async () => ({ ok: true, data: ++calls });
  for (const path of ['doc.api', 'doc.format']) {
    assert.equal((await native.command(path, {})).data, (await native.command(path, {})).data);
  }
  for (const path of ['invoke', 'session.list', 'doc.external', 'format.validate']) {
    assert.notEqual((await native.command(path, {})).data, (await native.command(path, {})).data);
  }
  for (let i = 0; i < 70; i++) await native.command('doc.api', { className: String(i) });
  assert.ok(native.docs.size <= 64);
  const last = await native.command('doc.api', { className: '69' });
  native.client = { dead: true };
  assert.notEqual((await native.command('doc.api', { className: '69' })).data, last.data);
});

test('explicit targets avoid session lookup, cli help never executes a command', async () => {
  const b = new Bridge({
    async list() { assert.fail('Unnecessary session discovery'); },
    async execute({ windowId }) { return { windowId }; },
    async native(name) { return name; },
    async command(path) { return path; },
  });
  assert.equal((await b.run('easyeda_execute', { windowId: 'window', code: 'return 1' })).windowId, 'window');
  assert.equal(await b.run('easyeda_cli', { path: 'stop' }), 'help');
  assert.equal(await b.run('easyeda_cli', { query: 'doc' }), 'discover');
  assert.equal(await b.run('easyeda_cli', { path: 'doctor', input: {} }), 'doctor');
  assert.equal(tools.length, 6);
});

test('compact API and format index preserve full detail on request', async () => {
  const b = new Bridge({ async command() { return { data: { types: [{ name: 'TWire', fields: ['a'] }] } }; } });
  const brief = await b.run('easyeda_api', { namespace: 'format' });
  assert.deepEqual(brief, { count: 1, types: ['TWire'] });
  const full = await b.run('easyeda_api', { namespace: 'format', details: true });
  assert.deepEqual(full.types[0].fields, ['a']);
});
