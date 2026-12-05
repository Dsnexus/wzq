// 打包脚本：用 Node 26 的 --build-sea + useVfs 把整个项目打成单文件 exe
// 运行：node tools/build-exe.mjs        （要求 Node.js ≥ 26，产物在 dist/）
//
// 原理：
//   1. 把 server/ shared/ public/ 与 sea-entry.mjs、package.json 全部作为资产内嵌；
//      useVfs 会把它们挂成只读虚拟文件系统，主脚本位于根目录，
//      相对 import 与 node:sea.getRawAsset 都按项目内的相对路径访问。
//   2. Node 产出的 exe 继承 node.exe 的控制台子系统；双击会带出一个黑框，
//      这里把 PE 头的 Subsystem 字段从 CONSOLE(3) 改成 GUI(2)（与 rcedit 做法一致），
//      让 exe 静默运行——日志会写进 %TEMP%\wzq-3d.log。
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, '弈3D五子棋.exe');
const CONFIG = path.join(DIST, 'sea-config.json');

/** 收集要内嵌的文件：键 = 项目相对路径（POSIX 风格），值 = 绝对路径 */
async function collectAssets() {
  const assets = {
    'sea-entry.mjs': path.join(ROOT, 'sea-entry.mjs'),
    'package.json': path.join(ROOT, 'package.json'),
  };

  const walk = async (dir) => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(ROOT, full).split(path.sep).join('/');
      if (entry.isDirectory()) await walk(full);
      else assets[rel] = full;
    }
  };
  for (const dir of ['server', 'shared', 'public']) await walk(path.join(ROOT, dir));
  return assets;
}

/** 把 PE 的 Subsystem 从 CONSOLE(3) 改为 GUI(2)；顺带校验 PE 结构 */
function patchSubsystem(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) throw new Error('不是有效的 PE 文件（缺 DOS 头）');
  const peOff = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(peOff) !== 0x00004550) throw new Error('不是有效的 PE 文件（缺 PE 签名）');
  const magic = buf.readUInt16LE(peOff + 24);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error(`未知的 PE 可选头格式：0x${magic.toString(16)}`);
  const off = peOff + 24 + 68; // Subsystem 字段
  const current = buf.readUInt16LE(off);
  if (current !== 2 && current !== 3) throw new Error(`未知的 Subsystem 值：${current}`);
  buf.writeUInt16LE(2, off);
  return current;
}

async function main() {
  const nodeBin = process.execPath;
  await fsp.rm(DIST, { recursive: true, force: true });
  await fsp.mkdir(DIST, { recursive: true });

  // --build-sea 需要 Node 26+；先用无副作用的调用探测
  try {
    await run(nodeBin, ['--build-sea=' + path.join(DIST, 'probe.json')], {});
  } catch (err) {
    if (String(err.message).includes('bad option')) {
      throw new Error(`当前 Node（${process.version}）不支持 --build-sea，请用 Node.js 26 或更高版本运行本脚本`);
    }
  }

  const assets = await collectAssets();
  const config = {
    main: path.join(ROOT, 'sea-entry.mjs'),
    mainFormat: 'module',
    output: OUT,
    useVfs: true,
    disableExperimentalSEAWarning: true,
    assets,
  };
  await fsp.writeFile(CONFIG, JSON.stringify(config, null, 2), 'utf8');

  const { stdout } = await run(nodeBin, ['--build-sea', CONFIG], { cwd: ROOT });
  process.stdout.write(stdout);

  // 控制台子系统 → GUI：双击运行不再弹黑框
  const buf = await fsp.readFile(OUT);
  const before = patchSubsystem(buf);
  await fsp.writeFile(OUT, buf);

  const size = (await fsp.stat(OUT)).size;
  console.log(`\n打包完成：${path.relative(ROOT, OUT)}（${(size / 1024 / 1024).toFixed(1)} MB，子系统 ${before === 3 ? 'CONSOLE→GUI' : 'GUI'}）`);
  console.log('双击即可运行；日志位于 %TEMP%\\wzq-3d.log');
}

main().catch((err) => {
  console.error('打包失败：' + (err.stderr || err.message));
  process.exit(1);
});
