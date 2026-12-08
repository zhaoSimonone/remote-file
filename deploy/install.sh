#!/bin/bash
# remote-file 安装脚本
#
#   ./deploy/install.sh          安装到 $FB_STATE_DIR 并注册 launchd 开机自启
#
# 运行时状态（令牌、密钥、日志）全部放在 $FB_STATE_DIR，不会进入本仓库。
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_DIR="${FB_STATE_DIR:-$HOME/.filbrowser}"
NODE_BIN="${FB_NODE_BIN:-$(command -v node || true)}"

# 读取运行时配置（令牌、端口、基路径等）
ENV_FILE="$STATE_DIR/env.sh"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

# env.sh 使用 FB_PORT 表示本地文件服务端口，Node 服务使用 PORT。
PORT="${PORT:-${FB_PORT:-8787}}"
HOST="${HOST:-127.0.0.1}"

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "错误：找不到 node，需要 Node.js 18+" >&2
  exit 1
fi

echo "==> 安装到 $STATE_DIR"
mkdir -p "$STATE_DIR/keys" "$STATE_DIR/LaunchAgents"
chmod 700 "$STATE_DIR"

# 复制服务端代码与前端资源
cp "$SRC_DIR/server.js" "$STATE_DIR/server.js"
rm -rf "$STATE_DIR/public"
cp -R "$SRC_DIR/public" "$STATE_DIR/public"

# 隧道脚本是否发生变化：没变化且隧道当前正常时就不重启隧道。
# 重启会掐断一条健康连接，而远端不一定立刻回收反向转发留下的监听套接字，
# 反而可能把好好的站点搞挂。隧道脚本变了或隧道已经不可用时才重启。
TUNNEL_CHANGED=1
if [ -f "$STATE_DIR/tunnel.sh" ] && cmp -s "$SRC_DIR/deploy/tunnel.sh" "$STATE_DIR/tunnel.sh"; then
  TUNNEL_CHANGED=0
fi

cp "$SRC_DIR/deploy/tunnel.sh" "$STATE_DIR/tunnel.sh"
cp "$SRC_DIR/deploy/tunnel-check.sh" "$STATE_DIR/tunnel-check.sh"
cp "$SRC_DIR/deploy/watchdog.sh" "$STATE_DIR/watchdog.sh"
chmod +x "$STATE_DIR/tunnel.sh" "$STATE_DIR/watchdog.sh"
chmod 600 "$STATE_DIR/tunnel-check.sh"

# 首次安装生成配置模板
if [ ! -f "$STATE_DIR/env.sh" ]; then
  cat > "$STATE_DIR/env.sh" <<'EOF'
# remote-file 运行时配置（本地私密配置，不要提交 Git）
# FB_SSH_HOST   反向隧道对端服务器地址
# FB_SSH_USER   登录用户名
# FB_KEY        SSH 私钥绝对路径
# FB_PORT       本机服务端口
# FB_REMOTE_PORT 服务器端反向转发端口
# FB_ROOTS      允许浏览的根目录，冒号分隔
# FB_TOKEN_ALIASES 访问令牌别名，逗号分隔
# FB_PUBLIC_URL 部署后用于端到端探测的公网地址，可留空
FB_SSH_HOST=example.com
FB_SSH_USER=ubuntu
FB_KEY=
FB_PORT=8787
FB_REMOTE_PORT=18787
FB_ROOTS=
FB_PUBLIC_URL=
EOF
  chmod 600 "$STATE_DIR/env.sh"
  echo "    已生成配置模板：$STATE_DIR/env.sh（请填写后重启服务）"
fi

echo "==> 注册 launchd 服务"
# 把运行时配置注入 launchd 环境变量
PLIST_ENV=""
for key in FB_ROOTS FB_BASE_PATH FB_TOKEN FB_TOKEN_ALIASES FB_STATE_DIR PORT HOST; do
  val="${!key:-}"
  [ -n "$val" ] && PLIST_ENV="$PLIST_ENV    <key>$key</key>
    <string>$val</string>
"
done

cat > "$STATE_DIR/LaunchAgents/com.remote-file.server.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.remote-file.server</string>
    <key>ProgramArguments</key>
    <array>
        <string>$NODE_BIN</string>
        <string>$STATE_DIR/server.js</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
$PLIST_ENV    </dict>
    <key>WorkingDirectory</key>
    <string>$STATE_DIR</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>$STATE_DIR/server.log</string>
    <key>StandardErrorPath</key>
    <string>$STATE_DIR/server.log</string>
</dict>
</plist>
EOF

cat > "$STATE_DIR/LaunchAgents/com.remote-file.tunnel.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.remote-file.tunnel</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>$STATE_DIR/tunnel.sh</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>$STATE_DIR/tunnel.log</string>
    <key>StandardErrorPath</key>
    <string>$STATE_DIR/tunnel.log</string>
</dict>
</plist>
EOF

cat > "$STATE_DIR/LaunchAgents/com.remote-file.watchdog.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.remote-file.watchdog</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>$STATE_DIR/watchdog.sh</string>
    </array>
    <key>StartInterval</key>
    <integer>60</integer>
    <key>RunAtLoad</key>
    <false/>
    <key>StandardOutPath</key>
    <string>$STATE_DIR/watchdog.log</string>
    <key>StandardErrorPath</key>
    <string>$STATE_DIR/watchdog.log</string>
</dict>
</plist>
EOF

SSH_HOST="${FB_SSH_HOST:-}"
SSH_USER="${FB_SSH_USER:-}"
SSH_KEY="${FB_KEY:-}"
REMOTE_PORT="${FB_REMOTE_PORT:-18787}"
PUBLIC_URL="${FB_PUBLIC_URL:-}"
SERVER_TIMEOUT="${FB_SERVER_READY_TIMEOUT:-30}"
TUNNEL_TIMEOUT="${FB_TUNNEL_READY_TIMEOUT:-120}"

# 远端检查的公共函数（与看门狗共用同一份）
# shellcheck disable=SC1091
. "$STATE_DIR/tunnel-check.sh"

launchctl bootout "gui/$(id -u)/com.remote-file.server" 2>/dev/null || true
launchctl bootout "gui/$(id -u)/com.remote-file.watchdog" 2>/dev/null || true
sleep 1
launchctl bootstrap "gui/$(id -u)" "$STATE_DIR/LaunchAgents/com.remote-file.server.plist"
launchctl bootstrap "gui/$(id -u)" "$STATE_DIR/LaunchAgents/com.remote-file.watchdog.plist"

# ---------------------------------------------------------------------------
# 就绪检查
#
# 部署不能"跑完就算成功"。三处必须确认：
#
# 1. 本地服务：server.js 语法错误或启动失败时，launchd 会反复重启，
#    但脚本照样返回 0，部署看起来是成功的。
#
# 2. 隧道：重启隧道会掐断原有连接。若远端服务器上残留着上一条 SSH 会话
#    仍在监听 FB_REMOTE_PORT，客户端被 kill 后服务端不一定立刻回收该监听
#    套接字，新连接就会一直 "remote port forwarding failed for listen port N"，
#    站点直接不可达，而且保活循环只会不停地重试失败。
#    这里主动识别并结束这类残留会话，再等隧道真正建立。
#
# 3. 隧道脚本没变且隧道当前正常时，根本不重启隧道 —— 少掐一次连接，
#    就少制造一个残留会话的机会。
# ---------------------------------------------------------------------------

wait_local_server() {
  local deadline=$(( $(date +%s) + SERVER_TIMEOUT ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if curl -s -o /dev/null --max-time 2 "http://$HOST:$PORT/" >/dev/null 2>&1; then
      echo "    本地服务已就绪 http://$HOST:$PORT/"
      return 0
    fi
    sleep 1
  done
  return 1
}

# 等待隧道建立：
#   - 本地 ssh 进程已绑定（存活超过 8 秒）→ 隧道已通
#   - 我们绑不上、而远端端口却有人监听 → 那是一条例残留会话，清掉它再等
wait_tunnel_ready() {
  local deadline=$(( $(date +%s) + TUNNEL_TIMEOUT ))
  local cleaned=0
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if tunnel_local_bound; then
      echo "    隧道已建立"
      return 0
    fi
    age="$(remote_holder_age)"
    if [ -n "$age" ] && [ "$age" -ge "$STALE_AGE" ] && [ "$cleaned" -eq 0 ]; then
      echo "    清理远端残留会话（已运行 ${age}s）"
      remote_kill_holder
      cleaned=1
    fi
    sleep 3
  done
  return 1
}

echo "==> 检查服务状态"
if ! wait_local_server; then
  echo "错误：本地服务在 ${SERVER_TIMEOUT}s 内没有就绪" >&2
  echo "      详见 $STATE_DIR/server.log" >&2
  exit 1
fi

if [ -n "$SSH_HOST" ] && [ -n "$SSH_KEY" ] && [ -f "$SSH_KEY" ]; then
  # 隧道脚本没变且当前隧道正常 → 不重启，保留这条健康连接
  TUNNEL_RESTART=1
  if [ "$TUNNEL_CHANGED" -eq 0 ] && tunnel_connected; then
    TUNNEL_RESTART=0
  fi

  if [ "$TUNNEL_RESTART" -eq 0 ]; then
    # 隧道脚本没变且隧道当前可用：完全不碰这个 launchd 任务，
    # 保留那条健康连接，避免制造新的残留会话
    echo "==> 隧道未变化且当前正常，保持现有连接（不重启）"
  else
    echo "==> 重启隧道并等待就绪"
    launchctl bootout "gui/$(id -u)/com.remote-file.tunnel" 2>/dev/null || true
    sleep 1
    launchctl bootstrap "gui/$(id -u)" "$STATE_DIR/LaunchAgents/com.remote-file.tunnel.plist"
  fi

  echo "==> 等待隧道就绪"
  if wait_tunnel_ready; then
    if [ -n "$PUBLIC_URL" ]; then
      code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$PUBLIC_URL/" 2>/dev/null || echo 000)"
      echo "    公网探测 $PUBLIC_URL → HTTP $code"
      case "$code" in
        000) echo "警告：公网地址没有响应，请检查反向代理与 Nginx 配置" >&2 ;;
      esac
    fi
  else
    echo "错误：隧道在 ${TUNNEL_TIMEOUT}s 内没有建立" >&2
    echo "      详见 $STATE_DIR/tunnel.log" >&2
    exit 1
  fi
else
  echo "    未配置 SSH 隧道（FB_SSH_HOST / FB_KEY），跳过隧道检查"
fi

echo "==> 完成"
echo "    服务日志：tail -f $STATE_DIR/server.log"
echo "    隧道日志：tail -f $STATE_DIR/tunnel.log"
echo "    访问令牌：cat $STATE_DIR/token"
