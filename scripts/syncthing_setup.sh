#!/usr/bin/env bash
# Syncthing Mac 端初始化脚本（OmniDesk 双端高可用架构 Task 1）。
#
# 前置条件：
#   1. 本机 Syncthing 已安装并已启动（Web UI 默认 http://127.0.0.1:8384）。
#   2. 通过环境变量提供以下值（不会写入任何文件、不会打印）：
#        SYNCTHING_API_KEY           Syncthing REST API Key；不提供时自动从 config.xml 读取。
#        SYNCTHING_WIN_DEVICE_ID     Windows 端 Syncthing 设备 ID（必填）。
#        OMNIDESK_KB_PATH            知识库目录（如 ~/OmniDesk/库/知识库）。
#        OMNIDESK_WRITING_PATH       写作目录（如 ~/OmniDesk/work/写作）。
#        OMNIDESK_WORKLOG_PATH       工作记录目录（如 ~/OmniDesk/work/工作记录）。
#        OMNIDESK_TASKS_PATH         任务目录（如 ~/OmniDesk/work/任务）。
#
# 幂等：重复执行按 folder/device ID 更新，不产生重复条目。

set -euo pipefail

CONFIG_XML="${HOME}/.syncthing/config.xml"
BASE_URL="http://127.0.0.1:8384/rest"

api_key() {
  if [ -n "${SYNCTHING_API_KEY:-}" ]; then
    printf '%s' "$SYNCTHING_API_KEY"
    return
  fi
  if [ ! -f "$CONFIG_XML" ]; then
    echo "错误：未设置 SYNCTHING_API_KEY，且未找到 $CONFIG_XML" >&2
    exit 1
  fi
  # 只提取 config.xml 里的 apikey，不打印到终端。
  sed -n 's/.*<apikey>\([^<]*\)<\/apikey>.*/\1/p' "$CONFIG_XML" | head -1
}

call_api() {
  # call_api <method> <endpoint> [json-body]
  local method="$1" endpoint="$2" body="${3:-}"
  local key
  key=$(api_key)
  if [ -n "$body" ]; then
    curl -sS -X "$method" -H "X-API-Key: $key" -H 'Content-Type: application/json' -d "$body" "$BASE_URL$endpoint"
  else
    curl -sS -X "$method" -H "X-API-Key: $key" "$BASE_URL$endpoint"
  fi
}

fail_on_error() {
  local resp="$1"
  if printf '%s' "$resp" | grep -q '"message"'; then
    echo "API 调用失败：$resp" >&2
    exit 1
  fi
}

upsert_device() {
  local device_id="$1"
  # PUT /config/devices/{id}：存在则覆盖，不存在则新建。
  local body
  body=$(printf '{"deviceID":"%s","name":"Windows","compression":"metadata","introducer":false,"paused":false}' "$device_id")
  local resp
  resp=$(call_api PUT "/config/devices/$device_id" "$body")
  fail_on_error "$resp"
}

upsert_folder() {
  local id="$1" path="$2" fs_type="$3" rescan_s="$4" win_id="$5"
  # fs_type: sendonly → Mac 权威只读；sendreceive → 双向对等。
  local resp
  resp=$(call_api PUT "/config/folders/$id" "$(printf '{"id":"%s","label":"%s","path":"%s","type":"%s","rescanIntervalS":%s,"fsWatcherEnabled":true,"fsWatcherDelayS":10,"ignorePerms":false,"paused":false,"devices":[{"deviceID":"%s"}]}' "$id" "$id" "$path" "$fs_type" "$rescan_s" "$win_id")")
  fail_on_error "$resp"
}

main() {
  local win_id="${SYNCTHING_WIN_DEVICE_ID:-}"
  if [ -z "$win_id" ]; then
    echo "错误：必须设置 SYNCTHING_WIN_DEVICE_ID" >&2
    exit 1
  fi

  local kb="${OMNIDESK_KB_PATH:-}"
  local writing="${OMNIDESK_WRITING_PATH:-}"
  local worklog="${OMNIDESK_WORKLOG_PATH:-}"
  local tasks="${OMNIDESK_TASKS_PATH:-}"
  for v in "$kb" "$writing" "$worklog" "$tasks"; do
    if [ -z "$v" ]; then
      echo "错误：必须设置全部 OMNIDESK_*_PATH 环境变量" >&2
      exit 1
    fi
  done

  upsert_device "$win_id"
  upsert_folder "kb" "$kb" "sendreceive" 3600 "$win_id"
  upsert_folder "writing" "$writing" "sendreceive" 3600 "$win_id"
  upsert_folder "worklog" "$worklog" "sendonly" 3600 "$win_id"
  upsert_folder "tasks" "$tasks" "sendonly" 3600 "$win_id"

  echo "Mac 端 Syncthing 配置完成。"
  echo "请在 Web UI 首页右上角「操作 → 显示 ID」获取本机设备 ID，并在 Windows 端添加本设备。"
  echo "Windows 端对照 scripts/syncthing_setup_win.ps1 配置四个文件夹。"
}

main "$@"
