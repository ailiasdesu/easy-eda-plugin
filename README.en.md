# easy eda plugin

[中文](README.md) · [Official desktop CLI](https://prodocs.easyeda.com/en/api/guide/cli.html)

Native stdio adapter for Codex and EasyEDA Pro desktop 4.1.70 or later. Requires Node.js 20.17 or later. No npm installation, WebSocket server, gateway extension or listening port is needed.

For a first installation on Windows, run the following in PowerShell. The plugin ID remains `easyeda-bridge` for existing installations.

```powershell
git clone https://github.com/ailiasdesu/easy-eda-plugin.git "$env:USERPROFILE\plugins\easyeda-bridge"
Set-Location -LiteralPath "$env:USERPROFILE\plugins\easyeda-bridge"
.\scripts\install.ps1 -Register
node scripts/check.mjs
```

To upgrade, run `git pull --ff-only` and `.\scripts\install.ps1 -Register` in the existing directory, then reload Codex. Set `EASYEDA_CLI` to an absolute executable path for custom installations.

- `easyeda_session` lists windows, selects a target, opens a project or document and reads context.
- `easyeda_api` queries live method names, API signatures, file formats and injected interfaces.
- `easyeda_call` runs a batch or saves one file result to a new absolute path.
- `easyeda_execute` accepts an async function body with `eda`, `external` and `__CLI__.args`.
- `easyeda_cli` looks up native commands by path or query. Include `input` to execute a command.
- `easyeda_validate` runs strict validation on a file or project folder. The default is read-only. Close the project before explicitly setting `repairMissing: true` to fill known 4.1.140 omissions. It validates a staged copy before each replacement and rechecks the actual file. Review `repairs` for file names, lines and values.

Check business results after every mutation. A timeout can leave an operation running. Inspect the document before retrying. The runtime, license, project and active editor determine availability.

Run `npm test` for local tests or `node scripts/audit.mjs --full` for a read-only comparison of documented and runtime APIs. With multiple windows, supply the desired ID after the script name. See [NOTICE.md](NOTICE.md).
