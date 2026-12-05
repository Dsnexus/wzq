# 弈 · 3D 五子棋

局域网 / 云端双人对战的 3D 五子棋。零 npm 依赖——服务端只用 Node.js 内置模块，前端只用 Three.js（本地自带，无需 CDN），贴图与音效全部程序化生成。

```
npm start          # 启动（默认局域网模式，自动打开浏览器）
npm test           # 服务端协议端到端测试（需 Node ≥ 22）
npm run build:exe  # 打包成单文件 exe（需 Node ≥ 26）
```

## 玩法

- **同屏双人**：一台设备轮流落子。
- **局域网对战**：一方「创建房间」，另一方在同一 Wi-Fi 下「扫描加入」或输入 `IP:端口` 直连。
- **云端对战**：部署到云服务器后，双方打开网址；一方创建房间，把 4 位房号或邀请链接发给对方即可开战。

支持：悔棋 / 求和 / 认输 / 再来一局（自动换色）/ 聊天快捷短语 / 断线 30 秒内重连恢复 / 手机触屏。

## 两种运行形态

| | 桌面 / 局域网（默认） | 云服务器公开模式 |
|---|---|---|
| 启动 | `node server/main.js` | `node server/main.js --public`（或 `WZQ_PUBLIC=1`） |
| 房间 | 同一时间一个房间 | 多房间并存（上限 200，`--max-rooms` 调整源码常量） |
| 加入方式 | UDP 扫描 / IP:端口 | 4 位房号 / 邀请链接 `https://域名/?room=房号` |
| 管理 API | 仅本机页面可调用 | 任何人可建房；关房需房主令牌 |
| 自动退出 | exe 形态页面全关即退出 | 常驻运行 |

## 云服务器部署

任何能装 Node.js 的服务器都行（≥ 18，推荐 20/22 LTS）。项目没有 `node_modules`，整目录上传即可。

### 1. 上传并启动

```bash
# 本地打包（排除 .zwork / dist）
tar --exclude=.zwork --exclude=dist -czf wzq.tgz .
# 上传到服务器后解压，直接启动测试
node server/main.js --public --port 3000
# 浏览器访问 http://服务器IP:3000 验证，Ctrl+C 停止
```

### 2. 常驻运行（systemd 示例）

`/etc/systemd/system/wzq.service`：

```ini
[Unit]
Description=wzq 3D gomoku
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/wzq
ExecStart=/usr/bin/node server/main.js --public --port 3000
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now wzq
journalctl -u wzq -f        # 看日志
```

### 3. HTTPS + 域名（推荐 Caddy，自动证书）

```
wzq.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

用 Nginx 则需要显式转发 WebSocket：

```nginx
server {
    listen 443 ssl;
    server_name wzq.example.com;
    # ssl_certificate ...; ssl_certificate_key ...;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;   # WebSocket 必需
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;                   # 长连接不断开
    }
}
```

之后双方打开 `https://wzq.example.com` 即可对战；防火墙/安全组只需放行 80/443，3000 端口不必暴露公网。

> 安全说明：公开模式下任何人都能建房（上限 200 个），房间凭 4 位房号进入、互不干扰；建房 60 秒内无人认领会自动回收。不要把它暴露给不受信任的大流量公网，如需更强约束请在反代层加限流。

## 打包单文件 exe（Windows）

需要 **Node.js ≥ 26**（用到 `--build-sea` + 虚拟文件系统）：

```bash
node tools/build-exe.mjs      # 产物 dist\弈3D五子棋.exe（约 100 MB）
```

双击运行：自动打开浏览器，无控制台黑框；所有页面关闭后程序自动退出（日志在 `%TEMP%\wzq-3d.log`）。exe 同样支持 `--public` 参数，但常驻服务建议直接用 Node 跑。

## 命令行参数 / 环境变量

| 参数 | 环境变量 | 说明 |
|---|---|---|
| `--public` | `WZQ_PUBLIC=1` | 云服务器公开模式 |
| `--port N` | `PORT` | 监听端口（默认 48665，被占用时自动 +1 重试 20 次） |
| `--no-open` | | 启动后不自动打开浏览器 |
| `--reconnect-wait ms` | | 玩家掉线后的重连等待（默认 30000，测试用） |
| `--host-wait ms` | | 大厅中房主掉线的等待（默认 120000，测试用） |

## 目录结构

```
server/    零依赖服务端：HTTP + 自实现 WebSocket(RFC6455) + UDP 房间发现 + 房间/对局权威逻辑
public/    前端：Three.js 3D 场景、程序化贴图/音效、界面状态机
shared/    五子棋规则（服务端与浏览器共用）
tools/     exe 打包脚本
test/      协议端到端测试（桌面 + 公开两种形态，67 项断言）
```
