// Arc-reactor style status display drawn on a canvas.
// States: boot idle listening transcribing confirm working speaking followup off error
"use strict";

class Reactor {
  constructor(canvas, opts = {}) {
    this.c = canvas;
    // willReadFrequently keeps this small canvas on the CPU: a GPU-backed canvas could leave a stale tile of an old
    // frame on screen (a dark square with part of the working ring) after GPU memory pressure or a GPU restart.
    this.ctx = canvas.getContext("2d", { willReadFrequently: true });
    canvas.addEventListener("contextlost", () => { this.lost = true; });
    canvas.addEventListener("contextrestored", () => { this.lost = false; this.repaint(); });
    this.state = opts.state || "idle";
    this.level = 0; // smoothed 0..1
    this.target = 0;
    this.progress = null; // 0..1 remaining for confirm/followup arcs
    this.rot = [0, 0, 0, 0];
    this.pulses = []; // expanding shockwave rings
    this.t0 = performance.now();
    this.last = this.t0;
    this.mix = { r: 79, g: 216, b: 255, i: 0.6 };
    this.bars = new Float32Array(72);
    this.labels = opts.labels !== false;
    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this._dpr = window.devicePixelRatio || 1;
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = this.c.clientWidth || 260;
    const h = this.c.clientHeight || 260;
    this.c.width = Math.round(w * dpr);
    this.c.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.w = w;
    this.h = h;
  }

  // Drop and rebuild the backing store (also re-reads the size and the device pixel ratio), then draw at once.
  repaint() {
    this.c.width = 0;
    this.resize();
    this.draw(performance.now());
  }

  setState(s) {
    if (s !== this.state) this.state = s;
  }
  setLevel(v) {
    this.target = Math.max(0, Math.min(1, v || 0));
  }
  setProgress(p) {
    this.progress = p == null ? null : Math.max(0, Math.min(1, p));
  }
  pulse(strength = 1) {
    this.pulses.push({ t: performance.now(), s: strength });
  }

  palette() {
    switch (this.state) {
      case "listening": return { r: 150, g: 238, b: 255, i: 1.0, spin: 1.6 };
      case "transcribing": return { r: 90, g: 220, b: 255, i: 0.95, spin: 4.2 };
      case "confirm": return { r: 130, g: 232, b: 255, i: 0.9, spin: 0.9 };
      case "working": return { r: 255, g: 181, b: 71, i: 0.85, spin: 2.6 };
      case "speaking": return { r: 165, g: 242, b: 255, i: 1.0, spin: 1.1 };
      case "followup": return { r: 100, g: 226, b: 255, i: 0.85, spin: 0.8 };
      case "off": return { r: 80, g: 112, b: 130, i: 0.35, spin: 0.15 };
      case "error": return { r: 255, g: 93, b: 108, i: 0.85, spin: 0.5 };
      case "boot": return { r: 79, g: 216, b: 255, i: 0.9, spin: 1.4 };
      default: return { r: 79, g: 216, b: 255, i: 0.62, spin: 0.45 };
    }
  }

  _loop(now) {
    requestAnimationFrame(this._loop);
    if (document.hidden || this.lost) return;
    const dt = Math.min(0.05, (now - this.last) / 1000);
    // idle: ~30 fps is plenty
    if (this.state === "idle" || this.state === "off") {
      if (now - this.last < 32) return;
    }
    this.last = now;
    if ((window.devicePixelRatio || 1) !== this._dpr) {
      this._dpr = window.devicePixelRatio || 1;
      this.resize(); // moved to a monitor with another scale: keep the rings sharp
    }
    const p = this.palette();
    const k = Math.min(1, dt * 5);
    this.mix.r += (p.r - this.mix.r) * k;
    this.mix.g += (p.g - this.mix.g) * k;
    this.mix.b += (p.b - this.mix.b) * k;
    this.mix.i += (p.i - this.mix.i) * k;
    const attack = this.target > this.level ? 0.45 : 0.12;
    this.level += (this.target - this.level) * attack;
    const sp = p.spin * (1 + this.level * 0.8);
    this.rot[0] += dt * 0.06 * sp;
    this.rot[1] -= dt * 0.35 * sp;
    this.rot[2] += dt * 0.22 * sp;
    this.rot[3] += dt * 1.6 * sp;
    this.draw(now);
  }

  col(a, boost = 0) {
    const m = this.mix;
    const r = Math.min(255, m.r + boost);
    const g = Math.min(255, m.g + boost);
    const b = Math.min(255, m.b + boost);
    return `rgba(${r | 0},${g | 0},${b | 0},${Math.max(0, Math.min(1, a))})`;
  }

  draw(now) {
    const ctx = this.ctx;
    const w = this.w;
    const h = this.h;
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w, h) * 0.47;
    const I = this.mix.i;
    const L = this.level;
    const t = (now - this.t0) / 1000;
    const breathe = 0.5 + 0.5 * Math.sin(t * 1.6);
    ctx.clearRect(0, 0, w, h);

    // soft glow behind everything
    const glow = ctx.createRadialGradient(cx, cy, R * 0.1, cx, cy, R * 1.05);
    glow.addColorStop(0, this.col(0.22 * I + 0.25 * L));
    glow.addColorStop(0.45, this.col(0.06 * I + 0.08 * L));
    glow.addColorStop(1, this.col(0));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(cx, cy);
    ctx.globalCompositeOperation = "lighter";

    // outer hairline
    ctx.strokeStyle = this.col(0.22 * I);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, Math.PI * 2);
    ctx.stroke();

    // tick ring
    ctx.save();
    ctx.rotate(this.rot[0]);
    for (let i = 0; i < 180; i++) {
      const a = (i / 180) * Math.PI * 2;
      const long = i % 15 === 0;
      const r1 = R * 0.955;
      const r0 = r1 - (long ? 9 : 3.5);
      ctx.strokeStyle = this.col((long ? 0.75 : 0.32) * I);
      ctx.lineWidth = long ? 1.6 : 1;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      ctx.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
      ctx.stroke();
    }
    if (this.labels) {
      ctx.fillStyle = this.col(0.55 * I);
      ctx.font = "9px 'Share Tech Mono', monospace";
      ctx.textAlign = "center";
      const tags = ["VOX", "SYS", "LINK", "CORE"];
      tags.forEach((s, j) => {
        const a = (j / tags.length) * Math.PI * 2 + Math.PI / 4;
        ctx.save();
        ctx.rotate(a);
        ctx.translate(0, -R * 0.885);
        ctx.fillText(s, 0, 3);
        ctx.restore();
      });
    }
    ctx.restore();

    // segmented arcs
    ctx.save();
    ctx.rotate(this.rot[1]);
    ctx.lineWidth = 5;
    ctx.lineCap = "butt";
    const segs = [[0, 48], [66, 150], [166, 172], [186, 270], [290, 340]];
    for (const [a0, a1] of segs) {
      ctx.strokeStyle = this.col(0.78 * I + 0.2 * L);
      ctx.beginPath();
      ctx.arc(0, 0, R * 0.82, (a0 * Math.PI) / 180, (a1 * Math.PI) / 180);
      ctx.stroke();
    }
    ctx.restore();

    // progress / activity arc
    ctx.lineWidth = 2.5;
    if (this.progress != null) {
      ctx.strokeStyle = this.col(0.95, 40);
      ctx.beginPath();
      ctx.arc(0, 0, R * 0.755, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * this.progress);
      ctx.stroke();
    } else if (this.state === "working" || this.state === "transcribing" || this.state === "boot") {
      ctx.save();
      ctx.rotate(this.rot[3]);
      ctx.strokeStyle = this.col(0.9, 30);
      ctx.beginPath();
      ctx.arc(0, 0, R * 0.755, 0, Math.PI * 0.55);
      ctx.stroke();
      ctx.strokeStyle = this.col(0.4);
      ctx.beginPath();
      ctx.arc(0, 0, R * 0.755, Math.PI, Math.PI * 1.25);
      ctx.stroke();
      ctx.restore();
    }

    // spectrum ring (reacts to mic / voice)
    const n = this.bars.length;
    const r0 = R * 0.565;
    const maxLen = R * 0.15;
    const active = this.state === "listening" || this.state === "speaking" || this.state === "followup";
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      const wob = 0.5 + 0.5 * Math.sin(t * 7.3 + i * 0.9) * Math.sin(t * 3.1 + i * 2.3);
      const want = active ? L * (0.35 + 0.65 * wob) : 0.04 + 0.05 * breathe * wob + L * 0.4 * wob;
      this.bars[i] += (want - this.bars[i]) * 0.35;
      const len = 2 + this.bars[i] * maxLen;
      ctx.strokeStyle = this.col(0.35 + 0.55 * Math.min(1, this.bars[i] * 1.6) * I);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      ctx.lineTo(Math.cos(a) * (r0 + len), Math.sin(a) * (r0 + len));
      ctx.stroke();
    }

    // dashed ring
    ctx.save();
    ctx.rotate(this.rot[2]);
    ctx.setLineDash([2, 7]);
    ctx.strokeStyle = this.col(0.55 * I);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.505, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // coil segments
    ctx.save();
    ctx.rotate(-this.rot[0] * 2);
    const coils = 10;
    const ri = R * 0.3;
    const ro = R * 0.45;
    for (let i = 0; i < coils; i++) {
      const a0 = (i / coils) * Math.PI * 2 + 0.07;
      const a1 = ((i + 1) / coils) * Math.PI * 2 - 0.07;
      const lit = 0.25 + 0.5 * I + 0.35 * L * (0.6 + 0.4 * Math.sin(t * 6 + i));
      ctx.fillStyle = this.col(0.16 * lit);
      ctx.strokeStyle = this.col(0.7 * lit);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(0, 0, ro, a0, a1);
      ctx.arc(0, 0, ri, a1, a0, true);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();

    // inner ring
    ctx.strokeStyle = this.col(0.85 * I + 0.15 * L, 30);
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.275, 0, Math.PI * 2);
    ctx.stroke();

    // core
    const cr = R * (0.24 + 0.05 * breathe * (this.state === "idle" ? 1 : 0.4) + 0.07 * L);
    const core = ctx.createRadialGradient(0, 0, 0, 0, 0, cr);
    core.addColorStop(0, `rgba(255,255,255,${0.75 * I + 0.25})`);
    core.addColorStop(0.35, this.col(0.75 * I + 0.2 * L, 50));
    core.addColorStop(1, this.col(0));
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(0, 0, cr, 0, Math.PI * 2);
    ctx.fill();

    // shockwaves
    this.pulses = this.pulses.filter((pl) => now - pl.t < 900);
    for (const pl of this.pulses) {
      const f = (now - pl.t) / 900;
      ctx.strokeStyle = this.col((1 - f) * 0.8 * pl.s, 60);
      ctx.lineWidth = 2 + 3 * (1 - f);
      ctx.beginPath();
      ctx.arc(0, 0, R * (0.3 + 0.75 * f), 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.restore();
  }
}

window.Reactor = Reactor;
