# remote-file

> A read-only, self-hosted web file browser for remote machines.
> 零依赖 Node 服务，通过 SSH 反向隧道暴露到公网，像浏览本地文件夹一样浏览远端机器的文件。

[![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

## 特性

- **只读**：服务端仅实现 `GET` / `HEAD`，没有任何写入、移动、删除接口
- **零依赖**：只用 Node.js 标准库，`git clone` 后直接 `node server.js` 即可运行
- **视频可拖动**：完整实现 HTTP Range（`206 Partial Content`），进度条可任意跳转
- **多格式预览**：图片、视频、音频、PDF、文本与代码
- **路径白名单**：只暴露显式配置的根目录，敏感目录默认屏蔽
- **令牌鉴权**：`?k=` / `X-FB-Token` / Cookie 三选一，支持随时轮换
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
curl "http://127.0.0.1:8787/api/list?p=/Users/macbook&k=<TOKEN>"
```

## 配置

全部通过环境变量配置：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8787` | 本机监听端口 |
| `HOST` | `127.0.0.1` | 监听地址，仅本机时保持默认 |
| `FB_TOKEN` | 随机生成 | 访问令牌，指定后不再读取 token 文件 |
| `FB_STATE_DIR` | `~/.filbrowser` | 运行时状态目录（令牌、密钥、日志） |
| `FB_ROOTS` | `$HOME:/Volumes` | 允许浏览的根目录，冒号分隔 |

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

## 安装为系统服务（macOS）

```bash
./deploy/install.sh
```

脚本会把代码安装到 `$FB_STATE_DIR`、生成配置模板、注册 launchd 开机自启服务。运行时状态（令牌、SSH 私钥、日志）始终留在本地，不进入版本库。

## 安全边界

- 仅允许 `GET` / `HEAD`，其余方法返回 `405`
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
server.js          只读文件服务（零依赖）
public/            前端界面
deploy/install.sh  安装脚本，注册 launchd 服务
deploy/tunnel.sh   SSH 反向隧道保活脚本
```

运行时目录（`~/.filbrowser`）不属于本仓库，包含：令牌、SSH 私钥、日志、已安装的代码。

## License

MIT
