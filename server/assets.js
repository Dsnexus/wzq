// 静态资源读取：开发模式从磁盘读取；打包成 exe 后从内嵌资源读取
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sea = await (async () => {
  try {
    const mod = await import('node:sea');
    return mod.isSea() ? mod : null;
  } catch {
    return null;
  }
})();

export const IS_SEA = !!sea;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cache = new Map();

/** 读取项目内文件，rel 形如 'public/index.html'；不存在时 reject */
export async function readAsset(rel) {
  if (sea) {
    // exe 内嵌资源的键就是相对项目根目录的路径（见 tools/build-exe.mjs）
    if (!cache.has(rel)) cache.set(rel, Buffer.from(sea.getRawAsset(rel)));
    return cache.get(rel);
  }
  return fsp.readFile(path.join(ROOT, rel));
}
