#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { detectNative, Native } from './native.mjs';
import { serve, failure, PROTOCOLS } from './rpc.mjs';
import { Bridge, tools } from './tools.mjs';

const { version } = JSON.parse(readFileSync(new URL('../.codex-plugin/plugin.json', import.meta.url), 'utf8'));
let bridge;
function getBridge() {
  if (bridge) return bridge;
  const exe = detectNative();
  if (!exe) throw failure('CLI_NOT_FOUND', '需要嘉立创 EDA 专业版 4.1.70+，非标准安装路径请设置 EASYEDA_CLI。');
  return bridge = new Bridge(new Native(exe));
}

function result(data, isError = false) {
  const structuredContent = data && typeof data === 'object' && !Array.isArray(data) ? data : { data };
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent, isError };
}

async function handle(method, params, signal) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
        serverInfo: { name: 'easyeda-bridge-mcp', version }, capabilities: { tools: { listChanged: false } },
        instructions: '嘉立创 EDA。先用 easyeda_session 查窗口，easyeda_api 查本机接口。超时先回读，写操作不重发。',
      };
    case 'ping': return {};
    case 'tools/list': return { tools };
    case 'resources/list': return { resources: [] };
    case 'resources/templates/list': return { resourceTemplates: [] };
    case 'prompts/list': return { prompts: [] };
    case 'tools/call':
      if (typeof params.name !== 'string') throw failure(-32602, 'Missing tool name');
      try {
        const data = await getBridge().run(params.name, params.arguments === undefined ? {} : params.arguments, signal);
        const invalid = params.name === 'easyeda_validate' ? !data.ok :
          params.name === 'easyeda_cli' && params.arguments?.input !== undefined &&
            data.path === 'format.validate' && data.data?.ok !== true;
        return result(data, invalid);
      } catch (e) {
        return result({ success: false, error: { code: e.code || 'BRIDGE_ERROR', message: e.message, details: e.details } }, true);
      }
    default: throw failure(-32601, 'Method not found: ' + method);
  }
}
try {
  await serve(process.stdin, process.stdout, handle);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  bridge?.backend.close?.();
}
