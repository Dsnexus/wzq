// 局域网房间发现：UDP 广播探测，房间主机单播应答
import dgram from 'node:dgram';
import os from 'node:os';

export const DISCOVERY_PORT = 48666;
const MAGIC = 'WZQ1:';

export function parsePacket(buf) {
  const text = buf.toString('utf8');
  if (!text.startsWith(MAGIC)) return null;
  try {
    const msg = JSON.parse(text.slice(MAGIC.length));
    return msg && msg.v === 1 ? msg : null;
  } catch {
    return null;
  }
}

export function encodePacket(msg) {
  return MAGIC + JSON.stringify({ v: 1, ...msg });
}

const toInt = (ip) => {
  if (typeof ip !== 'string') return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = (value << 8) + n;
  }
  return value >>> 0;
};

const toStr = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

/** 由 IPv4 地址与子网掩码推算定向广播地址 */
export function broadcastOf(address, netmask = '255.255.255.0') {
  const a = toInt(address);
  const m = toInt(netmask);
  if (a === null || m === null) return null;
  return toStr(((a & m) | (~m >>> 0)) >>> 0);
}

/** 本机所有非回环 IPv4 地址 */
export function localIPv4s() {
  const result = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) result.push(net.address);
    }
  }
  return result;
}

/** 需要探测的广播地址集合（逐接口定向广播 + 受限广播） */
export function broadcastAddresses() {
  const result = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      const bc = broadcastOf(net.address, net.netmask);
      if (bc) result.add(bc);
    }
  }
  return [...result];
}

export class Discovery {
  constructor(uid, describe) {
    this.uid = uid;
    this.describe = describe; // 返回房间摘要，或 null 表示当前没有房间
    this.server = null;
  }

  /** 监听探测包；端口被占用（例如同机多开）时返回 false，不影响加入方扫描 */
  async listen() {
    const sock = dgram.createSocket({ type: 'udp4' });
    sock.on('message', (msg, rinfo) => {
      const pkt = parsePacket(msg);
      if (!pkt || pkt.t !== 'probe') return;
      const info = typeof this.describe === 'function' ? this.describe() : null;
      if (!info) return;
      sock.send(encodePacket({ t: 'room', id: pkt.id, ...info }), rinfo.port, rinfo.address);
    });
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        sock.once('error', onError);
        sock.bind(DISCOVERY_PORT, () => {
          sock.off('error', onError);
          sock.on('error', () => {});
          resolve();
        });
      });
    } catch (err) {
      sock.close();
      return false;
    }
    sock.unref();
    this.server = sock;
    return true;
  }

  stop() {
    if (this.server) {
      try { this.server.close(); } catch {}
      this.server = null;
    }
  }

  /**
   * 扫描局域网内的房间：多轮广播探测，收集应答。
   * 返回 [{ ip, port, code, host, players, state, latency }]
   */
  scan({ timeout = 2400, rounds = [0, 650, 1400] } = {}) {
    return new Promise((resolve) => {
      const sock = dgram.createSocket({ type: 'udp4' });
      const found = new Map();
      const sentAt = new Map();
      const timers = [];
      let finished = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        for (const t of timers) clearTimeout(t);
        try { sock.close(); } catch {}
        const rooms = [...found.values()].sort((a, b) => a.latency - b.latency || a.ip.localeCompare(b.ip, undefined, { numeric: true }));
        resolve(rooms);
      };

      sock.on('error', () => {});
      sock.on('message', (msg, rinfo) => {
        const pkt = parsePacket(msg);
        if (!pkt || pkt.t !== 'room' || pkt.uid === this.uid) return;
        if (!Number.isInteger(pkt.port) || pkt.port <= 0 || pkt.port > 65535) return;
        // 同一房间可能从多个网卡应答，按房间 uid 去重，只保留延迟最低的地址
        const key = pkt.uid ? `uid:${pkt.uid}` : `${rinfo.address}:${pkt.port}`;
        const latency = sentAt.has(pkt.id) ? Math.max(0, Date.now() - sentAt.get(pkt.id)) : null;
        const prev = found.get(key);
        if (prev && (latency == null || (prev.latency != null && latency >= prev.latency))) return;
        found.set(key, {
          ip: rinfo.address,
          port: pkt.port,
          latency,
          uid: pkt.uid || undefined,
          code: String(pkt.code || '').slice(0, 8),
          host: String(pkt.host || '房主').slice(0, 12),
          players: pkt.players === 2 ? 2 : 1,
          state: pkt.state === 'playing' || pkt.state === 'ended' ? pkt.state : 'waiting',
        });
      });

      const sendProbe = () => {
        const id = Date.now();
        sentAt.set(id, Date.now());
        const buf = Buffer.from(encodePacket({ t: 'probe', id }));
        for (const address of broadcastAddresses()) {
          sock.send(buf, DISCOVERY_PORT, address, () => {});
        }
      };

      sock.bind(() => {
        try { sock.setBroadcast(true); } catch {}
        for (const delay of rounds) {
          if (delay === 0) sendProbe();
          else timers.push(setTimeout(sendProbe, delay));
        }
        timers.push(setTimeout(finish, timeout));
      });
    });
  }
}
