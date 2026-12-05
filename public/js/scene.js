// 3D 场景：棋盘、棋子、灯光、相机与全部动效（全部程序化生成，无外部模型与贴图）
import * as THREE from 'three';
import { SIZE, BLACK, WHITE } from '/shared/gomoku.js';
import { OrbitCamera } from './controls.js';
import { makeWoodTexture, makeTableTexture, makeGlowSprite, BOARD_WIDTH } from './textures.js';

const CELL = 1;
const CENTER = (SIZE - 1) / 2;
const BOARD_THICKNESS = 1.05;
const BEVEL = 0.1;
const LEG_HEIGHT = 0.32;
const STONE_RADIUS = 0.455;
const STONE_HEIGHT = 0.44;
const STONE_Y = STONE_HEIGHT / 2;
const BOARD_BOTTOM = -(BOARD_THICKNESS + 2 * BEVEL);
const TABLE_Y = BOARD_BOTTOM - LEG_HEIGHT;
const FOV = 38;
const GOLD = 0xe9cf98;

// theta：水平角（0 表示从 +z 方向看），phi：与竖直方向的夹角，shift：画面横向偏移比例
const VIEWS = {
  menu: { theta: 0.66, phi: 1.02, radius: 20.5, shift: -0.2, target: [0, 0.1, 0], autoRotate: 0.07 },
  lobby: { theta: 0.66, phi: 1.02, radius: 20.5, shift: -0.2, target: [0, 0.1, 0], autoRotate: 0.07 },
  game: { theta: 0, phi: 0.8, radius: 21, shift: 0, target: [0, 0, 0.6], autoRotate: 0 },
};

export const cellToWorld = (r, c) => ({ x: (c - CENTER) * CELL, z: (r - CENTER) * CELL });

const easeOutCubic = (k) => 1 - (1 - k) ** 3;
const easeInQuad = (k) => k * k;

function roundedRect(size, radius) {
  const s = new THREE.Shape();
  const h = size / 2;
  s.moveTo(-h + radius, -h);
  s.lineTo(h - radius, -h);
  s.quadraticCurveTo(h, -h, h, -h + radius);
  s.lineTo(h, h - radius);
  s.quadraticCurveTo(h, h, h - radius, h);
  s.lineTo(-h + radius, h);
  s.quadraticCurveTo(-h, h, -h, h - radius);
  s.lineTo(-h, -h + radius);
  s.quadraticCurveTo(-h, -h, -h + radius, -h);
  return s;
}

// 自定义 UV：顶面按世界坐标铺满整张贴图；侧面沿周向取 u、沿厚度取 v
function boardUVGenerator() {
  const uv = (vertices, i) => new THREE.Vector2(vertices[i * 3], vertices[i * 3 + 1]);
  return {
    generateTopUV(geometry, vertices, a, b, c) {
      return [uv(vertices, a), uv(vertices, b), uv(vertices, c)];
    },
    generateSideWallUV(geometry, vertices, a, b, c, d) {
      return [a, b, c, d].map((i) => {
        const x = vertices[i * 3];
        const y = vertices[i * 3 + 1];
        return new THREE.Vector2(Math.abs(x) >= Math.abs(y) ? y : x, vertices[i * 3 + 2]);
      });
    },
  };
}

export class Scene3D {
  constructor(canvas, { audio = null } = {}) {
    this.canvas = canvas;
    this.audio = audio;
    this.view = 'menu';
    this.tweens = [];
    this.particles = [];
    this.stones = new Map();
    this.winActive = false;
    this.winTime = 0;
    this.winMeshes = [];
    this.winMats = [];
    this.winBeam = null;
    this.winBeamGlow = null;
    this.interaction = { enabled: false, color: BLACK, canPlace: () => false };
    this.onPlace = null;
    this.hovered = null;
    this.width = 1;
    this.height = 1;
    this.aspectScale = 1;

    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    this.renderer = renderer;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0a0b0e);
    this.scene.fog = new THREE.Fog(0x0a0b0e, 30, 62);

    this.camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 140);
    this.raycaster = new THREE.Raycaster();
    this.boardPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    this.pointer = new THREE.Vector2();
    this.clock = new THREE.Clock();
    this.glowTex = makeGlowSprite();

    this._buildEnvironment();
    this._buildLights();
    this._buildTable();
    this._buildBoard();
    this._buildStones();
    this._buildHover();

    this.controls = new OrbitCamera(this.camera, canvas);
    this.controls.onHover = (e) => this._onHover(e);
    this.controls.onClick = (e) => this._onClick(e);
    this.controls.onDragState = (dragging) => canvas.classList.toggle('is-dragging', dragging);

    this.resize();
    window.addEventListener('resize', () => this.resize());
    renderer.setAnimationLoop(() => this._tick());
  }

  // ---------- 构建 ----------

  _buildEnvironment() {
    // 用几块发光面板搭一个“摄影棚”，烘焙成环境贴图，供清漆与棋石反射
    const env = new THREE.Scene();
    const room = new THREE.Mesh(
      new THREE.BoxGeometry(40, 24, 40),
      new THREE.MeshBasicMaterial({ color: 0x0b0c10, side: THREE.BackSide }),
    );
    room.position.y = 6;
    env.add(room);

    const panel = (w, h, color, pos, lookAt = [0, 0, 0]) => {
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(w, h),
        new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }),
      );
      mesh.position.set(...pos);
      mesh.lookAt(...lookAt);
      env.add(mesh);
    };
    panel(14, 8, new THREE.Color(6.5, 5.8, 4.6), [-7, 11, 5]);
    panel(6, 10, new THREE.Color(2.0, 2.3, 3.0), [9, 6, -4]);
    panel(10, 4, new THREE.Color(1.5, 1.15, 0.75), [2, 7, -12]);
    panel(20, 20, new THREE.Color(0.3, 0.26, 0.22), [0, -5, 0], [0, 1, 0]);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envMap = pmrem.fromScene(env, 0.04).texture;
    pmrem.dispose();
    this.scene.environment = this.envMap;
    this.scene.environmentIntensity = 0.75;
  }

  _buildLights() {
    const key = new THREE.DirectionalLight(0xfff1dd, 2.4);
    key.position.set(-7, 13, 6);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.left = -11;
    key.shadow.camera.right = 11;
    key.shadow.camera.top = 11;
    key.shadow.camera.bottom = -11;
    key.shadow.camera.near = 2;
    key.shadow.camera.far = 40;
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.03;
    this.scene.add(key);

    const fill = new THREE.DirectionalLight(0xb9c8e6, 0.45);
    fill.position.set(9, 6, -5);
    this.scene.add(fill);

    const rim = new THREE.PointLight(0xffd9a6, 26, 40, 2);
    rim.position.set(-6, 5, -9);
    this.scene.add(rim);

    this.scene.add(new THREE.HemisphereLight(0x7f8ea8, 0x1d1611, 0.3));
  }

  _buildTable() {
    const table = new THREE.Mesh(
      new THREE.PlaneGeometry(90, 90),
      new THREE.MeshStandardMaterial({ map: makeTableTexture(1024), roughness: 0.9, metalness: 0, envMapIntensity: 0.2 }),
    );
    table.rotation.x = -Math.PI / 2;
    table.position.y = TABLE_Y;
    table.receiveShadow = true;
    this.scene.add(table);

    // 棋盘下方的柔和接触阴影，让棋盘“坐实”在桌面上
    const contact = new THREE.Mesh(
      new THREE.PlaneGeometry(BOARD_WIDTH * 1.3, BOARD_WIDTH * 1.3),
      new THREE.MeshBasicMaterial({ map: this.glowTex, color: 0x000000, transparent: true, opacity: 0.6, depthWrite: false }),
    );
    contact.rotation.x = -Math.PI / 2;
    contact.position.y = TABLE_Y + 0.006;
    this.scene.add(contact);
  }

  _buildBoard() {
    const W = BOARD_WIDTH;
    const D = BOARD_THICKNESS;
    const b = BEVEL;
    const total = D + 2 * b;
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();

    const topTex = makeWoodTexture({ grid: true, seed: 11, anisotropy: maxAniso });
    topTex.repeat.set(1 / W, 1 / W);
    topTex.offset.set(0.5, 0.5);

    const sideTex = makeWoodTexture({ horizontal: true, seed: 29, anisotropy: Math.min(8, maxAniso) });
    sideTex.wrapS = sideTex.wrapT = THREE.RepeatWrapping;
    sideTex.repeat.set(1 / W, 1 / total);
    sideTex.offset.set(0.5, b / total);

    const topMat = new THREE.MeshPhysicalMaterial({
      map: topTex,
      roughness: 0.42,
      metalness: 0,
      clearcoat: 0.55,
      clearcoatRoughness: 0.22,
      envMapIntensity: 0.7,
    });
    const sideMat = new THREE.MeshPhysicalMaterial({
      map: sideTex,
      color: 0x9a7a52,
      roughness: 0.55,
      metalness: 0,
      clearcoat: 0.3,
      clearcoatRoughness: 0.35,
      envMapIntensity: 0.5,
    });

    const geo = new THREE.ExtrudeGeometry(roundedRect(W, 0.22), {
      depth: D,
      bevelEnabled: true,
      bevelThickness: b,
      bevelSize: b,
      bevelSegments: 6,
      curveSegments: 10,
      UVGenerator: boardUVGenerator(),
    });
    geo.rotateX(-Math.PI / 2);
    geo.translate(0, -(D + b), 0);
    const board = new THREE.Mesh(geo, [topMat, sideMat]);
    board.castShadow = true;
    board.receiveShadow = true;
    this.scene.add(board);
    this.boardMesh = board;

    const legMat = new THREE.MeshStandardMaterial({ color: 0x2a1b10, roughness: 0.6, envMapIntensity: 0.4 });
    const legGeo = new THREE.BoxGeometry(W * 0.78, LEG_HEIGHT + 0.02, 1.0);
    for (const z of [-W * 0.3, W * 0.3]) {
      const leg = new THREE.Mesh(legGeo, legMat);
      leg.position.set(0, BOARD_BOTTOM - LEG_HEIGHT / 2 + 0.01, z);
      leg.castShadow = true;
      leg.receiveShadow = true;
      this.scene.add(leg);
    }
  }

  _buildStones() {
    const geo = new THREE.SphereGeometry(STONE_RADIUS, 56, 36);
    geo.scale(1, STONE_HEIGHT / (STONE_RADIUS * 2), 1);
    this.stoneGeo = geo;

    this.stoneMats = {
      [BLACK]: new THREE.MeshPhysicalMaterial({
        color: 0x0e0e10,
        roughness: 0.2,
        metalness: 0.05,
        clearcoat: 1,
        clearcoatRoughness: 0.07,
        envMapIntensity: 1.3,
      }),
      [WHITE]: new THREE.MeshPhysicalMaterial({
        color: 0xf4eee2,
        roughness: 0.38,
        metalness: 0,
        clearcoat: 0.55,
        clearcoatRoughness: 0.22,
        envMapIntensity: 0.9,
        sheen: 0.25,
        sheenColor: new THREE.Color(0xfff3dd),
      }),
    };

    this.ghostMats = {
      [BLACK]: this.stoneMats[BLACK].clone(),
      [WHITE]: this.stoneMats[WHITE].clone(),
    };
    for (const m of Object.values(this.ghostMats)) {
      m.transparent = true;
      m.opacity = 0.5;
      m.depthWrite = false;
    }

    this.stoneGroup = new THREE.Group();
    this.scene.add(this.stoneGroup);
  }

  _buildHover() {
    this.ghost = new THREE.Mesh(this.stoneGeo, this.ghostMats[BLACK]);
    this.ghost.renderOrder = 5;

    this.hoverRingMat = new THREE.MeshBasicMaterial({ color: GOLD, transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide });
    this.hoverRing = new THREE.Mesh(new THREE.RingGeometry(0.54, 0.6, 64), this.hoverRingMat);
    this.hoverRing.rotation.x = -Math.PI / 2;
    this.hoverRing.position.y = 0.012;
    this.hoverRing.renderOrder = 6;

    this.hoverGroup = new THREE.Group();
    this.hoverGroup.add(this.ghost, this.hoverRing);
    this.hoverGroup.visible = false;
    this.scene.add(this.hoverGroup);

    this.lastMarkerMat = new THREE.MeshBasicMaterial({ color: GOLD });
    this.lastMarker = new THREE.Mesh(new THREE.SphereGeometry(0.052, 20, 12), this.lastMarkerMat);
    this.lastMarker.scale.set(1, 0.45, 1);
    this.lastMarker.visible = false;
    this.scene.add(this.lastMarker);

    this.rippleGeo = new THREE.RingGeometry(0.4, 0.47, 48);
  }

  // ---------- 公共接口 ----------

  setView(name, { color = BLACK, immediate = false } = {}) {
    this.view = name;
    const v = VIEWS[name] ?? VIEWS.menu;
    const theta = name === 'game' && color === WHITE ? Math.PI : v.theta;
    this.controls.autoRotate = v.autoRotate;
    this.controls.flyTo(
      { theta, phi: v.phi, radius: v.radius * this.aspectScale, target: v.target, shift: this.shiftScale * v.shift },
      { immediate },
    );
  }

  setInteraction(enabled, color, canPlace) {
    this.interaction = { enabled: !!enabled, color: color ?? BLACK, canPlace: canPlace ?? (() => false) };
    if (!enabled) this._setHover(null);
  }

  addStone(r, c, color, { animate = true } = {}) {
    const idx = r * SIZE + c;
    if (this.stones.has(idx)) this.removeStone(r, c);
    const mesh = new THREE.Mesh(this.stoneGeo, this.stoneMats[color]);
    const { x, z } = cellToWorld(r, c);
    mesh.position.set(x, STONE_Y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData = { r, c, color };
    this.stoneGroup.add(mesh);
    this.stones.set(idx, mesh);

    if (!animate) return mesh;
    mesh.position.y = STONE_Y + 2.4;
    this._tween({
      duration: 230,
      ease: easeInQuad,
      update: (k) => {
        mesh.position.y = STONE_Y + 2.4 * (1 - k);
      },
      done: () => {
        this.audio?.stone(color);
        this._ripple(x, z, color);
        this._tween({
          duration: 240,
          update: (k) => {
            const s = Math.sin(k * Math.PI);
            mesh.scale.set(1 + 0.06 * s, 1 - 0.14 * s, 1 + 0.06 * s);
          },
        });
      },
    });
    return mesh;
  }

  removeStone(r, c) {
    const idx = r * SIZE + c;
    const mesh = this.stones.get(idx);
    if (!mesh) return;
    this.stoneGroup.remove(mesh);
    this.stones.delete(idx);
    const winIndex = this.winMeshes.findIndex((w) => w.mesh === mesh);
    if (winIndex >= 0) {
      this.winMats[winIndex]?.dispose();
      this.winMeshes.splice(winIndex, 1);
      this.winMats.splice(winIndex, 1);
    }
  }

  setLastMove(cell) {
    if (!cell) {
      this.lastMarker.visible = false;
      return;
    }
    const { x, z } = cellToWorld(cell.r, cell.c);
    this.lastMarker.position.set(x, STONE_HEIGHT + 0.012, z);
    this.lastMarkerMat.color.set(cell.color === BLACK ? GOLD : 0x8a6d3c);
    this.lastMarker.visible = true;
  }

  clearBoard() {
    for (const mesh of [...this.stones.values()]) this.stoneGroup.remove(mesh);
    this.stones.clear();
    this.clearHighlight();
    this.setLastMove(null);
    this._setHover(null);
  }

  syncBoard(model) {
    this.clearBoard();
    for (const m of model.moves) this.addStone(m.r, m.c, m.color, { animate: false });
    this.setLastMove(model.lastMove);
    if (model.state === 'ended' && model.winLine?.length) this.highlightWin(model.winLine, model.winner);
  }

  highlightWin(cells, color) {
    this.clearHighlight();
    if (!cells?.length) return;

    cells.forEach(([r, c], i) => {
      const mesh = this.stones.get(r * SIZE + c);
      if (!mesh) return;
      const mat = this.stoneMats[color].clone();
      mat.emissive = new THREE.Color(0xe2b56a);
      mat.emissiveIntensity = 0;
      mesh.material = mat;
      this.winMats.push(mat);
      this.winMeshes.push({ mesh, phase: i * 0.12, baseY: STONE_Y });
    });

    const a = cellToWorld(cells[0][0], cells[0][1]);
    const b = cellToWorld(cells[cells.length - 1][0], cells[cells.length - 1][1]);
    const start = new THREE.Vector3(a.x, STONE_HEIGHT + 0.16, a.z);
    const end = new THREE.Vector3(b.x, STONE_HEIGHT + 0.16, b.z);
    const dir = end.clone().sub(start);
    const len = dir.length();
    dir.normalize();
    const up = new THREE.Vector3(0, 1, 0);

    const makeBeam = (radius, opacity) => {
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(radius, radius, len, 20, 1, true),
        new THREE.MeshBasicMaterial({ color: 0xffe3a6, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false }),
      );
      beam.quaternion.setFromUnitVectors(up, dir);
      beam.renderOrder = 7;
      this.scene.add(beam);
      return beam;
    };
    this.winBeam = makeBeam(0.03, 0.95);
    this.winBeamGlow = makeBeam(0.1, 0.16);

    this._tween({
      duration: 520,
      update: (k) => {
        for (const beam of [this.winBeam, this.winBeamGlow]) {
          if (!beam) continue;
          beam.scale.set(1, Math.max(0.001, k), 1);
          beam.position.copy(start).addScaledVector(dir, (len * k) / 2);
        }
      },
      done: () => this._burst((start.x + end.x) / 2, STONE_HEIGHT + 0.4, (start.z + end.z) / 2),
    });
    this.winActive = true;
    this.winTime = 0;
  }

  clearHighlight() {
    for (const { mesh } of this.winMeshes) mesh.material = this.stoneMats[mesh.userData.color];
    for (const m of this.winMats) m.dispose();
    this.winMeshes = [];
    this.winMats = [];
    this.winActive = false;
    for (const key of ['winBeam', 'winBeamGlow']) {
      const beam = this[key];
      if (!beam) continue;
      this.scene.remove(beam);
      beam.geometry.dispose();
      beam.material.dispose();
      this[key] = null;
    }
  }

  /** 屏幕坐标（CSS 像素），用于自动化测试与调试 */
  project(r, c) {
    const { x, z } = cellToWorld(r, c);
    const v = new THREE.Vector3(x, STONE_Y, z).project(this.camera);
    return { x: (v.x * 0.5 + 0.5) * this.width, y: (-v.y * 0.5 + 0.5) * this.height };
  }

  resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const aspect = w / h;
    this.width = w;
    this.height = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
    // 窄窗口时拉远相机，保证棋盘横向完整可见；窄屏下取消横向偏移，改为居中
    this.aspectScale = Math.max(1, 1.3 / aspect);
    this.shiftScale = aspect < 1.15 ? 0 : Math.min(1, (aspect - 1.15) / 0.5);
    this.controls.maxRadius = 34 * this.aspectScale;
    this.setView(this.view, { immediate: false });
  }

  // ---------- 内部 ----------

  _tween(tween) {
    this.tweens.push({ t: -(tween.delay ?? 0), duration: tween.duration ?? 300, ease: tween.ease ?? easeOutCubic, update: tween.update, done: tween.done });
  }

  _updateTweens(dt) {
    if (!this.tweens.length) return;
    const alive = [];
    for (const tw of this.tweens) {
      tw.t += dt * 1000;
      if (tw.t < 0) {
        alive.push(tw);
        continue;
      }
      const k = Math.min(1, tw.t / tw.duration);
      tw.update?.(tw.ease(k), k);
      if (k >= 1) tw.done?.();
      else alive.push(tw);
    }
    this.tweens = alive;
  }

  _ripple(x, z, color) {
    const mat = new THREE.MeshBasicMaterial({
      color: color === BLACK ? 0xffdca8 : 0xfff6e6,
      transparent: true,
      opacity: 0.7,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const ring = new THREE.Mesh(this.rippleGeo, mat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(x, 0.012, z);
    ring.renderOrder = 4;
    this.scene.add(ring);
    this._tween({
      duration: 520,
      update: (k) => {
        const s = 1 + k * 2.2;
        ring.scale.set(s, s, s);
        mat.opacity = 0.7 * (1 - k);
      },
      done: () => {
        this.scene.remove(ring);
        mat.dispose();
      },
    });
  }

  _burst(x, y, z) {
    const N = 140;
    const positions = new Float32Array(N * 3);
    const velocities = [];
    for (let i = 0; i < N; i++) {
      positions[i * 3] = x + (Math.random() - 0.5) * 0.5;
      positions[i * 3 + 1] = y + Math.random() * 0.2;
      positions[i * 3 + 2] = z + (Math.random() - 0.5) * 0.5;
      const angle = Math.random() * Math.PI * 2;
      const speed = 0.8 + Math.random() * 2.2;
      velocities.push(new THREE.Vector3(Math.cos(angle) * speed, 1.6 + Math.random() * 2.8, Math.sin(angle) * speed));
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      color: 0xffdf9e,
      size: 0.16,
      map: this.glowTex,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true,
    });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    this.scene.add(pts);
    this.particles.push({ pts, velocities, life: 0, duration: 1.7 });
  }

  _updateParticles(dt) {
    if (!this.particles.length) return;
    this.particles = this.particles.filter((p) => {
      p.life += dt;
      const k = p.life / p.duration;
      if (k >= 1) {
        this.scene.remove(p.pts);
        p.pts.geometry.dispose();
        p.pts.material.dispose();
        return false;
      }
      const arr = p.pts.geometry.attributes.position.array;
      for (let i = 0; i < p.velocities.length; i++) {
        const v = p.velocities[i];
        v.y -= 7 * dt;
        arr[i * 3] += v.x * dt;
        arr[i * 3 + 1] += v.y * dt;
        arr[i * 3 + 2] += v.z * dt;
        if (arr[i * 3 + 1] < 0.05) {
          arr[i * 3 + 1] = 0.05;
          v.y *= -0.35;
          v.x *= 0.7;
          v.z *= 0.7;
        }
      }
      p.pts.geometry.attributes.position.needsUpdate = true;
      p.pts.material.opacity = 1 - k * k;
      return true;
    });
  }

  _updateWin(dt) {
    this.winTime += dt;
    const t = this.winTime;
    for (const { mesh, phase, baseY } of this.winMeshes) {
      mesh.position.y = baseY + 0.05 + Math.sin(t * 2.6 - phase) * 0.045;
    }
    const glow = 0.3 + 0.25 * Math.sin(t * 2.6);
    for (const m of this.winMats) m.emissiveIntensity = glow;
    if (this.winBeam) this.winBeam.material.opacity = 0.75 + 0.25 * Math.sin(t * 3);
    if (this.winBeamGlow) this.winBeamGlow.material.opacity = 0.14 + 0.08 * Math.sin(t * 3);
  }

  _pick(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(this.boardPlane, hit)) return null;
    const r = Math.round(hit.z / CELL + CENTER);
    const c = Math.round(hit.x / CELL + CENTER);
    if (r < 0 || r >= SIZE || c < 0 || c >= SIZE) return null;
    const dx = hit.x - (c - CENTER) * CELL;
    const dz = hit.z - (r - CENTER) * CELL;
    if (Math.hypot(dx, dz) > 0.47) return null;
    return { r, c };
  }

  _onHover(e) {
    if (!e) {
      this._setHover(null);
      return;
    }
    const cell = this._pick(e.clientX, e.clientY);
    const ok = cell && this.interaction.enabled && this.interaction.canPlace(cell.r, cell.c);
    this._setHover(ok ? cell : null);
  }

  _setHover(cell) {
    this.hovered = cell;
    const show = !!cell;
    this.hoverGroup.visible = show;
    this.canvas.classList.toggle('can-place', show);
    if (!show) return;
    const { x, z } = cellToWorld(cell.r, cell.c);
    this.hoverGroup.position.set(x, 0, z);
    this.ghost.material = this.ghostMats[this.interaction.color] ?? this.ghostMats[BLACK];
  }

  _onClick(e) {
    const cell = this._pick(e.clientX, e.clientY);
    if (cell && this.interaction.enabled && this.interaction.canPlace(cell.r, cell.c)) this.onPlace?.(cell.r, cell.c);
  }

  _tick() {
    const dt = Math.min(0.05, this.clock.getDelta());
    const t = this.clock.elapsedTime;
    this._updateTweens(dt);
    this.controls.update(dt, this.width, this.height);

    if (this.hoverGroup.visible) {
      this.ghost.position.y = STONE_Y + 0.05 + Math.sin(t * 3.2) * 0.025;
      const s = 1 + Math.sin(t * 3.2) * 0.03;
      this.hoverRing.scale.set(s, s, s);
    }
    if (this.lastMarker.visible) {
      const s = 1 + Math.sin(t * 4) * 0.12;
      this.lastMarker.scale.set(s, 0.45, s);
    }
    if (this.winActive) this._updateWin(dt);
    this._updateParticles(dt);

    this.renderer.render(this.scene, this.camera);
  }
}
