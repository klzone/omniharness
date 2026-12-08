#!/bin/bash
# OmniDesk Web Gateway 启停脚本（17 号交付物）。
# 用法：
#   gateway.sh start   启动（已运行则提示）
#   gateway.sh stop    停止（SIGTERM，清理台账）
#   gateway.sh status  查看状态
#   gateway.sh restart 重启
set -u
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${OMNIDESK_REPO_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"
APP_ROOT="${OMNIDESK_APP_ROOT:-$HOME/OmniDesk/app}"
CONFIG="${OMNIDESK_GATEWAY_CONFIG:-$APP_ROOT/config/gateway/gateway-config.json}"
LOG="${OMNIDESK_GATEWAY_LOG:-$APP_ROOT/logs/web-gateway.log}"
PIDFILE="${OMNIDESK_GATEWAY_PIDFILE:-$APP_ROOT/engine-state/web-gateway.pid}"

gw_pid() {
  pgrep -f "omnidesk_engine.web_gateway --config $CONFIG" | head -1
}

do_start() {
  if [ -n "$(gw_pid)" ]; then
    echo "Gateway 已在运行 (pid $(gw_pid))"
    return 0
  fi
  mkdir -p "$(dirname "$LOG")"
  cd "$REPO" && nohup env PYTHONPATH="$REPO/engine" \
    python3 -m omnidesk_engine.web_gateway --config "$CONFIG" \
    >> "$LOG" 2>&1 &
  echo $! > "$PIDFILE"
  sleep 1
  if [ -n "$(gw_pid)" ]; then
    echo "Gateway 已启动 (pid $(gw_pid))；日志 $LOG"
  else
    echo "启动失败，检查日志：$LOG"
    return 1
  fi
}

do_stop() {
  local pid
  pid="$(gw_pid)"
  if [ -z "$pid" ]; then
    echo "Gateway 未在运行"
    rm -f "$PIDFILE"
    return 0
  fi
  kill "$pid"
  for _ in $(seq 1 20); do
    [ -z "$(gw_pid)" ] && break
    sleep 0.3
  done
  if [ -z "$(gw_pid)" ]; then
    echo "Gateway 已停止"
    rm -f "$PIDFILE"
  else
    echo "未能正常停止，可执行 kill -9 $pid"
    return 1
  fi
}

do_status() {
  local pid
  pid="$(gw_pid)"
  if [ -n "$pid" ]; then
    echo "running (pid $pid)"
    curl -s -o /dev/null -w "local-probe: HTTP %{http_code}\n" --max-time 3 http://127.0.0.1:8787/ || true
  else
    echo "stopped"
  fi
}

case "${1:-status}" in
  start) do_start ;;
  stop) do_stop ;;
  status) do_status ;;
  restart) do_stop; do_start ;;
  *) echo "用法：$0 {start|stop|status|restart}"; exit 2 ;;
esac
