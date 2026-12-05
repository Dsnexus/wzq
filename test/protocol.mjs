// 服务端协议端到端测试：启动真实服务进程，用 WebSocket 走完整个房间流程（零依赖）
// 运行：node test/protocol.mjs
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RECONNECT_WAIT_MS = 1200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
function check(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
  passed += 1;
  console.log('  ✓ ' + msg);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** 启动一个真实的服务进程，等待其就绪 */
async function startServer(extraArgs = []) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'server/main.js'), '--no-open', '--port', String(port), '--reconnect-wait', String(RECONNECT_WAIT_MS), ...extraArgs],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(base + '/api/info');
      if (res.ok) return { port, base, output: () => output, stop: () => child.kill() };
    } catch {
      /* 还没起来 */
    }
    await sleep(100);
  }
  child.kill();
  throw new Error('服务未能启动：' + base + '\n' + output);
}

/** 测试用客户端：记录全部消息，wait(type) 等待下一条指定类型的消息 */
class Client {
  constructor(port) {
    this.port = port;
    this.ws = null;
    this.token = null;
    this.queue = [];
    this.waiters = [];
    this.types = [];
  }

  connect(query = '') {
    this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws${query}`);
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      this.types.push(msg.type);
      if (msg.type === 'welcome') this.token = msg.token;
      const w = this.waiters.find((x) => x.type === msg.type);
      if (w) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        clearTimeout(w.t);
        w.resolve(msg);
      } else this.queue.push(msg);
    };
    this.ws.onclose = () => {
      for (const w of this.waiters.splice(0)) {
        clearTimeout(w.t);
        w.reject(new Error('连接已关闭，仍在等待 ' + w.type));
      }
    };
    return this.wait('welcome');
  }

  send(type, data = {}) {
    this.ws.send(JSON.stringify({ type, ...data }));
  }

  wait(type, ms = 5000) {
    const i = this.queue.findIndex((m) => m.type === type);
    if (i >= 0) return Promise.resolve(this.queue.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = {
        type,
        resolve,
        reject,
        t: setTimeout(() => {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          reject(new Error(`等待消息超时：${type}（已收到：${this.types.join(',')}）`));
        }, ms),
      };
      this.waiters.push(w);
    });
  }

  close() {
    this.ws.onclose = null;
    this.ws.close();
  }
}

const post = (base, path, body) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then((r) => r.json());
const del = (base, path, body) =>
  fetch(base + path, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

// ---------------------------------------------------------------- 桌面 / 局域网形态

async function singleMode(server) {
  const { port: PORT, base: BASE } = server;

  console.log('\n[静态资源与接口]');
  const index = await (await fetch(BASE + '/')).text();
  check(index.includes('id="stage"'), 'GET / 返回页面');
  const shared = await fetch(BASE + '/shared/gomoku.js');
  check(shared.ok && (await shared.text()).includes('findWinLine'), '/shared/gomoku.js 可访问');
  const traversal = await fetch(BASE + '/%2e%2e/package.json');
  check(traversal.status === 403 || traversal.status === 404, '路径穿越被拒绝');
  const missing = await fetch(BASE + '/nope.js');
  check(missing.status === 404, '不存在的文件返回 404');
  const info = await (await fetch(BASE + '/api/info')).json();
  check(info.app === 'wzq-3d' && info.room === null && info.public === false, '/api/info 初始无房间（桌面形态）');
  const scan = await (await fetch(BASE + '/api/scan')).json();
  check(Array.isArray(scan.rooms), '/api/scan 返回数组');

  console.log('\n[建房与加入]');
  const created = await post(BASE, '/api/room', { name: '房主甲' });
  check(created.room.code.length === 4 && created.room.hostToken, 'POST /api/room 返回房号与令牌');
  check(Array.isArray(created.ips), '返回局域网地址列表');
  const again = await post(BASE, '/api/room');
  check(again.room.code === created.room.code, '重复创建返回同一房间');

  const bad = new Client(PORT);
  const rejected = bad.connect('?token=invalid&name=x').catch(() => null);
  const errMsg = await bad.wait('error').catch((e) => ({ msg: e.message }));
  check(errMsg.code === 'rejected', '无效令牌被拒绝');
  await rejected;

  const host = new Client(PORT);
  const hw = await host.connect(`?name=${encodeURIComponent('房主甲')}&token=${created.room.hostToken}`);
  check(hw.role === 'host' && hw.state === 'waiting' && hw.room === created.room.code, '房主收到 welcome（等待中）');
  check(host.token === created.room.hostToken, '房主令牌保持不变');

  const guest = new Client(PORT);
  const gw = await guest.connect(`?name=${encodeURIComponent('对手乙')}`);
  check(gw.role === 'guest' && gw.youAre === 2, '挑战者收到 welcome，执白');
  const hs = await host.wait('start');
  const gs = await guest.wait('start');
  check(hs.round === 1 && hs.youAre === 1 && gs.youAre === 2 && hs.black.name === '房主甲' && hs.white.name === '对手乙', '双方收到 start，第 1 局房主执黑');

  console.log('\n[落子与校验]');
  guest.send('move', { r: 7, c: 7 });
  const notTurn = await guest.wait('error');
  check(notTurn.msg.includes('还没轮到你'), '未轮到时落子被拒绝');
  host.send('move', { r: 7, c: 7 });
  const m1h = await host.wait('move');
  const m1g = await guest.wait('move');
  check(m1h.no === 1 && m1h.color === 1 && m1h.turn === 2 && m1g.no === 1, '双方收到第 1 手，轮到白方');
  host.send('move', { r: 8, c: 8 });
  check((await host.wait('error')).msg.includes('还没轮到你'), '连续落子被拒绝');
  guest.send('move', { r: 7, c: 7 });
  check((await guest.wait('error')).msg.includes('不能落子'), '落在已有棋子的交叉点被拒绝');
  guest.send('move', { r: 15, c: 0 });
  check((await guest.wait('error')).msg.includes('不能落子'), '越界坐标被拒绝');
  guest.send('move', { r: 'x', c: 0 });
  check((await guest.wait('error')).msg.includes('不能落子'), '非法坐标被拒绝');

  console.log('\n[悔棋]');
  guest.send('undo_req');
  check((await guest.wait('error')).msg.includes('只能在你落子后'), '不能悔对方的棋');
  host.send('undo_req');
  const ur = await guest.wait('undo_req');
  check(ur.from === 1 && ur.no === 1, '挑战者收到悔棋请求');
  host.send('undo_req');
  check((await host.wait('error')).msg.includes('已有一个请求'), '同一时间只允许一个请求');
  guest.send('undo_ack', { accept: false });
  const declinedH = await host.wait('undo_result');
  const declinedG = await guest.wait('undo_result');
  check(declinedH.accept === false && declinedG.accept === false, '拒绝悔棋双方同步');
  host.send('undo_req');
  await guest.wait('undo_req');
  guest.send('undo_ack', { accept: true });
  const undoH = await host.wait('undo_result');
  const undoG = await guest.wait('undo_result');
  check(undoH.accept === true && undoH.removed.r === 7 && undoH.turn === 1 && undoG.accept === true, '同意悔棋后棋子移除、轮回黑方');
  host.send('move', { r: 0, c: 0 });
  await guest.wait('move');
  await host.wait('move');

  console.log('\n[聊天与求和]');
  guest.send('chat', { text: '  好棋！  ' });
  const chat = await host.wait('chat');
  check(chat.text === '好棋！' && chat.from === 2 && chat.name === '对手乙', '聊天转发给对方（已去空白）');
  host.send('draw_req');
  check((await guest.wait('draw_req')).from === 1, '挑战者收到求和请求');
  guest.send('draw_ack', { accept: false });
  const dDeclined = await host.wait('draw_result');
  check(dDeclined.accept === false, '拒绝求和');
  guest.send('draw_req');
  await host.wait('draw_req');
  host.send('draw_ack', { accept: true });
  const overH = await host.wait('game_over');
  const overG = await guest.wait('game_over');
  check(overH.winner === null && overH.reason === 'draw' && overG.reason === 'draw', '同意求和 → 和棋');

  console.log('\n[再来一局]');
  guest.send('rematch');
  check((await host.wait('rematch_req')).from === 'guest', '房主收到再来一局请求');
  host.send('rematch');
  const s2h = await host.wait('start');
  const s2g = await guest.wait('start');
  check(s2h.round === 2 && s2h.youAre === 2 && s2g.youAre === 1 && s2h.turn === 1, '第 2 局双方换色，黑方先行');

  console.log('\n[五连胜负]');
  const line = [[7, 3], [7, 4], [7, 5], [7, 6], [7, 7]];
  const fillers = [[0, 1], [0, 2], [0, 3], [0, 4]];
  for (let i = 0; i < line.length; i++) {
    guest.send('move', { r: line[i][0], c: line[i][1] });
    await host.wait('move');
    await guest.wait('move');
    if (i < fillers.length) {
      host.send('move', { r: fillers[i][0], c: fillers[i][1] });
      await guest.wait('move');
      await host.wait('move');
    }
  }
  const winH = await host.wait('game_over');
  const winG = await guest.wait('game_over');
  check(winH.winner === 1 && winH.reason === 'five' && winH.winLine?.length === 5 && winG.winner === 1, '第 9 手黑方五连胜');
  host.send('resign');
  check((await host.wait('error')).msg.includes('已结束'), '对局结束后不能再认输');

  console.log('\n[断线重连]');
  guest.close();
  const off = await host.wait('peer_offline');
  check(off.role === 'guest', '房主收到对方离线');
  await sleep(RECONNECT_WAIT_MS + 400);
  const left = await host.wait('peer_left');
  check(left.reason === 'disconnect', '超过重连时间后释放对方');
  const summary = (await (await fetch(BASE + '/api/info')).json()).room;
  check(summary.players === 1 && summary.state === 'waiting', '房间摘要回到等待状态');
  const late = new Client(PORT);
  const lateErr = await late.connect(`?name=late&token=${guest.token}`).then(() => null, (e) => e.message);
  check(lateErr !== null, '过期的令牌无法再回到座位');

  const guest2 = new Client(PORT);
  const g2w = await guest2.connect(`?name=${encodeURIComponent('新对手')}`);
  check(g2w.role === 'guest' && g2w.state === 'playing' && g2w.round === 3, '新对手加入即进入新一局');
  const s3h = await host.wait('start');
  check(s3h.round === 3 && s3h.white.name === '新对手', '第 3 局与新对手开始');

  console.log('\n[重连恢复]');
  const keep = guest2.token;
  guest2.close();
  await host.wait('peer_offline');
  const re = new Client(PORT);
  const rw = await re.connect(`?name=${encodeURIComponent('新对手')}&token=${keep}`);
  check(rw.role === 'guest' && rw.state === 'playing' && rw.youAre === 2 && rw.round === 3, '重连后恢复座位与颜色');
  host.send('move', { r: 7, c: 7 });
  await re.wait('move');
  const re2 = new Client(PORT);
  const rw2 = await re2.connect(`?name=${encodeURIComponent('新对手')}&token=${keep}`);
  check(rw2.moves.length === 1 && rw2.moves[0].r === 7, '再次重连拿到完整棋谱');
  const superseded = await new Promise((resolve) => {
    re.ws.addEventListener('close', (ev) => resolve(ev.code), { once: true });
    setTimeout(() => resolve(null), 2000);
  });
  check(superseded === 4000, '旧连接被顶下线（4000）');

  console.log('\n[离开与关房]');
  re2.send('leave');
  const bye = await re2.wait('bye');
  check(bye.type === 'bye', '主动离开收到 bye');
  const ended = await host.wait('game_over');
  check(ended.reason === 'peer_left' && ended.winner === 1, '对方离开判房主胜');
  await sleep(200);
  const after = (await (await fetch(BASE + '/api/info')).json()).room;
  check(after.players === 1 && after.state === 'waiting', '对手离开后房间仍可加入');

  const delRes = await del(BASE, '/api/room');
  check(delRes.ok, 'DELETE /api/room 关闭房间');
  const closed = await host.wait('room_closed');
  check(closed.reason === 'closed', '房主收到 room_closed');
  const none = (await (await fetch(BASE + '/api/info')).json()).room;
  check(none === null, '房间已清空');
}

// ---------------------------------------------------------------- 云服务器公开形态

async function publicMode(server) {
  const { port: PORT, base: BASE } = server;

  console.log('\n[公开形态：接口]');
  const info = await (await fetch(BASE + '/api/info')).json();
  check(info.public === true && info.rooms === 0 && info.maxRooms > 0 && info.ips === undefined, '/api/info 报告公开形态且不暴露网卡地址');
  const scan = await (await fetch(BASE + '/api/scan')).json();
  check(scan.rooms.length === 0, '公开形态不做局域网扫描');
  const list = await (await fetch(BASE + '/api/room')).json();
  check(list.room === null, '公开形态不提供房间列表');

  console.log('\n[公开形态：多房间]');
  const roomA = await post(BASE, '/api/room', { name: '甲房主' });
  const roomB = await post(BASE, '/api/room', { name: '乙房主' });
  check(roomA.public === true && roomB.public === true, '任何人都能建房');
  check(roomA.room.code !== roomB.room.code, '两个房间房号不同');
  check(roomA.ips === undefined, '公开形态不返回网卡地址');
  const count = (await (await fetch(BASE + '/api/info')).json()).rooms;
  check(count === 2, '房间计数为 2');

  const noRoom = new Client(PORT);
  const noRoomErr = await noRoom.connect('?name=x&room=ZZZZ').then(() => null, (e) => e.message);
  check(noRoomErr !== null, '加入不存在的房号被拒绝');

  const hostA = new Client(PORT);
  const wA = await hostA.connect(`?name=${encodeURIComponent('甲房主')}&room=${roomA.room.code}&token=${roomA.room.hostToken}`);
  check(wA.role === 'host' && wA.room === roomA.room.code, '房主 A 连入自己的房间');
  const wrongToken = new Client(PORT);
  const wrongErr = await wrongToken.connect(`?name=y&room=${roomB.room.code}&token=${roomA.room.hostToken}`).then(() => null, (e) => e.message);
  check(wrongErr !== null, 'A 的房主令牌进不了 B 的房间');

  const hostB = new Client(PORT);
  await hostB.connect(`?name=${encodeURIComponent('乙房主')}&room=${roomB.room.code}&token=${roomB.room.hostToken}`);
  const guestA = new Client(PORT);
  await guestA.connect(`?name=${encodeURIComponent('甲的对手')}&room=${roomA.room.code}`);
  await hostA.wait('start');
  const third = new Client(PORT);
  const thirdErr = await third.connect(`?name=z&room=${roomA.room.code}`).then(() => null, (e) => e.message);
  check(thirdErr !== null, '满员房间拒绝第三人');
  check(await hostB.wait('start', 1500).then(() => false, () => true), 'A 房间开局不影响 B 房间');

  console.log('\n[公开形态：房间隔离]');
  hostA.send('move', { r: 7, c: 7 });
  await guestA.wait('move');
  await hostA.wait('move');
  hostA.send('chat', { text: '只给 A 房间' });
  await guestA.wait('chat');
  const leaked = await hostB.wait('move', 500).then(() => true, () => false);
  check(leaked === false, 'A 房间的落子不会发给 B 房间');

  console.log('\n[公开形态：关房权限]');
  const forbidden = await del(BASE, '/api/room', { code: roomA.room.code, token: 'wrong' });
  check(forbidden.status === 403, '没有房主令牌不能关房');
  const missing = await del(BASE, '/api/room', { code: 'QQQQ', token: 'x' });
  check(missing.status === 403, '关闭不存在的房间被拒绝');
  const ok = await del(BASE, '/api/room', { code: roomA.room.code, token: roomA.room.hostToken });
  check(ok.ok, '房主令牌可以关房');
  const closedA = await hostA.wait('room_closed');
  const closedGuest = await guestA.wait('room_closed');
  check(closedA.reason === 'closed' && closedGuest.reason === 'closed', '房间内双方都收到 room_closed');
  const countAfter = (await (await fetch(BASE + '/api/info')).json()).rooms;
  check(countAfter === 1, '关闭后房间计数减一');

  hostB.close();
  await sleep(RECONNECT_WAIT_MS + 400);
  await sleep(100);
  const swept = (await (await fetch(BASE + '/api/info')).json()).rooms;
  check(swept === 0, '房主掉线超时后房间自动回收');
}

async function main() {
  const single = await startServer();
  console.log(`桌面形态服务进程端口 ${single.port}`);
  try {
    await singleMode(single);
  } catch (err) {
    console.error('\n' + (err.stack || err.message));
    console.error('\n--- 服务进程输出 ---\n' + single.output());
    process.exitCode = 1;
  } finally {
    single.stop();
  }

  if (!process.exitCode) {
    const pub = await startServer(['--public', '--host-wait', String(RECONNECT_WAIT_MS)]);
    console.log(`\n公开形态服务进程端口 ${pub.port}`);
    try {
      await publicMode(pub);
    } catch (err) {
      console.error('\n' + (err.stack || err.message));
      console.error('\n--- 服务进程输出 ---\n' + pub.output());
      process.exitCode = 1;
    } finally {
      pub.stop();
    }
  }

  if (!process.exitCode) console.log(`\n全部通过：${passed} 项断言`);
  else console.error(`\n失败：已通过 ${passed} 项`);
}

main();
