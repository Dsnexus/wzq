#!/usr/bin/env bash
# 弈·3D五子棋 一键部署（Amazon Linux / CentOS / Debian 系通用，需 root）
# 用法：sudo bash deploy.sh [域名] [端口]
#   域名：如 wzq.8876521.xyz；留空则只跑 Node 服务，不写 nginx 站点
#   端口：默认 3000，仅监听 127.0.0.1
set -euo pipefail

DOMAIN="${1:-}"
PORT="${2:-3000}"
APP_DIR=/opt/wzq
SERVICE=/etc/systemd/system/wzq.service
PKG="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/wzq.tgz"

log() { printf '\033[32m[wzq]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[wzq] 失败：%s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "请用 root 运行：sudo bash deploy.sh"
[ -f "$PKG" ] || die "同目录下找不到 wzq.tgz，请把 wzq.tgz 和本脚本放在一起"

# 1. Node.js
if command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
  log "已检测到 Node $($NODE_BIN -v) @ $NODE_BIN"
else
  log "未检测到 Node.js，开始安装 nodejs 20"
  if command -v dnf >/dev/null 2>&1; then
    dnf install -y nodejs20 nodejs20-npm || dnf install -y nodejs npm
  elif command -v yum >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    yum install -y nodejs
  elif command -v apt-get >/dev/null 2>&1; then
    apt-get update -y && apt-get install -y nodejs npm
  else
    die "不认识的包管理器，请先手动安装 Node.js >= 18"
  fi
  NODE_BIN="$(command -v node)" || die "Node 安装后仍找不到可执行文件"
  log "Node 安装完成：$($NODE_BIN -v)"
fi

# 2. 解包
log "解包到 $APP_DIR"
mkdir -p "$APP_DIR"
tar -xzf "$PKG" -C "$APP_DIR"
[ -f "$APP_DIR/server/main.js" ] || die "包内缺少 server/main.js"

# 3. systemd
log "写入 $SERVICE"
cat > "$SERVICE" <<EOF
[Unit]
Description=wzq 3D gomoku
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
ExecStart=$NODE_BIN server/main.js --public --no-open --port $PORT
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable wzq >/dev/null 2>&1 || true
systemctl restart wzq
sleep 2
systemctl is-active --quiet wzq || { journalctl -u wzq -n 30 --no-pager; die "服务没起来，见上面日志"; }
log "服务已启动"

# 4. 本机自检
code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)
[ "$code" = "200" ] && log "本机 http://127.0.0.1:$PORT 返回 200" || die "本机访问异常，HTTP $code"

# 5. nginx 反代（可选）
if [ -n "$DOMAIN" ]; then
  if ! command -v nginx >/dev/null 2>&1; then
    log "未装 nginx，尝试安装"
    if command -v dnf >/dev/null 2>&1; then dnf install -y nginx; else yum install -y nginx; fi
  fi
  CONF="/etc/nginx/conf.d/wzq.conf"
  log "写入 $CONF（$DOMAIN -> 127.0.0.1:$PORT，含 WebSocket 转发）"
  cat > "$CONF" <<EOF
server {
    listen 80;
    server_name $DOMAIN;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
EOF
  nginx -t || die "nginx 配置校验失败"
  systemctl enable nginx >/dev/null 2>&1 || true
  systemctl reload nginx 2>/dev/null || systemctl restart nginx
  log "nginx 已加载，访问 http://$DOMAIN"
fi

log "完成。日志：journalctl -u wzq -f"