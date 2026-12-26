#!/usr/bin/env node
// Probe through the installed MCP entry, without opening a project or changing a document.
import { fileURLToPath } from 'node:url';
import { StdioClient } from './rpc.mjs';

const entry = fileURLToPath(new URL('./easyeda-bridge-mcp.mjs', import.meta.url));
const client = new StdioClient(process.execPath, [entry]);
const out = { verdict: 'FAIL' };
async function call(name, args = {}) {
  const response = await client.tool('easyeda_' + name, args, 25000);
  if (response.isError) throw new Error(response.structuredContent?.error?.message || response.content[0].text);
  return response.structuredContent;
}
try {
  await client.initialize();
  out.plugin = client.info.version;
  out.toolCount = client.tools.length;
  const { windows, ...health } = await call('session');
  out.health = health;
  out.commands = (await call('cli')).children.map(t => t.path);
  out.apiCount = (await call('api')).count;
  out.formatCount = (await call('api', { namespace: 'format' })).count;
  out.verdict = 'PARTIAL';
  if (!health.edaConnected) throw new Error('未连上编辑器窗口。请打开专业版或通过 easyeda_session 打开工程。');
  const windowId = process.argv[2] || out.health.activeWindowId;
  if (!windowId) throw new Error('有多个窗口。请在 check.mjs 后指定 windowId。');
  const { result } = await call('execute', { windowId, code: 'return await eda.sys_Environment.getEditorCurrentVersion();', timeoutMs: 10000 });
  if (!result || typeof result !== 'string') throw new Error('未读到编辑器版本');
  out.editorVersion = result;
  const surface = await call('api', { namespace: 'runtime', windowId });
  out.moduleCount = surface.moduleCount;
  out.methodCount = surface.methodCount;
  if (!surface.moduleCount || !surface.methodCount || out.health.versionMatch === false) throw new Error('运行时探测失败或版本不匹配');
  out.verdict = 'PASS';
} catch (e) {
  out.reason = e.message;
} finally {
  client.close();
}
out.exitCode = { PASS: 0, PARTIAL: 1, FAIL: 2 }[out.verdict];
console.log(JSON.stringify(out, null, 2));
process.exitCode = out.exitCode;
