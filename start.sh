#!/usr/bin/env bash
# mcloud-ai-proxy 启动脚本
#
# Android 上 /storage/emulated/0 以 noexec 挂载，脚本不能直接执行，
# 但 `node server.mjs` 可以（node 只把文件当参数读）。所以用：
#   bash start.sh
#
# 用法：
#   bash start.sh          # 后台启动（幂等）
#   bash start.sh stop     # 停止
#   bash start.sh status   # 状态

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIDF="$DIR/.pid"
PORT=$(grep -oE '"port"[[:space:]]*:[[:space:]]*[0-9]+' "$DIR/config.json" 2>/dev/null | grep -oE '[0-9]+$')
PORT="${PORT:-8787}"
LOG="$DIR/server.log"
# 实际监听地址（用于提示文案，避免永远显示 127.0.0.1 与实际不符）
HOSTSHOW=$(node -e 'const fs=require("fs");try{const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(c.host||"127.0.0.1"))}catch{process.stdout.write("127.0.0.1")}' "$DIR/config.json" 2>/dev/null)
HOSTSHOW="${HOSTSHOW:-127.0.0.1}"

alive() { curl -s -m 3 -o /dev/null "http://127.0.0.1:$PORT/health" 2>/dev/null; }

case "$1" in
  stop)
    if [ -f "$PIDF" ]; then
      P=$(cat "$PIDF")
      kill "$P" 2>/dev/null && echo "已停止 pid $P" || echo "pid $P 已不在"
      rm -f "$PIDF"
    else
      echo "没有 pid 文件"
    fi
    ;;
  status)
    if alive; then
      echo "运行中 → http://$HOSTSHOW:$PORT  pid=$(cat "$PIDF" 2>/dev/null || echo '?')"
      curl -s -m 5 "http://127.0.0.1:$PORT/health" | head -c 300; echo
    else
      echo "未运行"
    fi
    ;;
  *)
    if alive; then
      echo "· 已在运行，跳过启动  pid=$(cat "$PIDF" 2>/dev/null || echo '?')"
      echo "  要重启： bash start.sh stop && bash start.sh"
      exit 0
    fi
    cd "$DIR" || exit 1
    # 本地文件直传的相对路径解析根：默认指向工作区（用户说"介绍 csb-research/x.md"时按此解析）
    export LOCAL_ROOT="${LOCAL_ROOT:-/data/data/com.termux/files/home/default-workspace}"
    setsid nohup node server.mjs >> "$LOG" 2>&1 < /dev/null &
    echo $! > "$PIDF"
    for _ in $(seq 1 40); do alive && break; sleep 0.5; done
    if alive; then
      echo "✅ 已启动  pid=$(cat "$PIDF")  监听 $HOSTSHOW:$PORT"
      TAILOUT=$(tail -20 "$LOG" 2>/dev/null)
      LANADDR=$(printf '%s\n' "$TAILOUT" | grep -oE 'http://[0-9.]+:[0-9]+/v1' | tail -1)
      LANKEY=$(printf '%s\n' "$TAILOUT" | grep -oE '^  key +: .+' | tail -1 | sed 's/^  key *: *//')
      [ -n "$LANADDR" ] && echo "  LAN  $LANADDR"
      [ -n "$LANKEY" ] && echo "  KEY  $LANKEY"
    else
      echo "启动失败，最近日志："; tail -20 "$LOG"; exit 1
    fi
    ;;
esac
