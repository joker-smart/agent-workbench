#!/usr/bin/env bash

set -Eeuo pipefail

PROJECT_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
PID_FILE="${SERVE_PID_FILE:-${PROJECT_ROOT}/data/serve.pid}"
LOG_FILE="${SERVE_LOG_FILE:-${PROJECT_ROOT}/data/serve.log}"

mkdir -p "$(dirname -- "$PID_FILE")" "$(dirname -- "$LOG_FILE")"
cd "$PROJECT_ROOT"

wait_for_exit() {
  local pid="$1"
  local attempt

  for attempt in {1..50}; do
    if ! kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
    sleep 0.1
  done

  kill -KILL "$pid" 2>/dev/null || true
}

stop_pid() {
  local pid="$1"

  [[ "$pid" =~ ^[0-9]+$ ]] || return 0
  [[ "$pid" != "$$" ]] || return 0
  kill -0 "$pid" 2>/dev/null || return 0

  if command -v lsof >/dev/null 2>&1; then
    local process_cwd
    process_cwd="$(lsof -nP -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
    [[ "$process_cwd" == "$PROJECT_ROOT" ]] || return 0
  fi

  echo "停止旧服务进程 $pid"
  kill -TERM -- -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  wait_for_exit "$pid"
}

if [[ ! -f "${PROJECT_ROOT}/dist/server/server/index.js" ]]; then
  echo "缺少构建产物 dist/server/server/index.js，请先运行 npm run build" >&2
  exit 1
fi

stop_recorded_process() {
  [[ -f "$PID_FILE" ]] || return 0

  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  stop_pid "$pid"
  rm -f "$PID_FILE"
}

stop_port_processes() {
  command -v lsof >/dev/null 2>&1 || return 0

  local port pid
  local ports=("${WORKBENCH_PORT:-4310}" "${WORKBENCH_DEV_PORT:-5173}")
  for port in "${ports[@]}"; do
    while read -r pid; do
      [[ -n "$pid" ]] || continue
      stop_pid "$pid"
    done < <(lsof -nP -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null | sort -u)
  done
}

if [[ ! -f "${PROJECT_ROOT}/dist/server/server/index.js" ]]; then
  echo "缺少构建产物 dist/server/server/index.js，请先运行 npm run build" >&2
  exit 1
fi

stop_recorded_process
stop_port_processes

service_pid="$(
  SERVE_LOG_FILE="$LOG_FILE" node --input-type=module -e '
    import fs from "node:fs";
    import { spawn } from "node:child_process";

    const output = fs.openSync(process.env.SERVE_LOG_FILE, "a");
    const child = spawn(process.execPath, ["dist/server/server/index.js"], {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", output, output],
    });
    child.unref();
    console.log(child.pid);
  '
)"
printf '%s\n' "$service_pid" >"$PID_FILE"

sleep 1
if ! kill -0 "$service_pid" 2>/dev/null; then
  echo "服务启动失败，最近日志如下：" >&2
  tail -n 40 "$LOG_FILE" >&2 || true
  rm -f "$PID_FILE"
  exit 1
fi

echo "服务已后台启动，PID $service_pid"
echo "日志：$LOG_FILE"
