// 程序化生成贴图：棋盘木纹、桌面、粒子光斑（不依赖任何外部图片资源）
import * as THREE from 'three';
import { SIZE } from '/shared/gomoku.js';

export const BOARD_WIDTH = 16.4;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function speckle(ctx, size, rnd, alpha) {
  const n = 256;
  const tile = document.createElement('canvas');
  tile.width = tile.height = n;
  const g = tile.getContext('2d');
  const img = g.createImageData(n, n);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = 110 + rnd() * 90;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  ctx.save();
  ctx.globalCompositeOperation = 'overlay';
  ctx.globalAlpha = alpha;
  for (let y = 0; y < size; y += n) {
    for (let x = 0; x < size; x += n) ctx.drawImage(tile, x, y);
  }
  ctx.restore();
}

function drawGrid(g, size) {
  const cell = size / BOARD_WIDTH;
  const center = size / 2;
  const half = ((SIZE - 1) / 2) * cell;
  const pos = (i) => center + (i - (SIZE - 1) / 2) * cell;
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(40,24,10,0.86)';
  g.lineWidth = Math.max(1.6, size / 1000);
  g.beginPath();
  for (let i = 0; i < SIZE; i++) {
    g.moveTo(center - half, pos(i));
    g.lineTo(center + half, pos(i));
    g.moveTo(pos(i), center - half);
    g.lineTo(pos(i), center + half);
  }
  g.stroke();
  g.lineWidth = Math.max(2.6, size / 620);
  g.strokeRect(center - half, center - half, half * 2, half * 2);
  g.fillStyle = 'rgba(40,24,10,0.92)';
  const starR = size / 230;
  for (const [r, c] of [[3, 3], [3, 11], [11, 3], [11, 11], [7, 7]]) {
    g.beginPath();
    g.arc(pos(c), pos(r), starR, 0, Math.PI * 2);
    g.fill();
  }
}

/**
 * 木纹贴图。grid=true 时叠加棋盘线（用于顶面）；horizontal=true 时纹理横向（用于侧面）。
 */
export function makeWoodTexture({ size = 2048, grid = false, horizontal = false, seed = 11, anisotropy = 8 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  const rnd = mulberry32(seed);

  const base = g.createLinearGradient(0, 0, size, size * 0.6);
  base.addColorStop(0, '#e2b977');
  base.addColorStop(0.5, '#d6a862');
  base.addColorStop(1, '#cc9b53');
  g.fillStyle = base;
  g.fillRect(0, 0, size, size);

  // 宽色带：模拟木材的疏密变化
  for (let i = 0; i < 110; i++) {
    const p = rnd() * size;
    const w = size * (0.008 + rnd() * 0.06);
    const dark = rnd() < 0.6;
    g.fillStyle = dark
      ? `rgba(122,76,28,${(0.02 + rnd() * 0.05).toFixed(3)})`
      : `rgba(255,234,196,${(0.02 + rnd() * 0.045).toFixed(3)})`;
    if (horizontal) g.fillRect(0, p, size, w);
    else g.fillRect(p, 0, w, size);
  }

  // 细木纹线：带缓慢摆动与漂移
  for (let i = 0; i < 1300; i++) {
    const p0 = rnd() * size;
    const amp = 3 + rnd() * 16;
    const freq = 0.0015 + rnd() * 0.004;
    const phase = rnd() * Math.PI * 2;
    const drift = (rnd() - 0.5) * 0.08;
    const dark = rnd() < 0.72;
    g.strokeStyle = dark
      ? `rgba(104,62,20,${(0.05 + rnd() * 0.17).toFixed(3)})`
      : `rgba(255,238,204,${(0.04 + rnd() * 0.1).toFixed(3)})`;
    g.lineWidth = 0.5 + rnd() * 1.8;
    g.beginPath();
    for (let s = -20; s <= size + 20; s += 12) {
      const off = drift * s + Math.sin(s * freq + phase) * amp + Math.sin(s * freq * 0.31 + phase * 1.7) * amp * 0.7;
      const x = horizontal ? s : p0 + off;
      const y = horizontal ? p0 + off : s;
      if (s === -20) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
  }

  speckle(g, size, rnd, 0.32);

  const vig = g.createRadialGradient(size / 2, size / 2, size * 0.35, size / 2, size / 2, size * 0.75);
  vig.addColorStop(0, 'rgba(80,45,10,0)');
  vig.addColorStop(1, 'rgba(80,45,10,0.18)');
  g.fillStyle = vig;
  g.fillRect(0, 0, size, size);

  if (grid) drawGrid(g, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = anisotropy;
  return tex;
}

/** 深色石板桌面：中心一圈暖光，向外渐隐 */
export function makeTableTexture(size = 1024) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  const rnd = mulberry32(41);
  const grad = g.createRadialGradient(size / 2, size / 2, size * 0.03, size / 2, size / 2, size * 0.5);
  grad.addColorStop(0, '#3a3e47');
  grad.addColorStop(0.22, '#1d2026');
  grad.addColorStop(0.55, '#101216');
  grad.addColorStop(1, '#0a0b0e');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  g.lineCap = 'round';
  for (let i = 0; i < 520; i++) {
    const x = rnd() * size;
    const y = rnd() * size;
    const len = 20 + rnd() * 160;
    const a = (rnd() - 0.5) * 0.5;
    g.strokeStyle = rnd() < 0.5 ? `rgba(255,255,255,${(rnd() * 0.03).toFixed(3)})` : `rgba(0,0,0,${(rnd() * 0.08).toFixed(3)})`;
    g.lineWidth = 0.6 + rnd() * 1.4;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len);
    g.stroke();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 柔和圆形光斑，用于粒子 */
export function makeGlowSprite(size = 64) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.35, 'rgba(255,255,255,0.55)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
