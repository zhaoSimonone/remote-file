#!/bin/bash
# remote-file 看门狗
#
# 覆盖两类故障：
#
# 1) 本地服务：node 由 workbuddy 管理，升级时会把旧版本目录改名为 .<版本>.deleting.* 再装入新版本。
#    正在运行的 remote-file 进程仍跑着那个已被改名的二进制，macOS 解析不到它的可执行路径，
#    tccd 会判定进程身份不明，从而拒绝它访问 ~/Desktop、~/Documents、~/Downloads（EPERM）。
#    检测到"运行中的二进制路径已失效"时自动重启服务，换用新版本。
#    plist 里的启动路径是稳定包装脚本 ~/.filbrowser/bin/node，重启后会自动解析到最新的 node。
#
# 2) 反向隧道：远端服务器上若残留着上一条 SSH 会话仍在监听 FB_REMOTE_PORT，
#    本机的新连接就一直 "remote port forwarding failed for listen port N"，
#    隧道保活循环反复重试失败，站点不可达。这与部署无关（休眠、换网络、
#    服务端 sshd 不回收死会话都会触发），所以要在这里持续自愈：
#    tunnel.sh 每次绑定失败都会累加一个计数器，看门狗发现计数增加就说明
#    出现新的绑定失败，此时到远端结束那条例会话，保活循环会在 5 秒内重连。
#
# 只处理这两种明确的故障：服务未运行时不做任何事（launchd 的 KeepAlive 负责重启，
# 而用户主动 bootout 的场景不应该被看门狗强行拉起）。
set -u

STATE_DIR="${FB_STATE_DIR:-$HOME/.filbrowser}"
LABEL="com.remote-file.server"
LOG="$STATE_DIR/watchdog.log"
HEARTBEAT="$STATE_DIR/watchdog.last"
PORTBUSY_COUNT="$STATE_DIR/tunnel.portbusy"
SEEN_COUNT="$STATE_DIR/watchdog.portbusy.seen"

# 心跳：记录最近一次巡检时间，便于确认看门狗确实在跑
date +%s > "$HEARTBEAT" 2>/dev/null || true

# 读取运行时配置（隧道地址、端口等）
if [ -f "$STATE_DIR/env.sh" ]; then
  # shellcheck disable=SC1091
  . "$STATE_DIR/env.sh"
fi
SSH_HOST="${FB_SSH_HOST:-}"
SSH_USER="${FB_SSH_USER:-}"
SSH_KEY="${FB_KEY:-$STATE_DIR/keys/id_rsa}"
REMOTE_PORT="${FB_REMOTE_PORT:-18787}"

# 公共的远端检查函数
if [ -f "$STATE_DIR/tunnel-check.sh" ]; then
  # shellcheck disable=SC1091
  . "$STATE_DIR/tunnel-check.sh"
fi

# ---- 1) 本地服务：运行中的二进制路径是否失效 ----
pid="$(launchctl list 2>/dev/null | awk -v l="$LABEL" '$3==l {print $1}')"
if [ -n "$pid" ] && [ "$pid" != "-" ]; then
  # comm= 输出的是可执行文件完整路径，用 sed 去空白以免路径含空格时被截断
  exe="$(ps -o comm= -p "$pid" 2>/dev/null | head -1 | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  if [ -n "$exe" ] && [ ! -e "$exe" ]; then
    echo "[$(date '+%F %T')] 运行中的二进制路径已失效: ${exe}，重启 ${LABEL}" >> "$LOG"
    launchctl kickstart -k "gui/$(id -u)/${LABEL}" >> "$LOG" 2>&1
  fi
fi

# ---- 2) 反向隧道：远端残留会话导致绑定失败 ----
if [ -n "$SSH_HOST" ] && [ -n "$SSH_KEY" ] && [ -f "$SSH_KEY" ] && command -v remote_holder_age >/dev/null 2>&1; then
  cur="$(cat "$PORTBUSY_COUNT" 2>/dev/null || echo 0)"
  case "$cur" in ''|*[!0-9]*) cur=0 ;; esac
  seen="$(cat "$SEEN_COUNT" 2>/dev/null || echo 0)"
  case "$seen" in ''|*[!0-9]*) seen=0 ;; esac

  if [ "$cur" -gt "$seen" ]; then
    echo "$cur" > "$SEEN_COUNT" 2>/dev/null || true
    # 只有在我们确实还没绑上、而远端端口却被人占着时，那才是残留会话；
    # 若本地 ssh 已经绑定成功，那正是刚重连好的隧道，不能误杀
    if ! tunnel_local_bound; then
      age="$(remote_holder_age)"
      if [ -n "$age" ] && [ "$age" -ge "$STALE_AGE" ]; then
        echo "[$(date '+%F %T')] 隧道绑定失败（远端残留会话 ${age}s），结束该会话" >> "$LOG"
        remote_kill_holder >> "$LOG" 2>&1
      fi
    fi
  fi
fi

exit 0
