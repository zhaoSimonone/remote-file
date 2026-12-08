#!/bin/bash
# 隧道状态检查的公共函数，供 install.sh 与 watchdog.sh 复用。
#
# 只定义函数、不执行任何动作。调用方需先设置：
#   REMOTE_PORT 远端反向转发端口
# 可选：
#   SSH_HOST    反向隧道对端地址
#   SSH_USER    登录用户名
#   SSH_KEY     SSH 私钥路径
#
# 判断"隧道是否连通"以本地为准：
# ssh 带了 ExitOnForwardFailure=yes，绑定失败会立刻退出（通常不到 1 秒），
# 而绑定成功的进程会一直挂着。因此本地还活着的 ssh 进程年龄超过几秒，
# 就说明它已经成功绑定、隧道是通的 —— 不需要为此多开一条 SSH 连接。
#
# 远端检查只在出问题时才用：客户端被 kill 后，服务端不一定立刻回收反向转发
# 留下的监听套接字，端口被"孤儿会话"占着，新连接就一直
# "remote port forwarding failed for listen port N"，站点不可达。

# 远端会话超过这个秒数才视为"可能是残留会话"。
# 注意：正常的隧道连接跑久了也会变老，所以这只是辅助条件，
# 真正的判据是本地是否已经绑定成功。
STALE_AGE="${FB_TUNNEL_STALE_AGE:-120}"

# 本地隧道 ssh 进程是否已经成功绑定（存活超过 8 秒即视为已绑定）
#
# 注意：macOS 的 ps 不支持 Linux 的 etimes 关键字（会报 keyword not found），
# 这里用 BSD 的 etime（形如 [[dd-]hh:]mm:ss）并自己换算成秒数。
tunnel_local_bound() {
  ps -eo etime=,command= 2>/dev/null \
    | grep "[s]sh -N -T" \
    | grep -- "-R ${REMOTE_PORT}" \
    | awk '
        function to_secs(t,   a, n, d, h, m, s) {
          n = split(t, a, /[-:]/)
          if (n == 2) return a[1] * 60 + a[2]
          if (n == 3) return a[1] * 3600 + a[2] * 60 + a[3]
          if (n == 4) return a[1] * 86400 + a[2] * 3600 + a[3] * 60 + a[4]
          return 0
        }
        { if (to_secs($1) > 8) found = 1 }
        END { exit !found }
      '
}

# 隧道当前是否可用
tunnel_connected() {
  tunnel_local_bound
}

# 在远端执行一条命令（仅用于检查，不建立转发）
remote_ssh() {
  ssh -i "$SSH_KEY" \
    -o ConnectTimeout=10 \
    -o BatchMode=yes \
    -o StrictHostKeyChecking=accept-new \
    "$SSH_USER@$SSH_HOST" "$1" 2>/dev/null
}

# 输出持有远端端口的 sshd 会话已运行时长（秒）；端口无人监听则输出空
# 先用普通 ss（本用户自己的 sshd 就能看到），必要时再退回 sudo -n
remote_holder_age() {
  remote_ssh "p=\$( ss -ltnp 2>/dev/null | grep ':${REMOTE_PORT}' | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2 ); if [ -z \"\$p\" ]; then p=\$( sudo -n ss -ltnp 2>/dev/null | grep ':${REMOTE_PORT}' | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2 ); fi; if [ -n \"\$p\" ]; then ps -o etimes= -p \"\$p\" 2>/dev/null | tr -d ' '; fi"
}

# 结束持有远端端口的会话（正常情况下是残留的孤儿会话）
remote_kill_holder() {
  remote_ssh "for p in \$( ss -ltnp 2>/dev/null | grep ':${REMOTE_PORT}' | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u ); do kill \"\$p\" 2>/dev/null || sudo -n kill \"\$p\" 2>/dev/null || true; done"
}
