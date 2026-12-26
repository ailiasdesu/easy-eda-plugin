# Run inside a stable plugin directory. Only -Register installs into Codex.
[CmdletBinding()]
param(
  [string]$PluginDir,
  [switch]$Register,
  [string]$MarketplaceName = 'local-plugins'
)

$ErrorActionPreference = 'Stop'
if (!$PluginDir) { $PluginDir = Split-Path -Parent $PSScriptRoot }
$PluginDir = (Resolve-Path -LiteralPath $PluginDir).Path
$server = Join-Path $PluginDir 'scripts\easyeda-bridge-mcp.mjs'
if (!(Test-Path -LiteralPath $server -PathType Leaf)) { throw "Missing $server" }
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
& $node -e "const [a,b]=process.versions.node.split('.').map(Number);if(a<20||(a===20&&b<17))process.exit(1)"
if ($LASTEXITCODE -ne 0) { throw 'Install Node.js 20.17 or newer.' }

function Write-PluginJson([string]$File, $Data) {
  $json = $Data | ConvertTo-Json -Depth 90
  [IO.File]::WriteAllText($File, $json + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
}
function Set-PluginField($Object, [string]$Name, $Value) {
  $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value -Force
}

$mcp = Join-Path $PluginDir '.mcp.json'
$config = if (Test-Path -LiteralPath $mcp) {
  Get-Content -LiteralPath $mcp -Raw -Encoding UTF8 | ConvertFrom-Json
} else { [pscustomobject]@{} }
if (!$config.mcpServers) { Set-PluginField $config 'mcpServers' ([pscustomobject]@{}) }
if (!$config.mcpServers.easyeda_bridge) { Set-PluginField $config.mcpServers 'easyeda_bridge' ([pscustomobject]@{}) }
$bridge = $config.mcpServers.easyeda_bridge
Set-PluginField $bridge 'command' $node
Set-PluginField $bridge 'args' @($server)
Write-PluginJson $mcp $config
Write-Host "Configured $mcp"

if ($Register) {
  $base = [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\') + '\'
  if (!$PluginDir.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'For the personal marketplace, extract under %USERPROFILE%\plugins\easyeda-bridge and run -Register there.'
  }
  $relative = './' + $PluginDir.Substring($base.Length).Replace('\','/')
  $market = Join-Path $base '.agents\plugins\marketplace.json'
  $catalog = if (Test-Path -LiteralPath $market) {
    Get-Content -LiteralPath $market -Raw -Encoding UTF8 | ConvertFrom-Json
  } else {
    [pscustomobject]@{ name = $MarketplaceName; interface = [pscustomobject]@{ displayName = 'Local Plugins' }; plugins = @() }
  }
  if ($catalog.name -ne $MarketplaceName) { throw "Existing marketplace is $($catalog.name). Specify -MarketplaceName." }
  $entry = @($catalog.plugins | Where-Object { $_.name -eq 'easyeda-bridge' })
  if ($entry.Count -gt 1) { throw 'Duplicate easyeda-bridge entries in marketplace.' }
  if ($entry.Count) {
    if ($entry[0].source.source -ne 'local') { throw 'The existing entry is not a local plugin.' }
    if ($entry[0].source.path -ne $relative) {
      $entry[0].source.path = $relative
      Write-PluginJson $market $catalog
    }
  } else {
    $newEntry = [pscustomobject]@{
      name = 'easyeda-bridge'; source = [pscustomobject]@{ source = 'local'; path = $relative }
      policy = [pscustomobject]@{ installation = 'AVAILABLE'; authentication = 'ON_INSTALL' }
      category = 'Developer Tools'
    }
    Set-PluginField $catalog 'plugins' (@($catalog.plugins | Where-Object { $_ }) + $newEntry)
    [IO.Directory]::CreateDirectory((Split-Path -Parent $market)) | Out-Null
    Write-PluginJson $market $catalog
  }
  & codex plugin add "easyeda-bridge@$MarketplaceName" --json
  if ($LASTEXITCODE -ne 0) { throw 'Codex plugin installation failed.' }
}
Write-Host "Verify with node `"$(Join-Path $PluginDir 'scripts\check.mjs')`""
