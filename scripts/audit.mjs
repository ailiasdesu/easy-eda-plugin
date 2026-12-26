#!/usr/bin/env node
// Read-only API coverage audit. No editor method from the inventory is invoked.
import { fileURLToPath } from 'node:url';
import { StdioClient } from './rpc.mjs';

const client = new StdioClient(process.execPath, [fileURLToPath(new URL('./easyeda-bridge-mcp.mjs', import.meta.url))]);
async function call(name, args = {}) {
  const res = await client.tool('easyeda_' + name, args, 90000);
  if (res.isError) throw new Error(res.content[0].text);
  return res.structuredContent;
}
const report = { errors: [] };
async function commandTree(path) {
  const help = await call('cli', path ? { path } : {});
  if (help.children?.length) {
    for (const child of help.children) await commandTree(child.path);
  } else report.commands.push({ path, inputs: Object.keys(help.inputSchema?.properties || {}) });
}
async function queryAll(entries, visit) {
  let index = 0;
  const worker = async () => {
    while (index < entries.length) {
      const args = entries[index++];
      try {
        const info = await call('api', args);
        if (!info || !Object.keys(info).length) throw Error('Empty documentation');
        visit(args, info);
      } catch (e) { report.errors.push({ args, message: e.message }); }
    }
  };
  await Promise.all([worker(), worker()]);
}
try {
  await client.initialize();
  const status = await call('session');
  const windowId = process.argv.slice(2).find(v => !v.startsWith('--')) || status.activeWindowId;
  if (!windowId) throw new Error('Select one window ID after scripts/audit.mjs.');
  const { modules, moduleCount, methodCount } = await call('api', { namespace: 'runtime', windowId, details: true });
  const api = await call('api', { details: true });
  const format = await call('api', { namespace: 'format', details: true });
  const map = api.callConventions.classToProperty;
  const full = process.argv.includes('--full');
  Object.assign(report, { plugin: client.info.version, editor: status.bridgeVersion, full, commands: [],
    apiTypes: api.types.length, formatTypes: format.types.length, documentedModules: Object.keys(map).length,
    moduleCount, methodCount, missingModules: Object.values(map).filter(name => !modules[name]),
    typesRead: 0, formatsRead: 0, signaturesRead: 0 });
  await commandTree();
  const methods = [];
  const types = full ? api.types.map(t => t.name) : Object.keys(map);
  await queryAll(types.map(className => ({ className })), ({ className }, info) => {
    report.typesRead++;
    if (Object.hasOwn(map, className)) for (const m of info.methods || []) methods.push({ className, methodName: m.name });
  });
  const documented = new Set(methods.map(m => map[m.className] + '.' + m.methodName));
  const actual = new Set(Object.entries(modules).flatMap(([m, names]) => names.map(n => m + '.' + n)));
  report.documentedMethods = documented.size;
  report.missing = [...documented].filter(k => !actual.has(k)).sort();
  report.runtimeOnly = [...actual].filter(k => !documented.has(k)).sort();
  if (full) {
    await queryAll(methods, () => report.signaturesRead++);
    await queryAll(format.types.map(t => ({ namespace: 'format', className: t.name })), () => report.formatsRead++);
  }
  report.modules = modules;
  report.ok = !report.errors.length && !report.missingModules.length && !report.missing.length && documented.size > 0;
} catch (e) {
  report.errors.push({ message: e.message });
  report.ok = false;
} finally { client.close(); }
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
