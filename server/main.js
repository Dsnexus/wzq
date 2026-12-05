// 入口：静态页面 + 房间管理 API + WebSocket 对局服务 + UDP 局域网发现，全部零依赖
//
// 两种运行形态：
//   桌面 / 局域网（默认）：同一时间只有一个房间，/api 只允许本机页面调用，
//                        对手通过 UDP 扫描或「地址:端口」加入；打包成 exe 后页面全部关闭即自动退出
//   云服务器（--public 或 WZQ_PUBLIC=1）：多房间并存，任何人都能建房，凭 4 位房号或邀请链接加入，
//                        不做 UDP 发现，也不会自动退出
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { exec } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { upgradeToWebSocket } from './ws.js';
import { Discovery, DISCOVERY_PORT, localIPv4s } from './discovery.js';
import { Room } from './room.js';
import { IS_SEA, readAsset } from './assets.js';
import { log, logError, initLog, showFatal } from './log.js';

const PREFERRED_PORT = 48665;
const PORT_ATTEMPTS = 20;
const APP_ID = 'wzq-3d';
const VERSION = '1.0.0';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_ROOMS = 200;
const ORPHAN_ROOM_MS = 60000; // 房间创建后这么久还没人用房主令牌连上，就自动回收
const IDLE_EXIT_MS = 15000;
const NEVER_OPENED_EXIT_MS = 90000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
};

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
// 支持 `--port 1234` 与 `--port=1234` 两种写法
const flagValue = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--')) return args[i + 1];
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const PUBLIC = flag('public') || process.env.WZQ_PUBLIC === '1';

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

const isLoopback = (address) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

const normalizeCode = (value) => String(value ?? '').trim().toUpperCase().slice(0, 8);

function generateCode(taken) {
  for (;;) {
    const bytes = randomBytes(4);
    let code = '';
    for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    if (!taken(code)) return code;
  }
}

const CACHEABLE = /^\/(vendor|fonts)\//;

async function serveStatic(res, pathname) {
  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  let rel;
  if (pathname === '/') rel = 'public/index.html';
  else if (pathname.startsWith('/shared/')) rel = `shared/${pathname.slice('/shared/'.length)}`;
  else rel = `public${pathname}`;
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return sendText(res, 400, 'Bad Request');
  }
  rel = path.posix.normalize(rel).replace(/^(\.(\/|$))+/, '');
  if (!rel.startsWith('public/') && !rel.startsWith('shared/')) return sendText(res, 403, 'Forbidden');
  let data;
  try {
    data = await readAsset(rel);
  } catch {
    return sendText(res, 404, 'Not Found');
  }
  const ext = path.posix.extname(rel).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': CACHEABLE.test(pathname) ? 'public, max-age=604800' : 'no-cache',
    'Content-Length': data.length,
  });
  res.end(data);
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '0.0.0.0');
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'win32'
    ? `cmd /c start "" "${url}"`
    : process.platform === 'darwin'
      ? `open "${url}"`
      : `xdg-open "${url}"`;
  // windowsHide：无控制台的 exe 拉起 cmd 时不要闪出黑框
  exec(cmd, { windowsHide: true }, () => {});
}

/** 端口被占用时，判断占用者是否就是本程序的另一个实例 */
async function isOurServer(port) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch(`http://127.0.0.1:${port}/api/info`, { signal: ctrl.signal });
    clearTimeout(timer);
    const data = await res.json();
    return data.app === APP_ID;
  } catch {
    return false;
  }
}

const REJECT_MSG = {
  full: '房间已满',
  host_offline: '房主不在线，暂时无法加入',
  token: '房号或令牌无效',
  host_taken: '房主已经连接',
};

async function main() {
  initLog(IS_SEA);
  const state = { room: null, port: 0 }; // 桌面形态：唯一的房间
  const rooms = new Map(); // 公开形态：房号 → Room
  const discovery = new Discovery('', () => (PUBLIC || !state.room ? null : state.room.summary()));
  const connections = new Set();
  const presence = new Set();
  let idleTimer = null;
  let everOpened = false;

  function registerRoom(room) {
    room.onClose = () => {
      if (state.room === room) state.room = null;
      if (rooms.get(room.code) === room) rooms.delete(room.code);
    };
    // 建房后一直没人以房主身份连上（例如页面随手关掉）：到点回收，避免占用房号
    const orphan = setTimeout(() => {
      if (!room.players.host) {
        log(`[房间] ${room.code} 无人进入，已回收`);
        room.close('timeout');
      }
    }, ORPHAN_ROOM_MS);
    orphan.unref?.();
    return room;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) {
        // 桌面形态：管理接口只允许本机页面调用，局域网访问者只能走 WebSocket 加入房间
        if (!PUBLIC && !isLoopback(req.socket.remoteAddress || '')) return sendJson(res, 403, { error: 'forbidden' });
        return await handleApi(req, res, url, { state, rooms, discovery, registerRoom });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method Not Allowed');
      await serveStatic(res, url.pathname);
    } catch (err) {
      if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
      else res.destroy();
      logError(err);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws' && url.pathname !== '/presence') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const conn = upgradeToWebSocket(req, socket, head);
    if (!conn) return;

    // 本机页面的“在线”连接：用于判断所有页面是否都已关闭
    if (url.pathname === '/presence') {
      presence.add(conn);
      everOpened = true;
      clearTimeout(idleTimer);
      conn.on('message', (text) => {
        try {
          const msg = JSON.parse(text);
          if (msg.type === 'log') log('[页面]', String(msg.text).slice(0, 300));
        } catch {
          /* ignore */
        }
      });
      conn.on('disconnect', () => {
        presence.delete(conn);
        scheduleIdleExit();
      });
      return;
    }

    connections.add(conn);
    conn.on('disconnect', () => connections.delete(conn));
    const query = Object.fromEntries(url.searchParams);
    const room = PUBLIC ? rooms.get(normalizeCode(query.room)) : state.room;
    const reject = (reason) => {
      conn.send(JSON.stringify({ type: 'error', code: 'rejected', msg: REJECT_MSG[reason] ?? '无法加入房间' }));
      conn.close(4003, 'rejected');
    };
    if (!room) return reject(PUBLIC ? 'token' : 'host_offline');
    const result = room.attach(conn, query);
    if (!result.ok) reject(result.reason);
  });

  // 心跳：清理半开连接
  const heartbeat = setInterval(() => {
    for (const conn of connections) {
      if (!conn.alive) {
        conn.socket.destroy();
        continue;
      }
      conn.alive = false;
      conn.ping();
    }
  }, 30000);
  heartbeat.unref();

  // exe 形态：所有页面都关闭且没有远端玩家时自动退出，避免留下后台进程
  function scheduleIdleExit() {
    if (!IS_SEA || PUBLIC) return;
    clearTimeout(idleTimer);
    const delay = everOpened ? IDLE_EXIT_MS : NEVER_OPENED_EXIT_MS;
    idleTimer = setTimeout(() => {
      if (presence.size === 0 && !state.room?.hasRemote()) {
        log('所有页面均已关闭，程序自动退出');
        shutdown();
      }
    }, delay);
    idleTimer.unref?.();
  }

  const shutdown = () => {
    state.room?.close('shutdown');
    for (const room of rooms.values()) room.close('shutdown');
    for (const conn of presence) conn.close(1001, 'shutdown');
    discovery.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // 无控制台的 exe 看不到崩溃输出：把未捕获错误写进日志，必要时弹窗提示
  process.on('uncaughtException', (err) => {
    logError(err);
    if (IS_SEA) showFatal('弈 · 3D 五子棋 发生错误，程序即将退出', err?.message ?? String(err));
    setTimeout(() => process.exit(1), IS_SEA ? 800 : 0).unref();
  });
  process.on('unhandledRejection', (err) => logError(err));

  let port = null;
  let lastError = null;
  const customPort = Number(flagValue('port')) || Number(process.env.PORT) || 0;
  for (let i = 0; i < PORT_ATTEMPTS; i++) {
    const candidate = customPort || PREFERRED_PORT + i;
    try {
      port = await listen(server, candidate);
      break;
    } catch (err) {
      lastError = err;
      if (err.code !== 'EADDRINUSE') throw err;
      // 已经有一个自己在运行：直接打开它的页面，然后退出
      if (await isOurServer(candidate)) {
        if (!flag('no-open')) openBrowser(`http://localhost:${candidate}`);
        process.exit(0);
      }
    }
  }
  if (port === null) throw lastError;
  state.port = port;

  const discoverable = PUBLIC ? false : await discovery.listen();
  scheduleIdleExit();

  log('');
  if (PUBLIC) {
    log('  弈 · 3D 五子棋 · 公开服务器模式');
    log(`  监听端口   ${port}（最多 ${MAX_ROOMS} 个房间）`);
    log('  请通过反向代理（Nginx / Caddy）提供 HTTPS，并转发 WebSocket');
  } else {
    log('  弈 · 3D 五子棋');
    log(`  本机访问   http://localhost:${port}`);
    for (const ip of localIPv4s()) log(`  局域网     http://${ip}:${port}`);
    log(`  房间发现   UDP ${DISCOVERY_PORT} ${discoverable ? '已就绪' : '端口被占用（本机无法被扫描到，但不影响加入别人）'}`);
    if (!flag('no-open')) openBrowser(`http://localhost:${port}`);
  }
  log('');
}

async function handleApi(req, res, url, { state, rooms, discovery, registerRoom }) {
  const route = `${req.method} ${url.pathname}`;
  switch (route) {
    case 'GET /api/info':
      return sendJson(res, 200, {
        app: APP_ID,
        version: VERSION,
        public: PUBLIC,
        port: state.port,
        ...(PUBLIC
          ? { rooms: rooms.size, maxRooms: MAX_ROOMS }
          : { name: os.hostname(), ips: localIPv4s(), discoveryPort: DISCOVERY_PORT, room: state.room ? state.room.summary() : null }),
      });
    case 'GET /api/room':
      // 公开形态不提供房间列表：只有知道房号的人才能加入
      if (PUBLIC) return sendJson(res, 200, { room: null });
      return sendJson(res, 200, {
        room: state.room ? { ...state.room.summary(), hostToken: state.room.hostToken } : null,
      });
    case 'POST /api/room': {
      if (PUBLIC) {
        if (rooms.size >= MAX_ROOMS) return sendJson(res, 503, { error: 'busy', msg: '服务器房间已满，请稍后再试' });
        const body = await readBody(req);
        const room = registerRoom(new Room({
          code: generateCode((code) => rooms.has(code)),
          hostName: body.name,
          port: state.port,
          reconnectWaitMs: Number(flagValue('reconnect-wait')) || undefined,
          hostWaitMs: Number(flagValue('host-wait')) || undefined,
        }));
        rooms.set(room.code, room);
        log(`[房间] 已创建 ${room.code}，房主 ${room.hostName}（共 ${rooms.size} 个房间）`);
        return sendJson(res, 200, { room: { ...room.summary(), hostToken: room.hostToken }, public: true });
      }
      if (state.room) {
        return sendJson(res, 200, { room: { ...state.room.summary(), hostToken: state.room.hostToken }, ips: localIPv4s() });
      }
      const body = await readBody(req);
      const room = registerRoom(new Room({
        code: generateCode(() => false),
        hostName: body.name,
        port: state.port,
        reconnectWaitMs: Number(flagValue('reconnect-wait')) || undefined,
        hostWaitMs: Number(flagValue('host-wait')) || undefined,
      }));
      state.room = room;
      log(`[房间] 已创建 ${room.code}，房主 ${room.hostName}`);
      return sendJson(res, 200, { room: { ...room.summary(), hostToken: room.hostToken }, ips: localIPv4s() });
    }
    case 'DELETE /api/room': {
      const body = await readBody(req);
      let room = state.room;
      if (PUBLIC) {
        room = rooms.get(normalizeCode(body.code));
        // 公开形态：只有持有房主令牌的人才能关房
        if (!room || body.token !== room.hostToken) return sendJson(res, 403, { error: 'forbidden' });
      }
      if (room) {
        room.close('closed');
        log(`[房间] ${room.code} 已关闭`);
      }
      return sendJson(res, 200, { ok: true });
    }
    case 'GET /api/scan':
      if (PUBLIC) return sendJson(res, 200, { rooms: [] });
      return sendJson(res, 200, { rooms: await discovery.scan() });
    default:
      return sendJson(res, 404, { error: 'not found' });
  }
}

main().catch((err) => {
  logError(err);
  if (IS_SEA) showFatal('弈 · 3D 五子棋 启动失败', err?.message ?? String(err));
  process.exit(1);
});
