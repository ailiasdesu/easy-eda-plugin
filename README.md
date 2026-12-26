# easy eda plugin

[English](README.en.md) · [嘉立创 EDA 官方命令行指南](https://prodocs.lceda.cn/cn/api/guide/cli.html)

Codex 直接连接桌面专业版内置的 MCP。无需安装网关扩展、开放 HTTP 端口或运行 npm install。需要嘉立创 EDA 专业版 4.1.70 以上和 Node.js 20.17 以上。Windows 实测 4.1.140。

## 安装

首次安装时，在 PowerShell 中执行以下命令。插件 ID 保留为 `easyeda-bridge`，已有安装可继续使用原配置。

```powershell
git clone https://github.com/ailiasdesu/easy-eda-plugin.git "$env:USERPROFILE\plugins\easyeda-bridge"
Set-Location -LiteralPath "$env:USERPROFILE\plugins\easyeda-bridge"
.\scripts\install.ps1 -Register
node scripts/check.mjs
```

升级时，在原插件目录执行 `git pull --ff-only` 和 `.\scripts\install.ps1 -Register`，再让 Codex 重新加载插件。

安装脚本生成本机 `.mcp.json`，保留其他服务和环境变量。`-Register` 登记个人市场并执行 Codex 安装。非默认安装位置可将 `EASYEDA_CLI` 设置为专业版可执行文件的绝对路径。可移植包不含本机配置。

## 六个 MCP 工具

| 工具 | 典型用法 |
|---|---|
| `easyeda_session` | 默认列出窗口、版本和运行模式。`action` 可选 `select`、`context`、`open`、`document` |
| `easyeda_api` | 按 `search` 搜索，按 `className`、`methodName` 查签名。`namespace` 支持 `api`、`runtime`、`format`、`external`。`details:true` 展开索引 |
| `easyeda_call` | `calls` 按顺序调用，单个文件接口加 `outputPath` 可导出。`expectTrue` 用于返回值必须为 true 的操作 |
| `easyeda_execute` | 用 `eda` 和 `external` 执行异步函数体，参数用 `__CLI__.args`，结果用 `return` |
| `easyeda_cli` | 原生命令全量入口。传 `query` 搜索，单传 `path` 查参数，增加 `input` 执行 |
| `easyeda_validate` | 校验单个源文件或整个工程的 .esch2、.epcb2、.epan2、.ecfg，保留严格校验错误 |

完整使用约定见 [技能](skills/easyeda-api/SKILL.md)。以下为工具参数示例。

```js
easyeda_session({})
easyeda_session({ action: "context", windowId })
easyeda_session({ action: "document", uuid: pageUuid, windowId })
easyeda_api({ namespace: "runtime", className: "SCH_Drc", windowId })
easyeda_api({ className: "SCH_Drc", methodName: "check" })
easyeda_call({ windowId, calls: [
  { module: "SCH_Drc", method: "check", args: [true, false, false] }
] })
easyeda_cli({ path: "mode.query", input: { session: windowId } })
```

## 运行边界

- 客户端运行模式、权限、当前文档、已安装的扩展决定实际可用能力。面板、仿真和私有化接口以本机运行时为准。切换版本后重新连接。
- 优先用 `session open` 指定工程文件绝对路径，再用返回的窗口 ID 打开文档。`session select` 只改变当前 MCP 连接。多窗口未选择时不会猜测目标。
- 批量调用会提前核实方法名，出错停止，已完成操作不会回滚。检查 `results` 与从 0 开始的 `failedAt`。执行超时不表示编辑器停止，先回读，避免重复写入。
- 已有目标文件会被拒绝。导出后核对文件字节数。客户端可能将多页 SVG 打包成 ZIP，应使用匹配的后缀。
- `easyeda_validate({ path })` 默认只读。4.1.140 有时省略必填字段。关闭工程后可用 `easyeda_validate({ path, repairMissing: true })` 显式补齐，返回 `repairs` 列出每次改动的文件、行号、字段和值。写入以单个文件为单位，先校验临时文件，替换后再次严格校验。遇到其他错误、错误列表截断或源文件变动时保留该文件。
- 修复范围限于面板画布的空描述、原理图文字的未设置删除线、PCB 偏好来源 `user` 和第 0 层的 DRC、禁布区、分区显示开关。显示开关继承同层 ALL 配置。已有值、画布尺寸和设计图元不自动改写。部分窗口不提供工程路径，请先确认已关闭工程。
- 脚本和原生命令具有操作本机编辑器的能力。仅运行可信代码，涉及关闭用户窗口、安装扩展、上传工程或下单时先确认授权。

## 验证

```powershell
npm test
node scripts/check.mjs
node scripts/audit.mjs --full
```

体检退出码 0 表示链路通过，1 表示缺少就绪窗口或运行时验证不完整，2 表示入口或原生命令失败。多窗口时在脚本名后加窗口 ID。审计只读取命令定义、签名与方法列表，`--full` 会逐项查询全部类型、方法签名和源格式，可能需要数分钟。不会逐个执行业务接口。

[开源许可及署名](NOTICE.md)
