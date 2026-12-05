// 应用控制器：界面状态机、房间流程、对局 HUD、与服务端的协议交互
import { Scene3D } from './scene.js';
import { Sound } from './audio.js';
import { GameModel } from './game.js';
import { GameClient } from './net.js';
import { BLACK, WHITE, opponent } from '/shared/gomoku.js';

const $ = (sel, root = document) => root.querySelector(sel);

const STORE = { name: 'wzq.name', muted: 'wzq.muted', session: 'wzq.session' };
// 对局会话存 sessionStorage：同一标签页刷新后可恢复，又不会被同源的其它标签页拿去冒充重连
const sessionStore = (() => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
})();
const SESSION_TTL = 30 * 60 * 1000;
const AUTO_RESUME_WINDOW = 3 * 60 * 1000;
const DEFAULT_PORT = 48665;
const QUICK_PHRASES = ['你好，请多指教', '好棋！', '让我想想…', '妙啊', '大意了', '再来一局？'];
const COLOR_NAME = { [BLACK]: '黑方', [WHITE]: '白方' };
const COPY_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';

const app = {
  screen: 'menu',
  mode: null, // 'local' | 'host' | 'guest' | null
  name: '',
  info: null,
  myColor: null,
  myRole: null,
  roomCode: null,
  names: { ...COLOR_NAME },
  online: { host: true, guest: true },
  pending: null, // 我发出、等待对方回应的请求：'undo' | 'draw'
  ready: new Set(),
  latency: null,
  awaiting: false, // 已发送落子、等待服务端确认
  scanning: false,
  leaving: false,
};

const model = new GameModel();
const sound = new Sound();
const client = new GameClient();
const cards = { [BLACK]: null, [WHITE]: null };
let scene = null;
let incoming = null;
let resultTimer = null;
let highlightTimer = null;
let presenceTimer = null;

// ---------- 通用工具 ----------

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(text, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  $('#toast-root').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  return Promise.resolve(fallbackCopy(text));
}

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
  } catch {
    /* ignore */
  }
  ta.remove();
}

function showModal({ eyebrow = '', title = '', text = '', html = '', actions = [], className = '' } = {}) {
  const root = $('#modal-root');
  root.innerHTML = '';
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.addEventListener('click', () => closeModal());
  const card = document.createElement('div');
  card.className = `modal-card ${className}`.trim();
  card.innerHTML =
    `${eyebrow ? `<p class="eyebrow">${esc(eyebrow)}</p>` : ''}` +
    `${title ? `<h2 class="modal-title">${esc(title)}</h2>` : ''}` +
    `${text ? `<p class="modal-text">${esc(text)}</p>` : ''}` +
    html +
    '<div class="modal-actions"></div>';
  const box = $('.modal-actions', card);
  for (const action of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${action.kind ?? 'ghost'}`;
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      closeModal();
      action.onClick?.();
    });
    box.appendChild(btn);
  }
  root.append(backdrop, card);
  root.classList.add('is-open');
}

function closeModal() {
  const root = $('#modal-root');
  if (!root.classList.contains('is-open')) return;
  root.classList.remove('is-open');
  setTimeout(() => {
    if (!root.classList.contains('is-open')) root.innerHTML = '';
  }, 360);
}

const peerRole = () => (app.myRole === 'host' ? 'guest' : 'host');
const peerColor = () => (app.myColor ? opponent(app.myColor) : null);
const roleOf = (color) => (color === app.myColor ? app.myRole : peerRole());
const isOnline = () => app.mode === 'host' || app.mode === 'guest';

// ---------- 本地存储 ----------

function loadName() {
  try {
    return localStorage.getItem(STORE.name) || '';
  } catch {
    return '';
  }
}

function ensureName() {
  let name = $('#input-name').value.trim().slice(0, 12);
  if (!name) name = `棋手${Math.floor(100 + Math.random() * 900)}`;
  app.name = name;
  $('#input-name').value = name;
  try {
    localStorage.setItem(STORE.name, name);
  } catch {
    /* ignore */
  }
  return name;
}

function saveSession() {
  if (!client.url || !client.token || !sessionStore) return;
  try {
    sessionStore.setItem(
      STORE.session,
      JSON.stringify({ url: client.url, token: client.token, time: Date.now(), room: app.roomCode, role: app.myRole }),
    );
  } catch {
    /* ignore */
  }
}

function loadSession() {
  if (!sessionStore) return null;
  try {
    const s = JSON.parse(sessionStore.getItem(STORE.session) || 'null');
    if (s?.url && s?.token && Date.now() - (s.time || 0) < SESSION_TTL) return s;
  } catch {
    /* ignore */
  }
  return null;
}

function clearSession() {
  try {
    sessionStore?.removeItem(STORE.session);
  } catch {
    /* ignore */
  }
}

// ---------- 屏幕切换 ----------

const wsBase = (host = location.host) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${host}`;
const isPublic = () => !!app.info?.public; // 云服务器形态：多房间、凭房号加入
const inviteLink = (code) => `${location.origin}/?room=${encodeURIComponent(code ?? '')}`;
const ROOM_CODE_RE = /^[A-Z0-9]{4}$/;

function showScreen(name) {
  app.screen = name;
  for (const s of ['menu', 'host', 'join']) $(`#screen-${s}`).classList.toggle('is-active', s === name);
  $('#hud').classList.toggle('is-active', name === 'game');
  if (scene && name !== 'game') scene.setView(name === 'menu' ? 'menu' : 'lobby');
}

function enterGame() {
  showScreen('game');
  scene.setView('game', { color: app.mode === 'local' ? BLACK : app.myColor });
  hideChat();
  updateHud();
}

function leaveToMenu(message) {
  app.leaving = false;
  client.disconnect();
  if (message) toast(message, 'warn');
  clearSession();
  clearTimeout(resultTimer);
  app.mode = null;
  app.myColor = null;
  app.myRole = null;
  app.roomCode = null;
  app.pending = null;
  app.ready.clear();
  app.latency = null;
  app.awaiting = false;
  app.online = { host: true, guest: true };
  app.names = { ...COLOR_NAME };
  hideBanner();
  hideRequest();
  closeModal();
  model.reset();
  showScreen('menu');
}

// ---------- 模型 → 场景 / HUD ----------

model.on('stone', ({ r, c, color }) => scene?.addStone(r, c, color, { animate: true }));
model.on('undo', ({ r, c }) => {
  scene?.removeStone(r, c);
  scene?.setLastMove(model.lastMove);
});
model.on('reset', () => scene?.clearBoard());
model.on('sync', () => scene?.syncBoard(model));
model.on('over', () => onGameOver());
model.on('change', () => updateHud());

function handlePlace(r, c) {
  if (!model.canPlace(r, c)) return;
  if (app.mode === 'local') {
    model.place(r, c);
    return;
  }
  if (model.turn !== app.myColor || app.awaiting) return;
  app.awaiting = true;
  if (!client.send('move', { r, c })) app.awaiting = false;
}

function onGameOver() {
  clearTimeout(resultTimer);
  clearTimeout(highlightTimer);
  const { winner, winLine } = model;
  hideRequest();
  hideChat();
  if (winLine?.length) {
    highlightTimer = setTimeout(() => scene?.highlightWin(winLine, winner), 380);
  }
  if (app.mode === 'local' || winner === app.myColor) sound.win();
  else if (winner) sound.lose();
  else sound.notify();
  resultTimer = setTimeout(showResult, winLine?.length ? 1600 : 900);
}

function resultTitle() {
  if (!model.winner) return '和棋';
  if (app.mode === 'local') return COLOR_NAME[model.winner] + '胜';
  return model.winner === app.myColor ? '你赢了' : '你输了';
}

function reasonText(reason) {
  if (reason === 'resign') {
    if (app.mode === 'local') return '认输';
    return model.winner === app.myColor ? '对方认输' : '你认输了';
  }
  if (reason === 'disconnect') {
    if (app.mode === 'local') return '连接中断';
    return model.winner === app.myColor ? '对方掉线，重连超时' : '你掉线了';
  }
  if (reason === 'peer_left') {
    if (app.mode === 'local') return '离开';
    return model.winner === app.myColor ? '对方离开了房间' : '你离开了房间';
  }
  return (
    {
      five: '五子连珠',
      full: '棋盘落满',
      draw: '双方同意和棋',
    }[reason] ?? ''
  );
}

function showResult() {
  if (app.screen !== 'game' || model.state !== 'ended') return;
  const local = app.mode === 'local';
  const where = local ? '' : ` · 房间 ${app.roomCode ?? ''}`;
  showModal({
    className: 'result',
    eyebrow: `第 ${model.round} 局${where}`,
    html:
      `<h2 class="result-title ${model.winner ? '' : 'is-draw'}">${esc(resultTitle())}</h2>` +
      `<p class="result-reason">${esc(reasonText(model.reason))}</p>` +
      `<p class="result-sub">共 ${model.moves.length} 手</p>`,
    actions: [
      { label: '查看棋盘', kind: 'ghost', onClick: () => {} },
      { label: local ? '返回菜单' : '离开房间', kind: 'secondary', onClick: () => requestLeave() },
      { label: '再来一局', kind: 'primary', onClick: () => requestRematch() },
    ],
  });
}

function endStateText(color) {
  if (!model.winner) return '和棋';
  return model.winner === color ? '胜' : '负';
}

function tagText(color) {
  const base = color === BLACK ? '执黑' : '执白';
  if (!isOnline()) return base;
  const role = roleOf(color);
  return role === app.myRole ? `${base} · 你` : `${base} · ${role === 'host' ? '房主' : '对手'}`;
}

function updateHud() {
  const playing = model.state === 'playing';
  const ended = model.state === 'ended';
  const online = isOnline();
  const local = app.mode === 'local';
  const peerOnline = !online || app.online[peerRole()];
  const myTurn = playing && (!online || (model.turn === app.myColor && peerOnline));

  for (const color of [BLACK, WHITE]) {
    const card = cards[color];
    if (!card) continue;
    $('.player-name', card).textContent = app.names[color];
    const tag = $('.player-tag', card);
    tag.textContent = tagText(color);
    tag.classList.toggle('is-you', online && color === app.myColor);
    card.classList.toggle('is-turn', playing && model.turn === color);
    card.classList.toggle('is-offline', online && !app.online[roleOf(color)]);
    const state = $('.player-state', card);
    state.className = 'player-state';
    state.innerHTML = '';
    if (ended) {
      const text = endStateText(color);
      state.textContent = text;
      if (text === '胜') state.classList.add('is-win');
    } else if (playing && model.turn === color) {
      state.innerHTML = '<span class="pulse"></span>';
      state.appendChild(document.createTextNode(online ? (color === app.myColor ? '轮到你落子' : '思考中…') : '请落子'));
    } else if (online && app.ready.has(roleOf(color))) {
      state.textContent = '已准备';
    } else {
      state.textContent = online ? '等待' : '';
    }
  }

  const pill = $('#turn-pill');
  const dot = $('#turn-dot');
  if (playing || ended) {
    const color = playing ? model.turn : model.winner ?? BLACK;
    dot.className = `stone-dot ${color === BLACK ? 'black' : 'white'}`;
    $('#turn-text').textContent = playing ? `${COLOR_NAME[model.turn]}落子` : model.winner ? `${COLOR_NAME[model.winner]}获胜` : '和棋';
    $('#turn-sub').textContent = playing
      ? online
        ? myTurn
          ? '轮到你了'
          : `等待 ${app.names[peerColor()]}`
        : `第 ${model.moves.length + 1} 手`
      : reasonText(model.reason);
    pill.classList.toggle('is-mine', myTurn);
    pill.hidden = false;
  } else {
    pill.hidden = true;
  }

  const lastIsMine = model.lastMove && model.lastMove.color === app.myColor;
  const btnUndo = $('#btn-undo');
  const btnDraw = $('#btn-draw');
  const btnResign = $('#btn-resign');
  const btnChat = $('#btn-chat');
  const btnRematch = $('#btn-rematch');
  const btnLeave = $('#btn-leave');

  btnUndo.hidden = ended;
  btnDraw.hidden = ended || local;
  btnResign.hidden = ended;
  btnChat.hidden = local;
  btnRematch.hidden = !ended;
  btnLeave.hidden = !ended;

  btnUndo.disabled = !playing || !model.moves.length || (!local && !(lastIsMine && !app.pending && peerOnline));
  btnUndo.textContent = app.pending === 'undo' ? '等待回应…' : '悔棋';
  btnDraw.disabled = !playing || !!app.pending || !peerOnline;
  btnDraw.textContent = app.pending === 'draw' ? '等待回应…' : '求和';
  btnResign.disabled = !playing;
  btnResign.textContent = local ? '重新开始' : '认输';
  btnResign.classList.toggle('danger', !local);
  btnChat.disabled = !online;
  btnLeave.textContent = local ? '返回菜单' : '离开房间';

  const ready = app.ready.has(app.myRole);
  btnRematch.textContent = online && ready ? '等待对方准备…' : '再来一局';
  btnRematch.classList.toggle('is-waiting', online && ready);
  btnRematch.disabled = online && ready;

  scene?.setInteraction(myTurn, online ? app.myColor : model.turn, (r, c) => model.canPlace(r, c) && !app.awaiting);
  updateMeta();
}

function updateMeta() {
  const parts = [];
  if (isOnline()) parts.push(`房间 ${app.roomCode ?? '----'}`);
  parts.push(`第 ${model.moves.length} 手`);
  if (isOnline() && app.latency != null) parts.push(`${app.latency} ms`);
  $('#meta-bar').textContent = parts.join('  ·  ');
}

// ---------- 服务端消息 ----------

client.on('welcome', (msg) => applyWelcome(msg));
client.on('start', (msg) => applyStart(msg));
client.on('move', (msg) => {
  app.awaiting = false;
  model.applyMove(msg);
});
client.on('undo_req', () => showRequest('undo'));
client.on('draw_req', () => showRequest('draw'));
client.on('undo_result', (msg) => {
  app.pending = null;
  if (msg.accept) {
    model.applyUndo(msg);
    sound.undo();
  } else {
    toast(msg.reason === 'moved' ? '对方已落子，悔棋请求失效' : '对方拒绝了悔棋', 'warn');
  }
  updateHud();
});
client.on('draw_result', (msg) => {
  app.pending = null;
  if (!msg.accept) toast('对方拒绝了和棋', 'warn');
  updateHud();
});
client.on('game_over', (msg) => {
  app.awaiting = false;
  app.pending = null;
  hideRequest();
  hideBanner();
  model.setOver(msg.winner, msg.reason, msg.winLine);
});
client.on('rematch_req', () => {
  app.ready.add(peerRole());
  sound.message();
  updateHud();
});
client.on('peer_offline', () => {
  app.online[peerRole()] = false;
  showBanner('对方连接断开，等待重连…');
  updateHud();
});
client.on('peer_online', () => {
  app.online[peerRole()] = true;
  hideBanner();
  toast('对方已重新连接', 'ok');
  updateHud();
});
client.on('peer_left', () => {
  app.online[peerRole()] = false;
  app.ready.clear();
  toast('对方已离开房间');
  if (isOnline() && app.myRole === 'host' && model.state === 'ended') {
    closeModal();
    $('#host-status').textContent = '对手已离开，等待新对手';
    showScreen('host');
  }
  updateHud();
});
client.on('room_closed', () => {
  if (app.leaving) return;
  leaveToMenu('房间已关闭');
});
client.on('chat', (msg) => {
  showBubble(msg.from, msg.text);
  if (msg.from !== app.myColor) sound.message();
});
client.on('pong', (msg) => {
  app.latency = Math.max(1, Math.round(performance.now() - msg.t));
  updateMeta();
});
client.on('error', (msg) => {
  app.awaiting = false;
  app.pending = null;
  toast(msg.msg || '操作失败', 'warn');
  updateHud();
});
client.on('close', () => {
  if (client.autoReconnect && !client.fatal && app.screen === 'game') showBanner('连接断开，正在重连…');
});
client.on('reconnected', () => {
  hideBanner();
  toast('已重新连接', 'ok');
});

function applyWelcome(msg) {
  app.mode = msg.role === 'host' ? 'host' : 'guest';
  app.myRole = msg.role;
  app.myColor = msg.youAre;
  app.roomCode = msg.room;
  app.names = { [BLACK]: msg.black?.name ?? COLOR_NAME[BLACK], [WHITE]: msg.white?.name ?? COLOR_NAME[WHITE] };
  app.online = { host: !!msg.hostOnline, guest: !!msg.guestOnline };
  app.ready = new Set(msg.ready ?? []);
  app.pending = null;
  app.awaiting = false;
  hideBanner();
  hideRequest();
  model.load(msg);
  saveSession();
  if (msg.state === 'waiting') {
    renderHostPanel();
    showScreen('host');
    return;
  }
  enterGame();
  if (msg.pending) showRequest(msg.pending.type);
  if (msg.state === 'ended') showResult();
}

function applyStart(msg) {
  app.myColor = msg.youAre;
  app.names = { [BLACK]: msg.black?.name ?? COLOR_NAME[BLACK], [WHITE]: msg.white?.name ?? COLOR_NAME[WHITE] };
  // 收到 start 说明双方都在线（房主创建房间时对手尚未连接，这里必须刷新）
  app.online = { host: true, guest: true };
  app.pending = null;
  app.awaiting = false;
  app.ready.clear();
  hideBanner();
  hideRequest();
  closeModal();
  model.start(msg.round);
  enterGame();
  sound.notify();
}

// ---------- 房间流程 ----------

async function loadInfo() {
  try {
    const res = await fetch('/api/info');
    app.info = await res.json();
  } catch {
    app.info = null;
  }
}

function renderHostPanel(data = null) {
  $('#host-code').textContent = app.roomCode ?? '----';
  const pub = isPublic();
  $('#host-addr-label').textContent = pub ? '把房号或邀请链接发给对手' : '把下面的地址发给同一局域网内的对手';
  $('#host-hint').textContent = pub
    ? '对手打开邀请链接，或在「加入房间」中输入房号即可加入。创建后你执黑先行。'
    : '对手也可以直接在「加入房间」中扫描到本房间。创建后你执黑先行。';
  $('#host-invite').hidden = !pub;
  $('#host-addrs').hidden = pub;
  if (pub) {
    $('#invite-link').textContent = inviteLink(app.roomCode);
    return;
  }
  const ips = data?.ips ?? app.info?.ips ?? [];
  const port = app.info?.port || location.port || DEFAULT_PORT;
  const list = $('#host-addrs');
  list.innerHTML = '';
  if (!ips.length) {
    list.innerHTML = '<span class="addr-empty">未检测到局域网地址</span>';
    return;
  }
  for (const ip of ips) {
    const address = `${ip}:${port}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'addr';
    btn.innerHTML = `${COPY_SVG}<span>${esc(address)}</span>`;
    btn.addEventListener('click', () => copyAddress(btn, address));
    list.appendChild(btn);
  }
}

async function copyAddress(btn, text) {
  await copyText(text);
  btn.classList.add('is-copied');
  setTimeout(() => btn.classList.remove('is-copied'), 1200);
  toast(`已复制 ${text}`, 'ok');
}

async function createRoom() {
  const name = ensureName();
  $('#btn-host').disabled = true;
  try {
    const res = await fetch('/api/room', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error('创建房间失败');
    const data = await res.json();
    app.mode = 'host';
    app.myRole = 'host';
    app.roomCode = data.room.code;
    app.names = { ...COLOR_NAME, [BLACK]: name };
    $('#host-status').textContent = '等待对手加入';
    renderHostPanel(data);
    showScreen('host');
    await client.connect(`${wsBase()}/ws?room=${encodeURIComponent(data.room.code)}`, { name, token: data.room.hostToken });
    client.autoReconnect = true;
  } catch (err) {
    toast(err.message === 'timeout' ? '连接本机服务超时' : err.message || '创建房间失败', 'warn');
    client.disconnect();
    await closeRoomViaApi(app.roomCode, data.room.hostToken);
    app.mode = null;
    app.myRole = null;
    app.roomCode = null;
    showScreen('menu');
  } finally {
    $('#btn-host').disabled = false;
  }
}

async function cancelRoom() {
  app.leaving = true;
  client.disconnect();
  await closeRoomViaApi(app.roomCode, client.token);
  leaveToMenu();
}

// 关闭房间：公开形态必须带上房号与房主令牌，桌面形态本机直接关
async function closeRoomViaApi(code, token) {
  try {
    await fetch('/api/room', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, token }),
    });
  } catch {
    /* ignore */
  }
}

function renderRoomList(rooms) {
  const list = $('#room-list');
  list.innerHTML = '';
  if (rooms == null) {
    for (let i = 0; i < 3; i++) {
      const skeleton = document.createElement('div');
      skeleton.className = 'room-card is-skeleton';
      skeleton.innerHTML = '<span class="stone-icon black"></span><span><span class="room-host">　</span><span class="room-sub">　</span></span><span class="badge">　</span>';
      list.appendChild(skeleton);
    }
    return;
  }
  if (!rooms.length) {
    list.innerHTML = '<div class="room-empty"><b>没有发现房间</b>确认房主已创建房间，并且两台设备连接的是同一个 Wi-Fi 或路由器</div>';
    return;
  }
  rooms.forEach((room, i) => {
    const busy = room.state !== 'waiting';
    const el = document.createElement('button');
    el.type = 'button';
    el.className = `room-card${busy ? ' is-busy' : ''}`;
    el.style.animationDelay = `${i * 60}ms`;
    const latency = room.latency != null ? ` · ${room.latency} ms` : '';
    el.innerHTML =
      `<span class="stone-icon black"></span>` +
      `<span><span class="room-host">${esc(room.host)}</span><span class="room-sub">${esc(room.ip)}:${room.port}${latency}</span></span>` +
      `<span class="badge ${busy ? 'busy' : ''}">${busy ? (room.state === 'playing' ? '对战中' : '已结束') : '等待中'}</span>`;
    if (!busy) el.addEventListener('click', () => joinRoom(room.ip, room.port));
    list.appendChild(el);
  });
}

async function copyInvite() {
  const link = inviteLink(app.roomCode);
  await copyText(link);
  toast(`已复制邀请链接 ${link}`, 'ok');
}

// 公开形态的加入页：只保留房号输入
function setupPublicJoin(code = '') {
  $('#join-title').textContent = '凭房号加入对局';
  $('.scan-row').hidden = true;
  $('#room-list').hidden = true;
  $('#form-manual').hidden = true;
  $('#form-code').hidden = false;
  const input = $('#input-code');
  input.value = code;
  input.focus();
}

/** 从 ?room=XXXX 或 #XXXX 读出邀请房号 */
function inviteCodeFromUrl() {
  const raw = (new URLSearchParams(location.search).get('room') ?? location.hash.slice(1) ?? '').trim().toUpperCase();
  return ROOM_CODE_RE.test(raw) ? raw : '';
}

async function scanRooms() {
  if (app.scanning) return;
  app.scanning = true;
  const btn = $('#btn-scan');
  btn.disabled = true;
  $('#scan-meta').textContent = '正在扫描…';
  renderRoomList(null);
  try {
    const res = await fetch('/api/scan');
    const data = await res.json();
    renderRoomList(Array.isArray(data.rooms) ? data.rooms : []);
    $('#scan-meta').textContent = data.rooms?.length ? `发现 ${data.rooms.length} 个房间` : '未发现房间';
  } catch {
    renderRoomList([]);
    $('#scan-meta').textContent = '';
    toast('扫描失败，请重试', 'warn');
  } finally {
    app.scanning = false;
    btn.disabled = false;
  }
}

async function joinRoom(ip, port) {
  const name = ensureName();
  const url = `ws://${ip}:${port}/ws`;
  $('#scan-meta').textContent = `正在连接 ${ip}:${port}…`;
  $('#btn-scan').disabled = true;
  try {
    await client.connect(url, { name });
    client.autoReconnect = true;
    saveSession();
  } catch (err) {
    const reason =
      err.message === 'connect_failed' ? `无法连接 ${ip}:${port}` : err.message === 'timeout' ? '连接超时' : err.message || '加入失败';
    toast(reason, 'warn');
    $('#scan-meta').textContent = '';
    $('#btn-scan').disabled = false;
  }
}

/** 公开形态：凭房号加入（桌面形态下服务端会忽略房号，直接进入唯一的房间） */
async function joinByCode(raw) {
  const code = String(raw ?? '').trim().toUpperCase();
  if (!ROOM_CODE_RE.test(code)) return toast('请输入 4 位房号', 'warn');
  const name = ensureName();
  const input = $('#input-code');
  const btn = $('#form-code .btn');
  input.value = code;
  btn.disabled = true;
  try {
    await client.connect(`${wsBase()}/ws?room=${encodeURIComponent(code)}`, { name });
    client.autoReconnect = true;
    saveSession();
  } catch (err) {
    const reason =
      err.code === 'rejected' ? err.message : err.message === 'connect_failed' ? '无法连接服务器' : err.message === 'timeout' ? '连接超时' : err.message || '加入失败';
    toast(reason, 'warn');
    input.select();
  } finally {
    btn.disabled = false;
  }
}

async function resumeSession(session) {
  $('#btn-resume').hidden = true;
  toast('正在重新连接…');
  try {
    await client.connect(session.url, { name: ensureName(), token: session.token });
    client.autoReconnect = true;
    saveSession();
  } catch (err) {
    clearSession();
    const reason =
      err.code === 'rejected' ? '上次的房间已失效' : err.message === 'connect_failed' || err.message === 'timeout' ? '上次的对局已结束' : err.message || '无法重新连接';
    toast(reason, 'warn');
  }
}

function tryResume() {
  const session = loadSession();
  if (!session) return;
  if (Date.now() - session.time < AUTO_RESUME_WINDOW) {
    resumeSession(session);
    return;
  }
  const chip = $('#btn-resume');
  chip.textContent = `继续上次的对局（房间 ${session.room ?? '----'}）→`;
  chip.hidden = false;
}

// 本机“在线”连接：通知 exe 页面仍开着，全部关闭后程序自动退出；同时把页面报错转发到服务端日志
let presenceWs = null;
const pageLogs = [];

function pageLog(text) {
  pageLogs.push(String(text).slice(0, 300));
  if (pageLogs.length > 30) pageLogs.shift();
  flushPageLogs();
}

function flushPageLogs() {
  if (presenceWs?.readyState !== WebSocket.OPEN) return;
  while (pageLogs.length) presenceWs.send(JSON.stringify({ type: 'log', text: pageLogs.shift() }));
}

function connectPresence() {
  let ws;
  try {
    ws = new WebSocket(`${wsBase()}/presence`);
  } catch {
    return;
  }
  presenceWs = ws;
  ws.onopen = () => {
    clearTimeout(presenceTimer);
    flushPageLogs();
  };
  ws.onclose = () => {
    clearTimeout(presenceTimer);
    if (presenceWs === ws) presenceWs = null;
    presenceTimer = setTimeout(connectPresence, 2000);
  };
}

// ---------- 对局操作 ----------

function requestUndo() {
  sound.ui();
  if (app.mode === 'local') {
    if (model.undo()) sound.undo();
    return;
  }
  if (app.pending) return;
  app.pending = 'undo';
  client.send('undo_req');
  updateHud();
}

function requestDraw() {
  if (app.pending) return;
  sound.ui();
  app.pending = 'draw';
  client.send('draw_req');
  updateHud();
}

function requestResign() {
  if (app.mode === 'local') {
    sound.ui();
    model.start(model.round + 1);
    enterGame();
    return;
  }
  showModal({
    title: '认输',
    text: '确定认输吗？本局将判对方获胜。',
    actions: [
      { label: '取消', kind: 'ghost', onClick: () => {} },
      {
        label: '认输',
        kind: 'danger',
        onClick: () => {
          sound.ui();
          client.send('resign');
        },
      },
    ],
  });
}

function requestRematch() {
  sound.ui();
  if (app.mode === 'local') {
    model.start(model.round + 1);
    enterGame();
    return;
  }
  if (app.ready.has(app.myRole)) return;
  app.ready.add(app.myRole);
  client.send('rematch');
  updateHud();
}

function requestLeave() {
  if (app.mode === 'local') {
    leaveToMenu();
    return;
  }
  if (model.state === 'playing') {
    showModal({
      title: '离开房间',
      text: '对局尚未结束，离开将被判负。确定离开吗？',
      actions: [
        { label: '继续对局', kind: 'ghost', onClick: () => {} },
        { label: '离开', kind: 'danger', onClick: () => doLeave() },
      ],
    });
    return;
  }
  doLeave();
}

async function doLeave() {
  app.leaving = true;
  client.send('leave');
  client.autoReconnect = false;
  setTimeout(() => client.disconnect(), 80);
  if (app.myRole === 'host') {
    await closeRoomViaApi(app.roomCode, client.token);
  }
  leaveToMenu();
}

function startLocal() {
  sound.ui();
  const name = ensureName();
  app.mode = 'local';
  app.myRole = null;
  app.myColor = null;
  app.roomCode = null;
  app.names = { [BLACK]: name, [WHITE]: `${name} 的对手` };
  model.start(1);
  enterGame();
}

// ---------- 请求卡片 / 横幅 / 聊天 ----------

function showRequest(type) {
  incoming = type;
  const name = app.names[peerColor()] ?? '对方';
  $('#request-text').textContent = type === 'undo' ? `${name} 请求悔棋` : `${name} 提议和棋`;
  $('#btn-req-yes').textContent = type === 'undo' ? '同意悔棋' : '同意和棋';
  $('#request-card').hidden = false;
  sound.request();
}

function hideRequest() {
  incoming = null;
  $('#request-card').hidden = true;
}

function answerRequest(accept) {
  if (incoming) client.send(`${incoming}_ack`, { accept });
  sound.ui();
  hideRequest();
}

function showBanner(text, kind = '') {
  const banner = $('#banner');
  banner.textContent = text;
  banner.className = `banner ${kind}`.trim();
  banner.hidden = false;
}

function hideBanner() {
  $('#banner').hidden = true;
}

function showBubble(color, text) {
  const card = cards[color] ?? cards[BLACK];
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  const box = $('.bubbles', card);
  box.appendChild(bubble);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => bubble.remove(), 4200);
}

function toggleChat() {
  const pop = $('#chat-pop');
  const open = pop.hidden;
  pop.hidden = !open;
  if (open) $('#input-chat').focus();
}

function hideChat() {
  $('#chat-pop').hidden = true;
}

function sendChat(text) {
  const content = String(text ?? '').trim().slice(0, 60);
  if (!content) return;
  if (client.send('chat', { text: content })) sound.ui();
  hideChat();
}

// ---------- 初始化 ----------

function showFatal(title, detail) {
  const el = document.createElement('div');
  el.className = 'fatal';
  el.innerHTML = `<h2>${esc(title)}</h2><p>${esc(String(detail ?? ''))}<br>请使用支持 WebGL 的现代浏览器（Chrome / Edge / Firefox）打开。</p>`;
  document.body.appendChild(el);
  $('#boot').classList.add('is-done');
}

function bindUi() {
  $('#input-name').addEventListener('change', () => ensureName());
  $('#input-name').addEventListener('keydown', (e) => e.stopPropagation());
  $('#btn-host').addEventListener('click', () => createRoom());
  $('#btn-join').addEventListener('click', () => {
    sound.ui();
    ensureName();
    showScreen('join');
    if (isPublic()) setupPublicJoin();
    else scanRooms();
  });
  $('#btn-local').addEventListener('click', () => startLocal());
  $('#btn-host-cancel').addEventListener('click', () => cancelRoom());
  $('#btn-copy-code').addEventListener('click', async () => {
    if (isPublic()) return copyInvite();
    const port = app.info?.port || location.port || DEFAULT_PORT;
    const ip = app.info?.ips?.[0];
    if (!ip) return toast('未检测到局域网地址', 'warn');
    await copyText(`${ip}:${port}`);
    toast(`已复制 ${ip}:${port}`, 'ok');
  });
  $('#btn-copy-invite').addEventListener('click', () => copyInvite());
  $('#form-code').addEventListener('submit', (e) => {
    e.preventDefault();
    sound.ui();
    joinByCode($('#input-code').value);
  });
  $('#input-code').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase();
  });
  $('#input-code').addEventListener('keydown', (e) => e.stopPropagation());
  $('#btn-scan').addEventListener('click', () => scanRooms());
  $('#btn-join-back').addEventListener('click', () => {
    sound.ui();
    showScreen('menu');
  });
  $('#form-manual').addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = $('#input-manual').value.trim();
    if (!raw) return;
    const match = raw.match(/^(?:wss?:\/\/)?(?:\[([^\]]+)\]|([^:/]+))(?::(\d+))?\/?$/);
    if (!match) return toast('地址格式不正确', 'warn');
    const host = match[1] ?? match[2];
    const port = Number(match[3]) || DEFAULT_PORT;
    joinRoom(host, port);
  });
  $('#input-manual').addEventListener('keydown', (e) => e.stopPropagation());

  $('#btn-undo').addEventListener('click', () => requestUndo());
  $('#btn-draw').addEventListener('click', () => requestDraw());
  $('#btn-resign').addEventListener('click', () => requestResign());
  $('#btn-rematch').addEventListener('click', () => requestRematch());
  $('#btn-leave').addEventListener('click', () => requestLeave());
  $('#btn-chat').addEventListener('click', () => toggleChat());
  $('#btn-req-yes').addEventListener('click', () => answerRequest(true));
  $('#btn-req-no').addEventListener('click', () => answerRequest(false));

  const quick = $('#quick-phrases');
  for (const phrase of QUICK_PHRASES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = phrase;
    btn.addEventListener('click', () => sendChat(phrase));
    quick.appendChild(btn);
  }
  $('#chat-pop').addEventListener('submit', (e) => {
    e.preventDefault();
    sendChat($('#input-chat').value);
    $('#input-chat').value = '';
  });
  $('#input-chat').addEventListener('keydown', (e) => e.stopPropagation());

  const soundBtn = $('#btn-sound');
  soundBtn.classList.toggle('is-off', sound.muted);
  soundBtn.addEventListener('click', () => {
    sound.unlock();
    sound.setMuted(!sound.muted);
    soundBtn.classList.toggle('is-off', sound.muted);
    if (!sound.muted) sound.ui();
  });
  $('#btn-fullscreen').addEventListener('click', () => {
    sound.ui();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => {});
  });

  window.addEventListener('pointerdown', () => sound.unlock(), { passive: true });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#chat-pop').hidden) return hideChat();
    closeModal();
  });
  // 刷新或关闭页面时不发 leave：断线由服务端的重连窗口处理，刷新后可凭令牌回到对局
  window.addEventListener('error', (e) => pageLog(`[error] ${e.message} (${String(e.filename).replace(location.origin, '')}:${e.lineno})`));
  window.addEventListener('unhandledrejection', (e) => pageLog(`[rejection] ${e.reason?.stack || e.reason}`));
  setInterval(() => {
    if (client.connected) client.send('ping', { t: performance.now() });
  }, 4000);
}

async function init() {
  cards[BLACK] = $('#card-black');
  cards[WHITE] = $('#card-white');
  app.name = loadName();
  $('#input-name').value = app.name;

  try {
    scene = new Scene3D($('#stage'), { audio: sound });
  } catch (err) {
    showFatal('无法启动 3D 渲染', err?.message ?? err);
    return;
  }
  scene.onPlace = handlePlace;
  scene.setView('menu', { immediate: true });
  bindUi();
  await loadInfo();
  connectPresence();
  // 打开的是邀请链接：直接凭房号加入（本标签页若有可恢复的会话则优先恢复）
  const invite = inviteCodeFromUrl();
  if (invite) {
    history.replaceState(null, '', location.pathname);
    if (!loadSession()) joinByCode(invite);
  }
  tryResume();

  requestAnimationFrame(() => {
    document.body.classList.add('is-ready');
    $('#boot').classList.add('is-done');
  });
}

// 自动化测试与调试钩子
window.__wzq = {
  app,
  model,
  client,
  get scene() {
    return scene;
  },
  project: (r, c) => scene.project(r, c),
  click(r, c) {
    const { x, y } = scene.project(r, c);
    const target = document.elementFromPoint(x, y) ?? scene.canvas;
    const make = (type) =>
      new PointerEvent(type, { clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0, bubbles: true, isPrimary: true });
    target.dispatchEvent(make('pointerdown'));
    target.dispatchEvent(make('pointerup'));
  },
};

init();
