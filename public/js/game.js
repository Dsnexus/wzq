// 对局模型：同屏模式由它裁决胜负；联机模式下是服务端状态的本地镜像
import { SIZE, EMPTY, BLACK, WHITE, createBoard, findWinLine, opponent } from '/shared/gomoku.js';

export class GameModel {
  constructor() {
    this.board = createBoard();
    this.moves = [];
    this.turn = BLACK;
    this.state = 'idle';
    this.round = 0;
    this.winner = null;
    this.winLine = null;
    this.reason = null;
    this.handlers = new Map();
  }

  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(fn);
    return () => this.handlers.get(event)?.delete(fn);
  }

  _emit(event, data) {
    for (const fn of this.handlers.get(event) ?? []) fn(data);
  }

  get lastMove() {
    return this.moves[this.moves.length - 1] ?? null;
  }

  canPlace(r, c) {
    return this.state === 'playing' && inRange(r, c) && this.board[r * SIZE + c] === EMPTY;
  }

  reset() {
    this._clearBoard();
    this.state = 'idle';
    this.round = 0;
    this._emit('reset');
    this._emit('change');
  }

  start(round = 1) {
    this._clearBoard();
    this.state = 'playing';
    this.round = round;
    this._emit('reset');
    this._emit('change');
  }

  /** 权威落子（同屏模式） */
  place(r, c) {
    if (!this.canPlace(r, c)) return false;
    const color = this.turn;
    this._set(r, c, color);
    const line = findWinLine(this.board, r, c);
    if (line) this._over(color, 'five', line);
    else if (this.moves.length === SIZE * SIZE) this._over(null, 'full', null);
    else this.turn = opponent(color);
    this._emit('change');
    return true;
  }

  /** 同屏悔棋：撤回最后一手 */
  undo() {
    const last = this.lastMove;
    if (!last) return false;
    this.board[last.r * SIZE + last.c] = EMPTY;
    this.moves.pop();
    this.state = 'playing';
    this.winner = null;
    this.winLine = null;
    this.reason = null;
    this.turn = last.color;
    this._emit('undo', last);
    this._emit('change');
    return true;
  }

  /** 以下为联机镜像接口：无条件应用服务端结果 */
  applyMove({ r, c, color, turn }) {
    if (!inRange(r, c) || this.board[r * SIZE + c] !== EMPTY) return;
    this._set(r, c, color);
    this.turn = turn ?? opponent(color);
    this.state = 'playing';
    this._emit('change');
  }

  applyUndo({ removed, turn }) {
    if (!removed) return;
    this.board[removed.r * SIZE + removed.c] = EMPTY;
    this.moves.pop();
    this.turn = turn;
    this._emit('undo', removed);
    this._emit('change');
  }

  setOver(winner, reason, winLine) {
    this._over(winner ?? null, reason, winLine ?? null);
  }

  /** 用服务端的完整状态覆盖本地模型 */
  load(s) {
    this._clearBoard();
    this.round = s.round ?? 0;
    for (const m of s.moves ?? []) {
      if (!inRange(m.r, m.c) || this.board[m.r * SIZE + m.c] !== EMPTY) continue;
      this.board[m.r * SIZE + m.c] = m.color;
      this.moves.push({ r: m.r, c: m.c, color: m.color, no: this.moves.length + 1 });
    }
    this.turn = s.turn ?? null;
    this.state = s.state ?? 'idle';
    this.winner = s.winner ?? null;
    this.reason = s.reason ?? null;
    this.winLine = s.winLine ?? null;
    this._emit('reset');
    this._emit('sync');
    this._emit('change');
  }

  _set(r, c, color) {
    this.board[r * SIZE + c] = color;
    const move = { r, c, color, no: this.moves.length + 1 };
    this.moves.push(move);
    this._emit('stone', move);
  }

  _over(winner, reason, winLine) {
    this.state = 'ended';
    this.winner = winner;
    this.reason = reason;
    this.winLine = winLine;
    this.turn = null;
    this._emit('over', { winner, reason, winLine });
    this._emit('change');
  }

  _clearBoard() {
    this.board.fill(EMPTY);
    this.moves = [];
    this.turn = BLACK;
    this.winner = null;
    this.winLine = null;
    this.reason = null;
  }
}

function inRange(r, c) {
  return Number.isInteger(r) && Number.isInteger(c) && r >= 0 && r < SIZE && c >= 0 && c < SIZE;
}
