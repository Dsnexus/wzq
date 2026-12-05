// 环绕相机：带阻尼的拖拽旋转、滚轮缩放、双指捏合，并区分“点击”与“拖拽”
import * as THREE from 'three';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export class OrbitCamera {
  constructor(camera, element) {
    this.camera = camera;
    this.element = element;
    this.target = new THREE.Vector3(0, 0.2, 0);
    this.goalTarget = this.target.clone();
    this.radius = 20;
    this.theta = 0;
    this.phi = 0.95;
    this.goal = { radius: 20, theta: 0, phi: 0.95 };
    this.minRadius = 9;
    this.maxRadius = 34;
    this.minPhi = 0.1;
    this.maxPhi = 1.32;
    this.enabled = true;
    this.autoRotate = 0;
    this.shift = 0;
    this.goalShift = 0;
    this.sensitivity = 0.0052;
    this.onHover = null;
    this.onClick = null;
    this.onDragState = null;
    this.pointers = new Map();
    this.drag = null;
    this.pinchDistance = 0;
    this._bind();
  }

  /** 平滑飞到指定视角；省略的字段保持不变 */
  flyTo({ theta, phi, radius, target, shift } = {}, { immediate = false } = {}) {
    if (theta !== undefined) {
      const twoPi = Math.PI * 2;
      let next = theta;
      while (next - this.goal.theta > Math.PI) next -= twoPi;
      while (next - this.goal.theta < -Math.PI) next += twoPi;
      this.goal.theta = next;
    }
    if (phi !== undefined) this.goal.phi = phi;
    if (radius !== undefined) this.goal.radius = clamp(radius, this.minRadius, this.maxRadius);
    if (target) this.goalTarget.set(target[0], target[1], target[2]);
    if (shift !== undefined) this.goalShift = shift;
    if (immediate) {
      this.theta = this.goal.theta;
      this.phi = this.goal.phi;
      this.radius = this.goal.radius;
      this.shift = this.goalShift;
      this.target.copy(this.goalTarget);
    }
  }

  update(dt, width, height) {
    if (this.autoRotate && !this.drag?.moved) this.goal.theta += this.autoRotate * dt;
    const k = 1 - Math.exp(-dt * 6.5);
    this.theta += (this.goal.theta - this.theta) * k;
    this.phi += (this.goal.phi - this.phi) * k;
    this.radius += (this.goal.radius - this.radius) * k;
    this.shift += (this.goalShift - this.shift) * k;
    this.target.lerp(this.goalTarget, k);

    const sp = Math.sin(this.phi);
    this.camera.position.set(
      this.target.x + this.radius * sp * Math.sin(this.theta),
      this.target.y + this.radius * Math.cos(this.phi),
      this.target.z + this.radius * sp * Math.cos(this.theta),
    );
    this.camera.lookAt(this.target);

    // 视图偏移：让棋盘在菜单界面靠右，给文字留出空间
    if (Math.abs(this.shift) > 0.0005) this.camera.setViewOffset(width, height, this.shift * width, 0, width, height);
    else this.camera.clearViewOffset();
  }

  _pinch() {
    const [a, b] = [...this.pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  _bind() {
    const el = this.element;

    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* 合成事件或某些触控设备不支持指针捕获 */
      }
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pointers.size === 1) {
        this.drag = { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, moved: false };
      } else if (this.pointers.size === 2) {
        this.pinchDistance = this._pinch();
        this.drag = null;
      }
    });

    el.addEventListener('pointermove', (e) => {
      if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this.pointers.size === 2) {
        const d = this._pinch();
        if (this.pinchDistance > 0 && d > 0) {
          this.goal.radius = clamp(this.goal.radius * (this.pinchDistance / d), this.minRadius, this.maxRadius);
        }
        this.pinchDistance = d;
        return;
      }

      if (this.drag) {
        const dx = e.clientX - this.drag.x;
        const dy = e.clientY - this.drag.y;
        if (!this.drag.moved && Math.hypot(e.clientX - this.drag.startX, e.clientY - this.drag.startY) > 4) {
          this.drag.moved = true;
          this.onDragState?.(true);
        }
        if (this.drag.moved) {
          this.goal.theta -= dx * this.sensitivity;
          this.goal.phi = clamp(this.goal.phi - dy * this.sensitivity, this.minPhi, this.maxPhi);
        }
        this.drag.x = e.clientX;
        this.drag.y = e.clientY;
      }

      this.onHover?.(e);
    });

    const release = (e) => {
      this.pointers.delete(e.pointerId);
      if (this.drag) {
        if (!this.drag.moved) this.onClick?.(e);
        else this.onDragState?.(false);
      }
      this.drag = null;
      this.pinchDistance = 0;
    };
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    el.addEventListener('pointerleave', () => this.onHover?.(null));

    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = Math.exp(clamp(e.deltaY, -120, 120) * 0.0012);
        this.goal.radius = clamp(this.goal.radius * factor, this.minRadius, this.maxRadius);
      },
      { passive: false },
    );
  }
}
