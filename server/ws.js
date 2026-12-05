// 极简 WebSocket 服务端实现（RFC 6455），仅依赖 Node 内置模块
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 64 * 1024;

const OP = { CONTINUATION: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

export function encodeFrame(data, opcode = OP.TEXT) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

export class WSConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.alive = true;
    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', () => this._teardown());
    socket.on('close', () => this._teardown());
    socket.on('end', () => this._teardown());
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (!this.closed) {
      const frame = this._readFrame();
      if (!frame) break;
      this._handleFrame(frame);
    }
  }

  _readFrame() {
    const b = this.buffer;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (b.length < 4) return null;
      len = b.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (b.length < 10) return null;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(MAX_PAYLOAD)) {
        this.close(1009, 'too large');
        return null;
      }
      len = Number(big);
      offset = 10;
    }
    if (len > MAX_PAYLOAD) {
      this.close(1009, 'too large');
      return null;
    }
    if (!masked) {
      this.close(1002, 'unmasked');
      return null;
    }
    if (b.length < offset + 4 + len) return null;
    const mask = b.subarray(offset, offset + 4);
    const payload = Buffer.from(b.subarray(offset + 4, offset + 4 + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buffer = b.subarray(offset + 4 + len);
    return { fin, opcode, payload };
  }

  _handleFrame(frame) {
    switch (frame.opcode) {
      case OP.CONTINUATION: {
        if (!this.fragmentOpcode) return this.close(1002, 'unexpected continuation');
        this.fragments.push(frame.payload);
        if (frame.fin) {
          const full = Buffer.concat(this.fragments);
          const opcode = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = 0;
          this._deliver(opcode, full);
        }
        break;
      }
      case OP.TEXT:
      case OP.BINARY: {
        if (!frame.fin) {
          this.fragmentOpcode = frame.opcode;
          this.fragments = [frame.payload];
          break;
        }
        this._deliver(frame.opcode, frame.payload);
        break;
      }
      case OP.CLOSE: {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
        this.close(code === 1005 || code === 1006 ? 1000 : code);
        break;
      }
      case OP.PING:
        this._write(encodeFrame(frame.payload, OP.PONG));
        break;
      case OP.PONG:
        this.alive = true;
        break;
      default:
        this.close(1002, 'unknown opcode');
    }
  }

  _deliver(opcode, payload) {
    if (opcode === OP.TEXT) this.emit('message', payload.toString('utf8'));
    else this.emit('binary', payload);
  }

  send(data) {
    if (this.closed) return;
    this._write(encodeFrame(data, OP.TEXT));
  }

  ping() {
    if (this.closed) return;
    this._write(encodeFrame(Buffer.alloc(0), OP.PING));
  }

  _write(buf) {
    if (this.socket.destroyed || this.socket.writableEnded) return;
    this.socket.write(buf);
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason), 'utf8').subarray(0, 120);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this._write(encodeFrame(payload, OP.CLOSE));
    this.closed = true;
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 2000).unref();
    this.emit('disconnect');
  }

  _teardown() {
    if (this.closed) return;
    this.closed = true;
    this.emit('disconnect');
  }
}

/**
 * 完成 HTTP → WebSocket 升级握手，返回连接对象；握手失败时返回 null。
 */
export function upgradeToWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (!key || upgrade !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
      '\r\n',
  );
  const conn = new WSConnection(socket);
  if (head && head.length) conn._onData(head);
  return conn;
}
