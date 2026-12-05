// 游戏连接（WebSocket 客户端）：自动重连、令牌保持
export class GameClient {
  constructor() {
    this.handlers = new Map();
    this.ws = null;
    this.url = null;
    this.name = '';
    this.token = null;
    this.autoReconnect = false;
    this.fatal = false;
    this.attempt = 0;
    this.timer = null;
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
    return () => this.handlers.get(type)?.delete(fn);
  }

  _emit(type, data) {
    for (const fn of this.handlers.get(type) ?? []) fn(data);
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** 连接并等待服务端 welcome；失败时 reject */
  connect(url, { name = '', token = null } = {}) {
    this._clearTimer();
    this._drop();
    this.url = url;
    this.name = name;
    this.token = token;
    this.fatal = false;
    this.attempt = 0;
    return this._open(true);
  }

  send(type, data = {}) {
    if (!this.connected) return false;
    this.ws.send(JSON.stringify({ type, ...data }));
    return true;
  }

  /** 主动断开：不再自动重连 */
  disconnect() {
    this.autoReconnect = false;
    this._clearTimer();
    this._drop();
  }

  _drop() {
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onclose = null;
      ws.onmessage = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  _clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  _open(first) {
    return new Promise((resolve, reject) => {
      // 在传入的 URL 上追加参数，兼容带 ?room= 的地址
      const target = new URL(this.url);
      if (this.name) target.searchParams.set('name', this.name);
      if (this.token) target.searchParams.set('token', this.token);
      const ws = new WebSocket(target);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.fatal = true;
          ws.close();
          reject(new Error('timeout'));
        }
      }, 8000);

      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.type === 'welcome') {
          this.token = msg.token;
          this.attempt = 0;
          if (!first) this._emit('reconnected', msg);
          this._emit('welcome', msg);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(msg);
          }
          return;
        }
        if (msg.type === 'room_closed' || (msg.type === 'error' && msg.code === 'rejected')) {
          this.fatal = true;
        }
        if (!settled && this.fatal) {
          settled = true;
          clearTimeout(timer);
          const err = new Error(msg.msg || 'room_closed');
          err.code = msg.code ?? 'room_closed';
          reject(err);
        }
        this._emit(msg.type, msg);
        this._emit('*', msg);
      };

      ws.onclose = (ev) => {
        clearTimeout(timer);
        if (this.ws === ws) this.ws = null;
        if (!settled) {
          settled = true;
          this.fatal = true;
          reject(new Error('connect_failed'));
        }
        this._emit('close', ev);
        this._scheduleReconnect();
      };

      ws.onerror = () => {};
    });
  }

  _scheduleReconnect() {
    if (!this.autoReconnect || this.fatal || this.timer) return;
    const delay = Math.min(1000 * Math.pow(1.6, this.attempt), 5000);
    this.attempt += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.autoReconnect || this.fatal) return;
      this._open(false).catch(() => {});
    }, delay);
  }
}
