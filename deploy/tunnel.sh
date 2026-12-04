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
    "$USER@$HOST" >> "$LOG" 2>&1
  echo "[$(date '+%F %T')] 隧道断开，5 秒后重连" >> "$LOG"
  sleep 5
done
