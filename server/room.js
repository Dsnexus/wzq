// 房间与对局逻辑（服务端权威：回合、落子、胜负、悔棋、求和、再来一局、断线重连）
import { randomBytes } from 'node:crypto';
import { SIZE, EMPTY, BLACK, WHITE, createBoard, findWinLine, inBounds, opponent } from '../shared/gomoku.js';

const RECONNECT_WAIT_MS = 30000;
const HOST_WAIT_MS = 120000;const NAME_MAX = 12;
const TEXT_MAX = 120;
const ROLES = ['host', 'guest'];

const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const peerRole = (role) => (role === 'host' ? 'guest' : 'host');

export class Room {
  constructor({ code, hostName, port = 0, reconnectWaitMs = RECONNECT_WAIT_MS, hostWaitMs = HOST_WAIT_MS }) {
    this.code = code;
    this.port = port;
    this.reconnectWaitMs = reconnectWaitMs;
    this.hostWaitMs = hostWaitMs;
    this.hostToken = randomBytes(12).toString('base64url');
    this.uid = randomBytes(6).toString('hex');
    this.hostName = clean(hostName, NAME_MAX) || '房主';
    this.players = { host: null, guest: null };
    this.state = 'waiting';
    this.round = 0;
    this.board = createBoard();
    this.moves = [];
    this.turn = null;
    this.winner = null;
    this.winLine = null;
    this.reason = null;
    this.pending = null;
    this.ready = new Set();
    this.timers = new Map();
    this.onClose = null;
  }

  summary() {
    return {
      code: this.code,
      port: this.port,
      uid: this.uid,
      // 对手离开后房间回到等待状态（即便上一局已结束），这样扫描方看到的是可加入
      state: this.players.guest ? this.state : 'waiting',
      host: this.players.host?.name ?? this.hostName,
      players: ROLES.filter((r) => this.players[r]).length,
    };
  }

  /** 是否有远端玩家（已连接或等待重连）需要本机继续服务 */
  hasRemote() {
    return !!this.players.guest;
  }

  /**
   * 玩家（重新）连接。返回 { ok: true, player }；房间不可加入时返回 { ok: false, reason }。
   * reason：host_taken | token | full | host_offline
   */
  attach(ws, query = {}) {
    const token = typeof query.token === 'string' ? query.token : '';
    let player = token ? this._byToken(token) : null;

    // 老玩家重连：恢复座位并同步完整状态
    if (player) {
      const stale = player.ws;
      player.ws = ws;
      player.connected = true;
      this._listen(player, ws);
      this._clearTimer(player);
      this._welcome(player);
      this._send(this.players[peerRole(player.role)], { type: 'peer_online', role: player.role });
      if (stale && stale !== ws) stale.close(4000, 'superseded');
      return { ok: true, player };
    }

    if (token === this.hostToken) {
      if (this.players.host) return { ok: false, reason: 'host_taken' };
      player = this._create('host', ws, query.name);
      this._welcome(player);
      return { ok: true, player };
    }

    // 无效令牌一律拒绝，避免误占座位
    if (token) return { ok: false, reason: 'token' };
    if (this.players.guest) return { ok: false, reason: 'full' };
    if (!this.players.host?.connected) return { ok: false, reason: 'host_offline' };
    player = this._create('guest', ws, query.name);
    // 先进入新回合再发 welcome，避免新对手先看到上一局的结束状态
    this._resetRound();
    this._welcome(player);
    this._sendStart();
    return { ok: true, player };
  }

  startRound() {
    if (!this.players.host || !this.players.guest) return;
    this._resetRound();
    this._sendStart();
  }

  _resetRound() {
    this.round += 1;
    this.board = createBoard();
    this.moves = [];
    this.turn = BLACK;
    this.winner = null;
    this.winLine = null;
    this.reason = null;
    this.pending = null;
    this.ready = new Set();
    const hostBlack = this.round % 2 === 1;
    this.players.host.color = hostBlack ? BLACK : WHITE;
    this.players.guest.color = hostBlack ? WHITE : BLACK;
    this.state = 'playing';
  }

  _sendStart() {
    for (const p of ROLES.map((r) => this.players[r])) {
      this._send(p, {
        type: 'start',
        round: this.round,
        youAre: p.color,
        turn: BLACK,
        black: this._info(this._byColor(BLACK)),
        white: this._info(this._byColor(WHITE)),
      });
    }
  }

  close(reason = 'closed') {
    for (const role of ROLES) {
      const p = this.players[role];
      if (!p) continue;
      this._clearTimer(p);
      this.players[role] = null;
      const ws = p.ws;
      p.ws = null;
      p.connected = false;
      if (ws) {
        ws.send(JSON.stringify({ type: 'room_closed', reason }));
        ws.close(1000, 'room closed');
      }
    }
    this.onClose?.();
  }

  _create(role, ws, name) {
    const player = {
      role,
      ws,
      connected: true,
      color: null,
      token: role === 'host' ? this.hostToken : randomBytes(12).toString('base64url'),
      name: clean(name, NAME_MAX) || (role === 'host' ? this.hostName : '挑战者'),
    };
    this.players[role] = player;
    this._listen(player, ws);
    return player;
  }

  _listen(player, ws) {
    ws.on('message', (text) => {
      if (player.ws === ws) this._onMessage(player, text);
    });
    ws.on('disconnect', () => this._onDisconnect(player, ws));
  }

  _onMessage(player, text) {
    if (typeof text !== 'string' || text.length > 4096) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'ping':
        this._send(player, { type: 'pong', t: msg.t });
        break;
      case 'move':
        this._move(player, msg);
        break;
      case 'undo_req':
        this._request(player, 'undo');
        break;
      case 'undo_ack':
        this._ack(player, 'undo', msg);
        break;
      case 'draw_req':
        this._request(player, 'draw');
        break;
      case 'draw_ack':
        this._ack(player, 'draw', msg);
        break;
      case 'resign':
        this._resign(player);
        break;
      case 'rematch':
        this._rematch(player);
        break;
      case 'chat':
        this._chat(player, msg);
        break;
      case 'leave':
        this._release(player, 'left');
        break;
      default:
        break;
    }
  }

  _move(player, { r, c }) {
    if (this.state !== 'playing') return this._error(player, '对局尚未开始或已结束');
    if (this.turn !== player.color) return this._error(player, '还没轮到你落子');
    if (!inBounds(r, c) || this.board[r * SIZE + c] !== EMPTY) return this._error(player, '这里不能落子');
    const color = player.color;
    this.board[r * SIZE + c] = color;
    const no = this.moves.push({ r, c, color });
    const winLine = findWinLine(this.board, r, c);
    this.turn = winLine || no === SIZE * SIZE ? null : opponent(color);
    this._broadcast({ type: 'move', r, c, color, no, turn: this.turn });
    if (winLine) this._endGame(color, 'five', winLine);
    else if (no === SIZE * SIZE) this._endGame(null, 'full', null);
  }

  // 仅允许撤回“自己刚落下、对方尚未回应”的那一手
  _request(player, type) {
    if (this.state !== 'playing') return this._error(player, '对局已结束');
    const last = this.moves[this.moves.length - 1];
    if (type === 'undo' && (!last || last.color !== player.color)) {
      return this._error(player, '只能在你落子后、对方落子前悔棋');
    }
    if (this.pending) return this._error(player, '已有一个请求等待对方回应');
    const peer = this.players[peerRole(player.role)];
    if (!peer?.connected) return this._error(player, '对方不在线');
    this.pending = { type, from: player };
    this._send(peer, { type: `${type}_req`, from: player.color, no: this.moves.length });
  }

  _ack(player, type, msg) {
    if (!this.pending || this.pending.type !== type || this.pending.from === player) return;
    const accept = msg.accept === true;
    this.pending = null;
    if (type === 'undo') {
      if (accept) {
        const removed = this.moves.pop();
        if (removed) this.board[removed.r * SIZE + removed.c] = EMPTY;
        this.turn = removed ? removed.color : BLACK;
        this._broadcast({ type: 'undo_result', accept: true, removed, turn: this.turn });
      } else {
        this._broadcast({ type: 'undo_result', accept: false, reason: 'declined' });
      }
      return;
    }
    if (type === 'draw' && accept) this._endGame(null, 'draw', null);
    else if (type === 'draw') this._broadcast({ type: 'draw_result', accept: false, reason: 'declined' });
  }

  _resign(player) {
    if (this.state !== 'playing') return this._error(player, '对局已结束');
    this._endGame(opponent(player.color), 'resign', null);
  }

  _rematch(player) {
    if (this.state !== 'ended') return;
    if (this.ready.has(player)) return;
    this.ready.add(player);
    const peer = this.players[peerRole(player.role)];
    if (peer && this.ready.has(peer)) {
      this.startRound();
      return;
    }
    this._send(peer, { type: 'rematch_req', from: player.role });
  }

  _chat(player, { text }) {
    const content = clean(text, TEXT_MAX);
    if (!content) return;
    this._broadcast({ type: 'chat', from: player.color, name: player.name, text: content });
  }

  _onDisconnect(player, ws) {
    if (player.ws !== ws) return;
    player.ws = null;
    player.connected = false;
    this._send(this.players[peerRole(player.role)], { type: 'peer_offline', role: player.role });
    const wait = this.state === 'waiting' && player.role === 'host' ? this.hostWaitMs : this.reconnectWaitMs;
    this._setTimer(player, wait, () => this._release(player, 'disconnect'));
  }

  // 玩家彻底离开（主动离开或重连超时）
  _release(player, cause) {
    if (this.players[player.role] !== player) return;
    this._clearTimer(player);
    const peer = this.players[peerRole(player.role)];
    const ws = player.ws;
    player.ws = null;
    player.connected = false;
    this.players[player.role] = null;
    this.ready.delete(player);
    this.pending = null;
    if (ws) {
      ws.send(JSON.stringify({ type: 'bye' }));
      ws.close(1000, 'bye');
    }
    if (player.role === 'host') {
      this.close('host_left');
      return;
    }
    if (this.state === 'playing') {
      this._endGame(peer ? peer.color : null, cause === 'left' ? 'peer_left' : 'disconnect', null);
    } else {
      this._send(peer, { type: 'peer_left', reason: cause });
    }
  }

  _endGame(winner, reason, winLine) {
    this.state = 'ended';
    this.winner = winner ?? null;
    this.reason = reason;
    this.winLine = winLine;
    this.turn = null;
    this.pending = null;
    this._broadcast({ type: 'game_over', winner: this.winner, reason, winLine, turn: null });
  }

  _welcome(player) {
    const { host, guest } = this.players;
    this._send(player, {
      type: 'welcome',
      token: player.token,
      role: player.role,
      room: this.code,
      round: this.round,
      state: this.state,
      youAre: player.color,
      black: this._info(this._byColor(BLACK)),
      white: this._info(this._byColor(WHITE)),
      moves: this.moves,
      turn: this.turn,
      winner: this.winner,
      reason: this.reason,
      winLine: this.winLine,
      pending: this.pending && this.pending.from !== player ? { type: this.pending.type, no: this.moves.length } : null,
      ready: [...this.ready].map((p) => p.role),
      hostOnline: !!host?.connected,
      guestOnline: !!guest?.connected,
    });
  }

  _info(player) {
    return player ? { name: player.name, role: player.role } : null;
  }

  _byColor(color) {
    return ROLES.map((r) => this.players[r]).find((p) => p && p.color === color) ?? null;
  }

  _byToken(token) {
    return ROLES.map((r) => this.players[r]).find((p) => p && p.token === token) ?? null;
  }

  _setTimer(player, ms, fn) {
    this._clearTimer(player);
    const timer = setTimeout(() => {
      this.timers.delete(player);
      fn();
    }, ms);
    timer.unref?.();
    this.timers.set(player, timer);
  }

  _clearTimer(player) {
    const timer = this.timers.get(player);
    if (timer) clearTimeout(timer);
    this.timers.delete(player);
  }

  _send(player, data) {
    if (player?.ws && player.connected) player.ws.send(JSON.stringify(data));
  }

  _broadcast(data) {
    for (const role of ROLES) this._send(this.players[role], data);
  }

  _error(player, msg) {
    this._send(player, { type: 'error', msg });
  }
}
