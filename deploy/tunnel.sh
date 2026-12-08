#!/bin/bash
# remote-file 反向隧道保活脚本
#
# 本机文件浏览器 (127.0.0.1:$FB_PORT)  --SSH 反向隧道-->  远端服务器 ($FB_SSH_HOST)
# 服务器端监听 127.0.0.1:$FB_REMOTE_PORT，由服务器 Nginx 反代到公网域名。
#
# 所有参数均可用环境变量覆盖，配置文件放在 $FB_STATE_DIR/env.sh（不在本仓库内）。
set -u

STATE_DIR="${FB_STATE_DIR:-$HOME/.filbrowser}"
ENV_FILE="$STATE_DIR/env.sh"
[ -f "$ENV_FILE" ] && . "$ENV_FILE"

KEY="${FB_KEY:-$STATE_DIR/keys/id_rsa}"
HOST="${FB_SSH_HOST:-127.0.0.1}"
USER="${FB_SSH_USER:-root}"
PORT="${FB_PORT:-8787}"
REMOTE_PORT="${FB_REMOTE_PORT:-18787}"
LOG="${FB_LOG:-$STATE_DIR/tunnel.log}"
ERR_FILE="$STATE_DIR/tunnel.err"
# 绑定失败计数：供看门狗识别"远端存在残留会话"并触发清理
PORTBUSY_COUNT="$STATE_DIR/tunnel.portbusy"

mkdir -p "$(dirname "$LOG")"

while true; do
  echo "[$(date '+%F %T')] 建立隧道 $USER@$HOST (本地 $PORT -> 远端 $REMOTE_PORT)" >> "$LOG"
  ssh -N -T \
    -i "$KEY" \
    -o ControlMaster=no \
    -o ControlPath=none \
    -o IdentityAgent=none \
    -o StrictHostKeyChecking=accept-new \
    -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=20 \
    -o ServerAliveCountMax=3 \
    -o TCPKeepAlive=yes \
    -R "$REMOTE_PORT:127.0.0.1:$PORT" \
    "$USER@$HOST" >>"$LOG" 2>"$ERR_FILE"
  if [ -s "$ERR_FILE" ]; then
    sed 's/^/    /' "$ERR_FILE" >> "$LOG"
    # 远端端口被上一条残留会话占着：留下带时间戳的标记并累加计数，
    # 看门狗据此到远端清理残留会话，保活循环随后即可重连成功
    if grep -q "remote port forwarding failed" "$ERR_FILE" 2>/dev/null; then
      echo "[$(date '+%F %T')] 转发端口被占用（远端存在残留会话）" >> "$LOG"
      n="$(cat "$PORTBUSY_COUNT" 2>/dev/null || echo 0)"
      case "$n" in ''|*[!0-9]*) n=0 ;; esac
      echo $((n + 1)) > "$PORTBUSY_COUNT" 2>/dev/null || true
    fi
  fi
  rm -f "$ERR_FILE"
  echo "[$(date '+%F %T')] 隧道断开，5 秒后重连" >> "$LOG"
  sleep 5
done
