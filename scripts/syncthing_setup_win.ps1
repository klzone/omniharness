# Syncthing Windows 端初始化脚本（OmniDesk 双端高可用架构 Task 1）。
#
# 前置条件：
#   1. Windows 端 Syncthing 已安装并已启动（Web UI 默认 http://127.0.0.1:8384）。
#   2. 通过环境变量提供（不会写入任何文件、不会打印）：
#        SYNCTHING_API_KEY           Syncthing REST API Key；不提供时自动从 config.xml 读取。
#        SYNCTHING_MAC_DEVICE_ID     Mac 端 Syncthing 设备 ID（必填）。
#        OMNIDESK_KB_PATH            知识库目录（Windows 侧实际路径）。
#        OMNIDESK_WRITING_PATH       写作目录。
#        OMNIDESK_WORKLOG_PATH       工作记录目录。
#        OMNIDESK_TASKS_PATH         任务目录。
#
# 与 Mac 端矩阵对齐：
#   kb / writing      → SendAndReceive（双向对等）
#   worklog / tasks   → ReceiveOnly（Mac 权威只读，Win 不回写）
#
# 幂等：重复执行按 folder/device ID 更新，不产生重复条目。

$ErrorActionPreference = "Stop"

$ConfigXml = Join-Path $env:LOCALAPPDATA "Syncthing\config.xml"
# Syncthing 在部分安装方式下也放在 %APPDATA%\Syncthing，两处都尝试。
if (-not (Test-Path $ConfigXml)) {
  $ConfigXml = Join-Path $env:APPDATA "Syncthing\config.xml"
}

function Get-ApiKey {
  if ($env:SYNCTHING_API_KEY) { return $env:SYNCTHING_API_KEY }
  if (-not (Test-Path $ConfigXml)) {
    throw "未设置 SYNCTHING_API_KEY，且未找到 $ConfigXml"
  }
  $xml = [xml](Get-Content $ConfigXml -Raw)
  return $xml.configuration.gui.apikey
}

function Invoke-SyncthingApi {
  param([string]$Method, [string]$Endpoint, [object]$Body = $null)
  $key = Get-ApiKey
  $headers = @{ "X-API-Key" = $key }
  $uri = "http://127.0.0.1:8384/rest$Endpoint"
  if ($null -ne $Body) {
    $json = $Body | ConvertTo-Json -Depth 6 -Compress
    return Invoke-RestMethod -Method $Method -Uri $uri -Headers $headers -ContentType "application/json" -Body $json
  }
  return Invoke-RestMethod -Method $Method -Uri $uri -Headers $headers
}

function Upsert-Device {
  param([string]$DeviceId)
  $body = @{
    deviceID    = $DeviceId
    name        = "Mac"
    compression = "metadata"
    introducer  = $false
    paused      = $false
  }
  Invoke-SyncthingApi -Method Put -Endpoint "/config/devices/$DeviceId" -Body $body | Out-Null
}

function Upsert-Folder {
  param([string]$Id, [string]$Path, [string]$FolderType, [int]$RescanS, [string]$MacId)
  $body = @{
    id                = $Id
    label             = $Id
    path              = $Path
    type              = $FolderType
    rescanIntervalS   = $RescanS
    fsWatcherEnabled  = $true
    fsWatcherDelayS   = 10
    ignorePerms       = $true
    paused            = $false
    devices           = @(@{ deviceID = $MacId })
  }
  Invoke-SyncthingApi -Method Put -Endpoint "/config/folders/$Id" -Body $body | Out-Null
}

# --- 主流程 ---
$macId = $env:SYNCTHING_MAC_DEVICE_ID
if (-not $macId) { throw "必须设置 SYNCTHING_MAC_DEVICE_ID" }

$paths = @(
  @{ Key = "OMNIDESK_KB_PATH";       Value = $env:OMNIDESK_KB_PATH },
  @{ Key = "OMNIDESK_WRITING_PATH";  Value = $env:OMNIDESK_WRITING_PATH },
  @{ Key = "OMNIDESK_WORKLOG_PATH";  Value = $env:OMNIDESK_WORKLOG_PATH },
  @{ Key = "OMNIDESK_TASKS_PATH";    Value = $env:OMNIDESK_TASKS_PATH }
)
foreach ($p in $paths) {
  if (-not $p.Value) { throw "必须设置 $($p.Key)" }
}

Upsert-Device -DeviceId $macId
Upsert-Folder -Id "kb"       -Path $env:OMNIDESK_KB_PATH       -FolderType "sendreceive"  -RescanS 3600 -MacId $macId
Upsert-Folder -Id "writing"  -Path $env:OMNIDESK_WRITING_PATH  -FolderType "sendreceive"  -RescanS 3600 -MacId $macId
Upsert-Folder -Id "worklog"  -Path $env:OMNIDESK_WORKLOG_PATH  -FolderType "receiveonly"  -RescanS 3600 -MacId $macId
Upsert-Folder -Id "tasks"    -Path $env:OMNIDESK_TASKS_PATH    -FolderType "receiveonly"  -RescanS 3600 -MacId $macId

Write-Host "Windows 端 Syncthing 配置完成。"
Write-Host "请在 Web UI 首页「操作 → 显示 ID」获取本机设备 ID，并在 Mac 端添加本设备（Mac 端脚本用 SYNCTHING_WIN_DEVICE_ID 接收此值）。"
