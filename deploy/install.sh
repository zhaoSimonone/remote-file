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
cp "$SRC_DIR/deploy/tunnel.sh" "$STATE_DIR/tunnel.sh"
chmod +x "$STATE_DIR/tunnel.sh"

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
FB_SSH_HOST=example.com
FB_SSH_USER=ubuntu
FB_KEY=
FB_PORT=8787
FB_REMOTE_PORT=18787
FB_ROOTS=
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

launchctl bootout "gui/$(id -u)/com.remote-file.server" 2>/dev/null || true
launchctl bootout "gui/$(id -u)/com.remote-file.tunnel" 2>/dev/null || true
sleep 1
launchctl bootstrap "gui/$(id -u)" "$STATE_DIR/LaunchAgents/com.remote-file.server.plist"
launchctl bootstrap "gui/$(id -u)" "$STATE_DIR/LaunchAgents/com.remote-file.tunnel.plist"

sleep 3
echo "==> 完成"
echo "    服务日志：tail -f $STATE_DIR/server.log"
echo "    隧道日志：tail -f $STATE_DIR/tunnel.log"
echo "    访问令牌：cat $STATE_DIR/token"
