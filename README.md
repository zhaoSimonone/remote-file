# remote-file

> A self-hosted web file browser for remote machines.
> 零依赖 Node 服务，通过 SSH 反向隧道暴露到公网，像浏览本地文件夹一样浏览并安全重命名远端文件。

[![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

## 特性

- **受限写入**：文件读取保持只读，网页端支持重命名、新建文件夹、批量移动、批量复制、解压 ZIP 和下载，CLI 支持向白名单目录上传文件或文件夹；任何写入都不覆盖已有内容，同名时自动加 `-V1`、`-V2` 后缀
- **零依赖**：只用 Node.js 标准库，`git clone` 后直接 `node server.js` 即可运行
- **视频可拖动**：完整实现 HTTP Range（`206 Partial Content`），进度条可任意跳转
- **多格式预览**：图片、视频、音频、PDF、文本与代码
- **路径白名单**：只暴露显式配置的根目录，敏感目录默认屏蔽
- **常用目录收藏**：收藏保存在服务端（`$FB_STATE_DIR/favorites.json`），换设备、换浏览器看到同一份
- **令牌鉴权**：`?k=` / `X-FB-Token` / Cookie 三选一，支持令牌别名与随时轮换
- **开机自启**：macOS launchd 服务，隧道断连自动重连

## 快速开始

```bash
git clone git@github.com:zhaoSimonone/remote-file.git
cd remote-file
node server.js
```

服务默认监听 `127.0.0.1:8787`，令牌首次启动时生成并打印在控制台，同时写入 `~/.filbrowser/token`。

```bash
cat ~/.filbrowser/token
# curl 示例
curl -H "X-FB-Token: $(cat ~/.filbrowser/token)" http://127.0.0.1:8787/api/list
```

为避免令牌进入服务日志，启动输出只显示令牌来源；访问链接所需的令牌请通过
`cat ~/.filbrowser/token` 获取。

## CLI 命令

项目提供零依赖 Node.js CLI，用于在当前命令行查看远端文件目录、读取文本文件，并从当前电脑上传文件到被访问电脑：

```bash
# 当前项目目录直接运行
node bin/remote-file.js --help

# 或在项目目录执行 npm link 后使用 remote-file 命令
npm link
remote-file --help
```

配置远端站点和令牌：

```bash
export REMOTE_FILE_URL="https://remote.example.com/"
export REMOTE_FILE_TOKEN="<TOKEN>"
```

常用命令：

```bash
remote-file ls
remote-file ls Documents
remote-file tree --depth 3 Documents
remote-file cat Documents/README.md
remote-file ls --json

# 上传单个文件：目标参数是远端目录
remote-file upload ./video.mp4 /Users/simon/Downloads

# 上传文件夹：会保留 local-assets 这一层目录和内部结构
remote-file upload ./local-assets /Users/macbook/Desktop
```

也可以把站点地址中的 `?k=` 令牌直接交给 `--url`。上传默认拒绝覆盖已有目标文件；上传文件夹会递归上传普通文件并创建空目录，不支持符号链接和特殊文件。

## 安装依赖与验证

本项目运行时不需要第三方依赖，只需要 Node.js 18 或更高版本。当前仓库包含 `package.json` 主要用于注册 CLI 和执行检查：

```bash
node -v
npm install
npm run check
```

由于没有第三方依赖，`npm install` 不会安装额外运行库。验证本地服务：

```bash
FB_TOKEN="change-this-to-a-token-with-16-or-more-characters" \
FB_ROOTS="$HOME" \
node server.js
```

另开终端后执行：

```bash
REMOTE_FILE_URL="http://127.0.0.1:8787/" \
REMOTE_FILE_TOKEN="change-this-to-a-token-with-16-or-more-characters" \
node bin/remote-file.js ls
node bin/remote-file.js tree --depth 1
```

UI 方案稿位于 `designs/index.html`，它是独立的静态页面，不会修改正式页面。可以直接打开该文件，或运行：

```bash
python3 -m http.server 4173 --directory designs
```

然后访问 `http://127.0.0.1:4173/`，选择 A、B、C 三个方案查看。

## 配置

全部通过环境变量配置：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8787` | 本机监听端口 |
| `HOST` | `127.0.0.1` | 监听地址，仅本机时保持默认 |
| `FB_TOKEN` | 随机生成 | 访问令牌，指定后不再读取 token 文件 |
| `FB_TOKEN_ALIASES` | 空 | 访问令牌别名，多个别名用逗号分隔；别名也可用于 `?k=`、请求头和 Cookie |
| `FB_STATE_DIR` | `~/.filbrowser` | 运行时状态目录（令牌、收藏、密钥、日志） |
| `FB_ROOTS` | `$HOME:/Volumes` | 允许浏览的根目录，冒号分隔 |
| `FB_BASE_PATH` | 空 | 反代子路径，如 `/remote`。设置后服务端只响应该前缀下的路径 |
| `FB_FAVORITES_FILE` | `$FB_STATE_DIR/favorites.json` | 收藏列表的存放位置（权限 600） |
| `FB_MAX_EXTRACT_BYTES` | `2147483648`（2 GiB） | 单次解压后的总大小上限 |

## 访问令牌

令牌就是链接里的 `?k=` 参数，默认随机生成并持久化在 `~/.filbrowser/token`（权限 600），
**服务重启后保持不变**。

可通过 `FB_TOKEN_ALIASES` 配置额外的访问凭据，多个值用逗号分隔。知道别名即可访问文件，
请按密码保管；修改主令牌不会撤销别名。要撤销别名，请从运行时配置中移除并重新安装服务。

可以在页面右上角的 ⚙️ 设置面板中查看和修改：

- 修改后立即写入磁盘并生效，使用旧主令牌的链接失效
- 轮换接口 `POST /api/token` 需携带当前有效令牌（`X-FB-Token` 头），
  服务端校验长度（≥16 字符）与字符集后才接受
- 令牌文件是唯一的持久化来源；删除文件后重启会生成新令牌，旧链接随之失效

设置面板同时提供当前访问地址的一键复制，方便收藏。

## 网页端文件操作

网页端支持以下受保护的写入操作：

- 在当前目录新建文件夹
- 勾选当前目录或搜索结果中的条目，跨目录保留选择后批量移动
- 勾选条目后批量复制到指定文件夹，源文件保留不动
- 重命名当前目录中的文件或文件夹
- 解压 ZIP 压缩包，默认解压到压缩包所在的目录，也可以改成其他允许的目录

移动操作只接受允许根目录下的真实文件或文件夹，禁止符号链接、越界路径、移动允许根目录、移动目录到自身或子目录，以及覆盖已有目标。移动前会检查全部源路径和目标路径；发生底层错误时，响应会返回已经完成的条目。

`POST /api/move` 与 `/api/rename`、`/api/token` 一样，只接受 `Content-Type: application/json`，并且必须显式携带有效令牌（仅凭 Cookie 访问会被拒绝），以挡住跨站"简单请求"形态的 CSRF。请求体形如 `{"paths":["/绝对/路径/a"],"destination":"/绝对/目标目录"}`，`paths` 最多 100 项。

`POST /api/copy` 的鉴权与护栏和移动完全一致，区别是源文件保留：先复制到目标目录下的隐藏暂存名，成功后再改名为最终文件名，中途失败不会留下半截文件。目标已存在时不覆盖，自动换成 `xxx-V1`、`xxx-V2` 这样的新名字（文件的后缀加在扩展名之前，文件夹直接追加）。行内按钮"⧉ 路径"复制的是完整路径，复制文件请用工具栏的"复制到"。

`POST /api/extract` 的鉴权与护栏和复制一致，只支持 ZIP（store 与 deflate，由 Node 自带的 zlib 解压，不依赖系统命令）。默认解压到压缩包所在的目录，也可以用 `destination` 指定其他目录；同样先解压到目标目录里的暂存目录，全部成功后再逐个改成最终名字，中途失败不留半截文件，同名条目按 `-V1`、`-V2` 规则改名。压缩包里的绝对路径、盘符和 `..` 穿越在动磁盘之前就整包拒绝；符号链接、特殊文件和会落到屏蔽名单里的条目跳过不创建，并在响应的 `skipped` 里如实报告。解压后的总大小默认上限 2 GiB，单个压缩包最多 20000 个条目。

移动、复制与重命名共用同一把屏蔽名单尺子：含有受保护子目录的目录（例如 `~/Library`）整体移动或复制后，原本被屏蔽的 `~/Library/Keychains` 会变成新路径下的 `Keychains` 而重新变得可读，因此这类目录既不允许改名，也不允许被搬走或复制。

## 对外暴露

服务默认只监听本机，需要通过 SSH 反向隧道交给服务器上的 Nginx 反代：

```
浏览器 → https://your-domain.com (远端 Nginx :443)
       → 127.0.0.1:18787        (远端反向转发端口)
       → 127.0.0.1:8787        (本机 remote-file)
```

隧道脚本见 `deploy/tunnel.sh`，Nginx 配置示例：

```nginx
location / {
    proxy_pass http://127.0.0.1:18787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Range $http_range;
    proxy_set_header If-Range $http_if_range;
    proxy_buffering off;          # 视频拖动必须关闭缓冲
    proxy_read_timeout 300s;
}
```

### 独立子域名（推荐）

独立域名最简单，服务端无需 `FB_BASE_PATH`，Nginx 直接反代到反向隧道端口：

```nginx
server {
    listen 443 ssl;
    server_name remote.example.com;

    ssl_certificate     /etc/letsencrypt/live/remote.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/remote.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:18787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Range $http_range;
        proxy_set_header If-Range $http_if_range;
        proxy_buffering off;
        proxy_read_timeout 300s;
    }
}
```

### 挂在已有站点的子路径下

若要挂到已有域名下（如 `https://tools.example.com/remote`），
需要在服务端设置 `FB_BASE_PATH`，并在 Nginx 中把子路径放在 SPA 的 `location /` **之前**：

```nginx
location = /remote { return 301 /remote/; }

location /remote/ {
    proxy_pass http://127.0.0.1:18787/remote/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Range $http_range;
    proxy_set_header If-Range $http_if_range;
    proxy_buffering off;
    proxy_read_timeout 300s;
}
```

> 若目标站点是 SPA（带 `try_files ... /index.html`），`/remote` 必须显式声明，
> 否则会被 SPA 的前端路由接管。

## 安装为系统服务（macOS）

```bash
./deploy/install.sh
```

脚本会把代码安装到 `$FB_STATE_DIR`、生成配置模板、注册 launchd 开机自启服务。
运行时状态（令牌、SSH 私钥、日志）始终留在本地，不进入版本库。

`install.sh` 会读取 `$FB_STATE_DIR/env.sh`，并把其中的 `FB_ROOTS`、`FB_BASE_PATH`
等变量写入 launchd 的 `EnvironmentVariables`，保证配置只维护一处。

修改配置后重新执行 `install.sh` 即可生效。

### 访问电脑与被访问电脑

本文固定使用两个角色名称：

```text
┌──────────────────────┐       HTTPS       ┌────────────────────────┐
│ 访问电脑：M3         │ ─────────────────> │ 中转服务器             │
│                      │                   │ Nginx :443             │
│ 浏览器或 remote-file │                   │ 反代到 127.0.0.1:18787 │
│ CLI                  │                   └───────────┬────────────┘
└──────────────────────┘                               │
                                                       │ SSH 反向隧道
                                                       │ -R 18787:127.0.0.1:8787
                                           ┌───────────▼────────────┐
                                           │ 被访问电脑：M4 Pro     │
                                           │ remote-file 服务       │
                                           │ 本机 127.0.0.1:8787    │
                                           │ 实际要浏览的文件        │
                                           └────────────────────────┘
```

- **访问电脑**：打开网页或运行 CLI 的电脑。本例是 M3，不需要运行 `server.js` 或 SSH 隧道。
- **被访问电脑**：提供文件的电脑。本例是 M4 Pro，需要运行 remote-file 服务和 SSH 反向隧道。
- **中转服务器**：只负责 HTTPS 反代和 SSH 隧道入口，不保存被访问电脑的文件。

配置完成后，在访问电脑 M3 上打开 `https://remote.example.com/?k=<令牌或别名>`，
看到的是被访问电脑 M4 Pro 的 `FB_ROOTS` 目录。

1. **被访问电脑 M4 Pro：准备配置。** 确认已安装 Node.js 18+，并有一把可免交互登录中转服务器的 SSH 私钥。创建或编辑 `~/.filbrowser/env.sh`（文件权限 `600`），按实际情况填写。找不到可用私钥时先停止配置。私钥、配置和令牌均不要提交 Git。

   ```bash
   FB_SSH_HOST="relay.example.com"
   FB_SSH_USER="your-ssh-user"
   FB_KEY="/absolute/path/to/your/private-key"
   FB_PORT=8787
   FB_REMOTE_PORT=18787
   FB_ROOTS="$HOME/Desktop"
   FB_TOKEN_ALIASES=""
   FB_PUBLIC_URL="https://remote.example.com"
   ```

   `FB_KEY` 填私钥的实际路径，不填私钥内容。`FB_ROOTS` 只列需要共享的目录，多个目录用冒号分隔。若需沿用 `?k=` 别名链接，在被访问电脑上填写原有的保密别名；别名已公开则应换新。留空时使用被访问电脑自己的主令牌。`FB_PUBLIC_URL` 可留空；填了之后部署脚本会在隧道建立后额外做一次公网探测，确认整条链路（反向隧道 → Nginx → 应用）确实通。

2. **释放其他被访问电脑的已有隧道（仅当端口已被占用）。** 如果中转服务器的 `18787` 端口当前仍被另一台被访问电脑占用，在那台电脑上执行以下命令。若没有其他电脑使用该端口，则不要执行这一步。

   ```bash
   launchctl bootout "gui/$(id -u)/com.remote-file.tunnel" 2>/dev/null || true
   ```

3. **被访问电脑 M4 Pro：启动并验证。** 在 `remote-file` 仓库根目录运行 `bash deploy/install.sh`。脚本会等待本地服务与反向隧道真正就绪后才返回，隧道不通会直接报错退出而不是"看起来部署成功"。然后在访问电脑 M3 的浏览器打开 `https://remote.example.com/?k=<令牌或别名>`（替换域名和凭据），确认能看到一个仅存在于 M4 Pro 共享目录里的文件。仅能打开首页不代表连接到了正确的电脑。

   无法访问时，在 M4 Pro 查看 `~/.filbrowser/server.log` 和 `~/.filbrowser/tunnel.log`。若提示 `remote port forwarding failed`，说明中转服务器上还留着上一条 SSH 会话在监听 `FB_REMOTE_PORT`（客户端退出后服务端不一定立刻回收该监听套接字），新连接因此绑不上。部署脚本与看门狗都会自动识别并结束这类残留会话：隧道脚本会记录绑定失败计数，看门狗（每 60 秒巡检）发现计数增加且本地确实还没绑上时，就到中转服务器上结束占用端口的会话，保活循环随即重连成功。同时确认 `FB_REMOTE_PORT` 与 Nginx 的上游端口一致。被访问电脑 M4 Pro 需要保持唤醒并联网。

## 安全边界

- 文件读取接口仅允许 `GET` / `HEAD`，重命名、创建目录和上传接口仅接受已鉴权的 `POST`
- 写接口不接受仅来自 Cookie 的凭据，必须显式携带 `X-FB-Token` 头或 `?k=` 查询参数。
  Cookie 由浏览器自动带上，跨站表单即可触发写操作，因此写操作一律要求显式令牌
- 写接口的方法校验在鉴权之后执行，未授权访问返回 `401` 而不是 `405`，不暴露接口是否存在
- 重命名只接受当前目录内的单个名称，禁止路径分隔符、符号链接、敏感路径和已有目标
- 重命名只允许在当前目录内改名，且目录本身及其子树都不得包含被屏蔽的路径：
  把 `~/Library` 改名会让 `~/Library/Keychains` 脱离屏蔽范围，因此这类改名一律拒绝
- 路径校验统一使用 `realpath` 规范化后的结果。APFS 默认大小写不敏感，而屏蔽名单按绝对路径
  比较，因此 `~/Library/keychains` 这类大小写变体同样会被拦截
- 上传只允许写入 `FB_ROOTS` 内的安全目录；使用同目录临时文件完成后再原子创建目标文件，默认拒绝覆盖
- 单次上传有大小上限，默认 2 GiB，可用 `FB_MAX_UPLOAD_BYTES` 调整，避免公网服务被写满磁盘
- 解压只支持 ZIP；压缩包里的绝对路径、盘符与 `..` 穿越一律整包拒绝，符号链接和特殊文件跳过不创建
- 解压后的总大小有上限，默认 2 GiB，可用 `FB_MAX_EXTRACT_BYTES` 调整；单个压缩包最多 20000 个条目
- 令牌轮换接口 `POST /api/token` 需携带当前有效令牌，并校验长度与字符集
- 路径必须落在 `FB_ROOTS` 之内，否则 `403`
- 默认屏蔽：`~/.ssh` `~/.aws` `~/.gnupg` `~/.kube` `~/.docker` `~/.minimax` `~/.config`
  `~/.password-store` `~/Library/Keychains` `~/Library/Application Support/com.apple.TCC`
  `/etc` `/private/etc` `/private/var/db` `/System`
- 软链接经 `realpath` 二次校验，防止越界
- 服务默认只监听 `127.0.0.1`，不直接暴露公网

## 实现要点

**macOS TCC 与同步 I/O**：macOS 对 `~/Desktop`、`~/Documents`、`~/Downloads` 等目录有 TCC 保护。
守护进程访问这些目录时，同步调用（如 `fs.realpathSync`）会阻塞等待授权弹窗，
**冻结整个 Node 事件循环**，导致单个请求拖垮全部服务。

本服务的做法是路径解析、目录列举、文件 stat 全部使用异步 API，并对所有文件系统操作
分级加超时（目录 15s / 属性 8s / 文件 30s）。因此即便遇到权限阻塞，服务整体始终可用。

## 目录结构

```
server.js          文件服务（零依赖，读取与受限重命名）
public/            前端界面
deploy/install.sh  安装脚本，注册 launchd 服务
deploy/tunnel.sh   SSH 反向隧道保活脚本
```

运行时目录（`~/.filbrowser`）不属于本仓库，包含：令牌、SSH 私钥、日志、已安装的代码。

## License

MIT
