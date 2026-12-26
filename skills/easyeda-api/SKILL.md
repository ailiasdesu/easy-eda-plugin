---
name: easyeda-api
description: 用嘉立创 EDA 专业版（EasyEDA Pro）内置 MCP 查询实时 API 与源文件格式，操作工程、原理图、PCB、面板、元件库和扩展，验证设计并导出。
license: MIT
---

# 嘉立创 EDA 专业版

先确认目标窗口、工程和文档，保留已有编辑。只查 API、格式或命令用法无需打开工程。

- `easyeda_session({})` 列版本和窗口。多个窗口时传 `windowId`，或用 `{action:"select",windowId}` 固定本连接。`{action:"context"}` 读工程、板和当前文档。若有 warnings 或目标不符，回读确认后再写。
- `easyeda_session({action:"open",path})` 按绝对路径复用或打开工程，默认无头。后续用返回的 `windowId`。`{action:"document",uuid,windowId}` 激活图页、PCB 或面板并等待就绪。原理图传图页 UUID。若 ready 不是 true，先查文档状态。
- `easyeda_api({search:"Gerber"})` 定位接口，`{className:"PCB_ManufactureData",methodName:"getGerberFile"}` 查签名。`namespace` 可选 `api`、`format`、`external` 和 `runtime`。用 runtime 复核方法，按需传 className 或 search。扩展主进程、内嵌页面和客户端接口可用性不同。
- `easyeda_call({calls:[{module:"PCB_Drc",method:"check",args:[true,false,false]}]})` 顺序执行。读 `results` 核对业务结果。对必须返回 true 的操作可传 `expectTrue:true`。单个文件接口可在外层指定 `outputPath` 导出到新文件，路径需绝对且父目录存在。多页 SVG 可能返回 ZIP。
- `easyeda_execute({code,args,windowId})` 用异步 JS 函数体调用 `eda` 或 `external`。通过 `__CLI__.args` 传对象，异步方法加 `await`，用 `return` 回传必要字段。涉及回调、对象方法、枚举或 undefined 参数时优先用脚本。
- `easyeda_cli({path:"open"})` 查参数，`easyeda_cli({query:"session"})` 搜索。传 `path` 和 `input` 才会执行，无参数用 `input:{}`。需要会话的原生命令显式传 `input.session`。新建工程后等待工程树就绪，先检查自动生成的板和图页，避免重复创建。只关闭自己创建的测试会话。

## 验收

PCB 常用单位为 1 mil，原理图常用单位为 10 mil。按具体签名核对单位、位置、尺寸、层、网络和连接。修改后回读目标对象，按需检查 DRC、保存、重开或验证导出文件。超时和空返回先核实已有变更，批量调用失败后检查 failedAt 和已完成结果，避免重复创建。

`easyeda_validate({path})` 默认只读，严格校验源文件或工程目录。文件夹式 .eprj3 是索引，实际校验目录中的记录流。仅在用户要求修复且确认工程已关闭时使用 `repairMissing:true` 补齐已知缺字段。检查 `repairs`，以默认模式再次校验并重开核对。不要用宽松模式或跳过字段检查代替严格通过。
