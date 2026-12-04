"use strict";
/* Duora SPA — vanilla JS, no build step. All state lives server-side;
   study time is always computed from the server's stored timestamps. */
const $ = (sel, el = document) => el.querySelector(sel);
const app = $("#app");
let token = localStorage.getItem("duora_token") || "";
let me = null; // /api/me payload
let view = "dashboard";
let timerInterval = null;
let chatInterval = null;

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  setTimeout(() => (t.hidden = true), 3200);
}

const _apiCache = new Map(); // path -> {data, t}
const _apiNoCache = (path) => path.includes("/chat") || path.includes("/sessions/active") || path.includes("/rooms/") && path.includes("/token");
async function _fetchApi(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  let data = null;
  const text = await res.text();
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    const msg = (data && data.detail) || `Request failed (${res.status})`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return data;
}

async function api(path, opts = {}) {
  const method = (opts.method || "GET").toUpperCase();
  const isGet = method === "GET" && !opts.body;
  if (!isGet) { _apiCache.clear(); return _fetchApi(path, opts); }
  if (_apiNoCache(path)) return _fetchApi(path, opts);
  const hit = _apiCache.get(path);
  if (hit) {
    if (Date.now() - hit.t > 20000) {
      // stale-while-revalidate: serve instantly, refresh in background
      _fetchApi(path, opts).then((d) => _apiCache.set(path, { data: d, t: Date.now() })).catch(() => {});
    }
    return hit.data;
  }
  const data = await _fetchApi(path, opts);
  _apiCache.set(path, { data, t: Date.now() });
  return data;
}

async function apiRaw(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) },
  });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res;
}

function fmtHMS(seconds) {
  seconds = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
function fmtHours(seconds) {
  const h = (seconds || 0) / 3600;
  return h >= 10 ? h.toFixed(1) + "h" : h.toFixed(2) + "h";
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function downloadBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* Session duration from stored timestamps (mirrors the server rule). */
function sessionElapsed(s, now = Date.now()) {
  if (s.status === "ended" || s.status === "discarded") return s.duration_seconds || 0;
  const start = new Date(s.started_at).getTime();
  let paused = (s.paused_seconds || 0) * 1000;
  if (s.status === "paused" && s.pause_started_at) {
    paused += now - new Date(s.pause_started_at).getTime();
  }
  return Math.max(0, (now - start - paused) / 1000);
}

/* ------------------------------------------------------------ auth */

function renderAuth(mode = "login") {
  clearInterval(timerInterval); clearInterval(chatInterval);
  app.innerHTML = `
  <div class="cursor-glow" id="cursor-glow"></div>
  <div class="auth-page">
    <div class="auth-left" id="auth-left">
      <canvas class="auth-grid" id="auth-grid"></canvas>
      <div class="auth-brand">DUORA</div>
      <div class="muted small" style="margin-bottom:34px">Two Minds. One Journey. Endless Growth.</div>
      <h1 class="auth-title">${mode === "login" ? "Welcome back!" : "Join Duora!"}</h1>
      <p class="auth-sub">Simplify your study routine and grow together with <b>Duora</b>. Get started for free.</p>
      <div class="auth-form">
        ${mode === "register" ? `<div class="pill-field rise"><span class="pf-icon">👤</span><input id="auth-name" placeholder="Your name"></div>` : ""}
        <div class="pill-field rise"><span class="pf-icon">✉️</span><input id="auth-email" type="email" placeholder="Email"></div>
        <div class="pill-field rise"><span class="pf-icon">🔒</span><input id="auth-pass" type="password" placeholder="Password (6+ characters)"><button type="button" class="eye-btn" id="pass-toggle" title="Show password">👁️</button></div>
        ${mode === "login" ? `<div class="auth-row-end rise"><a href="#" id="forgot-link">Forgot Password?</a></div>` : ""}
        <button id="auth-go" class="auth-cta magnetic rise">${mode === "login" ? "Login" : "Register"}</button>
        <div class="auth-divider rise"><span>or continue with</span></div>
        <div class="social-row rise">
          <a href="/api/auth/google/start" id="google-go" class="social-btn" title="Continue with Google" aria-label="Continue with Google"><span class="g-letter">G</span></a>
        </div>
        <p class="small muted" id="google-note" style="text-align:center;display:none">Google login is not configured on this server yet.</p>
        <p class="auth-switch-line rise">
          ${mode === "login"
            ? `Not a member? <a href="#" id="auth-switch">Register now</a>`
            : `Already have an account? <a href="#" id="auth-switch">Log in</a>`}
        </p>
        <p class="small muted rise" style="text-align:center">Each partner registers their own account, then you connect with a one-time invite code.</p>
      </div>
    </div>
    <div class="auth-right" id="auth-right">
      <div class="auth-blob blob1"></div>
      <div class="auth-blob blob2"></div>
      <div class="auth-scene" id="auth-scene">
        <svg viewBox="0 0 420 300" class="auth-svg" aria-hidden="true">
          <path d="M60 70 C 120 10, 300 10, 360 70 C 400 110, 380 160, 330 150" fill="none" stroke="var(--accent2)" stroke-width="3" stroke-linecap="round" stroke-dasharray="1 10" opacity="0.8"/>
          <ellipse cx="210" cy="252" rx="130" ry="16" fill="var(--border)" opacity="0.5"/>
          <g class="svg-figure">
            <circle cx="168" cy="128" r="21" fill="#F2C09A"/>
            <path d="M140 118 q28 -34 56 0 q-4 -26 -28 -26 q-24 0 -28 26" fill="#3A3358"/>
            <path d="M128 205 q6 -55 40 -55 q34 0 40 55 q-40 12 -80 0" fill="var(--accent)"/>
            <path d="M132 208 q38 14 76 0 l6 16 q-44 14 -88 0 z" fill="var(--accent)" opacity="0.85"/>
            <rect x="150" y="168" width="36" height="26" rx="4" fill="#fff" opacity="0.92" transform="rotate(-6 168 181)"/>
          </g>
          <g class="svg-figure fig2">
            <circle cx="256" cy="128" r="21" fill="#C68863"/>
            <path d="M228 120 q28 -38 56 0 q0 -30 -28 -30 q-28 0 -28 30" fill="#191423"/>
            <path d="M216 205 q6 -55 40 -55 q34 0 40 55 q-40 12 -80 0" fill="var(--accent2)"/>
            <path d="M220 208 q38 14 76 0 l6 16 q-44 14 -88 0 z" fill="var(--accent2)" opacity="0.85"/>
            <path d="M238 92 q18 -16 36 0 q-18 10 -36 0" fill="var(--success)"/>
          </g>
          <path d="M196 150 q14 -12 28 0 q-14 22 -28 0" fill="#F28B82"/>
        </svg>
        <div class="float-card fc1" data-depth="14">
          <div class="fc-title">📚 Study Session</div>
          <div class="fc-sub">Biology · Chapter 4</div>
          <span class="badge">Live</span>
        </div>
        <div class="float-card fc2" data-depth="26">
          <div class="fc-title">Pomodoro Focus</div>
          <div class="ring-wrap">
            <svg viewBox="0 0 44 44" class="ring"><circle cx="22" cy="22" r="19" fill="none" stroke="var(--border)" stroke-width="5"/><circle cx="22" cy="22" r="19" fill="none" stroke="var(--success)" stroke-width="5" stroke-linecap="round" stroke-dasharray="119.4" stroke-dashoffset="19" transform="rotate(-90 22 22)"/></svg>
            <span class="ring-num">84%</span>
          </div>
        </div>
        <div class="float-card fc3" data-depth="20">
          <div class="fc-title">🌱 Your plant grew!</div>
          <div class="fc-sub">+20 energy · 12-day streak 🔥</div>
        </div>
        <div class="float-avatar fa1" data-depth="34">😊</div>
        <div class="float-avatar fa2" data-depth="30">🤓</div>
      </div>
      <h2 class="auth-hero-text">Make studying easier and<br>grow together with <span class="grad-text">Duora</span></h2>
      <div class="auth-dots"><span></span><span class="on"></span><span></span></div>
    </div>
  </div>`;
  const pt = $("#pass-toggle");
  if (pt) pt.onclick = () => { const p = $("#auth-pass"); const show = p.type === "password"; p.type = show ? "text" : "password"; pt.textContent = show ? "🙈" : "👁️"; };
  const fl = $("#forgot-link");
  if (fl) fl.onclick = (e) => { e.preventDefault(); toast("Password reset by email isn't available yet — it's on the roadmap."); };
  initAuthFx();
  initCursorGrid();
  $("#auth-switch").onclick = (e) => { e.preventDefault(); renderAuth(mode === "login" ? "register" : "login"); };
  fetch("/api/auth/providers").then(r => r.json()).then(pv => {
    if (!pv.google) {
      const b = $("#google-go"); if (b) { b.style.opacity = "0.45"; b.style.pointerEvents = "none"; }
      const n = $("#google-note"); if (n) n.style.display = "block";
    }
  }).catch(() => {});
  $("#auth-go").onclick = async () => {
    try {
      const body = { email: $("#auth-email").value, password: $("#auth-pass").value };
      if (mode === "register") body.name = $("#auth-name").value;
      const data = await api(`/api/auth/${mode === "login" ? "login" : "register"}`, {
        method: "POST", body: JSON.stringify(body),
      });
      token = data.token;
      localStorage.setItem("duora_token", token);
      await boot();
    } catch (err) { toast(err.message); }
  };
}

/* Auth-page motion: cursor glow follower, parallax tilt, magnetic CTA.
   Pointer-fine devices only; respects prefers-reduced-motion. */
function initAuthFx() {
  try {
    if (!window.matchMedia("(pointer: fine)").matches) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const glow = $("#cursor-glow");
    let mx = innerWidth / 2, my = innerHeight / 2, gx = mx, gy = my, raf = 0;
    const step = () => {
      gx += (mx - gx) * 0.16; gy += (my - gy) * 0.16;
      if (glow) glow.style.transform = `translate(${gx}px, ${gy}px) translate(-50%, -50%)`;
      if (document.getElementById("cursor-glow")) raf = requestAnimationFrame(step);
    };
    addEventListener("mousemove", (e) => { mx = e.clientX; my = e.clientY; }, { passive: true });
    document.addEventListener("mouseover", (e) => {
      const hot = e.target.closest("a, button, input, .pill-field, .float-card");
      if (glow) glow.classList.toggle("hot", !!hot);
    });
    raf = requestAnimationFrame(step);
    const scene = $("#auth-scene"), right = $("#auth-right");
    if (scene && right) {
      right.addEventListener("mousemove", (e) => {
        const r = right.getBoundingClientRect();
        const dx = (e.clientX - r.left) / r.width - 0.5, dy = (e.clientY - r.top) / r.height - 0.5;
        scene.style.transform = `rotateY(${dx * 5}deg) rotateX(${-dy * 5}deg)`;
        scene.querySelectorAll("[data-depth]").forEach((el) => {
          const d = parseFloat(el.dataset.depth) || 10;
          el.style.translate = `${-dx * d}px ${-dy * d}px`;
        });
      });
      right.addEventListener("mouseleave", () => {
        scene.style.transform = "";
        scene.querySelectorAll("[data-depth]").forEach((el) => { el.style.translate = ""; });
      });
    }
    const cta = $("#auth-go");
    if (cta) {
      cta.addEventListener("mousemove", (e) => {
        const r = cta.getBoundingClientRect();
        const dx = (e.clientX - r.left) / r.width - 0.5, dy = (e.clientY - r.top) / r.height - 0.5;
        cta.style.translate = `${dx * 10}px ${dy * 6}px`;
      });
      cta.addEventListener("mouseleave", () => { cta.style.translate = ""; });
    }
  } catch (_) { /* motion is decorative only */ }
}

/* Cursor Grid (React Bits effect, vanilla port): a crisp grid behind the
   auth form whose cells light up around the cursor, fade out slowly, and
   pulse outward on click. Decorative only; pointer-fine + motion-safe. */
function initCursorGrid() {
  try {
    const canvas = document.getElementById("auth-grid");
    const host = document.getElementById("auth-left");
    if (!canvas || !host) return;
    if (!window.matchMedia("(pointer: fine)").matches) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const ctx = canvas.getContext("2d");
    const CELL = 46, RADIUS = 118;
    let W = 0, H = 0, cols = 0, rows = 0, cells = new Map(), pulses = [];
    let mx = -9999, my = -9999;
    const key = (c, r) => c + "," + r;
    function size() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = host.clientWidth; H = host.clientHeight;
      canvas.width = W * dpr; canvas.height = H * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      cols = Math.ceil(W / CELL); rows = Math.ceil(H / CELL);
    }
    size();
    addEventListener("resize", size);
    host.addEventListener("mousemove", (e) => {
      const b = host.getBoundingClientRect();
      mx = e.clientX - b.left; my = e.clientY - b.top;
      const c0 = Math.floor((mx - RADIUS) / CELL), c1 = Math.floor((mx + RADIUS) / CELL);
      const r0 = Math.floor((my - RADIUS) / CELL), r1 = Math.floor((my + RADIUS) / CELL);
      for (let c = c0; c <= c1; c++) for (let r = r0; r <= r1; r++) {
        if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
        const cx = c * CELL + CELL / 2, cy = r * CELL + CELL / 2;
        const d = Math.hypot(cx - mx, cy - my);
        if (d < RADIUS) {
          const v = Math.pow(1 - d / RADIUS, 1.6);
          const k = key(c, r);
          if (v > (cells.get(k) || 0)) cells.set(k, v);
        }
      }
    });
    host.addEventListener("mouseleave", () => { mx = my = -9999; });
    host.addEventListener("mousedown", (e) => {
      const b = host.getBoundingClientRect();
      pulses.push({ x: e.clientX - b.left, y: e.clientY - b.top, t: performance.now() });
    });
    function frame(now) {
      if (!document.getElementById("auth-grid")) return; // page changed; stop
      ctx.clearRect(0, 0, W, H);
      ctx.strokeStyle = "rgba(140,130,190,0.10)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let c = 0; c <= cols; c++) { ctx.moveTo(c * CELL + .5, 0); ctx.lineTo(c * CELL + .5, H); }
      for (let r = 0; r <= rows; r++) { ctx.moveTo(0, r * CELL + .5); ctx.lineTo(W, r * CELL + .5); }
      ctx.stroke();
      // click pulses: expanding ring boosts cells it passes over
      pulses = pulses.filter((p) => now - p.t < 650);
      for (const p of pulses) {
        const age = (now - p.t) / 650, rad = age * 280;
        const c0 = Math.floor((p.x - rad - 30) / CELL), c1 = Math.floor((p.x + rad + 30) / CELL);
        const r0 = Math.floor((p.y - rad - 30) / CELL), r1 = Math.floor((p.y + rad + 30) / CELL);
        for (let c = c0; c <= c1; c++) for (let r = r0; r <= r1; r++) {
          if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
          const cx = c * CELL + CELL / 2, cy = r * CELL + CELL / 2;
          const d = Math.hypot(cx - p.x, cy - p.y);
          const band = Math.max(0, 1 - Math.abs(d - rad) / 34) * (1 - age);
          if (band > 0.02) { const k = key(c, r); if (band > (cells.get(k) || 0)) cells.set(k, band); }
        }
      }
      for (const [k, v] of cells) {
        const [c, r] = k.split(",").map(Number);
        const x = c * CELL, y = r * CELL;
        const rr = 9;
        ctx.beginPath();
        ctx.roundRect(x + 2, y + 2, CELL - 4, CELL - 4, rr);
        // violet at low intensity -> pink at full, like the theme gradient
        const red = Math.round(139 + (240 - 139) * v), grn = Math.round(117 + (166 - 117) * v), blu = Math.round(219 + (202 - 219) * v);
        ctx.fillStyle = `rgba(${red},${grn},${blu},${(v * 0.5).toFixed(3)})`;
        ctx.fill();
        const nv = v * 0.93;
        if (nv < 0.015) cells.delete(k); else cells.set(k, nv);
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  } catch (_) { /* decorative only */ }
}

/* ------------------------------------------------------------ shell */

/* Lucide-style icons (inline SVG, stroke = currentColor, 24 viewBox). */
const ICON_PATHS = {
  dashboard: `<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>`,
  tracker: `<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5"/><path d="M9 2h6"/>`,
  calendar: `<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>`,
  studydate: `<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>`,
  vault: `<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>`,
  sharedvault: `<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>`,
  tasks: `<path d="m3 5 2 2 4-4"/><path d="m3 12 2 2 4-4"/><path d="m3 19 2 2 4-4"/><path d="M13 6h8M13 13h8M13 20h8"/>`,
  goals: `<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>`,
  analytics: `<path d="M3 3v18h18"/><path d="M8 17v-6M13 17V7M18 17v-3"/>`,
  ai: `<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z"/><path d="M19 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z"/>`,
  journey: `<path d="M7 20h10"/><path d="M12 20v-8"/><path d="M12 12a5 5 0 0 0-5-5 5 5 0 0 0 5 5Z"/><path d="M12 10a5 5 0 0 1 5-5 5 5 0 0 1-5 5Z"/>`,
  notifications: `<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>`,
  settings: `<path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3"/><path d="M14 2v4M8 10v4M16 18v4"/>`,
  more: `<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>`,
  x: `<path d="M18 6 6 18M6 6l12 12"/>`,
  logout: `<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>`,
  sun: `<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>`,
  moon: `<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>`,
  flame: `<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>`,
  activity: `<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>`,
  book: `<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>`,
  chevron: `<path d="m9 18 6-6-6-6"/>`,
  chevronL: `<path d="m15 18-6-6 6-6"/>`,
  plus: `<path d="M12 5v14M5 12h14"/>`,
  rotate: `<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>`,
};
function icon(name, size = 20) {
  return `<svg class="luc" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ""}</svg>`;
}
/* Animated progress ring (pathLength-normalised, gradient stroke). */
function ring(pct, center, sub, size = 96) {
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  return `<div class="ringbox" style="--off:${100 - p}">
    <svg viewBox="0 0 100 100" width="${size}" height="${size}">
      <circle cx="50" cy="50" r="42" class="ring-bg" pathLength="100"/>
      <circle cx="50" cy="50" r="42" class="ring-fg" pathLength="100"/>
    </svg>
    <div class="ring-center"><div class="ring-num2">${center}</div><div class="ring-sub">${sub}</div></div>
  </div>`;
}
const RING_DEFS = `<svg width="0" height="0" style="position:absolute"><defs><linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#A78BFA"/><stop offset="100%" stop-color="#F0A6CA"/></linearGradient></defs></svg>`;

const NAV = [
  ["dashboard", "Dashboard"], ["tracker", "Study Tracker"], ["calendar", "Calendar"],
  ["studydate", "Study Date"], ["vault", "My Vault"], ["sharedvault", "Shared Vault"],
  ["tasks", "Tasks & Planner"], ["goals", "Goals & Challenges"], ["analytics", "Analytics"],
  ["ai", "AI Assistant"], ["journey", "Our Journey"], ["notifications", "Notifications"],
  ["settings", "Settings"],
];
const MOBILE_NAV = [["dashboard", "Home"], ["tracker", "Timer"], ["studydate", "Study Date"], ["vault", "Vault"]];


/* ------------------------------------------------ seamless shell, Glide Select, Option Wheel */
let shellBuilt = false;
const viewCache = {}; // view -> last rendered HTML, shown instantly on revisit
let renderSeq = 0;

function navigateTo(v) {
  if (v === view) { centerWheelItem(v, true); return; }
  view = v;
  render();
}

/* Glide Select (React Bits micro-interaction, vanilla port):
   every native <select> becomes a chip whose menu pops from its corner,
   with a highlight that glides between rows. The native select stays in
   the DOM (hidden) so all existing .value reads and change handlers work. */
function closeAllGlide(except) {
  document.querySelectorAll(".glide-select.open").forEach((w) => {
    if (w === except) return;
    if (w._glideClose) w._glideClose(); else w.classList.remove("open");
  });
}
function glideMoveHighlight(menu, opt) {
  const hl = menu.querySelector(".glide-highlight");
  if (!hl || !opt) return;
  hl.style.transform = `translateY(${opt.offsetTop}px)`;
  hl.style.height = opt.offsetHeight + "px";
  hl.style.opacity = "1";
}
function enhanceGlideSelects(root = document) {
  root.querySelectorAll("select").forEach((sel) => {
    if (sel.dataset.glideDone) return;
    sel.dataset.glideDone = "1";
    const wrap = document.createElement("div");
    wrap.className = "glide-select";
    if (sel.style && sel.style.width) wrap.style.width = sel.style.width;
    if (sel.id) wrap.dataset.forId = sel.id;
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "glide-btn";
    const menu = document.createElement("div");
    menu.className = "glide-menu";
    menu.innerHTML = `<div class="glide-highlight"></div>` + [...sel.options].map((o, i) =>
      `<div class="glide-opt ${i === sel.selectedIndex ? "sel" : ""}" data-i="${i}" role="option">${esc(o.textContent)}</div>`).join("");
    const syncBtn = () => {
      const o = sel.options[sel.selectedIndex];
      btn.innerHTML = `<span class="glide-label">${esc(o ? o.textContent : "")}</span><span class="glide-chev">${icon("chevron", 14)}</span>`;
    };
    syncBtn();
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(btn); wrap.appendChild(menu); wrap.appendChild(sel);
    sel.classList.add("glide-native");
    const close = () => {
      wrap.classList.remove("open");
      menu.classList.remove("open", "portal", "from-top", "from-bottom");
      if (menu.parentElement === document.body) wrap.insertBefore(menu, sel);
      menu.style.left = menu.style.top = menu.style.bottom = menu.style.width = "";
    };
    wrap._glideClose = close;
    const open = () => {
      closeAllGlide(wrap);
      document.body.appendChild(menu); // portal: overlays everything, never clipped by a card
      menu.classList.add("portal");
      const r = btn.getBoundingClientRect();
      const mw = Math.max(r.width, 150);
      menu.style.width = Math.min(mw, innerWidth - 16) + "px";
      menu.style.left = Math.max(8, Math.min(r.right - mw, innerWidth - mw - 8)) + "px";
      const estH = Math.min(menu.scrollHeight || 200, 264);
      if (innerHeight - r.bottom >= estH + 12 || innerHeight - r.bottom >= r.top) {
        menu.style.top = (r.bottom + 6) + "px"; menu.style.bottom = "auto";
        menu.classList.add("from-top");
      } else {
        menu.style.top = "auto"; menu.style.bottom = (innerHeight - r.top + 6) + "px";
        menu.classList.add("from-bottom");
      }
      wrap.classList.add("open");
      requestAnimationFrame(() => {
        menu.classList.add("open");
        const cur = menu.querySelector(".glide-opt.sel") || menu.querySelector(".glide-opt");
        glideMoveHighlight(menu, cur);
        const hl = menu.querySelector(".glide-highlight");
        if (hl && cur) menu.scrollTop = Math.max(0, cur.offsetTop - 60);
      });
    };
    menu.addEventListener("click", (e) => e.stopPropagation());
    btn.onclick = (e) => { e.stopPropagation(); wrap.classList.contains("open") ? close() : open(); };
    menu.querySelectorAll(".glide-opt").forEach((opt) => {
      opt.onmouseenter = () => glideMoveHighlight(menu, opt);
      opt.onclick = (e) => {
        e.stopPropagation();
        const i = Number(opt.dataset.i);
        if (sel.selectedIndex !== i) {
          sel.selectedIndex = i;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          sel.dispatchEvent(new Event("input", { bubbles: true }));
        }
        menu.querySelectorAll(".glide-opt").forEach((x) => x.classList.toggle("sel", x === opt));
        syncBtn(); glideMoveHighlight(menu, opt);
        setTimeout(close, 90);
      };
    });
    sel.addEventListener("change", syncBtn);
    btn.onkeydown = (e) => {
      if (e.key === "Escape") close();
      if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
        e.preventDefault(); open();
        let i = sel.selectedIndex;
        if (e.key === "ArrowDown") i = Math.min(sel.options.length - 1, i + 1);
        const opt = menu.querySelectorAll(".glide-opt")[i];
        if (opt && e.key === "ArrowDown") { sel.selectedIndex = i; sel.dispatchEvent(new Event("change", { bubbles: true })); menu.querySelectorAll(".glide-opt").forEach((x, xi) => x.classList.toggle("sel", xi === i)); syncBtn(); glideMoveHighlight(menu, opt); }
      }
    };
  });
  if (!window.__glideDocWired) {
    window.__glideDocWired = true;
    document.addEventListener("click", () => closeAllGlide(null));
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeAllGlide(null); });
    document.addEventListener("scroll", (e) => {
      if (!e.target.closest || !e.target.closest(".glide-menu")) closeAllGlide(null);
    }, true);
    addEventListener("resize", () => closeAllGlide(null));
  }
}

/* Glide highlight for segmented option groups (tabs / pills):
   one gradient pill glides behind whichever option is active. */
function enhanceGlideGroups() {
  const groups = [];
  document.querySelectorAll(".qa-tabs, .sched-tabs, .sheet-grid, .sidenav").forEach((g) => groups.push([g, ".on"]));
  document.querySelectorAll(".pill-type").forEach((pill) => {
    const host = pill.parentElement;
    if (host && !host.dataset.glideHost) { host.dataset.glideHost = "1"; host.classList.add("glide-host"); groups.push([host, ".pill-type.on"]); }
  });
  groups.forEach(([g]) => {
    if (!g.querySelector(".glide-bg")) {
      const bg = document.createElement("span"); bg.className = "glide-bg"; g.prepend(bg);
    }
    const active = g.querySelector(".qa-tab.on, .sched-tab.on, .pill-type.on, .sheet-tile.active, .navitem.active");
    const bg = g.querySelector(".glide-bg");
    if (!bg || !active) { if (bg) bg.style.opacity = "0"; return; }
    const gr = g.getBoundingClientRect(), ar = active.getBoundingClientRect();
    bg.style.opacity = "1";
    bg.style.width = ar.width + "px"; bg.style.height = ar.height + "px";
    bg.style.transform = `translate(${ar.left - gr.left + (g.scrollLeft || 0) - (parseFloat(getComputedStyle(g).borderLeftWidth) || 0)}px, ${ar.top - gr.top + (g.scrollTop || 0)}px)`;
  });
  if (!window.__glideGroupWired) {
    window.__glideGroupWired = true;
    document.addEventListener("click", () => setTimeout(enhanceGlideGroups, 30));
    addEventListener("resize", () => enhanceGlideGroups());
  }
}

/* Horizontal Option Wheel (React Bits, adapted from vertical/side to a
   horizontal scroll wheel for the bottom menu): items curve and tilt
   away from the centre; the centred item is the selected screen. */
let wheelUser = false, wheelTimer = null, wheelRaf = 0;
function paintWheel() {
  const track = document.getElementById("wheel-track");
  if (!track) return;
  const mid = track.scrollLeft + track.clientWidth / 2;
  track.querySelectorAll(".wheel-item").forEach((it) => {
    const c = it.offsetLeft + it.offsetWidth / 2;
    const d = (c - mid) / 72; // distance in item units
    const ad = Math.min(Math.abs(d), 2.6);
    const scale = Math.max(0.72, 1 - ad * 0.13);
    const rot = Math.max(-52, Math.min(52, d * -26));
    const y = ad * ad * 5.5;
    it.style.transform = `perspective(520px) rotateY(${rot}deg) translateY(${y}px) scale(${scale})`;
    it.style.opacity = String(Math.max(0.38, 1 - ad * 0.26));
    it.classList.toggle("centered", Math.abs(d) < 0.5);
  });
}
function centerWheelItem(v, smooth) {
  const track = document.getElementById("wheel-track");
  if (!track) return;
  const it = track.querySelector(`.wheel-item[data-nav="${v}"]`) || track.querySelector(".wheel-item.active");
  if (!it) return;
  const left = it.offsetLeft + it.offsetWidth / 2 - track.clientWidth / 2;
  track.scrollTo({ left, behavior: smooth ? "smooth" : "auto" });
  requestAnimationFrame(paintWheel);
}
function initWheel() {
  const track = document.getElementById("wheel-track");
  if (!track || track.dataset.wired) { centerWheelItem(view, false); return; }
  track.dataset.wired = "1";
  let armed = false;          // true only while the user is actually spinning the wheel
  let lastCenter = view;      // nav of the item currently sitting in front
  let centerTimer = null, snapTimer = null;
  const nearestNav = () => {
    const mid = track.scrollLeft + track.clientWidth / 2;
    let best = null, bd = 1e9;
    track.querySelectorAll(".wheel-item").forEach((it) => {
      const dd = Math.abs(it.offsetLeft + it.offsetWidth / 2 - mid);
      if (dd < bd) { bd = dd; best = it; }
    });
    return best ? best.dataset.nav : null;
  };
  ["pointerdown", "touchstart", "wheel"].forEach((ev) =>
    track.addEventListener(ev, () => { armed = true; }, { passive: true }));
  track.addEventListener("scroll", () => {
    cancelAnimationFrame(wheelRaf); wheelRaf = requestAnimationFrame(paintWheel);
    const nav = nearestNav();
    if (nav && nav !== lastCenter) {
      lastCenter = nav;
      // The moment a new item sits in front, switch to it — no tap needed.
      // A breath of 100ms so a fast flick passing over an item doesn't
      // thrash renders, but a deliberate spin feels instant.
      clearTimeout(centerTimer);
      centerTimer = setTimeout(() => {
        if (armed && lastCenter !== view) {
          armed = false; // programmatic centring after this must not retrigger
          navigateTo(lastCenter);
        }
      }, 100);
    }
    // Snap the wheel neatly onto the front item once scrolling stops.
    clearTimeout(snapTimer);
    snapTimer = setTimeout(() => { if (lastCenter) centerWheelItem(lastCenter, true); }, 210);
  }, { passive: true });
  track.querySelectorAll(".wheel-item").forEach((it) => {
    it.addEventListener("click", (e) => { e.preventDefault(); armed = false; lastCenter = it.dataset.nav; centerWheelItem(it.dataset.nav, true); navigateTo(it.dataset.nav); });
  });
  centerWheelItem(view, false);
}

function postRenderFx() {
  enhanceGlideSelects();
  requestAnimationFrame(() => { enhanceGlideGroups(); paintWheel(); });
}

function shell(mainHtml) {
  document.querySelectorAll("body > .glide-menu").forEach((m) => m.remove()); // portal leftovers from the previous screen
  const isLoading = mainHtml.includes("Loading…") || mainHtml.includes("Loading room");
  if (isLoading && viewCache[view]) {
    mainHtml = viewCache[view]; // revisit: show last screen instantly, refresh lands when ready
  } else if (!isLoading) {
    viewCache[view] = mainHtml;
  }
  const light = document.documentElement.dataset.theme === "light";
  const initial = esc((me.user.name || "?").trim().charAt(0).toUpperCase() || "?");
  const existing = document.querySelector(".layout");
  if (shellBuilt && existing) {
    document.querySelectorAll(".sidenav .navitem").forEach((el) => el.classList.toggle("active", el.dataset.nav === view));
    document.querySelectorAll(".wheel-item").forEach((el) => el.classList.toggle("active", el.dataset.nav === view));
    document.querySelectorAll(".sheet-tile").forEach((el) => el.classList.toggle("active", el.dataset.nav === view));
    const root = document.getElementById("view-root");
    if (root) {
      root.innerHTML = mainHtml;
      root.classList.remove("view-enter"); void root.offsetWidth; root.classList.add("view-enter");
      root.querySelectorAll("[data-nav]").forEach((el) => { el.onclick = () => navigateTo(el.dataset.nav); });
    }
    postRenderFx();
    centerWheelItem(view, true);
    return;
  }
  app.innerHTML = `
  <div class="layout">
    <aside class="sidebar glass">
      <div class="logo">DUORA</div>
      <div class="tagline">Two Minds. One Journey.<br>Endless Growth.</div>
      <nav class="sidenav">
      ${NAV.map(([v, label]) => `<a class="navitem ${view === v ? "active" : ""}" data-nav="${v}">${icon(v, 19)}<span>${label}</span></a>`).join("")}
      </nav>
      <div class="profile-chip">
        <div class="avatar">${initial}</div>
        <div class="profile-meta">
          <div class="profile-name">${esc(me.user.name)}</div>
          <div class="profile-sub">${me.partner ? `with ${esc(me.partner.name)} 💞` : "No partner yet"}</div>
        </div>
        <button class="icon-btn" id="theme-btn" title="${light ? "Dark" : "Light"} theme">${icon(light ? "moon" : "sun", 18)}</button>
        <button class="icon-btn" id="logout-btn" title="Log out">${icon("logout", 18)}</button>
      </div>
    </aside>
    <main class="main">
      <header class="mobile-top glass">
        <div class="mt-logo">DUORA</div>
        <div class="mt-actions">
          <button class="icon-btn" data-nav="notifications" title="Notifications">${icon("notifications", 20)}</button>
          <button class="avatar avatar-btn" id="mt-avatar" title="Menu">${initial}</button>
        </div>
      </header>
      <div id="view-root" class="view-enter">${mainHtml}</div>
    </main>
    <nav class="bottomnav glass wheel-nav" aria-label="Screens">
      <div class="wheel-track" id="wheel-track">
        ${NAV.map(([v, label]) => `<a class="wheel-item ${view === v ? "active" : ""}" data-nav="${v}">${icon(v, 22)}<span>${label.replace(" & Challenges", "").replace("Tasks & ", "").replace("Study ", "").replace(" & Planner", "")}</span></a>`).join("")}
      </div>
      <div class="wheel-pointer"></div>
    </nav>
    <div class="sheet-backdrop" id="sheet-backdrop"></div>
    <div class="sheet glass" id="more-sheet" aria-hidden="true">
      <div class="sheet-handle"></div>
      <div class="sheet-profile">
        <div class="avatar">${initial}</div>
        <div class="profile-meta">
          <div class="profile-name">${esc(me.user.name)}</div>
          <div class="profile-sub">${esc(me.user.email)}${me.partner ? ` · with ${esc(me.partner.name)}` : ""}</div>
        </div>
        <button class="icon-btn" id="sheet-close" title="Close">${icon("x", 18)}</button>
      </div>
      <div class="sheet-grid">
        ${NAV.map(([v, label]) => `<a class="sheet-tile ${view === v ? "active" : ""}" data-nav="${v}">${icon(v, 22)}<span>${label.replace(" & Challenges", "").replace("Tasks & ", "Tasks · ")}</span></a>`).join("")}
      </div>
      <div class="sheet-row">
        <button class="secondary grow" id="theme-btn-m">${light ? "🌙 Dark theme" : "☀️ Light theme"}</button>
        <button class="secondary grow" id="logout-btn-m">Log out</button>
      </div>
    </div>
  </div>`;
  shellBuilt = true;
  document.querySelectorAll("[data-nav]:not(.wheel-item)").forEach((el) => {
    el.onclick = () => navigateTo(el.dataset.nav);
  });
  const sheet = $("#more-sheet"), backdrop = $("#sheet-backdrop");
  const openSheet = () => { sheet.classList.add("open"); backdrop.classList.add("open"); sheet.setAttribute("aria-hidden", "false"); setTimeout(enhanceGlideGroups, 80); setTimeout(enhanceGlideGroups, 500); };
  const closeSheet = () => { sheet.classList.remove("open"); backdrop.classList.remove("open"); sheet.setAttribute("aria-hidden", "true"); };
  const av = $("#mt-avatar"); if (av) av.onclick = openSheet;
  $("#sheet-close").onclick = closeSheet;
  backdrop.onclick = closeSheet;
  const doLogout = () => { token = ""; localStorage.removeItem("duora_token"); me = null; shellBuilt = false; Object.keys(viewCache).forEach(k => delete viewCache[k]); _apiCache.clear(); renderAuth(); };
  const doTheme = async () => {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("duora_theme", next);
    try { await api("/api/me/preferences", { method: "PUT", body: JSON.stringify({ theme: next }) }); } catch {}
    render();
  };
  $("#logout-btn").onclick = doLogout;
  $("#logout-btn-m").onclick = doLogout;
  $("#theme-btn").onclick = doTheme;
  $("#theme-btn-m").onclick = doTheme;
  wireSpotlight();
  initWheel();
  postRenderFx();
  // Warm the cache for the main screens so switching feels instant.
  if (!window.__prefetched) {
    window.__prefetched = true;
    const warm = () => ["/api/dashboard", "/api/calendar", "/api/subjects", "/api/sessions", "/api/tasks", "/api/exams", "/api/rooms", "/api/plant"].forEach((u) => api(u).catch(() => {}));
    if (window.requestIdleCallback) requestIdleCallback(warm, { timeout: 2500 }); else setTimeout(warm, 1200);
  }
}

/* Magic-Bento style edge light: cards remember the pointer position and
   glow along their border near it. One delegated listener, wired once. */
function wireSpotlight() {
  if (window.__spotWired) return;
  window.__spotWired = true;
  if (!window.matchMedia("(pointer: fine)").matches) return;
  document.addEventListener("pointermove", (e) => {
    const card = e.target.closest && e.target.closest(".card, .bento-card, .sheet-tile");
    document.querySelectorAll(".spot-lit").forEach((el) => { if (el !== card) el.classList.remove("spot-lit"); });
    if (!card) return;
    const r = card.getBoundingClientRect();
    card.style.setProperty("--mx", ((e.clientX - r.left) / r.width * 100).toFixed(1) + "%");
    card.style.setProperty("--my", ((e.clientY - r.top) / r.height * 100).toFixed(1) + "%");
    card.classList.add("spot-lit");
  }, { passive: true });
}

async function boot() {
  me = await api("/api/me");
  document.documentElement.dataset.theme = me.theme || localStorage.getItem("duora_theme") || "dark";
  render();
}

function render() {
  clearInterval(timerInterval); clearInterval(chatInterval);
  ({ dashboard: vDashboard, tracker: vTracker, calendar: vCalendar, studydate: vStudyDate,
     vault: () => vVault("private"), sharedvault: () => vVault("shared"), tasks: vTasks,
     goals: vGoals, analytics: vAnalytics, ai: vAI, journey: vJourney,
     notifications: vNotifications, settings: vSettings }[view] || vDashboard)();
}

function partnerBanner() {
  if (me.partner) return "";
  return `<div class="card" style="border-color:var(--accent2)">
    <b>Connect with your partner</b>
    <p class="small muted">Generate an invite code and send it to your partner, or enter the code they sent you. Codes are single-use and expire in 7 days.</p>
    <div class="row">
      <button id="invite-create">Generate invite code</button>
      <input id="invite-code" placeholder="DUO-XXXXXX" style="max-width:180px">
      <button class="pink" id="invite-accept">Accept code</button>
    </div>
    <div id="invite-out" class="small" style="margin-top:8px"></div>
  </div>`;
}
function wirePartnerBanner() {
  const create = $("#invite-create"), accept = $("#invite-accept");
  if (!create) return;
  create.onclick = async () => {
    try {
      const inv = await api("/api/invitations", { method: "POST" });
      $("#invite-out").innerHTML = `Your code: <b style="font-size:18px">${esc(inv.code)}</b> — expires ${new Date(inv.expires_at).toLocaleDateString()}`;
    } catch (e) { toast(e.message); }
  };
  accept.onclick = async () => {
    try {
      await api("/api/invitations/accept", { method: "POST", body: JSON.stringify({ code: $("#invite-code").value }) });
      toast("Connected! 🎉");
      await boot();
    } catch (e) { toast(e.message); }
  };
}


/* ------------------------------------------------------------ views */

async function vDashboard() {
  shell(`<h1>Dashboard</h1><div class="card">Loading…</div>`);
  const [d, cal, plant, ach] = await Promise.all([
    api("/api/dashboard"), api("/api/calendar"), api("/api/plant"), api("/api/achievements"),
  ]);
  const goalPct = Math.min(100, Math.round(100 * (d.mine.today_seconds / 60) / (d.daily_goal_minutes || 120)));
  const subjectBars = Object.entries(d.mine.by_subject).map(([k, v]) => {
    const max = Math.max(1, ...Object.values(d.mine.by_subject));
    return `<div class="bar-row"><span class="bar-label">${esc(k)}</span><span class="bar-track"><div class="bar-fill" style="width:${Math.round(100 * v / max)}%"></div></span><span class="bar-val">${fmtHours(v)}</span></div>`;
  }).join("") || `<p class="muted small">No sessions yet — start one from the Study Tracker.</p>`;
  const heat = buildHeatmap(cal.days);
  /* --- lively dashboard data --- */
  const nowD = new Date();
  const hr = nowD.getHours();
  const greet = hr < 12 ? "Good morning" : hr < 17 ? "Good afternoon" : "Good evening";
  const dateStr = nowD.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" }).toUpperCase();
  const mottos = ["Every small step brings you closer to your dreams.", "Two minds, one journey — keep growing together.", "Small progress every day adds up to big results.", "Discipline today, dreams tomorrow."];
  const motto = mottos[Math.floor((nowD - new Date(nowD.getFullYear(), 0, 0)) / 86400000) % mottos.length];
  const dow = (nowD.getDay() + 6) % 7; // Monday = 0
  const monday = new Date(nowD); monday.setHours(0, 0, 0, 0); monday.setDate(nowD.getDate() - dow);
  const weekSecs = [];
  for (let i = 0; i < 7; i++) {
    const dt = new Date(monday.getTime() + i * 86400000);
    weekSecs.push(cal.days[dt.toISOString().slice(0, 10)] || 0);
  }
  const weekMax = Math.max(3600, ...weekSecs);
  const weekBars = weekSecs.map((s, i) => `
    <div class="wb ${i === dow ? "today" : ""}" style="--i:${i}">
      <div class="wb-bar" style="--h:${Math.max(5, Math.round(100 * s / weekMax))}%" title="${fmtHours(s)}"></div>
      <div class="wb-lab">${"MTWTFSS"[i]}</div>
    </div>`).join("");
  const stages = ["Seed", "Sprout", "Seedling", "Young plant", "Blooming", "Flourishing", "Garden"];
  const stageIdx = Math.max(0, stages.indexOf(plant.stage));
  const plantEmoji = ["🌰", "🌱", "🌿", "🪴", "🌸", "🌳", "🏡"][stageIdx] || "🌱";
  const achPct = Math.round(100 * ach.catalogue.filter(a => a.unlocked).length / Math.max(1, ach.catalogue.length));
  const myInit = esc((me.user.name || "?").trim().charAt(0).toUpperCase() || "?");
  const paInit = d.partner ? esc((d.partner.user.name || "?").trim().charAt(0).toUpperCase() || "?") : "";
  const upcomingRows = [
    ...d.upcoming_exams.map(e => `<div class="list-row anim-row"><span>📝 ${esc(e.name)}</span><span class="badge">${e.days_left} days · ${e.syllabus_percent}% syllabus</span></div>`),
    ...d.upcoming_tasks.map(t => `<div class="list-row anim-row"><span>✅ ${esc(t.title)}${t.shared ? " (shared)" : ""}</span><span class="badge">${esc(t.priority)}</span></div>`),
  ].map((h, i) => h.replace("anim-row", `anim-row" style="--i:${i}`)).join("");
  shell(`
  <div class="greet">
    <div class="greet-date">${dateStr}</div>
    <h1 class="greet-title">${greet} ✨</h1>
    <p class="greet-sub">${motto}</p>
  </div>
  ${d.partner ? `
  <div class="card glasscard partner-card">
    <span class="badge connected-badge"><span class="dot-live"></span>Connected</span>
    <div class="together-chip">${icon("studydate", 14)}<span>Together</span></div>
    <div class="avatars-duo">
      <div class="avatar avatar-lg">${myInit}</div>
      <div class="avatar avatar-lg av2">${paInit}</div>
    </div>
    <div class="partner-title">Two minds. One journey.</div>
    <div class="small muted">Keep growing together</div>
  </div>` : partnerBanner()}
  ${RING_DEFS}
  <div class="tiles">
    <div class="card tile">
      <div class="ring-flex">${ring(goalPct, goalPct + "%", "of goal", 62)}
        <div><div class="tile-num">${fmtHours(d.mine.today_seconds)}</div>
        <div class="tile-label">Study time today</div>
        <div class="tile-sub">${goalPct}% of daily goal · ${fmtHours(d.mine.month_seconds)} this month</div></div>
      </div>
    </div>
    <div class="card tile">
      <div class="icon-chip chip-pink">${icon("flame", 18)}</div>
      <div class="tile-num">${d.mine.streak_days} days</div>
      <div class="tile-label">Current streak</div>
      <div class="tile-sub" style="color:var(--accent2)">${d.mine.streak_days > 0 ? "Keep it alive!" : "Start your streak today"}</div>
    </div>
    <div class="card tile">
      <div class="icon-chip">${icon("sharedvault", 18)}</div>
      <div class="tile-num">${fmtHours(d.partner ? d.combined.week_seconds : d.mine.week_seconds)}</div>
      <div class="tile-label">${d.partner ? "Together this week" : "Your week"}</div>
      <div class="tile-sub muted">${d.partner ? `${fmtHours(d.combined.total_seconds)} all time · ${d.combined.session_count} sessions` : `${d.mine.session_count} sessions total`}</div>
    </div>
    <div class="card tile">
      <div class="icon-chip chip-green">${icon("journey", 18)}</div>
      <div class="tile-num">Level ${stageIdx + 1} ${plantEmoji}</div>
      <div class="tile-label">Shared garden — ${esc(plant.stage)}</div>
      <div class="tile-sub muted">${plant.energy} energy · ⭐ ${ach.points} pts · ${ach.catalogue.filter(a => a.unlocked).length}/${ach.catalogue.length} achievements (${achPct}%)</div>
    </div>
  </div>
  <div class="card glasscard">
    <div class="row" style="justify-content:space-between"><h3 style="margin:0">Your weekly progress</h3><span class="small" style="color:var(--accent);font-weight:700">This week</span></div>
    <div class="weekbars">${weekBars}</div>
  </div>
  <div class="card glasscard journey">
    <h3 style="margin-top:0">Continue your journey</h3>
    <div class="row" style="justify-content:space-between"><span class="small muted">Today's study goal</span><b>${Math.round(d.mine.today_seconds / 60)} / ${d.daily_goal_minutes} min</b></div>
    <div class="goalbar"><div style="--w:${goalPct}%"></div></div>
    <button class="cta-big" data-nav="${d.partner ? "studydate" : "tracker"}">▶ ${d.partner ? "Start studying together" : "Start studying"}</button>
  </div>
  <div class="card"><h3 style="margin-top:0">Your subjects</h3>${subjectBars}</div>
  <div class="card"><h3 style="margin-top:0">Last 26 weeks</h3><div class="heatmap">${heat}</div>
    <p class="small muted">Every square is a day. Keep the chain going — together.</p></div>
  <div class="grid">
    <div class="card"><h3 style="margin-top:0">Recent sessions</h3>
      <div class="anim-list">
      ${d.mine.recent_sessions.map((s, i) => `<div class="list-row anim-row" style="--i:${i}"><span>${esc(s.subject_name || "Study")} · ${esc(s.session_type)}</span><span class="muted small">${fmtHMS(s.duration_seconds)}</span></div>`).join("") || `<p class="muted small">None yet.</p>`}
      </div></div>
    <div class="card"><h3 style="margin-top:0">Coming up</h3>
      <div class="anim-list">${upcomingRows || `<p class="muted small">No exams or tasks yet — add them in Tasks & Planner.</p>`}</div></div>
  </div>`);
  wirePartnerBanner();
}

function buildHeatmap(days) {
  const cells = [];
  const today = new Date(); today.setHours(0, 0, 0, 0);
  for (let i = 181; i >= 0; i--) {
    const d = new Date(today - i * 86400000);
    const key = d.toISOString().slice(0, 10);
    const secs = days[key] || 0;
    const lvl = secs === 0 ? "" : secs < 1800 ? "h1" : secs < 3600 ? "h2" : secs < 7200 ? "h3" : "h4";
    cells.push(`<div class="${lvl}" title="${key}: ${fmtHours(secs)}"></div>`);
  }
  return cells.join("");
}

let calState = null; // { y, m, sel, tab, mode } — survives re-renders

async function vCalendar() {
  shell(`<h1>Study Calendar</h1><div class="card">Loading…</div>`);
  const [cal, exams, tasks, sessions, rooms, subjects] = await Promise.all([
    api("/api/calendar"),
    api("/api/exams").catch(() => []),
    api("/api/tasks").catch(() => []),
    api("/api/sessions").catch(() => []),
    api("/api/rooms").catch(() => []),
    api("/api/subjects").catch(() => []),
  ]);
  const today = new Date();
  const dkey = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  if (!calState) calState = { y: today.getFullYear(), m: today.getMonth(), sel: dkey(today), tab: "day", mode: "exam" };
  const st = calState;
  const COL = { exam: "#A78BFA", study: "#F0A6CA", event: "#6EC1FF" };
  /* ---- index everything by date key ---- */
  const byDate = {};
  const push = (k, item) => { if (!k) return; (byDate[k] = byDate[k] || []).push(item); };
  const wallTime = (isoStr) => {
    if (!isoStr || isoStr.length < 16) return "All day";
    let [h, mi] = isoStr.slice(11, 16).split(":").map(Number);
    const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12;
    return `${h}:${String(mi).padStart(2, "0")} ${ap}`;
  };
  exams.forEach(e => push((e.exam_date || "").slice(0, 10), {
    kind: "exam", color: COL.exam, badge: "Exam",
    title: e.name, time: "All day", sort: -1,
    sub: `${e.days_left === 0 ? "Today" : e.days_left + " days left"} · ${e.syllabus_percent}% syllabus`,
  }));
  tasks.filter(t => !t.done && t.deadline).forEach(t => push((t.deadline || "").slice(0, 10), {
    kind: "event", color: COL.event, badge: "Event",
    title: t.title, time: wallTime(t.deadline), sort: t.deadline.length >= 16 ? Number(t.deadline.slice(11, 13)) * 60 + Number(t.deadline.slice(14, 16)) : -1,
    sub: [t.subject_name, t.priority ? t.priority + " priority" : ""].filter(Boolean).join(" · ") || "Task deadline",
  }));
  rooms.filter(r => r.scheduled_at).forEach(r => push((r.scheduled_at || "").slice(0, 10), {
    kind: "study", color: COL.study, badge: "Study Date",
    title: r.name || "Study Date with Partner", time: wallTime(r.scheduled_at), sort: Number(r.scheduled_at.slice(11, 13)) * 60 + Number(r.scheduled_at.slice(14, 16)),
    sub: r.subject_name ? `● ${r.subject_name}` : "Scheduled study date", partner: true,
  }));
  sessions.forEach(s => push((s.started_at || "").slice(0, 10), {
    kind: s.session_type === "Study Date" ? "study" : "session",
    color: s.session_type === "Study Date" ? COL.study : COL.exam, badge: s.session_type,
    title: s.session_type === "Study Date" ? "Study Date with Partner" : `${s.subject_name || "Study"} session`,
    time: new Date(s.started_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
    sort: new Date(s.started_at).getHours() * 60 + new Date(s.started_at).getMinutes(),
    sub: [s.subject_name, s.topic, fmtHMS(s.duration_seconds)].filter(Boolean).join(" · "),
    partner: s.session_type === "Study Date",
  }));
  Object.values(byDate).forEach(list => list.sort((a, b) => a.sort - b.sort));
  const upcoming = Object.keys(byDate).filter(k => k >= dkey(today)).sort()
    .flatMap(k => byDate[k].map(it => ({ ...it, dateKey: k })))
    .filter(it => it.kind !== "session").slice(0, 12);
  const myInit = esc((me.user.name || "?").trim().charAt(0).toUpperCase() || "?");
  const paInit = me.partner ? esc((me.partner.name || "?").trim().charAt(0).toUpperCase() || "?") : "";
  shell(`
  <div class="cal-page">
  <h1 class="cal-title">Study Calendar</h1>

  <div class="card glasscard qa-card">
    <button class="cta-big qa-toggle" id="qa-toggle" style="margin-top:0">+ Quick Add</button>
    <div class="qa-body" id="qa-body">
      <div class="qa-tabs">
        <button class="qa-tab ${st.mode === "exam" ? "on" : ""}" data-mode="exam">Add Exam</button>
        <button class="qa-tab ${st.mode === "event" ? "on" : ""}" data-mode="event">Event</button>
        <button class="qa-tab ${st.mode === "study" ? "on" : ""}" data-mode="study">Study Date</button>
      </div>
      <div class="qa-fields">
        <span class="grow"><label id="qa-title-label">Exam name</label><input id="qa-title" placeholder="e.g. Data Structures Exam"></span>
        <span><label>Date</label><input id="qa-date" type="date" value="${st.sel}"></span>
        <span id="qa-time-wrap" style="display:none"><label>Time</label><input id="qa-time" type="time" value="19:00"></span>
        <span class="grow" id="qa-subject-wrap"><label>Subject</label><input id="qa-subject" placeholder="Subject" list="qa-subjects"><datalist id="qa-subjects">${subjects.map(s => `<option value="${esc(s.name)}">`).join("")}</datalist></span>
        <span id="qa-syllabus-wrap" style="width:110px"><label>Syllabus %</label><input id="qa-syllabus" type="number" min="0" max="100" placeholder="0"></span>
      </div>
      <div class="row" style="margin-top:4px">
        <span class="pill-type" data-pill="exam" style="--c:${COL.exam}">Exam</span>
        <span class="pill-type" data-pill="study" style="--c:${COL.study}">Study Date</span>
        <span class="pill-type" data-pill="event" style="--c:${COL.event}">Event</span>
        <span class="grow"></span>
        <button id="qa-add">Add to calendar</button>
      </div>
      <p class="small muted" style="margin:8px 0 0">Exams sync with Tasks &amp; Planner, Events become real tasks with deadlines, and Study Dates are scheduled rooms you can join from the Study Date page.</p>
    </div>
  </div>

  <div class="cal-cols">
    <div class="card glasscard month-card">
      <div class="month-head">
        <h3 id="cal-title" style="margin:0"></h3>
        <span class="month-nav">
          <button class="icon-btn" id="cal-prev" title="Previous month">${icon("chevronL", 17)}</button>
          <button class="icon-btn" id="cal-next" title="Next month">${icon("chevron", 17)}</button>
        </span>
      </div>
      <div class="cal-dow"><span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span></div>
      <div class="cal-grid" id="cal-grid"></div>
      <div class="cal-legend">
        <span><i style="background:${COL.exam}"></i>Exam</span>
        <span><i style="background:${COL.study}"></i>Study Date</span>
        <span><i style="background:${COL.event}"></i>Event</span>
        <span><i class="heat-i"></i>Studied that day</span>
      </div>
    </div>
    <div class="card glasscard">
      <h3 style="margin-top:0">Activity heatmap — last 26 weeks</h3>
      <div class="heatmap">${buildHeatmap(cal.days)}</div>
      <p class="small" style="margin-bottom:0">🔥 <b>Streak: ${cal.streak_days} days</b> <span class="muted">· a day counts with 1+ minute of study</span></p>
    </div>
  </div>

  <div class="card glasscard">
    <div class="sched-head">
      <h3 id="sched-title" style="margin:0"></h3>
      <span class="sched-tabs">
        <button class="sched-tab ${st.tab === "day" ? "on" : ""}" data-tab="day">Schedule</button>
        <button class="sched-tab ${st.tab === "upcoming" ? "on" : ""}" data-tab="upcoming">Upcoming</button>
      </span>
    </div>
    <div class="timeline" id="schedule-list"></div>
  </div>
  </div>`);
  /* ---- month grid ---- */
  const grid = $("#cal-grid"), titleEl = $("#cal-title");
  function paintMonth() {
    const first = new Date(st.y, st.m, 1);
    titleEl.textContent = first.toLocaleDateString("en-US", { month: "long", year: "numeric" });
    const startDow = first.getDay();
    const dim = new Date(st.y, st.m + 1, 0).getDate();
    let html = "";
    for (let i = 0; i < startDow; i++) html += `<span class="cal-cell empty"></span>`;
    for (let d = 1; d <= dim; d++) {
      const k = `${st.y}-${String(st.m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const items = byDate[k] || [];
      const kinds = [...new Set(items.map(i => i.kind === "session" ? "exam" : i.kind))];
      const studied = (cal.days[k] || 0) > 0;
      html += `<button class="cal-cell ${k === dkey(today) ? "today" : ""} ${k === st.sel ? "sel" : ""} ${studied ? "studied" : ""}" data-day="${k}">
        <span class="cal-num">${d}</span>
        <span class="cal-dots">${kinds.slice(0, 3).map(kd => `<i style="background:${COL[kd] || COL.exam}"></i>`).join("")}</span>
      </button>`;
    }
    grid.innerHTML = html;
    grid.querySelectorAll("[data-day]").forEach((c) => {
      c.onclick = () => {
        st.sel = c.dataset.day;
        const qd = $("#qa-date"); if (qd) qd.value = st.sel;
        st.tab = "day";
        document.querySelectorAll(".sched-tab").forEach(t => t.classList.toggle("on", t.dataset.tab === "day"));
        paintMonth(); paintSchedule();
      };
    });
  }
  /* ---- schedule timeline ---- */
  const listEl = $("#schedule-list"), schedTitle = $("#sched-title");
  const itemHtml = (it, i, dateKey) => `
    <div class="tl-item anim-row" style="--i:${i}">
      <div class="tl-time">${dateKey ? `<span class="tl-date">${new Date(dateKey + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}</span>` : ""}${it.time}</div>
      <div class="tl-dot" style="--c:${it.color}"></div>
      <div class="tl-card ${it.kind === "study" ? "tl-study" : ""}">
        <div class="tl-main"><span class="tl-title">${esc(it.title)}</span><span class="tl-badge" style="--c:${it.color}">${it.badge}</span></div>
        <div class="tl-sub">${esc(it.sub || "")}</div>
      </div>
      ${it.partner && paInit ? `<div class="avatar tl-avatar">${paInit}</div>` : ""}
    </div>`;
  function paintSchedule() {
    if (st.tab === "upcoming") {
      schedTitle.textContent = "Upcoming";
      listEl.innerHTML = upcoming.length
        ? upcoming.map((it, i) => itemHtml(it, i, it.dateKey)).join("")
        : `<p class="muted small" style="margin:6px 0">Nothing coming up yet — add an exam, event or study date above.</p>`;
      return;
    }
    const selDate = new Date(st.sel + "T12:00:00");
    schedTitle.textContent = st.sel === dkey(today) ? "Today's Schedule" : selDate.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
    const items = byDate[st.sel] || [];
    listEl.innerHTML = items.length
      ? items.map((it, i) => itemHtml(it, i, null)).join("")
      : `<p class="muted small" style="margin:6px 0">Nothing on this day yet — tap a date, or use Quick Add to plan something.</p>`;
  }
  $("#cal-prev").onclick = () => { st.m--; if (st.m < 0) { st.m = 11; st.y--; } paintMonth(); };
  $("#cal-next").onclick = () => { st.m++; if (st.m > 11) { st.m = 0; st.y++; } paintMonth(); };
  document.querySelectorAll(".sched-tab").forEach((t) => {
    t.onclick = () => { st.tab = t.dataset.tab; document.querySelectorAll(".sched-tab").forEach(x => x.classList.toggle("on", x === t)); paintSchedule(); };
  });
  paintMonth(); paintSchedule();
  /* ---- quick add ---- */
  const qaBody = $("#qa-body");
  $("#qa-toggle").onclick = () => qaBody.classList.toggle("closed");
  const modeUi = () => {
    document.querySelectorAll(".qa-tab").forEach(t => t.classList.toggle("on", t.dataset.mode === st.mode));
    document.querySelectorAll(".pill-type").forEach(p => p.classList.toggle("on", p.dataset.pill === st.mode));
    $("#qa-title-label").textContent = st.mode === "exam" ? "Exam name" : st.mode === "study" ? "Study date title" : "Event title";
    $("#qa-title").placeholder = st.mode === "exam" ? "e.g. Data Structures Exam" : st.mode === "study" ? "e.g. Physics revision together" : "e.g. Assignment due";
    $("#qa-time-wrap").style.display = st.mode === "exam" ? "none" : "";
    $("#qa-syllabus-wrap").style.display = st.mode === "exam" ? "" : "none";
    $("#qa-subject-wrap").style.display = st.mode === "exam" ? "none" : "";
  };
  document.querySelectorAll(".qa-tab").forEach((t) => { t.onclick = () => { st.mode = t.dataset.mode; modeUi(); }; });
  document.querySelectorAll(".pill-type").forEach((p) => { p.onclick = () => { st.mode = p.dataset.pill; modeUi(); }; });
  modeUi();
  $("#qa-add").onclick = async () => {
    const title = $("#qa-title").value.trim();
    const date = $("#qa-date").value;
    const time = $("#qa-time").value || "19:00";
    const subject = $("#qa-subject").value.trim();
    if (!title) { toast("Give it a title first"); return; }
    if (!date) { toast("Pick a date first"); return; }
    try {
      if (st.mode === "exam") {
        await api("/api/exams", { method: "POST", body: JSON.stringify({ name: title, exam_date: date, syllabus_percent: Number($("#qa-syllabus").value) || 0 }) });
        toast("Exam added ✔");
      } else if (st.mode === "event") {
        await api("/api/tasks", { method: "POST", body: JSON.stringify({ title, subject_name: subject || null, deadline: `${date}T${time}`, priority: "Medium" }) });
        toast("Event added as a task ✔");
      } else {
        await api("/api/rooms", { method: "POST", body: JSON.stringify({ name: title, subject_name: subject || null, scheduled_at: `${date}T${time}` }) });
        toast("Study Date scheduled ✔ — join it from the Study Date page");
      }
      st.sel = date;
      const nd = new Date(date + "T12:00:00"); st.y = nd.getFullYear(); st.m = nd.getMonth();
      render();
    } catch (e) { toast(e.message); }
  };
}


async function vTracker() {
  shell(`<h1>Study Tracker</h1><div class="card">Loading…</div>`);
  const [subjects, active, history, dash, plant] = await Promise.all([
    api("/api/subjects"), api("/api/sessions/active"), api("/api/sessions"),
    api("/api/dashboard").catch(() => null), api("/api/plant").catch(() => null),
  ]);
  const subjectOptions = subjects.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join("");
  const stages = ["Seed", "Sprout", "Seedling", "Young plant", "Blooming", "Flourishing", "Garden"];
  const stageIdx = plant ? Math.max(0, stages.indexOf(plant.stage)) : 0;
  const pomoMins = active ? Number(localStorage.getItem("duora_pomo_" + active.id)) || 0 : 0;
  const fmtMS = (s) => { const t = Math.max(0, Math.round(s)); return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`; };
  shell(`
  <div class="tracker-page">
  ${RING_DEFS}
  <div class="tracker-hero glasscard">
    <span class="spark" style="left:12%;top:26%;--dl:0s"></span>
    <span class="spark" style="left:26%;top:64%;--dl:1.1s"></span>
    <span class="spark" style="left:58%;top:18%;--dl:.6s"></span>
    <span class="spark" style="left:78%;top:58%;--dl:1.7s"></span>
    <span class="spark" style="left:88%;top:24%;--dl:2.3s"></span>
    <svg class="hero-heart-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>
    <h1 class="hero-title">Track Your Study<br>Progress Together 💜</h1>
    <p class="hero-sub">Plan, focus and grow — together.</p>
  </div>

  <div class="card glasscard session-card" id="session-card">
    <div class="session-top">
      <span class="session-chip">${icon("activity", 15)}<span>Study Session</span>${active ? `<span class="live-tag ${active.status === "paused" ? "paused" : ""}">${active.status === "paused" ? "PAUSED" : "● LIVE"}</span>` : ""}</span>
      <label class="focus-toggle"><span class="ft-label">⚡ Focus Mode</span>
        <span class="switch"><input type="checkbox" id="focus-toggle"><span class="track"><span class="knob"></span></span></span>
      </label>
    </div>
    <div class="session-flex">
      <div class="ring-wrap ${active ? (active.status === "paused" ? "paused" : "live") : ""}" id="ring-wrap">
        <div id="crystal-ball" class="crystalized-ball" aria-hidden="true"></div>
        <div class="ring-veil" aria-hidden="true"></div>
        <svg class="tring" viewBox="0 0 200 200">
          <circle class="tring-track" cx="100" cy="100" r="88" pathLength="100"/>
          <circle class="tring-fg" id="ring-fg" cx="100" cy="100" r="88" pathLength="100"/>
        </svg>
        <div class="ring-center">
          <span class="ring-sprout">${icon("journey", 22)}</span>
          <div class="ring-time" id="ring-time">25:00</div>
          <div class="ring-label" id="ring-label">Focus Time</div>
        </div>
      </div>
      <div class="session-side">
        ${active ? `
          <div class="meta-chips">
            <span class="badge">${esc(active.session_type)}</span>
            ${active.subject_name ? `<span class="badge">${esc(active.subject_name)}</span>` : ""}
            ${active.topic ? `<span class="badge">${esc(active.topic)}</span>` : ""}
            ${active.goal ? `<span class="badge">🎯 ${esc(active.goal)}</span>` : ""}
          </div>
          ${active.status === "active" ? `<button class="cta-big" id="t-pause">⏸ Pause</button>` : `<button class="cta-big" id="t-resume">▶ Resume</button>`}
          <button class="pink cta-secondary" id="t-end">✔ End session</button>
          <div class="row">
            <button class="secondary grow" id="t-deep">🌙 Deep Work</button>
            <button class="secondary grow" id="t-discard">${icon("rotate", 15)} Reset</button>
          </div>
          <p class="small muted" style="margin:0">Timer is computed from stored start/pause timestamps — refresh or close the tab and it stays correct. Paused time never counts.</p>`
        : `
          <button class="cta-big" id="t-start">▶ Start Studying</button>
          <button class="secondary" id="t-reset">↺ Reset</button>
          <p class="small muted" style="margin:0">Pick a subject and a focus length — or <b>tap the timer</b> to dial in your own. Quick Setup tiles start instantly.</p>`}
      </div>
    </div>
    <div class="mini-fields" id="mini-fields" ${active ? 'style="display:none"' : ""}>
      <span class="grow"><label>Subject</label><select id="s-subject"><option value="">— none —</option>${subjectOptions}</select></span>
      <span class="grow"><label>Topic</label><input id="s-topic" placeholder="e.g. Binary Search Trees"></span>
      <span class="grow"><label>Type</label><select id="s-type">
        ${["Individual Study","Deep Work","Pomodoro","Study Date","Revision","Practice","Reading"].map(t => `<option>${t}</option>`).join("")}
      </select></span>
      <span class="grow"><label>Pomodoro preset</label><select id="s-pomo">
        <option value="">—</option><option value="25/5">25 / 5</option><option value="50/10">50 / 10</option><option value="90/15">90 / 15</option>
      </select></span>
      <span class="grow mf-wide"><label>Goal for this session</label><input id="s-goal" placeholder="e.g. Finish 10 problems"></span>
    </div>
  </div>

  <div class="card glasscard">
    <h3 class="card-h">⚡ Quick Setup</h3>
    <div class="qtiles">
      <button class="qtile" data-quick="individual">
        <span class="qicon q-green">${icon("book", 21)}</span>
        <span><span class="qtitle">Individual Study</span><br><span class="qsub">Focus on your goals</span></span>
        <span class="qchev">${icon("chevron", 18)}</span>
      </button>
      <button class="qtile" data-nav="studydate">
        <span class="qicon q-pink">${icon("sharedvault", 21)}</span>
        <span><span class="qtitle">Study Together</span><br><span class="qsub">With your partner</span></span>
        <span class="qchev">${icon("chevron", 18)}</span>
      </button>
      <button class="qtile" data-quick="pomodoro">
        <span class="qicon q-rose">${icon("goals", 21)}</span>
        <span><span class="qtitle">Pomodoro</span><br><span class="qsub">25 min · Focus</span></span>
        <span class="qchev">${icon("chevron", 18)}</span>
      </button>
      <button class="qtile" data-quick="custom">
        <span class="qicon q-violet">${icon("plus", 21)}</span>
        <span><span class="qtitle">Custom Session</span><br><span class="qsub">Set your own timer</span></span>
        <span class="qchev">${icon("chevron", 18)}</span>
      </button>
    </div>
  </div>

  <div class="card glasscard">
    <div class="row" style="justify-content:space-between">
      <h3 class="card-h" style="margin:0">📚 Subjects</h3>
      <button class="add-btn add-toggle">+ Add</button>
    </div>
    <p class="small muted" style="margin:6px 0 12px">Manage your study subjects…</p>
    <div class="row add-row" id="add-row">
      <input id="sub-name" placeholder="New subject, e.g. Data Structures" class="grow">
      <input id="sub-color" type="color" value="#A78BFA" style="width:52px;padding:4px">
      <button id="sub-add">Save subject</button>
    </div>
    <div class="chips">
      ${subjects.map(s => `<span class="subject-chip"><span class="chip-dot" style="background:${esc(s.color || "#A78BFA")}"></span>${esc(s.name)}<span class="chip-meta">${fmtHours(s.total_seconds)} · ${s.session_count}</span><button class="chip-x" data-delsub="${s.id}" title="Remove subject">×</button></span>`).join("")}
      <button class="subject-chip chip-add add-toggle">+ Add</button>
    </div>
    ${subjects.length ? "" : `<p class="muted small" style="margin-top:10px">No subjects yet — add your first one.</p>`}
  </div>

  ${dash ? `
  <div class="card glasscard stats-strip">
    <div class="strip-cell"><span class="strip-ic">${icon("tracker", 19)}</span><div class="strip-num">${fmtHours(dash.mine.today_seconds)}</div><div class="strip-lab">Today</div></div>
    <div class="strip-cell"><span class="strip-ic" style="color:var(--warning)">${icon("flame", 19)}</span><div class="strip-num">${dash.mine.streak_days} days</div><div class="strip-lab">Streak</div></div>
    <div class="strip-cell"><span class="strip-ic" style="color:var(--accent2)">${icon("sharedvault", 19)}</span><div class="strip-num">${fmtHours(dash.partner ? dash.combined.total_seconds : dash.mine.total_seconds)}</div><div class="strip-lab">Together</div></div>
    <div class="strip-cell"><span class="strip-ic" style="color:var(--success)">${icon("analytics", 19)}</span><div class="strip-num">Level ${stageIdx + 1}</div><div class="strip-lab">Shared Growth</div></div>
  </div>` : ""}

  <div class="card">
    <h3 style="margin-top:0">Add a manual session</h3>
    <div class="row">
      <input id="m-subject" placeholder="Subject" class="grow">
      <input id="m-minutes" type="number" min="1" placeholder="Minutes" style="width:110px">
      <input id="m-date" type="date" style="width:160px">
      <button id="m-add">Log session</button>
    </div>
  </div>
  <div class="card">
    <h3 style="margin-top:0">History</h3>
    <div class="row"><input id="h-filter" placeholder="Filter by subject…" class="grow"></div>
    <div id="history-list" class="anim-list">
    ${history.map((s, i) => `<div class="list-row anim-row" style="--i:${i}" data-subj="${esc(s.subject_name)}"><span>${esc(s.subject_name || "Study")} — ${esc(s.topic || s.session_type)}<br><span class="small muted">${new Date(s.started_at).toLocaleString()}</span></span><span>${fmtHMS(s.duration_seconds)}</span></div>`).join("") || `<p class="muted small">No completed sessions yet.</p>`}
    </div>
  </div>
  </div>`);
  /* ---- ring + timer: the UI moves FIRST, the server syncs behind it.
     Start / pause / resume / end never wait for the network and never
     reload the page — the ticking is computed locally from timestamps,
     exactly like the server does, so the two stay in sync. ---- */
  const fg = $("#ring-fg"), timeEl = $("#ring-time"), labelEl = $("#ring-label"), wrap = $("#ring-wrap");
  const chipZone = document.querySelector(".session-chip");
  const sideZone = document.querySelector(".session-side");
  const fieldsZone = $("#mini-fields");
  let cur = active || null;
  let pomoLive = pomoMins || 0;
  let customFocus = Number(localStorage.getItem("duora_custom_focus")) || 0;
  let startPromise = null;
  const setRing = (pct) => { if (fg) fg.style.strokeDashoffset = String(100 - Math.max(0, Math.min(100, pct))); };
  const idleMins = () => {
    if (customFocus) return customFocus;
    const p = $("#s-pomo") ? $("#s-pomo").value : "";
    return p ? parseInt(p.split("/")[0], 10) : 25;
  };
  const idleRing = () => {
    if (timeEl) timeEl.textContent = fmtMS(idleMins() * 60);
    if (labelEl) labelEl.textContent = "Focus Time";
    setRing(100);
  };
  const tick = () => {
    if (!cur || !timeEl) return;
    const el = sessionElapsed(cur);
    if (pomoLive) {
      const total = pomoLive * 60, remain = total - el;
      if (remain >= 0) { timeEl.textContent = fmtMS(remain); labelEl.textContent = "Focus Time left"; setRing(el / total * 100); }
      else { timeEl.textContent = fmtHMS(el); labelEl.textContent = "Focus complete · overtime"; setRing(100); }
    } else {
      timeEl.textContent = fmtHMS(el);
      labelEl.textContent = cur.status === "paused" ? "Paused" : cur.session_type;
      setRing((el % 3600) / 36);
    }
  };
  clearInterval(timerInterval); timerInterval = setInterval(tick, 1000);

  function paintSession() {
    if (chipZone) chipZone.innerHTML = `${icon("activity", 15)}<span>Study Session</span>${cur ? `<span class="live-tag ${cur.status === "paused" ? "paused" : ""}">${cur.status === "paused" ? "PAUSED" : "● LIVE"}</span>` : ""}`;
    if (wrap) wrap.className = `ring-wrap ${cur ? (cur.status === "paused" ? "paused" : "live") : "editable"}`;
    if (fieldsZone) fieldsZone.style.display = cur ? "none" : "";
    if (sideZone) sideZone.innerHTML = cur ? `
          <div class="meta-chips">
            <span class="badge">${esc(cur.session_type)}</span>
            ${cur.subject_name ? `<span class="badge">${esc(cur.subject_name)}</span>` : ""}
            ${cur.topic ? `<span class="badge">${esc(cur.topic)}</span>` : ""}
            ${cur.goal ? `<span class="badge">🎯 ${esc(cur.goal)}</span>` : ""}
          </div>
          ${cur.status === "active" ? `<button class="cta-big" id="t-pause">⏸ Pause</button>` : `<button class="cta-big" id="t-resume">▶ Resume</button>`}
          <button class="pink cta-secondary" id="t-end">✔ End session</button>
          <div class="row">
            <button class="secondary grow" id="t-deep">🌙 Deep Work</button>
            <button class="secondary grow" id="t-discard">${icon("rotate", 15)} Reset</button>
          </div>
          <p class="small muted" style="margin:0">Timer is computed from stored start/pause timestamps — refresh or close the tab and it stays correct. Paused time never counts.</p>`
      : `
          <button class="cta-big" id="t-start">▶ Start Studying</button>
          <button class="secondary" id="t-reset">↺ Reset</button>
          <p class="small muted" style="margin:0">Pick a subject and a focus length — or <b>tap the timer</b> to dial in your own. Quick Setup tiles start instantly.</p>`;
    wireControls();
    if (cur) tick(); else idleRing();
  }

  const doStart = async (body) => {
    const started = await api("/api/sessions/start", { method: "POST", body: JSON.stringify(body) });
    if (body.pomodoro_preset) {
      try { localStorage.setItem("duora_pomo_" + started.id, String(parseInt(body.pomodoro_preset.split("/")[0], 10))); } catch (_) {}
    }
    return started;
  };
  /* Optimistic start: paint the running timer immediately, then let the
     POST land behind it. Only a failure rolls the UI back. */
  const startFlow = async (body, opts = {}) => {
    if (cur) return null;
    const presetMins = body.pomodoro_preset ? parseInt(body.pomodoro_preset.split("/")[0], 10) : (opts.customMins || 0);
    cur = { id: null, status: "active", started_at: new Date().toISOString(), paused_seconds: 0, pause_started_at: null,
            session_type: body.session_type || "Individual Study", subject_name: opts.subjectName || "", topic: body.topic || "", goal: body.goal || "" };
    pomoLive = presetMins || 0;
    if (presetMins && body.session_type !== "Pomodoro" && !body.pomodoro_preset) cur.session_type = "Pomodoro";
    paintSession();
    if (opts.openDeep) openDeepWork(cur);
    startPromise = doStart(body);
    try {
      const started = await startPromise;
      if (!cur) return started; // ended/discarded while the POST was in flight — the queued action handles it
      cur.id = started.id; cur.started_at = started.started_at;
      cur.session_type = started.session_type; cur.subject_name = started.subject_name || cur.subject_name;
      if (presetMins) { pomoLive = presetMins; try { localStorage.setItem("duora_pomo_" + started.id, String(presetMins)); } catch (_) {} }
      paintSession();
      return started;
    } catch (e) {
      if (cur && !cur.id) { cur = null; pomoLive = 0; paintSession(); }
      toast(e.message);
      return null;
    }
  };
  /* Pause / resume / end / discard, applied locally first. */
  const syncAction = async (action, snapshot, idOverride) => {
    try {
      let id = idOverride || (cur && cur.id);
      if (!id && startPromise) { const st = await startPromise.catch(() => null); id = st && st.id; }
      if (!id) throw new Error("Session is still starting — try again in a second");
      await api(`/api/sessions/${id}/${action}`, { method: "POST" });
      return true;
    } catch (e) {
      if (snapshot !== undefined) { cur = snapshot; paintSession(); }
      toast(e.message);
      return false;
    }
  };
  function wireControls() {
    const startBtn = $("#t-start");
    if (startBtn) startBtn.onclick = () => {
      const sel = $("#s-subject");
      const body = {
        subject_id: sel && sel.value ? Number(sel.value) : null,
        topic: $("#s-topic").value, session_type: $("#s-type").value,
        pomodoro_preset: $("#s-pomo").value || null, goal: $("#s-goal").value,
      };
      const opts = { subjectName: sel && sel.value ? sel.options[sel.selectedIndex].text : "" };
      if (customFocus) { body.pomodoro_preset = null; body.session_type = "Pomodoro"; opts.customMins = customFocus; }
      const ftEl = $("#focus-toggle");
      if (ftEl && ftEl.checked) opts.openDeep = true;
      startFlow(body, opts);
    };
    const resetBtn = $("#t-reset");
    if (resetBtn) resetBtn.onclick = () => {
      ["s-topic", "s-goal"].forEach(id => { const n = document.getElementById(id); if (n) n.value = ""; });
      const st = $("#s-type"); if (st) { st.value = "Individual Study"; st.dispatchEvent(new Event("change", { bubbles: true })); }
      const sp = $("#s-pomo"); if (sp) { sp.value = ""; sp.dispatchEvent(new Event("change", { bubbles: true })); }
      const ss = $("#s-subject"); if (ss) { ss.value = ""; ss.dispatchEvent(new Event("change", { bubbles: true })); }
      customFocus = 0; try { localStorage.removeItem("duora_custom_focus"); } catch (_) {}
      idleRing(); toast("Session setup cleared");
    };
    const pauseBtn = $("#t-pause");
    if (pauseBtn) pauseBtn.onclick = () => {
      if (!cur) return;
      const snap = { ...cur };
      cur.status = "paused"; cur.pause_started_at = new Date().toISOString();
      paintSession();
      syncAction("pause", snap);
    };
    const resumeBtn = $("#t-resume");
    if (resumeBtn) resumeBtn.onclick = () => {
      if (!cur) return;
      const snap = { ...cur };
      if (cur.pause_started_at) {
        cur.paused_seconds = (cur.paused_seconds || 0) + (Date.now() - new Date(cur.pause_started_at).getTime()) / 1000;
        cur.pause_started_at = null;
      }
      cur.status = "active";
      paintSession();
      syncAction("resume", snap);
    };
    const endBtn = $("#t-end");
    if (endBtn) endBtn.onclick = () => {
      if (!cur) return;
      const snap = cur, idAtClick = cur.id, finalSecs = sessionElapsed(cur);
      const rowHtml = `<div class="list-row anim-row" id="hist-temp" style="--i:0" data-subj="${esc(cur.subject_name || "")}"><span>${esc(cur.subject_name || "Study")} — ${esc(cur.topic || cur.session_type)}<br><span class="small muted">${new Date().toLocaleString()}</span></span><span>${fmtHMS(finalSecs)}</span></div>`;
      cur = null; pomoLive = 0;
      paintSession();
      const list = $("#history-list");
      if (list) { const ph = list.querySelector("p"); if (ph) ph.remove(); list.innerHTML = rowHtml + list.innerHTML; }
      toast(`Session saved: ${fmtHMS(finalSecs)} ✔`);
      syncAction("end", undefined, idAtClick).then((ok) => {
        if (!ok) { const t = $("#hist-temp"); if (t) t.remove(); cur = snap; paintSession(); }
      });
    };
    const discardBtn = $("#t-discard");
    if (discardBtn) discardBtn.onclick = () => {
      if (!cur) return;
      const snap = cur, idAtClick = cur.id;
      cur = null; pomoLive = 0;
      paintSession();
      toast("Session discarded");
      syncAction("discard", undefined, idAtClick).then((ok) => { if (!ok) { cur = snap; paintSession(); } });
    };
    const deepBtn = $("#t-deep");
    if (deepBtn) deepBtn.onclick = () => { if (cur) openDeepWork(cur); };
  }
  document.querySelectorAll("[data-quick]").forEach((t) => {
    t.onclick = () => {
      const kind = t.dataset.quick;
      if (kind === "custom") {
        const card = $("#session-card");
        if (card) { card.scrollIntoView({ behavior: "smooth", block: "center" }); card.classList.remove("pulse-once"); void card.offsetWidth; card.classList.add("pulse-once"); }
        setTimeout(() => { const n = $("#s-topic"); if (n) n.focus(); }, 480);
        return;
      }
      if (kind === "individual") startFlow({ session_type: "Individual Study" });
      if (kind === "pomodoro") startFlow({ session_type: "Pomodoro", pomodoro_preset: "25/5" });
    };
  });
  const ft = $("#focus-toggle");
  if (ft) ft.onchange = () => { if (ft.checked && cur) openDeepWork(cur); };
  const pomoSel = $("#s-pomo");
  if (pomoSel) pomoSel.onchange = () => { if (!cur) idleRing(); };
  /* Tap the timer to edit the focus time — locked while a session runs. */
  if (wrap) wrap.onclick = () => {
    if (cur) {
      wrap.classList.remove("shake"); void wrap.offsetWidth; wrap.classList.add("shake");
      toast(cur.status === "active" ? "⏱ Timer is running — editing is locked until you end the session" : "Session in progress — end it to edit the focus time");
      return;
    }
    openTimeDial(idleMins(), (mins) => {
      const std = { 25: "25/5", 50: "50/10", 90: "90/15" }[mins];
      const sp = $("#s-pomo");
      if (std) {
        customFocus = 0; try { localStorage.removeItem("duora_custom_focus"); } catch (_) {}
        if (sp) { sp.value = std; sp.dispatchEvent(new Event("change", { bubbles: true })); }
      } else {
        customFocus = mins; try { localStorage.setItem("duora_custom_focus", String(mins)); } catch (_) {}
        if (sp) { sp.value = ""; sp.dispatchEvent(new Event("change", { bubbles: true })); }
        const stp = $("#s-type"); if (stp) { stp.value = "Pomodoro"; stp.dispatchEvent(new Event("change", { bubbles: true })); }
      }
      idleRing();
      toast(`Focus time set: ${mins} min ✔`);
    });
  };
  paintSession();
  const crystalEl = $("#crystal-ball");
  if (crystalEl) initCrystalBall(crystalEl, wrap);
  /* ---- subjects ---- */
  document.querySelectorAll(".add-toggle").forEach((b) => {
    b.onclick = () => { const r = $("#add-row"); if (r) { r.classList.toggle("open"); const n = $("#sub-name"); if (n && r.classList.contains("open")) n.focus(); } };
  });
  const subAdd = $("#sub-add");
  if (subAdd) subAdd.onclick = async () => {
    try {
      await api("/api/subjects", { method: "POST", body: JSON.stringify({ name: $("#sub-name").value, color: $("#sub-color").value }) });
      render();
    } catch (e) { toast(e.message); }
  };
  document.querySelectorAll("[data-delsub]").forEach(b => b.onclick = async () => {
    await api(`/api/subjects/${b.dataset.delsub}`, { method: "DELETE" }); render();
  });
  $("#m-add").onclick = async () => {
    try {
      await api("/api/sessions/manual", { method: "POST", body: JSON.stringify({
        subject_name: $("#m-subject").value, minutes: Number($("#m-minutes").value),
        date: $("#m-date").value || null,
      })});
      toast("Manual session logged");
      render();
    } catch (e) { toast(e.message); }
  };
  const filter = $("#h-filter");
  if (filter) filter.oninput = () => {
    document.querySelectorAll("#history-list .list-row").forEach(r => {
      r.style.display = r.dataset.subj.toLowerCase().includes(filter.value.toLowerCase()) ? "" : "none";
    });
  };
}


/* Ecobee-style time dial (owner's reference, Duora-themed): a near-black
   rounded panel, a huge thin minutes number, and a vertical dotted rail
   whose circled bubble glides up and down as you drag. Dots above the
   bubble are pale violet, below it pink — the thermostat's white/orange,
   translated into Duora's colours. */

/* ------------------------------------------------------------------ *
 * Crystalized Ball — the original React Bits effect, ported from the
 * published component source (DavidHDev/react-bits, CrystalizedBall.jsx)
 * with its GLSL shaders, plasma preset, palette math and frame logic
 * intact. The OGL calls are replaced by a minimal raw-WebGL2 layer, and
 * React mount/unmount became init/dispose on the tracker ring. Pausing a
 * session drives the component's own `paused` setting via the ring's
 * class, exactly as the prop would. One deviation, at the owner's
 * request: the intensity props are tuned down from the plasma defaults
 * (glow 0.5, haze 0.38, flares 0.45, crackle 0.7) because at ring size
 * the stock brightness blows out to white and hides the timer digits.
 * ------------------------------------------------------------------ */
const initCrystalBall = (() => {
const BALL_PRESETS = {
  plasma: {
    color: '#F25BD0',
    strands: 6,
    crackle: 0.85,
    flares: 0.65,
    glow: 0.9,
    sparks: 0.6,
    particleCount: 15000,
    fill: 0.5,
    motion: 'rise',
    particleShape: 'square',
    depth: 0.6,
    sway: 0.5,
    twinkle: 0.5,
    haze: 0.7,
    dustSpeed: 1
  },
  aurora: {
    color: '#5CFFC8',
    strands: 5,
    crackle: 0.6,
    flares: 0.5,
    glow: 0.8,
    sparks: 0.45,
    particleCount: 15000,
    fill: 0.5,
    motion: 'rise',
    particleShape: 'square',
    depth: 0.6,
    sway: 0.5,
    twinkle: 0.5,
    haze: 0.7,
    dustSpeed: 1
  },
  nebula: {
    color: '#9478FF',
    strands: 6,
    crackle: 1,
    flares: 0.5,
    glow: 0.9,
    sparks: 0.6,
    particleCount: 18000,
    fill: 0.45,
    motion: 'rise',
    particleShape: 'square',
    depth: 0.5,
    sway: 0.4,
    twinkle: 0.6,
    haze: 0.8,
    dustSpeed: 1.2
  },
  ember: {
    color: '#FF8A2A',
    strands: 5,
    crackle: 0.9,
    flares: 0.8,
    glow: 1,
    sparks: 0.8,
    particleCount: 12000,
    fill: 0.35,
    motion: 'rise',
    particleShape: 'round',
    depth: 0.7,
    sway: 0.3,
    twinkle: 0.7,
    haze: 0.9,
    dustSpeed: 1.6
  },
  frost: {
    color: '#BFE6FF',
    strands: 3,
    crackle: 0.3,
    flares: 0.3,
    glow: 0.6,
    sparks: 0.2,
    particleCount: 16000,
    fill: 0.6,
    motion: 'fall',
    particleShape: 'round',
    depth: 0.8,
    sway: 0.4,
    twinkle: 0.4,
    haze: 0.5,
    dustSpeed: 0.7
  },
  solar: {
    color: '#FFD36E',
    strands: 6,
    crackle: 0.7,
    flares: 1,
    glow: 1.1,
    sparks: 0.5,
    particleCount: 15000,
    fill: 0.55,
    motion: 'orbit',
    particleShape: 'square',
    depth: 0.6,
    sway: 0.7,
    twinkle: 0.5,
    haze: 0.8,
    dustSpeed: 1
  },
  eclipse: {
    color: '#FFFFFF',
    strands: 4,
    crackle: 0.5,
    flares: 0.4,
    glow: 0.7,
    sparks: 0.35,
    particleCount: 14000,
    fill: 0.5,
    motion: 'drift',
    particleShape: 'square',
    depth: 0.7,
    sway: 0.5,
    twinkle: 0.5,
    haze: 0.5,
    dustSpeed: 0.8
  },
  abyss: {
    color: '#3F7BFF',
    strands: 5,
    crackle: 0.55,
    flares: 0.6,
    glow: 0.9,
    sparks: 0.4,
    particleCount: 20000,
    fill: 0.8,
    motion: 'orbit',
    particleShape: 'round',
    depth: 0.8,
    sway: 0.8,
    twinkle: 0.5,
    haze: 0.6,
    dustSpeed: 0.9
  }
};

const MOTIONS = { rise: 0, fall: 1, drift: 2, orbit: 3 };
const SHAPES = { square: 0, round: 1 };
const MAX_STRANDS = 8;
const MAX_ARCS = 4;
const MAX_PARTICLES = 40000;
const STATE_WIDTH = 256;
const PIXEL_BUDGET = 4.5e6;
const INTRO_SECONDS = 2.2;
const SETTLE_SECONDS = 7;
const WHITE = [1, 1, 1];
const BLACK = [0, 0, 0];

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const smooth = (edge0, edge1, value) => {
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
};
const easeOut = t => 1 - Math.pow(1 - t, 3);
const mixColor = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const wrapAngle = a => a - Math.PI * 2 * Math.floor((a + Math.PI) / (Math.PI * 2));

const parseColor = (value, fallback) => {
  try {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return fallback;
    ctx.fillStyle = '#000000';
    ctx.fillStyle = value;
    const resolved = ctx.fillStyle;
    if (resolved.startsWith('#')) {
      const n = parseInt(resolved.slice(1), 16);
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }
    const parts = resolved.match(/[\d.]+/g);
    if (!parts || parts.length < 3) return fallback;
    return [Number(parts[0]) / 255, Number(parts[1]) / 255, Number(parts[2]) / 255];
  } catch {
    return fallback;
  }
};

const toLinear = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const toGamma = c => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

const toOklab = rgb => {
  const [r, g, b] = rgb.map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  ];
};

const fromOklab = ([L, a, b]) => {
  const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s = Math.pow(L - 0.0894841775 * a - 1.291485548 * b, 3);
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ].map(v => clamp(toGamma(clamp(v, 0, 1)), 0, 1));
};

const blend = (a, b, t) => fromOklab(mixColor(toOklab(a), toOklab(b), t));

const shift = (rgb, hue, lightness, chroma) => {
  const [L, a, b] = toOklab(rgb);
  const c = Math.hypot(a, b) * chroma;
  const h = Math.atan2(b, a) + (hue * Math.PI) / 180;
  return fromOklab([clamp(L + lightness, 0, 1), c * Math.cos(h), c * Math.sin(h)]);
};

const withLightness = (rgb, hue, lightness, chroma) => {
  const [, a, b] = toOklab(rgb);
  const c = Math.max(Math.hypot(a, b) * chroma, 0.02);
  const h = Math.atan2(b, a) + (hue * Math.PI) / 180;
  return fromOklab([clamp(lightness, 0, 1), c * Math.cos(h), c * Math.sin(h)]);
};

const buildPalette = (color, light) => {
  if (light) {
    const ink = withLightness(color, 0, Math.min(toOklab(color)[0], 0.62), 1.15);
    return {
      rim: ink,
      rimHot: ink,
      rimMid: ink,
      rimDeep: withLightness(color, 0, 0.72, 0.8),
      spark: withLightness(color, 0, 0.6, 1.2),
      sparkGlow: withLightness(color, 0, 0.78, 0.8),
      haze: withLightness(color, 0, 0.8, 0.6),
      edge: withLightness(color, 0, 0.72, 0.8),
      tones: [
        withLightness(color, 0, 0.56, 1.1),
        withLightness(color, 16, 0.6, 1.05),
        withLightness(color, -16, 0.5, 1.1),
        withLightness(color, 0, 0.66, 0.9),
        withLightness(color, 0, 0.74, 0.7)
      ]
    };
  }
  return {
    rim: color,
    rimHot: mixColor(color, WHITE, 0.72),
    rimMid: mixColor(color, BLACK, 0.15),
    rimDeep: mixColor(color, BLACK, 0.45),
    spark: mixColor(color, WHITE, 0.45),
    sparkGlow: shift(color, 0, -0.15, 1),
    haze: mixColor(color, BLACK, 0.6),
    edge: shift(color, 0, -0.3, 0.9),
    tones: [
      shift(color, 0, -0.06, 1),
      shift(color, 16, -0.02, 1),
      shift(color, -16, -0.12, 1.05),
      shift(blend(color, WHITE, 0.25), 0, 0.04, 1),
      blend(color, WHITE, 0.7)
    ]
  };
};

const seeded = start => {
  let state = start >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const buildStrands = () => {
  const random = seeded(99);
  const bands = [
    [6, 12, 0.6, 1.6],
    [18, 34, 1.5, 3.5],
    [40, 70, 3, 7],
    [80, 130, 6, 12]
  ];
  const data = { harmonics: [], rates: [], phases: [], flareHarmonics: [], flareRates: [], flarePhases: [] };
  for (let s = 0; s < MAX_STRANDS; s++) {
    bands.forEach(([low, high, slow, fast]) => {
      data.harmonics.push(Math.round(low + random() * (high - low)));
      data.rates.push((slow + random() * (fast - slow)) * (random() < 0.5 ? -1 : 1));
      data.phases.push(random() * Math.PI * 2);
    });
    for (let j = 0; j < 3; j++) {
      data.flareHarmonics.push(4 + Math.floor(random() * 6));
      data.flareRates.push((0.4 + random() * 0.8) * (random() < 0.5 ? -1 : 1));
      data.flarePhases.push(random() * Math.PI * 2);
    }
    const lead = s === 0;
    data.flareHarmonics.push(lead ? 0.75 : 0.95 + random() * 0.3);
    data.flareRates.push(lead ? 1.15 : 0.8 + random() * 0.2);
    data.flarePhases.push(lead ? 1 : 0.7 + random() * 0.25);
  }
  return data;
};

const buildDust = count => {
  const random = seeded(1337);
  const rows = Math.max(1, Math.ceil(count / STATE_WIDTH));
  const home = new Float32Array(STATE_WIDTH * rows * 4);
  const seed = new Float32Array(STATE_WIDTH * rows * 4);
  let k = 0;
  let guard = 0;
  while (k < count && guard < count * 80) {
    guard++;
    let x;
    let y;
    let tone;
    if (random() < 0.28) {
      const angle = random() * Math.PI * 2;
      const radius = 0.87 + Math.sqrt(random()) * 0.105;
      x = Math.cos(angle) * radius;
      y = Math.sin(angle) * radius;
      if (random() > smooth(-0.6, 0.3, -y)) continue;
      const q = random();
      tone = q < 0.5 ? 3 : q < 0.8 ? 2 : 1;
    } else {
      x = random() * 2 - 1;
      y = random() * 2 - 1;
      const radius = Math.hypot(x, y);
      if (radius > 0.975) continue;
      const bowl = Math.pow(smooth(-0.25, 0.85, -y), 1.3);
      const band = smooth(0.66, 0.96, radius) * smooth(-0.7, 0.3, -y);
      const weight = Math.max(bowl, band * 0.9);
      if (random() > 0.012 + 0.988 * weight) continue;
      if (weight < 0.12) tone = 4;
      else {
        const q = random();
        tone = q < 0.32 ? 0 : q < 0.52 ? 1 : q < 0.8 ? 2 : 3;
      }
    }
    const chord = Math.sqrt(Math.max(0, 0.95 - x * x - y * y));
    home[k * 4] = x;
    home[k * 4 + 1] = y;
    home[k * 4 + 2] = (random() * 2 - 1) * chord;
    home[k * 4 + 3] = tone;
    seed[k * 4] = tone === 4 ? 1.8 : random() < 0.22 ? 2.1 : 1.3;
    seed[k * 4 + 1] = random();
    seed[k * 4 + 2] = 2.5 + random() * 3.5;
    seed[k * 4 + 3] = 0.16 + random() * 0.26;
    k++;
  }
  return { home, seed, count: k, rows };
};

const passVertex = `#version 300 es
in vec2 position;
in vec2 uv;
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

const hashChunk = `
uint scramble(uint v) {
  v = v * 747796405u + 2891336453u;
  uint w = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u;
  return (w >> 22u) ^ w;
}

float random(uint v) {
  return float(scramble(v)) * (1.0 / 4294967295.0);
}
`;

const dustChunk = `
uniform float uDustTime;
uniform vec2 uTurn;
uniform float uMotion;
uniform float uFill;

vec3 settle(vec3 p, out float spread) {
  float bend = exp2((0.5 - uFill) * 1.8);
  float h = clamp((p.y + 1.0) * 0.5, 0.0, 1.0);
  float y = 2.0 * pow(h, bend) - 1.0;
  float from = sqrt(max(1.0 - p.y * p.y, 1e-4));
  float to = sqrt(max(1.0 - y * y, 0.0));
  spread = clamp(bend * pow(max(h, 1e-3), bend - 1.0) * to / from, 0.25, 1.0);
  return vec3(p.xz * (to / from), y).xzy;
}

vec3 drift(vec4 home, vec4 seed, uint id, out float life, out float spread) {
  vec3 p = settle(home.xyz, spread);
  float t = uDustTime;
  float u = fract(t / seed.z + seed.y);
  life = sin(3.14159265 * u);
  float travel = seed.w;
  if (uMotion < 0.5) {
    p.y += travel * (u - 0.5);
  } else if (uMotion < 1.5) {
    p.y -= travel * (u - 0.5);
  } else if (uMotion < 2.5) {
    p += 0.045 * vec3(
      sin(t * 0.37 + seed.y * 17.0) + 0.5 * sin(t * 0.83 + seed.z * 5.0),
      sin(t * 0.29 + seed.z * 11.0) + 0.5 * sin(t * 0.61 + seed.w * 7.0),
      sin(t * 0.33 + seed.w * 23.0)
    );
  } else {
    float loop = t * (0.6 + 0.9 * random(id * 7u + 3u)) * (random(id * 7u + 10u) < 0.5 ? -1.0 : 1.0) + seed.y * 6.2831853;
    p.xy += (0.025 + 0.05 * random(id * 7u + 16u)) * vec2(cos(loop), sin(loop));
  }
  float wobble = 0.002 + 0.006 * random(id * 7u + 1u);
  float w1 = 0.8 + 2.4 * random(id * 7u + 2u);
  float w2 = 0.8 + 2.4 * random(id * 7u + 4u);
  p += wobble * vec3(sin(t * w1 + seed.y * 40.0), cos(t * w2 + seed.z * 30.0), sin(t * (w1 + w2) * 0.5 + seed.w * 20.0));
  float cy = cos(uTurn.x);
  float sy = sin(uTurn.x);
  p.xz = mat2(cy, -sy, sy, cy) * p.xz;
  float cx = cos(uTurn.y);
  float sx = sin(uTurn.y);
  p.yz = mat2(cx, -sx, sx, cx) * p.yz;
  return p;
}
`;

const fieldFragment = `#version 300 es
precision highp float;

uniform vec2 uCenter;
uniform float uRadius;
uniform float uDpr;
uniform float uLine;
uniform float uTime;
uniform float uFrame;
uniform float uBins;
uniform float uStrands;
uniform float uCrackle;
uniform float uFlares;
uniform float uGlow;
uniform float uHaze;
uniform float uFill;
uniform float uPresence;
uniform float uUnfold;
uniform float uBloom;
uniform float uInside;
uniform float uEncode;
uniform vec3 uRim;
uniform vec3 uRimHot;
uniform vec3 uRimMid;
uniform vec3 uRimDeep;
uniform vec3 uSpark;
uniform vec3 uSparkGlow;
uniform vec3 uHazeColor;
uniform vec3 uEdgeColor;
uniform vec4 uHeat;
uniform vec4 uHarmonics[8];
uniform vec4 uRates[8];
uniform vec4 uPhases[8];
uniform vec4 uFlareHarmonics[8];
uniform vec4 uFlareRates[8];
uniform vec4 uFlarePhases[8];
uniform vec4 uArcs[4];

out vec4 fragColor;
${hashChunk}
const float PI = 3.14159265;
const float TAU = 6.28318531;
const vec4 AMPS = vec4(0.35, 0.3, 0.22, 0.13);

float bell(float d, float w) {
  float x = d / w;
  return exp(-x * x);
}

float segment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}

float pool(vec2 q) {
  float t = length(q - vec2(0.0, mix(-1.0, -0.66, uFill))) / mix(0.8, 1.35, uFill);
  return t < 0.6 ? mix(0.5, 0.22, t / 0.6) : mix(0.22, 0.0, clamp((t - 0.6) / 0.4, 0.0, 1.0));
}

void main() {
  vec2 p = gl_FragCoord.xy / uDpr - uCenter;
  float r = length(p);
  float R = uRadius;
  float theta = atan(p.y, p.x);
  float lift = p.y / max(r, 1e-3);
  float topDim = 1.0 - 0.35 * pow(max(lift, 0.0), 1.5);
  vec3 col = vec3(0.0);
  float hot = 0.0;
  uint frame = uint(uFrame);

  if (r < R) {
    vec2 q = p / R;
    float chord = sqrt(max(1.0 - dot(q, q), 0.0));
    float haze = pool(q) * (0.55 + 0.45 * chord);
    col += uHazeColor * haze * uHaze * uInside;
    float e = length(q - vec2(0.0, 0.2)) / 1.2;
    float edge = 0.5 * pow(smoothstep(0.62, 1.0, e), 1.4);
    col += uEdgeColor * edge * uInside * (0.5 + 0.5 * uHaze);
  }

  float dr = r - R;
  float halo = 1.0 - smoothstep(R * 0.05, R * 0.105, abs(dr - R * 0.0213));
  col += uRimDeep * 0.18 * halo * topDim * uGlow * uBloom;
  col += uRim * 0.12 * bell(dr + R * 0.0383, R * 0.032) * uGlow * uBloom;
  col += uRim * 0.32 * bell(dr, max(R * 0.0117, uLine)) * uPresence * uUnfold;

  float delta = mod(theta - uHeat.x + PI, TAU) - PI;
  float heat = uHeat.z * uHeat.y * exp(-delta * delta / 0.3);
  float crackle = uCrackle + heat * 0.9;
  float amp = R * 0.016 * (0.3 + 1.4 * crackle) * uUnfold;
  float jitterAmp = R * 0.0048 * (0.3 + 1.4 * uCrackle) * uUnfold * (1.0 + heat * 0.3);
  float flareAmp = R * 0.064 * (0.4 + 1.2 * crackle) * uFlares * 1.6 * uUnfold;

  if (abs(dr) < amp * 2.0 + flareAmp + R * 0.3) {
    float step = TAU / uBins;
    float binPos = (theta + PI) / step;
    float bin0 = floor(binPos);
    float binF = binPos - bin0;
    float th0 = bin0 * step - PI;
    float th1 = th0 + step;
    uint b0 = uint(mod(bin0, uBins));
    uint b1 = uint(mod(bin0 + 1.0, uBins));
    float gain = min(1.0, 2.4 / max(uStrands, 1.0));
    for (int k = 0; k < 8; k++) {
      if (float(k) >= uStrands) break;
      vec4 m = uHarmonics[k];
      vec4 lead = uRates[k] * uTime + uPhases[k];
      float wave0 = dot(AMPS, sin(m * th0 + lead));
      float wave1 = dot(AMPS, sin(m * th1 + lead));
      uint salt = uint(k) * 1013u + frame * 7919u;
      vec4 shape = uFlareHarmonics[k];
      vec4 look = uFlareRates[k];
      vec4 tone = uFlarePhases[k];
      float a = amp * shape.w;
      float off0 = a * wave0 + jitterAmp * (random(b0 + salt) - 0.5);
      float off1 = a * wave1 + jitterAmp * (random(b1 + salt) - 0.5);
      float rc = R + mix(off0, off1, binF);
      float grade = (off1 - off0) / (step * max(r, 1.0));
      float d = abs(r - rc) * inversesqrt(1.0 + grade * grade);
      float swell = 0.8 + 0.4 * (0.5 + 0.5 * sin(3.0 * theta + uTime * 0.7 + tone.x * 1.7));
      float width = uLine * look.w * swell * (1.0 + heat * 0.25);
      float core = exp(-d * d / (width * width));
      float sheath = exp(-d * d / (width * width * 3.0));
      float bright = tone.w * (1.0 + heat * 0.45) * uPresence;
      col += (uRimHot * core * 0.8 + uRim * sheath * 0.32) * bright;
      hot += core * bright;
      vec3 fargs = shape.xyz * theta + look.xyz * uTime + tone.xyz;
      float flare = max(0.0, (sin(fargs.x) + sin(fargs.y) + sin(fargs.z)) / 3.0);
      flare = (flare * flare + heat * 0.35) * flareAmp;
      float dw = abs(r - rc - flare);
      float dm = abs(r - rc - flare * 0.6);
      float dn = abs(r - rc - flare * 0.25);
      vec3 glow = uRimDeep * (0.07 * bell(dw, R * 0.09) + 0.16 * bell(dw, R * 0.05));
      glow += uRimMid * 0.28 * bell(dm, R * 0.027) + uRim * 0.38 * bell(dn, R * 0.013);
      col += glow * gain * topDim * uGlow * uBloom * (1.0 + heat * 1.4);
    }
  }

  for (int i = 0; i < 4; i++) {
    vec4 arc = uArcs[i];
    if (arc.w <= 0.002) continue;
    float mid = arc.x + arc.y * 0.5;
    vec2 center = R * 0.93 * vec2(cos(mid), sin(mid));
    if (distance(p, center) > R * (abs(arc.y) * 0.6 + 0.1) + 12.0) continue;
    float ar = R * 0.955;
    vec2 a0 = ar * vec2(cos(arc.x), sin(arc.x));
    vec2 a2 = ar * vec2(cos(arc.x + arc.y), sin(arc.x + arc.y));
    vec2 a1 = R * (0.955 - arc.z) * vec2(cos(mid), sin(mid));
    float dmin = 1e5;
    float along = 0.0;
    vec2 prev = a0;
    for (int s = 1; s <= 10; s++) {
      float u = float(s) / 10.0;
      vec2 b = mix(mix(a0, a1, u), mix(a1, a2, u), u);
      vec2 pa = p - prev;
      vec2 ba = b - prev;
      float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
      float dist = length(pa - ba * h);
      if (dist < dmin) {
        dmin = dist;
        along = (float(s) - 1.0 + h) / 10.0;
      }
      prev = b;
    }
    float taper = sqrt(max(sin(PI * along), 0.0));
    float arcWidth = uLine * (0.55 + 0.6 * taper);
    float arcCore = exp(-dmin * dmin / (arcWidth * arcWidth));
    float arcGlow = exp(-dmin * dmin / (arcWidth * arcWidth * 12.0));
    col += (uSpark * 0.95 * arcCore + uSparkGlow * 0.4 * arcGlow) * arc.w * taper;
    hot += arcCore * arc.w * taper * 0.6;
  }

  fragColor = vec4(col, hot) * uEncode;
}
`;

const dustVertex = `#version 300 es
precision highp float;

in float aIndex;

uniform sampler2D tHome;
uniform sampler2D tSeed;
uniform sampler2D tOffset;
uniform float uStirred;
uniform vec2 uCenter;
uniform vec2 uViewport;
uniform float uRadius;
uniform float uDpr;
uniform float uDepth;
uniform float uTwinkle;
uniform float uPointScale;
uniform float uReveal;
uniform float uEncode;
uniform vec3 uTones[5];
uniform vec3 uRimTone;

out vec3 vColor;
out float vSize;
${hashChunk}
${dustChunk}
void main() {
  ivec2 cell = ivec2(int(mod(aIndex, ${STATE_WIDTH}.0)), int(floor(aIndex / ${STATE_WIDTH}.0)));
  uint id = uint(aIndex);
  vec4 home = texelFetch(tHome, cell, 0);
  vec4 seed = texelFetch(tSeed, cell, 0);
  float life;
  float spread;
  vec3 p = drift(home, seed, id, life, spread);
  if (uStirred > 0.5) p += texelFetch(tOffset, cell, 0).xyz;
  float len = length(p);
  float inside = 1.0 - smoothstep(0.955, 0.985, length(p.xy));
  if (len > 0.975) p *= 0.975 / len;

  float front = p.z * 0.5 + 0.5;
  float depthSize = mix(1.0, 0.7 + 0.6 * front, uDepth);
  float depthLight = mix(1.0, 0.35 + 0.8 * front, uDepth);
  float blink = sin(uDustTime * (2.0 + 6.0 * random(id * 7u + 5u)) + random(id * 7u + 6u) * 6.2831853);
  float twinkle = mix(1.0, smoothstep(-0.9, -0.6, blink), uTwinkle);
  float fade = smoothstep(0.04, 0.12, life);
  float order = (home.y + 1.0) * 0.5 * 0.55 + random(id * 7u + 8u) * 0.25;
  float reveal = smoothstep(order, order + 0.2, uReveal * 1.0);
  float alpha = random(id * 7u + 9u) < 0.5 || home.w > 3.5 ? 1.0 : 0.6;

  float size = seed.x * uPointScale * (0.35 + 0.95 * life) * depthSize * mix(0.5, 1.0, reveal);
  vec2 screen = uCenter + p.xy * uRadius;
  gl_Position = vec4(screen / uViewport * 2.0 - 1.0, 0.0, 1.0);
  float px = size * uDpr;
  gl_PointSize = px + 2.0;
  vSize = px;

  int tone = int(home.w + 0.5);
  float rimLit = smoothstep(0.8, 0.97, length(p.xy));
  vec3 color = uTones[tone] + uRimTone * rimLit * rimLit * 0.12;
  vColor = color * alpha * fade * twinkle * depthLight * reveal * inside * sqrt(spread) * uEncode;
}
`;

const dustFragment = `#version 300 es
precision highp float;

uniform float uShape;

in vec3 vColor;
in float vSize;

out vec4 fragColor;

void main() {
  vec2 q = (gl_PointCoord - 0.5) * (vSize + 2.0);
  float half_ = max(vSize * 0.5, 0.5);
  float cover;
  if (uShape < 0.5) {
    vec2 c = clamp(half_ - abs(q) + 0.5, 0.0, 1.0);
    cover = c.x * c.y;
  } else {
    cover = clamp(half_ - length(q) + 0.5, 0.0, 1.0);
  }
  if (cover <= 0.0) discard;
  fragColor = vec4(vColor * cover, 0.0);
}
`;

const stirFragment = `#version 300 es
precision highp float;

uniform sampler2D tHome;
uniform sampler2D tSeed;
uniform sampler2D tOffset;
uniform sampler2D tVelocity;
uniform float uDt;
uniform float uReset;
uniform vec4 uBrush;
uniform float uBrushPower;
uniform vec4 uKick;

layout(location = 0) out vec4 outOffset;
layout(location = 1) out vec4 outVelocity;
${hashChunk}
${dustChunk}
vec3 swirl(vec3 p) {
  float t = uDustTime * 0.15;
  vec3 a = vec3(1.7, 1.9, 1.5) * p.yzx + vec3(t, 1.2, 2.1);
  vec3 b = vec3(2.3, 2.1, 2.7) * p.zxy + vec3(0.4, t * 1.3, 0.9);
  vec3 ca = cos(a) * vec3(1.7, 1.9, 1.5);
  vec3 cb = cos(b) * vec3(2.3, 2.1, 2.7);
  return vec3(ca.z - cb.x, cb.y - ca.x, ca.y - cb.z);
}

void main() {
  ivec2 cell = ivec2(gl_FragCoord.xy);
  if (uReset > 0.5) {
    outOffset = vec4(0.0);
    outVelocity = vec4(0.0);
    return;
  }
  uint id = uint(cell.y * ${STATE_WIDTH} + cell.x);
  vec4 home = texelFetch(tHome, cell, 0);
  vec4 seed = texelFetch(tSeed, cell, 0);
  vec3 o = texelFetch(tOffset, cell, 0).xyz;
  vec3 v = texelFetch(tVelocity, cell, 0).xyz;
  float life;
  float spread;
  vec3 base = drift(home, seed, id, life, spread);
  vec3 p = base + o;

  float k = mix(0.8, 2.2, random(id * 7u + 11u));
  vec3 acc = -k * o - 1.5 * sqrt(k) * v;

  vec2 gap = p.xy - uBrush.xy;
  float touch = exp(-dot(gap, gap) / 0.07) * uBrushPower;
  acc += (vec3(uBrush.zw, 0.0) - v) * touch * 14.0;
  float pace = length(v);
  if (pace > 1e-4) {
    vec3 heading = v / pace;
    vec3 curl = swirl(p * 1.6);
    acc += (curl - heading * dot(curl, heading)) * min(pace, 2.0) * 1.8;
  }

  if (uKick.z > 0.0) {
    vec3 jolt = vec3(random(id * 7u + 12u), random(id * 7u + 13u), random(id * 7u + 14u)) - 0.5;
    float near = exp(-dot(p.xy - uKick.xy, p.xy - uKick.xy) / 0.4);
    vec3 spinKick = vec3(-p.z, 0.0, p.x) * 0.9;
    vec3 lift = vec3(0.0, 0.5 + 0.8 * random(id * 7u + 15u), 0.0) * (0.3 + 0.7 * smoothstep(0.2, -0.8, p.y));
    v += (jolt * 0.8 + spinKick + lift) * uKick.z * (0.4 + 0.45 * near);
  }

  v += acc * uDt;
  o += v * uDt;
  vec3 q = base + o;
  float len = length(q);
  if (len > 0.97) {
    vec3 n = q / len;
    o -= n * (len - 0.97);
    v -= n * max(dot(v, n), 0.0) * 1.5;
  }
  outOffset = vec4(o, 1.0);
  outVelocity = vec4(v, 1.0);
}
`;

const compositeFragment = `#version 300 es
precision highp float;

uniform sampler2D tScene;
uniform float uLight;
uniform float uDecode;

in vec2 vUv;
out vec4 fragColor;

vec3 soften(vec3 x) {
  vec3 over = max(x - 0.6, 0.0);
  return min(x, 0.6) + 0.4 * (1.0 - exp(-over / 0.4));
}

void main() {
  vec4 scene = texture(tScene, vUv) * uDecode;
  vec3 light = max(scene.rgb, 0.0);
  float peak = max(light.r, max(light.g, light.b));
  if (uLight > 0.5) {
    vec3 hue = light / max(peak, 1e-4);
    float cover = 1.0 - exp(-peak * 2.4);
    vec3 ink = hue * mix(0.92, 0.72, cover);
    float core = clamp(scene.a * 0.7, 0.0, 1.0) * cover;
    vec3 tint = mix(vec3(1.0), hue, 0.22);
    fragColor = vec4(tint * core + ink * cover * (1.0 - core), core + cover * (1.0 - core));
    return;
  }
  light += vec3(max(peak - 1.8, 0.0) * 0.25);
  vec3 shown = soften(light);
  fragColor = vec4(shown, max(shown.r, max(shown.g, shown.b)));
}
`;

function cbProgram(gl, vertex, fragment, values) {
  const compile = (type, source) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) console.warn("CrystalizedBall shader:", gl.getShaderInfoLog(sh));
    return sh;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, vertex));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fragment));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) console.warn("CrystalizedBall link:", gl.getProgramInfoLog(prog));
  const P = { prog, values, blend: null, meta: [], attrs: [] };
  const nu = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < nu; i++) {
    const info = gl.getActiveUniform(prog, i);
    if (!info) continue;
    P.meta.push({ name: info.name.replace(/\[0\]$/, ""), type: info.type, size: info.size, loc: gl.getUniformLocation(prog, info.name) });
  }
  const na = gl.getProgramParameter(prog, gl.ACTIVE_ATTRIBUTES);
  for (let i = 0; i < na; i++) {
    const info = gl.getActiveAttrib(prog, i);
    if (info) P.attrs.push({ name: info.name, loc: gl.getAttribLocation(prog, info.name) });
  }
  return P;
}

function cbTexture(gl, opts = {}) {
  const tex = gl.createTexture();
  const T = { glTex: tex, width: opts.width || 1, height: opts.height || 1 };
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, opts.minFilter || gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, opts.magFilter || gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (opts.image) gl.texImage2D(gl.TEXTURE_2D, 0, opts.internalFormat, opts.width, opts.height, 0, opts.format, opts.type, opts.image);
  else gl.texImage2D(gl.TEXTURE_2D, 0, opts.internalFormat || gl.RGBA, T.width, T.height, 0, opts.format || gl.RGBA, opts.type || gl.UNSIGNED_BYTE, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return T;
}

function cbTarget(gl, opts = {}) {
  const count = opts.color || 1;
  const T = { fbo: gl.createFramebuffer(), width: opts.width || 1, height: opts.height || 1, textures: [] };
  for (let i = 0; i < count; i++) T.textures.push(cbTexture(gl, { width: T.width, height: T.height, type: opts.type, format: opts.format, internalFormat: opts.internalFormat, minFilter: opts.minFilter, magFilter: opts.magFilter }));
  T.texture = T.textures[0];
  const attach = () => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, T.fbo);
    T.textures.forEach((t, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t.glTex, 0));
    if (count > 1) gl.drawBuffers(T.textures.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };
  attach();
  T.setSize = (w, h) => {
    T.width = w; T.height = h;
    T.textures.forEach((t) => {
      gl.bindTexture(gl.TEXTURE_2D, t.glTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, opts.internalFormat || gl.RGBA, w, h, 0, opts.format || gl.RGBA, opts.type || gl.UNSIGNED_BYTE, null);
      t.width = w; t.height = h;
    });
    gl.bindTexture(gl.TEXTURE_2D, null);
    attach();
  };
  return T;
}

function cbGeometry(gl, attrs) {
  const G = { attrs: {}, count: 0 };
  for (const name of Object.keys(attrs)) {
    const a = attrs[name];
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, a.data, gl.STATIC_DRAW);
    G.attrs[name] = { buffer, size: a.size };
    G.count = a.data.length / a.size;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  G.remove = () => { Object.values(G.attrs).forEach((a) => gl.deleteBuffer(a.buffer)); };
  return G;
}

function cbDraw(gl, mesh, target, clear, blank) {
  const P = mesh.program;
  gl.useProgram(P.prog);
  if (P.blend) { gl.enable(gl.BLEND); gl.blendFunc(P.blend[0], P.blend[1]); } else gl.disable(gl.BLEND);
  gl.disable(gl.DEPTH_TEST);
  gl.depthMask(false);
  gl.disable(gl.CULL_FACE);
  if (target) { gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo); gl.viewport(0, 0, target.width, target.height); }
  else { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, gl.canvas.width, gl.canvas.height); }
  if (clear) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
  let unit = 0;
  for (const m of P.meta) {
    const u = P.values[m.name];
    if (!u) continue;
    const v = u.value;
    switch (m.type) {
      case gl.FLOAT: if (m.size > 1) gl.uniform1fv(m.loc, v); else gl.uniform1f(m.loc, v); break;
      case gl.FLOAT_VEC2: gl.uniform2fv(m.loc, v); break;
      case gl.FLOAT_VEC3: gl.uniform3fv(m.loc, v); break;
      case gl.FLOAT_VEC4: gl.uniform4fv(m.loc, v); break;
      case gl.INT: if (m.size > 1) gl.uniform1iv(m.loc, v); else gl.uniform1i(m.loc, v); break;
      case gl.SAMPLER_2D: {
        const t = v && v.glTex ? v : blank;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, t.glTex);
        gl.uniform1i(m.loc, unit);
        unit++;
        break;
      }
    }
  }
  for (const a of P.attrs) {
    const g = mesh.geometry.attrs[a.name];
    if (!g) continue;
    gl.bindBuffer(gl.ARRAY_BUFFER, g.buffer);
    gl.enableVertexAttribArray(a.loc);
    gl.vertexAttribPointer(a.loc, g.size, gl.FLOAT, false, 0, 0);
  }
  gl.drawArrays(mesh.mode || gl.TRIANGLES, 0, mesh.geometry.count);
  for (const a of P.attrs) gl.disableVertexAttribArray(a.loc);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

return function initCrystalBall(container, wrapEl) {
  if (!container || container.dataset.live) return;
  container.dataset.live = "1";
  const base = BALL_PRESETS.plasma;
  const settings = {
    light: false,
    palette: buildPalette(parseColor(base.color, [0.95, 0.36, 0.82]), false),
    size: 0.7,
    strands: base.strands, crackle: 0.7, flares: 0.45, glow: 0.5,
    sparks: base.sparks, particleCount: base.particleCount, fill: base.fill,
    motion: base.motion, particleShape: base.particleShape, depth: base.depth,
    sway: base.sway, twinkle: base.twinkle, haze: 0.38, dustSpeed: base.dustSpeed,
    speed: 1, interactive: true, hoverStrength: 0.7, intro: true, paused: false
  };
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false });
  if (!gl) { delete container.dataset.live; return; }
  canvas.style.display = "block";
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.setAttribute("aria-hidden", "true");
  container.appendChild(canvas);

  const fullFloat = !!gl.getExtension("EXT_color_buffer_float");
  const halfFloat = fullFloat || !!gl.getExtension("EXT_color_buffer_half_float");
  const encode = halfFloat ? 1 : 0.25;
  const geometry = cbGeometry(gl, {
    position: { size: 2, data: new Float32Array([-1, -1, 3, -1, -1, 3]) },
    uv: { size: 2, data: new Float32Array([0, 0, 2, 0, 0, 2]) }
  });
  const blank = cbTexture(gl);
  const strandData = buildStrands();

  const sceneTarget = cbTarget(gl, {
    width: 1, height: 1,
    type: halfFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
    format: gl.RGBA,
    internalFormat: halfFloat ? gl.RGBA16F : gl.RGBA,
    minFilter: gl.NEAREST, magFilter: gl.NEAREST
  });

  const arcData = new Array(MAX_ARCS * 4).fill(0);
  const fieldUniforms = {
    uCenter: { value: [0, 0] },
    uRadius: { value: 1 },
    uDpr: { value: 1 },
    uLine: { value: 0.6 },
    uTime: { value: 0 },
    uFrame: { value: 0 },
    uBins: { value: 420 },
    uStrands: { value: 5 },
    uCrackle: { value: 0.6 },
    uFlares: { value: 0.5 },
    uGlow: { value: 0.8 },
    uHaze: { value: 0.7 },
    uFill: { value: 0.5 },
    uPresence: { value: 0 },
    uUnfold: { value: 0 },
    uBloom: { value: 0 },
    uInside: { value: 0 },
    uEncode: { value: encode },
    uRim: { value: [1, 1, 1] },
    uRimHot: { value: [1, 1, 1] },
    uRimMid: { value: [1, 1, 1] },
    uRimDeep: { value: [1, 1, 1] },
    uSpark: { value: [1, 1, 1] },
    uSparkGlow: { value: [1, 1, 1] },
    uHazeColor: { value: [0, 0, 0] },
    uEdgeColor: { value: [0, 0, 0] },
    uHeat: { value: [0, 0, 0, 0] },
    uHarmonics: { value: strandData.harmonics },
    uRates: { value: strandData.rates },
    uPhases: { value: strandData.phases },
    uFlareHarmonics: { value: strandData.flareHarmonics },
    uFlareRates: { value: strandData.flareRates },
    uFlarePhases: { value: strandData.flarePhases },
    uArcs: { value: arcData }
  };

  const dustShared = {
    uDustTime: { value: 0 },
    uTurn: { value: [0, 0] },
    uMotion: { value: 0 },
    uFill: fieldUniforms.uFill,
    tHome: { value: blank },
    tSeed: { value: blank }
  };

  const dustUniforms = {
    ...dustShared,
    tOffset: { value: blank },
    uStirred: { value: 0 },
    uCenter: fieldUniforms.uCenter,
    uViewport: { value: [1, 1] },
    uRadius: fieldUniforms.uRadius,
    uDpr: fieldUniforms.uDpr,
    uDepth: { value: 0.6 },
    uTwinkle: { value: 0.5 },
    uPointScale: { value: 1 },
    uReveal: { value: 0 },
    uEncode: { value: encode },
    uTones: { value: new Array(15).fill(1) },
    uRimTone: { value: [1, 1, 1] },
    uShape: { value: 0 }
  };

  const stirUniforms = {
    ...dustShared,
    tOffset: { value: blank },
    tVelocity: { value: blank },
    uDt: { value: 0.016 },
    uReset: { value: 1 },
    uBrush: { value: [0, 0, 0, 0] },
    uBrushPower: { value: 0 },
    uKick: { value: [0, 0, 0, 0] }
  };

  const compositeUniforms = {
    tScene: { value: sceneTarget.texture },
    uLight: { value: 0 },
    uDecode: { value: 1 / encode }
  };

  const additive = (program) => { program.blend = [gl.ONE, gl.ONE]; return program; };

  const fieldMesh = { geometry, program: additive(cbProgram(gl, passVertex, fieldFragment, fieldUniforms)) };
  const dustProgram = additive(cbProgram(gl, dustVertex, dustFragment, dustUniforms));
  const stirMesh = halfFloat ? { geometry, program: cbProgram(gl, passVertex, stirFragment, stirUniforms) } : null;
  const compositeMesh = { geometry, program: cbProgram(gl, passVertex, compositeFragment, compositeUniforms) };

  const disposeTarget = (target) => {
    if (!target) return;
    gl.deleteFramebuffer(target.fbo);
    target.textures.forEach((texture) => gl.deleteTexture(texture.glTex));
  };

  const stateTarget = (rows) => cbTarget(gl, {
    width: STATE_WIDTH, height: rows, color: 2,
    type: fullFloat ? gl.FLOAT : gl.HALF_FLOAT,
    format: gl.RGBA,
    internalFormat: fullFloat ? gl.RGBA32F : gl.RGBA16F,
    minFilter: gl.NEAREST, magFilter: gl.NEAREST
  });

  const dataTexture = (data, rows) => cbTexture(gl, {
    image: data, width: STATE_WIDTH, height: rows,
    type: gl.FLOAT, format: gl.RGBA, internalFormat: gl.RGBA32F,
    minFilter: gl.NEAREST, magFilter: gl.NEAREST
  });

  let dust = null;

  const disposeDust = () => {
    if (!dust) return;
    dust.mesh.geometry.remove();
    gl.deleteTexture(dust.home.glTex);
    gl.deleteTexture(dust.seed.glTex);
    disposeTarget(dust.read);
    disposeTarget(dust.write);
    dust = null;
  };

  const resetStir = () => {
    if (!stirMesh || !dust || !dust.read || !dust.write) return;
    stirUniforms.tOffset.value = blank;
    stirUniforms.tVelocity.value = blank;
    stirUniforms.uReset.value = 1;
    cbDraw(gl, stirMesh, dust.read, false, blank);
    cbDraw(gl, stirMesh, dust.write, false, blank);
    stirUniforms.uReset.value = 0;
  };

  const rebuildDust = (requested) => {
    const total = clamp(Math.round(requested / 100) * 100, 0, MAX_PARTICLES);
    if (dust && dust.requested === total) return;
    disposeDust();
    if (!total) { dust = null; return; }
    const data = buildDust(total);
    const indices = new Float32Array(data.count);
    for (let i = 0; i < data.count; i++) indices[i] = i;
    const points = cbGeometry(gl, { aIndex: { size: 1, data: indices } });
    dust = {
      requested: total,
      rows: data.rows,
      home: dataTexture(data.home, data.rows),
      seed: dataTexture(data.seed, data.rows),
      mesh: { mode: gl.POINTS, geometry: points, program: dustProgram },
      read: stirMesh ? stateTarget(data.rows) : null,
      write: stirMesh ? stateTarget(data.rows) : null
    };
    dustShared.tHome.value = dust.home;
    dustShared.tSeed.value = dust.seed;
    resetStir();
    stirring = 0;
  };

  const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const random = seeded(913);

  let width = 1;
  let height = 1;
  let dpr = 1;
  let raf = 0;
  let last = performance.now();
  let rimTime = 0;
  let dustTime = 0;
  let swayClock = 0;
  let introClock = 0;
  let visible = true;
  let alive = true;
  let surge = 0;
  let stirring = 0;
  let stirEnergy = 0;
  let kick = null;
  let nextArc = 0.3;
  const arcs = [];
  const pointer = { x: 0, y: 0, inside: false, fresh: true };
  const heat = { angle: 0, velocity: 0, power: 0, near: 0 };
  const brush = { x: 0, y: 0, vx: 0, vy: 0 };
  const look = { x: 0, y: 0, vx: 0, vy: 0 };
  let resizePending = false;

  const applyResize = () => {
    width = Math.max(1, container.clientWidth);
    height = Math.max(1, container.clientHeight);
    dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(PIXEL_BUDGET / (width * height)));
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    sceneTarget.setSize(canvas.width, canvas.height);
  };

  const resize = () => { resizePending = true; start(); };

  const spawnArc = (angle, strength) => {
    if (arcs.length >= MAX_ARCS) return;
    arcs.push({
      start: angle,
      span: (0.05 + random() * 0.07) * (random() < 0.5 ? -1 : 1),
      curl: 0.02 + random() * 0.04,
      life: 0,
      duration: 0.2 + random() * 0.2,
      drift: (random() - 0.5) * 0.3,
      strength
    });
  };

  const frame = (now) => {
    raf = 0;
    if (!container.isConnected) { cleanup(); return; }
    if (resizePending) { resizePending = false; applyResize(); }
    if (!alive) return;
    const s = settings;
    s.paused = !!(wrapEl && wrapEl.classList && wrapEl.classList.contains("paused"));
    const dt = Math.min(0.05, Math.max(1 / 240, (now - last) / 1000));
    last = now;
    if (!s) return;

    const moving = !s.paused && !reducedMotion;
    introClock = s.intro && !reducedMotion ? Math.min(1, introClock + dt / INTRO_SECONDS) : 1;
    const presence = easeOut(smooth(0, 0.42, introClock));
    const unfold = easeOut(smooth(0, 0.32, introClock));
    const charge = Math.sin(Math.PI * smooth(0.22, 0.78, introClock)) * 0.35;
    const radius = Math.max(8, (clamp(s.size, 0.1, 1.5) * Math.min(width, height)) / 2);

    const strength = s.interactive && !reducedMotion ? clamp(s.hoverStrength, 0, 1) : 0;
    const px = pointer.x - width / 2;
    const py = height / 2 - pointer.y;
    const reach = Math.hypot(px, py);
    const target = pointer.inside ? strength : 0;
    if (heat.power < 0.02) { heat.angle = Math.atan2(py, px); heat.velocity = 0; }
    const turn = wrapAngle(Math.atan2(py, px) - heat.angle);
    heat.velocity += (120 * turn - 19 * heat.velocity) * dt;
    heat.angle = wrapAngle(heat.angle + heat.velocity * dt);
    heat.power += (target - heat.power) * (1 - Math.exp(-dt / (target > heat.power ? 0.3 : 0.55)));
    const nearTarget = Math.exp(-Math.pow((reach - radius) / (radius * 0.45), 2));
    heat.near += (nearTarget - heat.near) * (1 - Math.exp(-dt / 0.15));
    surge *= Math.exp(-dt / 0.7);

    const bx = px / radius;
    const by = py / radius;
    if (Math.hypot(bx - brush.x, by - brush.y) > 0.6) pointer.fresh = true;
    if (pointer.fresh) { brush.x = bx; brush.y = by; brush.vx = 0; brush.vy = 0; pointer.fresh = false; }
    const follow = 1 - Math.exp(-dt / 0.05);
    brush.vx += ((bx - brush.x) / dt - brush.vx) * follow;
    brush.vy += ((by - brush.y) / dt - brush.vy) * follow;
    brush.x = bx;
    brush.y = by;
    const brushSpeed = Math.hypot(brush.vx, brush.vy);
    const cap = brushSpeed > 4 ? 4 / brushSpeed : 1;
    const inBall = Math.exp(-Math.max(0, Math.hypot(bx, by) - 1) * 6);
    const brushPower = pointer.inside ? strength * inBall * presence : 0;
    stirEnergy = stirEnergy * Math.exp(-dt / 1.2) + brushPower * Math.min(brushSpeed, 4) * dt;

    if (moving) {
      const pace = 1 + surge * 0.6 + heat.power * heat.near * 0.3;
      const step = dt * Math.max(0, s.speed) * 2 * pace;
      rimTime += step;
      dustTime += dt * Math.max(0, s.dustSpeed) * (1 + surge * 0.4);
      swayClock += dt * Math.max(0, s.dustSpeed);
      const crackleNow = clamp(s.crackle + surge * 0.5, 0, 1.5);
      if (s.sparks > 0.01 && introClock > 0.55) {
        nextArc -= step * s.sparks * 2 * (0.6 + crackleNow * 0.6);
        if (nextArc <= 0) {
          const local = heat.power * heat.near;
          const angle =
            random() < local * 0.7
              ? heat.angle + (random() - 0.5) * 0.8
              : random() < 0.7
                ? Math.PI / 2 + (random() - 0.5) * 1.5
                : random() * Math.PI * 2;
          spawnArc(angle, 0.8 + local * 0.6 + surge * 0.4);
          nextArc = 0.15 + random() * 0.6;
        }
      }
      for (let i = arcs.length - 1; i >= 0; i--) {
        const arc = arcs[i];
        arc.life += step;
        arc.start += arc.drift * step;
        if (arc.life >= arc.duration) arcs.splice(i, 1);
      }
    } else {
      arcs.length = 0;
    }
    for (let i = 0; i < MAX_ARCS; i++) {
      const arc = arcs[i];
      arcData[i * 4] = arc ? arc.start : 0;
      arcData[i * 4 + 1] = arc ? arc.span : 0;
      arcData[i * 4 + 2] = arc ? arc.curl : 0;
      arcData[i * 4 + 3] = arc ? Math.sin((Math.PI * arc.life) / arc.duration) * arc.strength : 0;
    }

    rebuildDust(s.particleCount);
    const palette = s.palette;

    fieldUniforms.uCenter.value = [width / 2, height / 2];
    fieldUniforms.uRadius.value = radius;
    fieldUniforms.uDpr.value = dpr;
    fieldUniforms.uLine.value = Math.max(0.6, radius * 0.0035);
    fieldUniforms.uTime.value = rimTime;
    fieldUniforms.uFrame.value = Math.floor(rimTime * 24) % 100000;
    fieldUniforms.uBins.value = clamp(Math.round((Math.PI * 2 * radius) / 2.6), 240, 900);
    fieldUniforms.uStrands.value = Math.round(clamp(s.strands, 1, MAX_STRANDS));
    fieldUniforms.uCrackle.value = clamp(s.crackle, 0, 1) + surge * 0.5 + charge;
    fieldUniforms.uFlares.value = clamp(s.flares, 0, 1);
    fieldUniforms.uGlow.value = clamp(s.glow, 0, 2) * (1 + surge * 0.5 + charge) * (s.light ? 0.35 : 1);
    fieldUniforms.uHaze.value = clamp(s.haze, 0, 2) * (s.light ? 0.6 : 1);
    fieldUniforms.uFill.value = clamp(s.fill, 0, 1);
    fieldUniforms.uPresence.value = presence;
    fieldUniforms.uUnfold.value = unfold;
    fieldUniforms.uBloom.value = presence * presence;
    fieldUniforms.uInside.value = smooth(0.2, 0.95, introClock);
    fieldUniforms.uRim.value = palette.rim;
    fieldUniforms.uRimHot.value = palette.rimHot;
    fieldUniforms.uRimMid.value = palette.rimMid;
    fieldUniforms.uRimDeep.value = palette.rimDeep;
    fieldUniforms.uSpark.value = palette.spark;
    fieldUniforms.uSparkGlow.value = palette.sparkGlow;
    fieldUniforms.uHazeColor.value = palette.haze;
    fieldUniforms.uEdgeColor.value = palette.edge;
    fieldUniforms.uHeat.value = [heat.angle, heat.near, heat.power * presence, 0];

    dustShared.uDustTime.value = dustTime;
    const gaze = pointer.inside ? strength * presence : 0;
    const lookX = clamp(bx, -1.6, 1.6) * gaze;
    const lookY = clamp(by, -1.6, 1.6) * gaze;
    look.vx += (40 * (lookX - look.x) - 11 * look.vx) * dt;
    look.vy += (40 * (lookY - look.y) - 11 * look.vy) * dt;
    look.x += look.vx * dt;
    look.y += look.vy * dt;
    const swing = clamp(s.sway, 0, 1);
    dustShared.uTurn.value = [
      swing * 0.42 * Math.sin(swayClock * 0.23) + look.x * 0.3,
      swing * 0.12 * Math.sin(swayClock * 0.17 + 1.3) - look.y * 0.16
    ];
    dustShared.uMotion.value = MOTIONS[s.motion] ?? 0;
    dustUniforms.uViewport.value = [width, height];
    dustUniforms.uDepth.value = clamp(s.depth, 0, 1);
    dustUniforms.uTwinkle.value = clamp(s.twinkle, 0, 1);
    dustUniforms.uPointScale.value = Math.max(1, radius / 491);
    dustUniforms.uReveal.value = smooth(0.18, 1, introClock);
    dustUniforms.uTones.value = palette.tones.flat();
    dustUniforms.uRimTone.value = palette.rim;
    dustUniforms.uShape.value = SHAPES[s.particleShape] ?? 0;

    const layer = dust;
    if (layer && stirMesh && (stirEnergy > 0.002 || kick)) stirring = SETTLE_SECONDS;
    let stirred = false;
    if (layer && layer.read && layer.write && stirMesh && stirring > 0) {
      stirUniforms.uDt.value = Math.min(dt, 1 / 30);
      stirUniforms.uBrush.value = [brush.x, brush.y, brush.vx * cap, brush.vy * cap];
      stirUniforms.uBrushPower.value = brushPower;
      stirUniforms.uKick.value = kick ? [kick.x, kick.y, kick.strength, 0] : [0, 0, 0, 0];
      stirUniforms.tOffset.value = layer.read.textures[0];
      stirUniforms.tVelocity.value = layer.read.textures[1];
      cbDraw(gl, stirMesh, layer.write, false, blank);
      const swap = layer.read;
      layer.read = layer.write;
      layer.write = swap;
      stirring -= dt;
      stirred = stirring > 0;
      if (!stirred) { stirring = 0; resetStir(); }
    }
    kick = null;
    dustUniforms.uStirred.value = stirred ? 1 : 0;
    dustUniforms.tOffset.value = layer && layer.read ? layer.read.textures[0] : blank;

    gl.clearColor(0, 0, 0, 0);
    cbDraw(gl, fieldMesh, sceneTarget, true, blank);
    if (dust) cbDraw(gl, dust.mesh, sceneTarget, false, blank);

    compositeUniforms.uLight.value = s.light ? 1 : 0;
    cbDraw(gl, compositeMesh, null, false, blank);

    const settling =
      Math.abs(target - heat.power) > 0.002 ||
      surge > 0.002 ||
      stirring > 0 ||
      Math.abs(heat.velocity) > 0.01 ||
      Math.hypot(look.vx, look.vy, look.x - lookX, look.y - lookY) > 0.001;
    if (visible && (moving || introClock < 1 || settling)) raf = requestAnimationFrame(frame);
  };

  const start = () => {
    if (!container.isConnected) { cleanup(); return; }
    if (raf || !visible || !alive) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  };

  const locate = (e) => {
    const rect = container.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    return { x, y, inside: x >= 0 && y >= 0 && x <= rect.width && y <= rect.height };
  };

  const onPointerMove = (e) => {
    const spot = locate(e);
    if (spot.inside && !pointer.inside) pointer.fresh = true;
    pointer.x = spot.x;
    pointer.y = spot.y;
    pointer.inside = spot.inside;
    if (spot.inside) start();
  };

  const onPointerDown = (e) => {
    const s = settings;
    const spot = locate(e);
    if (!s || !s.interactive || reducedMotion || !spot.inside) return;
    if (!pointer.inside) pointer.fresh = true;
    pointer.x = spot.x;
    pointer.y = spot.y;
    pointer.inside = true;
    const radius = Math.max(8, (clamp(s.size, 0.1, 1.5) * Math.min(width, height)) / 2);
    const kx = (spot.x - width / 2) / radius;
    const ky = (height / 2 - spot.y) / radius;
    const distance = Math.hypot(kx, ky);
    if (distance > 1.3) return;
    const strength = clamp(s.hoverStrength, 0, 1);
    kick = { x: kx, y: ky, strength: strength * 1.2 };
    surge = Math.max(surge, strength);
    const angle = Math.atan2(ky, kx);
    spawnArc(angle + (random() - 0.5) * 0.5, 1.3);
    spawnArc(angle + Math.PI + (random() - 0.5) * 1.2, 1.1);
    start();
  };

  const onPointerLeave = () => { pointer.inside = false; start(); };
  const onPointerOut = (e) => { if (!e.relatedTarget) onPointerLeave(); };
  const onPointerUp = (e) => { if (e.pointerType === "touch") onPointerLeave(); };
  const onVisibility = () => { if (!document.hidden) start(); };

  window.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("pointerdown", onPointerDown, { passive: true });
  window.addEventListener("pointerout", onPointerOut, { passive: true });
  window.addEventListener("pointerup", onPointerUp, { passive: true });
  window.addEventListener("blur", onPointerLeave);
  document.addEventListener("visibilitychange", onVisibility);

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);
  const intersectionObserver = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; start(); });
  intersectionObserver.observe(container);

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    alive = false;
    visible = false;
    cancelAnimationFrame(raf);
    try { resizeObserver.disconnect(); } catch (_) {}
    try { intersectionObserver.disconnect(); } catch (_) {}
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerdown", onPointerDown);
    window.removeEventListener("pointerout", onPointerOut);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("blur", onPointerLeave);
    document.removeEventListener("visibilitychange", onVisibility);
    disposeDust();
    disposeTarget(sceneTarget);
    const lose = gl.getExtension("WEBGL_lose_context");
    if (lose) lose.loseContext();
    if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
    delete container.dataset.live;
  }

  resize();
};
})();


function openTimeDial(initialMins, onSave) {
  const MIN = 5, MAX = 180, STEP = 5;
  let val = Math.min(MAX, Math.max(MIN, Math.round((initialMins || 25) / STEP) * STEP));
  const div = document.createElement("div");
  div.className = "dial-overlay";
  let dotsHtml = "";
  for (let v = MAX; v >= MIN; v -= STEP) dotsHtml += `<span class="dial-dot" data-v="${v}"></span>`;
  div.innerHTML = `
  <div class="dial-panel">
    <div class="dial-flame">${icon("flame", 22)}</div>
    <div class="dial-head">FOCUS LENGTH</div>
    <div class="dial-mid">
      <div class="dial-left">
        <div class="dial-big" id="dial-big">${val}</div>
        <div class="dial-unit">minutes of focus</div>
        <div class="dial-break" id="dial-break"></div>
      </div>
      <div class="dial-rail" id="dial-rail">
        ${dotsHtml}
        <div class="dial-bubble" id="dial-bubble">${val}</div>
      </div>
    </div>
    <div class="dial-chips">
      ${[15, 25, 50, 90, 120].map(m => `<button type="button" class="dial-chip" data-m="${m}">${m} min</button>`).join("")}
    </div>
    <button class="cta-big" id="dial-set" style="margin-top:14px">Set focus time</button>
    <button class="secondary dial-cancel" id="dial-cancel">Cancel</button>
    <p class="small muted" style="text-align:center;margin:10px 0 0">Drag the dial up or down · scroll works too</p>
  </div>`;
  document.body.appendChild(div);
  const rail = div.querySelector("#dial-rail"), big = div.querySelector("#dial-big"),
        bubble = div.querySelector("#dial-bubble"), breakEl = div.querySelector("#dial-break");
  const paint = () => {
    big.textContent = val; bubble.textContent = val;
    breakEl.textContent = `☕ ${Math.max(5, Math.round(val / 5))} min break after`;
    rail.querySelectorAll(".dial-dot").forEach((d) => {
      const v = Number(d.dataset.v);
      d.className = "dial-dot" + (v < val ? " below" : v > val ? " above" : " at");
    });
    const frac = (MAX - val) / (MAX - MIN);
    const railH = rail.clientHeight || 322;
    bubble.style.transform = `translate(-50%, -50%) translateY(${((frac - 0.5) * railH).toFixed(1)}px)`;
    div.querySelectorAll(".dial-chip").forEach((c) => c.classList.toggle("on", Number(c.dataset.m) === val));
  };
  let dragging = false;
  const setVal = (v) => {
    const nv = Math.min(MAX, Math.max(MIN, Math.round(v / STEP) * STEP));
    if (nv === val) return;
    val = nv; paint();
    if (!dragging) { big.classList.remove("pop"); void big.offsetWidth; big.classList.add("pop"); }
    if (navigator.vibrate) { try { navigator.vibrate(4); } catch (_) {} }
  };
  paint();
  let rafId = 0, pendingY = null;
  const applyY = () => {
    rafId = 0;
    if (pendingY === null) return;
    const r = rail.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (pendingY - r.top) / r.height));
    pendingY = null;
    setVal(MAX - frac * (MAX - MIN));
  };
  const queueY = (y) => { pendingY = y; if (!rafId) rafId = requestAnimationFrame(applyY); };
  rail.addEventListener("pointerdown", (e) => { dragging = true; rail.classList.add("dragging"); try { rail.setPointerCapture(e.pointerId); } catch (_) {} queueY(e.clientY); e.preventDefault(); });
  rail.addEventListener("pointermove", (e) => { if (dragging) queueY(e.clientY); });
  const endDrag = () => { dragging = false; rail.classList.remove("dragging"); };
  rail.addEventListener("pointerup", endDrag);
  rail.addEventListener("pointercancel", endDrag);
  div.addEventListener("wheel", (e) => { e.preventDefault(); setVal(val + (e.deltaY < 0 ? STEP : -STEP)); }, { passive: false });
  div.querySelectorAll(".dial-chip").forEach((c) => { c.onclick = () => setVal(Number(c.dataset.m)); });
  const close = () => div.remove();
  div.querySelector("#dial-cancel").onclick = close;
  div.addEventListener("click", (e) => { if (e.target === div) close(); });
  div.querySelector("#dial-set").onclick = () => { onSave(val); close(); };
}

function openDeepWork(active) {
  const div = document.createElement("div");
  div.className = "deepwork";
  div.innerHTML = `
    <div class="stat-label">${esc(active.session_type)} · ${esc(active.subject_name || "")}</div>
    <div class="timer-big" id="dw-timer">${fmtHMS(sessionElapsed(active))}</div>
    <div class="small muted">${esc(active.goal || "Stay with it. One thing at a time.")}</div>
    <div class="row">
      <button id="dw-end">✔ End session</button>
      <button class="secondary" id="dw-exit">Exit Deep Work</button>
    </div>`;
  document.body.appendChild(div);
  const iv = setInterval(() => { const el = $("#dw-timer"); if (el) el.textContent = fmtHMS(sessionElapsed(active)); }, 1000);
  $("#dw-exit").onclick = () => { clearInterval(iv); div.remove(); };
  $("#dw-end").onclick = async () => {
    const dur = fmtHMS(sessionElapsed(active));
    clearInterval(iv); div.remove();
    toast(`Session saved: ${dur} ✔`);
    try { await api(`/api/sessions/${active.id}/end`, { method: "POST" }); } catch (e) { toast(e.message); }
    if (view === "tracker") render();
  };
}


let vaultScope = "private";
async function vVault(scope) {
  vaultScope = scope;
  const isShared = scope === "shared";
  shell(`<h1>${isShared ? "Shared Vault" : "My Vault"}</h1><div class="card">Loading…</div>`);
  const [files, folders, sharedWithMe] = await Promise.all([
    api(`/api/vault/files?scope=${scope}`),
    api(`/api/vault/folders?scope=${scope}`),
    isShared ? Promise.resolve([]) : api("/api/vault/files?scope=shared_with_me"),
  ]);
  shell(`
  <h1>${isShared ? "Shared Vault" : "My Vault"}</h1>
  ${!isShared && !me.partner ? `<div class="card"><p class="small muted">Your private vault is yours alone — even your partner cannot see these files unless you explicitly share one.</p></div>` : ""}
  <div class="card">
    <h3 style="margin-top:0">Upload ${isShared ? "to the shared vault" : "a file"}</h3>
    <div class="row">
      <input type="file" id="v-file" class="grow">
      <input id="v-tags" placeholder="Tags (comma separated)" style="width:200px">
      <button id="v-upload">Upload</button>
    </div>
    <p class="small muted">PDF, DOC/DOCX, PPT/PPTX, TXT, CSV, XLS/XLSX, JPG/PNG/WebP · 15 MB max. Text is extracted from documents for the AI assistant — only for you (and anyone you share with).</p>
    <div class="row">
      <input id="v-folder-name" placeholder="New folder name" class="grow">
      <button class="secondary" id="v-folder-add">Create folder</button>
      <input id="v-search" placeholder="Search files…" class="grow">
    </div>
    ${folders.map(f => `<span class="badge">📁 ${esc(f.name)} <a href="#" data-delfolder="${f.id}" style="color:var(--danger)">✕</a></span>`).join(" ")}
  </div>
  <div class="card"><h3 style="margin-top:0">${isShared ? "Shared files" : "Your files"}</h3><div id="v-list">
    ${files.map(f => fileRow(f, isShared)).join("") || `<p class="muted small">No files yet.</p>`}
  </div></div>
  ${!isShared ? `<div class="card"><h3 style="margin-top:0">Shared with me</h3>
    ${sharedWithMe.map(f => fileRow(f, false, true)).join("") || `<p class="muted small">Nothing shared with you yet.</p>`}</div>` : ""}`);
  $("#v-upload").onclick = async () => {
    const input = $("#v-file");
    if (!input.files.length) return toast("Choose a file first");
    const fd = new FormData();
    fd.append("file", input.files[0]);
    fd.append("scope", scope);
    fd.append("tags", $("#v-tags").value);
    try {
      const res = await apiRaw("/api/vault/upload", { method: "POST", body: fd });
      const data = await res.json();
      toast(data.text_extracted ? `Uploaded — ${data.chunks} text chunks indexed for AI` : "Uploaded (no extractable text found)");
      render();
    } catch (e) { toast(e.message); }
  };
  $("#v-folder-add").onclick = async () => {
    try {
      await api("/api/vault/folders", { method: "POST", body: JSON.stringify({ name: $("#v-folder-name").value, scope }) });
      render();
    } catch (e) { toast(e.message); }
  };
  $("#v-search").oninput = async (e) => {
    const rows = await api(`/api/vault/files?scope=${scope}&search=${encodeURIComponent(e.target.value)}`);
    $("#v-list").innerHTML = rows.map(f => fileRow(f, isShared)).join("") || `<p class="muted small">No matches.</p>`;
    wireFileRows();
  };
  document.querySelectorAll("[data-delfolder]").forEach(a => a.onclick = async (e) => {
    e.preventDefault();
    await api(`/api/vault/folders/${a.dataset.delfolder}`, { method: "DELETE" }); render();
  });
  wireFileRows();
}
function fileRow(f, isShared, sharedWithMe = false) {
  const mine = f.owner_id === me.user.id;
  return `<div class="file-row">
    <span>${f.favourite ? "⭐" : "📄"} <b>${esc(f.name)}</b><br>
      <span class="small muted">${(f.size / 1024).toFixed(1)} KB · ${new Date(f.created_at).toLocaleDateString()}${f.tags ? " · " + esc(f.tags) : ""}${f.shared_by ? " · shared by " + esc(f.shared_by) : ""}${f.has_text ? " · AI-indexed" : ""}</span></span>
    <span class="row">
      <button class="secondary" data-dl="${f.id}" data-name="${esc(f.name)}">Download</button>
      ${f.has_text ? `<button class="secondary" data-preview="${f.id}">Preview text</button>` : ""}
      ${mine && !isShared && !sharedWithMe ? `<button class="secondary" data-fav="${f.id}">${f.favourite ? "Unstar" : "Star"}</button>
      <button class="pink" data-share="${f.id}">Share with partner</button>
      <button class="secondary" data-revoke="${f.id}">Revoke</button>
      <button class="danger" data-del="${f.id}">Delete</button>` : ""}
      ${isShared && mine ? `<button class="danger" data-del="${f.id}">Delete</button>` : ""}
    </span></div>`;
}
function wireFileRows() {
  document.querySelectorAll("[data-dl]").forEach(b => b.onclick = async () => {
    try {
      const res = await apiRaw(`/api/vault/files/${b.dataset.dl}/download`);
      downloadBlob(await res.blob(), b.dataset.name);
    } catch (e) { toast(e.message); }
  });
  document.querySelectorAll("[data-preview]").forEach(b => b.onclick = async () => {
    try {
      const data = await api(`/api/vault/files/${b.dataset.preview}/text`);
      alert(data.text.slice(0, 2000) || "No extractable text in this file.");
    } catch (e) { toast(e.message); }
  });
  document.querySelectorAll("[data-fav]").forEach(b => b.onclick = async () => {
    const files = await api(`/api/vault/files?scope=${vaultScope}`);
    const f = files.find(x => x.id == b.dataset.fav);
    await api(`/api/vault/files/${b.dataset.fav}`, { method: "PATCH", body: JSON.stringify({ favourite: !(f && f.favourite) }) });
    render();
  });
  document.querySelectorAll("[data-share]").forEach(b => b.onclick = async () => {
    try { await api(`/api/vault/files/${b.dataset.share}/share`, { method: "POST" }); toast("Shared with your partner ✔"); }
    catch (e) { toast(e.message); }
  });
  document.querySelectorAll("[data-revoke]").forEach(b => b.onclick = async () => {
    await api(`/api/vault/files/${b.dataset.revoke}/share`, { method: "DELETE" }); toast("Sharing revoked");
  });
  document.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
    if (!confirm("Delete this file?")) return;
    await api(`/api/vault/files/${b.dataset.del}`, { method: "DELETE" }); render();
  });
}

/* ------------------------------------------------------- study date */

let currentRoom = null;
async function vStudyDate() {
  shell(`<h1>Study Date</h1><div class="card">Loading…</div>`);
  const rooms = await api("/api/rooms");
  if (currentRoom) {
    const room = rooms.find(r => r.id === currentRoom);
    if (room) return vRoom(room);
    currentRoom = null;
  }
  shell(`
  <h1>Study Date</h1>
  ${partnerBanner()}
  <div class="card">
    <h3 style="margin-top:0">Start or schedule a Study Date</h3>
    <div class="row">
      <input id="r-name" placeholder="Name, e.g. Evening DSA together" class="grow">
      <input id="r-subject" placeholder="Subject (optional)" style="width:180px">
    </div>
    <div class="row" style="margin-top:8px">
      <input id="r-when" type="datetime-local" style="width:230px">
      <input id="r-mins" type="number" value="50" style="width:110px" title="Expected minutes">
      <input id="r-msg" placeholder="Message for your partner (optional)" class="grow">
      <button id="r-create">Create room</button>
    </div>
    <p class="small muted">Leave the date empty for an instant Study Date. Rooms are private to your couple — tokens are minted on the server and scoped to the room.</p>
  </div>
  <div class="card"><h3 style="margin-top:0">Your rooms</h3>
    ${rooms.map(r => `<div class="list-row"><span><b>${esc(r.name)}</b> ${r.subject_name ? "· " + esc(r.subject_name) : ""}<br>
      <span class="small muted">${r.scheduled_at ? new Date(r.scheduled_at).toLocaleString() : "Instant"} · ${r.expected_minutes} min · ${r.status}</span></span>
      <button data-join="${r.id}">Open room</button></div>`).join("") || `<p class="muted small">No Study Dates yet.</p>`}
  </div>`);
  wirePartnerBanner();
  $("#r-create").onclick = async () => {
    try {
      const room = await api("/api/rooms", { method: "POST", body: JSON.stringify({
        name: $("#r-name").value || "Study Date", subject_name: $("#r-subject").value,
        scheduled_at: $("#r-when").value || null, expected_minutes: Number($("#r-mins").value) || 50,
        message: $("#r-msg").value,
      })});
      currentRoom = room.id;
      render();
    } catch (e) { toast(e.message); }
  };
  document.querySelectorAll("[data-join]").forEach(b => b.onclick = () => { currentRoom = Number(b.dataset.join); render(); });
}

async function vRoom(room) {
  shell(`<h1>${esc(room.name)}</h1><div class="card">Loading room…</div>`);
  const [tokenInfo, workspace] = await Promise.all([
    api(`/api/rooms/${room.id}/token`, { method: "POST" }),
    api(`/api/rooms/${room.id}/workspace`),
  ]);
  shell(`
  <div class="row"><button class="secondary" id="room-back">← All rooms</button>
  <h1 style="margin:0">${esc(room.name)}</h1>
  <span class="badge">${room.silent_mode ? "🤫 Silent Study Mode on" : "Silent mode off"}</span></div>
  <div style="height:12px"></div>
  <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(320px,1fr))">
    <div class="card">
      <h3 style="margin-top:0">Video</h3>
      <div id="lk-local"></div><div id="lk-remote"></div>
      ${tokenInfo.configured
        ? `<div class="row"><button id="lk-join">🎥 Join with camera & mic</button>
           <button class="secondary" id="lk-screen">🖥️ Share screen</button>
           <button class="danger" id="lk-leave">Leave video</button></div>
           <p class="small muted">Camera and mic stay off until you join. Sharing uses your browser's own permission prompt — nothing is ever captured silently.</p>`
        : `<p class="small" style="color:var(--warning)">${esc(tokenInfo.message || "Video pending — LiveKit is not configured on this server.")}</p>
           <p class="small muted">Everything else in this room works now: chat, shared Pomodoro, notes and whiteboard.</p>`}
      <div style="height:10px"></div>
      <h4>Shared Pomodoro</h4>
      <div class="row">
        <select id="room-pomo" style="width:130px"><option value="25/5">25 / 5</option><option value="50/10">50 / 10</option><option value="90/15">90 / 15</option></select>
        <button id="room-pomo-start">Start focus session together</button>
        <button class="secondary" id="room-silent">${room.silent_mode ? "Turn silent mode off" : "🤫 Silent Study Mode"}</button>
      </div>
      <div id="room-active" class="small" style="margin-top:8px"></div>
    </div>
    <div class="card">
      <h3 style="margin-top:0">Live chat</h3>
      <div class="chatbox" id="chat-box"></div>
      <div class="row" style="margin-top:8px">
        ${["❤️","👍","☕","🔥","📚","✨"].map(e => `<button class="secondary" data-react="${e}">${e}</button>`).join("")}
      </div>
      <div class="row" style="margin-top:8px">
        <input id="chat-input" placeholder="Message…" class="grow">
        <button id="chat-send">Send</button>
      </div>
    </div>
  </div>
  <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(320px,1fr))">
    <div class="card">
      <h3 style="margin-top:0">Shared notes</h3>
      <textarea id="room-notes" rows="8" placeholder="Notes you both can edit…">${esc(workspace.notes || "")}</textarea>
      <div style="height:8px"></div><button id="notes-save">Save notes</button>
    </div>
    <div class="card">
      <h3 style="margin-top:0">Whiteboard</h3>
      <canvas class="whiteboard" id="wb" width="640" height="360"></canvas>
      <div class="row" style="margin-top:8px">
        <button class="secondary" id="wb-save">Save board</button>
        <button class="danger" id="wb-clear">Clear board</button>
      </div>
    </div>
  </div>`);
  $("#room-back").onclick = () => { currentRoom = null; render(); };
  // chat
  const loadChat = async () => {
    const box = $("#chat-box");
    if (!box) return;
    const msgs = await api(`/api/rooms/${room.id}/chat`);
    box.innerHTML = msgs.map(m => m.kind === "reaction"
      ? `<div class="chatmsg ${m.user_id === me.user.id ? "mine" : ""}" style="font-size:20px">${esc(m.text)}</div>`
      : `<div class="chatmsg ${m.user_id === me.user.id ? "mine" : ""}"><b>${esc(m.author)}</b> · <span class="small">${new Date(m.created_at).toLocaleTimeString()}</span><br>${esc(m.text)}</div>`).join("");
    box.scrollTop = box.scrollHeight;
  };
  await loadChat();
  chatInterval = setInterval(loadChat, 3000);
  const sendChat = async (text, kind = "text") => {
    if (!text) return;
    await api(`/api/rooms/${room.id}/chat`, { method: "POST", body: JSON.stringify({ text, kind }) });
    $("#chat-input").value = "";
    loadChat();
  };
  $("#chat-send").onclick = () => sendChat($("#chat-input").value.trim());
  $("#chat-input").onkeydown = (e) => { if (e.key === "Enter") sendChat($("#chat-input").value.trim()); };
  document.querySelectorAll("[data-react]").forEach(b => b.onclick = () => sendChat(b.dataset.react, "reaction"));
  // notes + whiteboard
  $("#notes-save").onclick = async () => {
    await api(`/api/rooms/${room.id}`, { method: "PATCH", body: JSON.stringify({ notes: $("#room-notes").value }) });
    toast("Notes saved");
  };
  const canvas = $("#wb"), ctx = canvas.getContext("2d");
  ctx.lineWidth = 2; ctx.strokeStyle = "#242236"; ctx.lineCap = "round";
  let strokes = [];
  try { strokes = JSON.parse(workspace.whiteboard || "[]"); } catch {}
  const redraw = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const line of strokes) {
      ctx.beginPath();
      line.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
      ctx.stroke();
    }
  };
  redraw();
  let drawing = false, current = null;
  const pos = (e) => {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height];
  };
  canvas.onpointerdown = (e) => { drawing = true; current = [pos(e)]; strokes.push(current); };
  canvas.onpointermove = (e) => { if (drawing) { current.push(pos(e)); redraw(); } };
  canvas.onpointerup = () => { drawing = false; };
  $("#wb-save").onclick = async () => {
    await api(`/api/rooms/${room.id}`, { method: "PATCH", body: JSON.stringify({ whiteboard: JSON.stringify(strokes) }) });
    toast("Whiteboard saved");
  };
  $("#wb-clear").onclick = () => { strokes = []; redraw(); };
  // silent + pomodoro
  $("#room-silent").onclick = async () => {
    await api(`/api/rooms/${room.id}`, { method: "PATCH", body: JSON.stringify({ silent_mode: !room.silent_mode }) });
    render();
  };
  $("#room-pomo-start").onclick = async () => {
    try {
      const s = await api("/api/sessions/start", { method: "POST", body: JSON.stringify({
        session_type: "Study Date", pomodoro_preset: $("#room-pomo").value,
        subject_name: room.subject_name || "", room_id: room.id,
      })});
      $("#room-active").innerHTML = `Focus session running (started ${new Date(s.started_at).toLocaleTimeString()}). End it from the Study Tracker when you're done — it counts toward both your history and this room.`;
    } catch (e) { toast(e.message); }
  };
  // LiveKit
  if (tokenInfo.configured) {
    let lkRoom = null;
    $("#lk-join").onclick = async () => {
      try {
        if (!window.LivekitClient) throw new Error("LiveKit client failed to load");
        lkRoom = new LivekitClient.Room({ adaptiveStream: true });
        lkRoom.on(LivekitClient.RoomEvent.TrackSubscribed, (track) => {
          if (track.kind === "video" || track.kind === "audio") {
            const el = track.attach();
            $("#lk-remote").appendChild(el);
          }
        });
        await lkRoom.connect(tokenInfo.ws_url, tokenInfo.token);
        await lkRoom.localParticipant.enableCameraAndMicrophone();
        const camPub = lkRoom.localParticipant.getTrackPublication(LivekitClient.Track.Source.Camera);
        if (camPub && camPub.track) $("#lk-local").appendChild(camPub.track.attach());
        toast("Connected 🎥");
      } catch (e) { toast("Video: " + e.message); }
    };
    $("#lk-screen").onclick = async () => {
      try {
        if (!lkRoom) throw new Error("Join the video first");
        await lkRoom.localParticipant.setScreenShareEnabled(true);
      } catch (e) { toast("Screen share: " + e.message); }
    };
    $("#lk-leave").onclick = async () => { if (lkRoom) { await lkRoom.disconnect(); lkRoom = null; $("#lk-local").innerHTML = ""; $("#lk-remote").innerHTML = ""; } };
  }
}


async function vTasks() {
  shell(`<h1>Tasks & Planner</h1><div class="card">Loading…</div>`);
  const [tasks, exams] = await Promise.all([api("/api/tasks"), api("/api/exams")]);
  shell(`
  <h1>Tasks & Planner</h1>
  <div class="card">
    <h3 style="margin-top:0">Add a task</h3>
    <div class="row">
      <input id="t-title" placeholder="Task title" class="grow">
      <input id="t-subject" placeholder="Subject" style="width:150px">
      <select id="t-priority" style="width:110px"><option>low</option><option selected>medium</option><option>high</option></select>
      <input id="t-deadline" type="date" style="width:160px">
      <label style="margin:0"><input type="checkbox" id="t-shared" style="width:auto"> Shared</label>
      <button id="t-add">Add task</button>
    </div>
  </div>
  <div class="card"><h3 style="margin-top:0">Tasks</h3>
    ${tasks.map(t => `<div class="list-row">
      <span><input type="checkbox" data-task="${t.id}" ${t.done ? "checked" : ""} style="width:auto"> ${t.done ? "<s>" : ""}${esc(t.title)}${t.done ? "</s>" : ""}
      <span class="small muted">${t.shared ? "· shared" : ""} ${t.subject_name ? "· " + esc(t.subject_name) : ""} ${t.deadline ? "· due " + new Date(t.deadline).toLocaleDateString() : ""}</span></span>
      <span class="row"><span class="badge">${esc(t.priority)}</span>${t.user_id === me.user.id ? `<button class="secondary" data-deltask="${t.id}">Delete</button>` : ""}</span></div>`).join("") || `<p class="muted small">No tasks yet.</p>`}
  </div>
  <div class="card">
    <h3 style="margin-top:0">Exams</h3>
    <div class="row">
      <input id="e-name" placeholder="Exam name" class="grow">
      <input id="e-date" type="date" style="width:170px">
      <input id="e-syllabus" type="number" min="0" max="100" placeholder="% done" style="width:100px">
      <button id="e-add">Add exam</button>
    </div>
    ${exams.map(e => `<div class="list-row"><span>📝 <b>${esc(e.name)}</b></span>
      <span class="row"><span class="badge">${e.days_left} days left</span>
      <input type="number" min="0" max="100" value="${e.syllabus_percent}" data-syllabus="${e.id}" style="width:76px" title="Syllabus %">
      <button class="secondary" data-delexam="${e.id}">Delete</button></span></div>`).join("") || `<p class="muted small">No exams yet.</p>`}
  </div>
  <div class="card">
    <h3 style="margin-top:0">Weekly planner</h3>
    <p class="small muted">Your open tasks by due date this week. For a generated day-by-day plan to an exam, use the AI Study Planner in the AI Assistant.</p>
    ${tasks.filter(t => !t.done).map(t => `<div class="list-row"><span>${esc(t.title)}</span><span class="small muted">${t.deadline ? new Date(t.deadline).toLocaleDateString() : "No deadline"}</span></div>`).join("") || `<p class="muted small">Nothing scheduled.</p>`}
  </div>`);
  $("#t-add").onclick = async () => {
    try {
      await api("/api/tasks", { method: "POST", body: JSON.stringify({
        title: $("#t-title").value, subject_name: $("#t-subject").value,
        priority: $("#t-priority").value, deadline: $("#t-deadline").value || null,
        shared: $("#t-shared").checked,
      })});
      render();
    } catch (e) { toast(e.message); }
  };
  document.querySelectorAll("[data-task]").forEach(cb => cb.onchange = async () => {
    await api(`/api/tasks/${cb.dataset.task}`, { method: "PATCH", body: JSON.stringify({ done: cb.checked }) });
    render();
  });
  document.querySelectorAll("[data-deltask]").forEach(b => b.onclick = async () => {
    await api(`/api/tasks/${b.dataset.deltask}`, { method: "DELETE" }); render();
  });
  $("#e-add").onclick = async () => {
    try {
      await api("/api/exams", { method: "POST", body: JSON.stringify({
        name: $("#e-name").value, exam_date: $("#e-date").value,
        syllabus_percent: Number($("#e-syllabus").value) || 0,
      })});
      render();
    } catch (e) { toast(e.message); }
  };
  document.querySelectorAll("[data-syllabus]").forEach(inp => inp.onchange = async () => {
    await api(`/api/exams/${inp.dataset.syllabus}`, { method: "PATCH", body: JSON.stringify({ syllabus_percent: Number(inp.value) }) });
    toast("Syllabus progress saved");
  });
  document.querySelectorAll("[data-delexam]").forEach(b => b.onclick = async () => {
    await api(`/api/exams/${b.dataset.delexam}`, { method: "DELETE" }); render();
  });
}

async function vGoals() {
  shell(`<h1>Goals & Challenges</h1><div class="card">Loading…</div>`);
  const [goals, ach, plant, motivation, checkins, commitments, challenges, quizzes] = await Promise.all([
    api("/api/goals"), api("/api/achievements"), api("/api/plant"), api("/api/motivation"),
    api("/api/checkins"), api("/api/commitments"), api("/api/challenges"), api("/api/quizzes"),
  ]);
  const names = { [me.user.id]: me.user.name }; if (me.partner) names[me.partner.id] = me.partner.name;
  shell(`
  <h1>Goals & Challenges</h1>
  <div class="card">
    <h3 style="margin-top:0">New goal</h3>
    <div class="row">
      <input id="g-title" placeholder="e.g. 100 combined hours this week" class="grow">
      <input id="g-target" type="number" value="120" style="width:110px" title="Target minutes">
      <select id="g-period" style="width:110px"><option>daily</option><option selected>weekly</option><option>monthly</option></select>
      <select id="g-scope" style="width:130px"><option value="individual">Just me</option><option value="couple">Couple goal</option></select>
      <button id="g-add">Add goal</button>
    </div>
  </div>
  <div class="card"><h3 style="margin-top:0">Goals</h3>
    ${goals.map(g => `<div style="margin-bottom:14px">
      <div class="row"><b>${esc(g.title)}</b><span class="badge">${g.scope} · ${g.period}</span>
      <span class="grow"></span><span class="small muted">${g.minutes_done} / ${g.target_minutes} min</span>
      ${g.scope === "individual" || true ? `<button class="secondary" data-delgoal="${g.id}">Delete</button>` : ""}</div>
      <div class="progress"><div style="width:${g.percent}%"></div></div>
      <div class="small muted">${Object.entries(g.contributions || {}).map(([uid, mins]) => `${esc(names[uid] || "Partner")}: ${mins} min`).join(" · ")}</div>
    </div>`).join("") || `<p class="muted small">No goals yet.</p>`}
  </div>
  <div class="grid">
    <div class="card"><h3 style="margin-top:0">Achievements · ⭐ ${ach.points} points</h3>
      ${ach.catalogue.map(a => `<span class="badge ${a.unlocked ? "" : "locked"}" style="margin:3px">${a.unlocked ? "🏅" : "🔒"} ${esc(a.label)}</span>`).join("")}
      <p class="small muted" style="margin-top:10px">Points unlock themes and decorations — rewards are for consistency, never for overstudying. Take breaks.</p></div>
    <div class="card"><h3 style="margin-top:0">Your shared plant</h3>
      <div class="stat-num">${esc(plant.stage)}</div>
      <div class="stat-label">${plant.connected ? `${plant.energy} growth energy — every completed session from either of you adds energy.` : "Connect with a partner to grow a plant together."}</div></div>
  </div>
  <div class="card"><h3 style="margin-top:0">Challenges</h3>
    <div class="row"><input id="c-title" placeholder="e.g. Beat last week's total together" class="grow">
      <input id="c-target" type="number" value="300" style="width:110px" title="Combined minutes this week">
      <button id="c-add">Start challenge</button></div>
    ${challenges.map(c => `<div class="list-row"><span>${esc(c.title)}</span><span class="small muted">${c.minutes_this_week} / ${c.target_minutes} min this week ${c.done ? "· ✔ done" : ""}</span></div>`).join("")}
  </div>
  <div class="grid">
    <div class="card"><h3 style="margin-top:0">Motivation notes</h3>
      <div class="row"><input id="mo-text" placeholder="You've got this!" class="grow"><button id="mo-send">Send</button></div>
      <div class="row" style="margin-top:6px"><label style="margin:0"><input type="checkbox" id="mo-pin" style="width:auto"> Pin</label>
      <input id="mo-when" type="datetime-local" style="width:210px"></div>
      ${motivation.map(n => `<div class="list-row"><span>${n.pinned ? "📌 " : ""}${esc(n.text)}<br><span class="small muted">from ${esc(n.from_name)}${n.scheduled_at ? " · scheduled" : ""}</span></span>
        <button class="secondary" data-pin="${n.id}">${n.pinned ? "Unpin" : "Pin"}</button></div>`).join("") || `<p class="muted small">No notes yet.</p>`}</div>
    <div class="card"><h3 style="margin-top:0">Daily check-in</h3>
      <input id="ci-plan" placeholder="Today's study plan">
      <div class="row" style="margin-top:6px"><input id="ci-mood" placeholder="Mood / motivation" class="grow">
      <input id="ci-mins" type="number" placeholder="Expected minutes" style="width:150px"></div>
      <input id="ci-prio" placeholder="Top priorities" style="margin-top:6px">
      <div style="height:8px"></div><button id="ci-add">Check in</button>
      ${checkins.map(c => `<div class="list-row"><span><b>${esc(c.name)}</b> ${c.mood ? "· " + esc(c.mood) : ""}<br><span class="small muted">${esc(c.plan)} ${c.expected_minutes ? "· " + c.expected_minutes + " min planned" : ""}</span></span></div>`).join("")}
    </div>
  </div>
  <div class="card"><h3 style="margin-top:0">Accountability commitments</h3>
    <div class="row"><input id="cm-text" placeholder="I will complete three DSA problems today" class="grow">
      <input id="cm-deadline" type="date" style="width:160px"><button id="cm-add">Commit</button></div>
    ${commitments.map(c => `<div class="list-row"><span>${c.mine ? `<input type="checkbox" data-commit="${c.id}" ${c.done ? "checked" : ""} style="width:auto">` : ""} ${c.done ? "<s>" : ""}${esc(c.text)}${c.done ? "</s>" : ""}<br>
      <span class="small muted">by ${esc(c.name)}${c.deadline ? " · due " + new Date(c.deadline).toLocaleDateString() : ""}</span></span></div>`).join("") || `<p class="muted small">No commitments yet.</p>`}
  </div>
  <div class="card"><h3 style="margin-top:0">Partner quiz</h3>
    <p class="small muted">Create a quiz for your partner. Format per question below — one per line: <code>Question | answer</code> (add <code>| option1, option2, option3</code> before the answer for MCQs is not needed — keep it simple: question and correct answer).</p>
    <input id="q-title" placeholder="Quiz title">
    <textarea id="q-body" rows="4" placeholder="What is a binary search tree? | A tree where left &lt; node &lt; right&#10;2 + 2 = ? | 4" style="margin-top:6px"></textarea>
    <div style="height:8px"></div><button id="q-add">Send quiz to partner</button>
    ${quizzes.map(q => `<div class="list-row"><span><b>${esc(q.title)}</b> · ${q.total} questions ${q.taken ? `· scored ${q.score}/${q.total}` : ""}</span>
      ${q.mine_to_take && !q.taken ? `<button data-take="${q.id}">Take quiz</button>` : ""}</div>`).join("")}
    <div id="quiz-taker"></div>
  </div>`);
  $("#g-add").onclick = async () => {
    try {
      await api("/api/goals", { method: "POST", body: JSON.stringify({
        title: $("#g-title").value, target_minutes: Number($("#g-target").value),
        period: $("#g-period").value, scope: $("#g-scope").value,
      })});
      render();
    } catch (e) { toast(e.message); }
  };
  document.querySelectorAll("[data-delgoal]").forEach(b => b.onclick = async () => {
    await api(`/api/goals/${b.dataset.delgoal}`, { method: "DELETE" }); render();
  });
  $("#c-add").onclick = async () => {
    try {
      await api("/api/challenges", { method: "POST", body: JSON.stringify({ title: $("#c-title").value, target_minutes: Number($("#c-target").value) }) });
      render();
    } catch (e) { toast(e.message); }
  };
  $("#mo-send").onclick = async () => {
    try {
      await api("/api/motivation", { method: "POST", body: JSON.stringify({
        text: $("#mo-text").value, pinned: $("#mo-pin").checked,
        scheduled_at: $("#mo-when").value || null,
      })});
      render();
    } catch (e) { toast(e.message); }
  };
  document.querySelectorAll("[data-pin]").forEach(b => b.onclick = async () => {
    const notes = await api("/api/motivation");
    const n = notes.find(x => x.id == b.dataset.pin);
    await api(`/api/motivation/${b.dataset.pin}`, { method: "PATCH", body: JSON.stringify({ pinned: !(n && n.pinned) }) });
    render();
  });
  $("#ci-add").onclick = async () => {
    await api("/api/checkins", { method: "POST", body: JSON.stringify({
      plan: $("#ci-plan").value, mood: $("#ci-mood").value,
      priorities: $("#ci-prio").value, expected_minutes: Number($("#ci-mins").value) || 0,
    })});
    render();
  };
  $("#cm-add").onclick = async () => {
    await api("/api/commitments", { method: "POST", body: JSON.stringify({
      text: $("#cm-text").value, deadline: $("#cm-deadline").value || null,
    })});
    render();
  };
  document.querySelectorAll("[data-commit]").forEach(cb => cb.onchange = async () => {
    await api(`/api/commitments/${cb.dataset.commit}`, { method: "PATCH", body: JSON.stringify({ done: cb.checked }) });
    render();
  });
  $("#q-add").onclick = async () => {
    const questions = $("#q-body").value.split("\n").filter(l => l.includes("|")).map(l => {
      const [question, answer] = l.split("|").map(s => s.trim());
      return { question, type: "short", answer };
    });
    try {
      await api("/api/quizzes", { method: "POST", body: JSON.stringify({ title: $("#q-title").value || "Partner quiz", questions }) });
      toast("Quiz sent ✔"); render();
    } catch (e) { toast(e.message); }
  };
  document.querySelectorAll("[data-take]").forEach(b => b.onclick = async () => {
    const all = await api("/api/quizzes");
    const q = all.find(x => x.id == b.dataset.take);
    const box = $("#quiz-taker");
    box.innerHTML = `<h4>${esc(q.title)}</h4>` + q.questions.map((qq, i) =>
      `<label>${esc(qq.question)}</label><input data-ans="${i}">`).join("") +
      `<div style="height:8px"></div><button id="q-submit">Submit answers</button>`;
    $("#q-submit").onclick = async () => {
      const answers = q.questions.map((_, i) => $(`[data-ans="${i}"]`).value);
      try {
        const res = await api(`/api/quizzes/${q.id}/submit`, { method: "POST", body: JSON.stringify({ answers }) });
        toast(`You scored ${res.score}/${res.total}`);
        render();
      } catch (e) { toast(e.message); }
    };
  });
}


async function vAnalytics() {
  shell(`<h1>Analytics</h1><div class="card">Loading…</div>`);
  const [a, report] = await Promise.all([api("/api/analytics"), api("/api/reports/weekly")]);
  const maxDay = Math.max(60, ...a.mine.daily_last_28.map(d => d.seconds));
  const dayBars = a.mine.daily_last_28.slice(-14).map(d =>
    `<div class="bar-row"><span class="bar-label">${d.date.slice(5)}</span><span class="bar-track"><div class="bar-fill" style="width:${Math.round(100 * d.seconds / maxDay)}%"></div></span><span class="bar-val">${fmtHours(d.seconds)}</span></div>`).join("");
  const subjectBars = Object.entries(a.mine.by_subject).map(([k, v]) => {
    const max = Math.max(1, ...Object.values(a.mine.by_subject));
    return `<div class="bar-row"><span class="bar-label">${esc(k)}</span><span class="bar-track"><div class="bar-fill" style="width:${Math.round(100 * v / max)}%;background:var(--accent2)"></div></span><span class="bar-val">${fmtHours(v)}</span></div>`;
  }).join("") || `<p class="muted small">No data yet.</p>`;
  shell(`
  <h1>Analytics</h1>
  <div class="grid">
    <div class="card"><div class="stat-num">${fmtHours(a.mine.total_seconds)}</div><div class="stat-label">Your total study time</div>
      <div class="small muted">${a.mine.session_count} sessions · avg ${fmtHMS(a.mine.average_session_seconds)} per session · avg ${fmtHours(a.mine.average_daily_seconds)}/active day</div></div>
    ${a.partner ? `<div class="card"><div class="stat-num">${fmtHours(a.combined.total_seconds)}</div><div class="stat-label">Combined</div>
      <div class="small muted">You ${fmtHours(a.mine.total_seconds)} · ${esc(me.partner.name)} ${fmtHours(a.partner.total_seconds)} — a team total, not a contest.</div></div>` : ""}
    <div class="card"><div class="stat-num">${a.mine.most_productive_hour === null ? "—" : a.mine.most_productive_hour + ":00"}</div><div class="stat-label">Your most productive hour</div>
      <div class="small muted">${a.mine.pomodoro_count} Pomodoros completed · streak ${a.mine.streak_days} days</div></div>
    ${a.focus_compatibility ? `<div class="card"><div class="stat-num">🤝</div><div class="stat-label">Focus compatibility</div><div class="small muted">${esc(a.focus_compatibility.message)}</div></div>` : ""}
  </div>
  <div class="card"><h3 style="margin-top:0">Last 14 days</h3>${dayBars}</div>
  <div class="card"><h3 style="margin-top:0">Subject distribution</h3>${subjectBars}
    <p class="small muted">Session types: ${Object.entries(a.mine.by_type).map(([k, v]) => `${esc(k)} × ${v}`).join(" · ") || "none yet"}</p></div>
  <div class="card">
    <h3 style="margin-top:0">Weekly couple report — week of ${esc(report.week_start)}</h3>
    <div class="list-row"><span>Combined study</span><b>${fmtHours(report.combined_seconds)}</b></div>
    <div class="list-row"><span>You</span><span>${fmtHours(report.mine.seconds)} · ${report.mine.sessions} sessions · top subject: ${esc(report.mine.top_subject || "—")}</span></div>
    ${report.partner ? `<div class="list-row"><span>${esc(me.partner.name)}</span><span>${fmtHours(report.partner.seconds)} · ${report.partner.sessions} sessions · top subject: ${esc(report.partner.top_subject || "—")}</span></div>` : ""}
    <div class="list-row"><span>Shared (Study Date) sessions</span><span>${report.shared_sessions}</span></div>
    <div class="list-row"><span>New achievements this week</span><span>${report.new_achievements.length ? report.new_achievements.join(", ") : "none"}</span></div>
    <div class="row" style="margin-top:10px">
      <button id="exp-csv">⬇ Export sessions (CSV)</button>
      <button class="secondary" id="exp-json">⬇ Export all my data (JSON)</button>
      <button class="secondary" onclick="window.print()">🖨 Print / save report as PDF</button>
    </div>
    <p class="small muted">PDF export: use Print → Save as PDF — the report above is the printable version. All numbers here are computed from your stored sessions.</p>
  </div>`);
  $("#exp-csv").onclick = async () => {
    const res = await apiRaw("/api/export/sessions.csv");
    downloadBlob(await res.blob(), "duora-sessions.csv");
  };
  $("#exp-json").onclick = async () => {
    const data = await api("/api/me/export");
    downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }), "duora-my-data.json");
  };
}

async function vAI() {
  shell(`<h1>AI Study Assistant</h1><div class="card">Loading…</div>`);
  const [lib, integrations] = await Promise.all([api("/api/ai/library"), api("/api/integrations")]);
  shell(`
  <h1>AI Study Assistant</h1>
  <div class="card">
    <p class="small muted" style="margin-top:0">Answers come <b>only</b> from documents you can access — your vault, files shared with you, and the shared vault — with citations. If nothing relevant is found, the assistant says so instead of guessing.
    ${integrations.groq.configured ? `Groq is connected (model: ${esc(integrations.groq.model)}).` : `<span style="color:var(--warning)">AI generation is pending: GROQ_API_KEY is not set on the server. Retrieval and citations still work.</span>`}
    Retrieval here is lexical (keyword overlap), clearly labelled — not semantic embeddings.</p>
    <label>Ask about your documents</label>
    <div class="row"><input id="ai-q" placeholder="e.g. How does a binary search tree stay balanced?" class="grow">
    <button id="ai-ask">Ask</button></div>
    <div id="ai-answer" style="margin-top:12px"></div>
  </div>
  <div class="grid">
    <div class="card"><h3 style="margin-top:0">Generate a quiz</h3>
      <input id="ai-quiz-topic" placeholder="Topic covered by your documents">
      <div style="height:8px"></div><button id="ai-quiz">Generate quiz</button>
      <div id="ai-quiz-out" class="small" style="margin-top:10px"></div></div>
    <div class="card"><h3 style="margin-top:0">Generate flashcards</h3>
      <input id="ai-fc-topic" placeholder="Topic covered by your documents">
      <div style="height:8px"></div><button id="ai-fc">Generate flashcards</button>
      <div id="ai-fc-out" class="small" style="margin-top:10px"></div></div>
  </div>
  <div class="card"><h3 style="margin-top:0">AI study planner</h3>
    <div class="row"><input id="p-name" placeholder="Exam name" class="grow">
      <input id="p-date" type="date" style="width:170px">
      <input id="p-hours" type="number" value="2" style="width:110px" title="Hours per day"></div>
    <label>Syllabus topics (comma separated)</label>
    <input id="p-syllabus" placeholder="Arrays, Trees, Graphs, Dynamic Programming">
    <div style="height:8px"></div><button id="p-gen">Generate plan</button>
    <div id="p-out" style="margin-top:10px"></div>
    <p class="small muted">The plan is a suggestion you can edit freely — it never overwrites your existing tasks or schedule.</p></div>
  <div class="card"><h3 style="margin-top:0">Your AI library</h3>
    ${lib.flashcard_decks.map(d => `<div class="list-row"><span>🃏 <b>${esc(d.title)}</b> · ${d.cards.length} cards</span><button class="secondary" data-deck="${d.id}">Practice</button></div>`).join("")}
    ${lib.quizzes.map(q => `<div class="list-row"><span>❓ <b>${esc(q.title)}</b> · ${q.questions.length} questions</span></div>`).join("")}
    ${(!lib.flashcard_decks.length && !lib.quizzes.length) ? `<p class="muted small">Nothing generated yet.</p>` : ""}
    <div id="deck-practice"></div>
  </div>`);
  const showCitations = (cites) => (cites && cites.length)
    ? `<div style="margin-top:8px">${cites.map(c => `<div class="small muted">📎 ${esc(c.file_name)} (chunk ${c.chunk_index}): “${esc(c.excerpt)}…”</div>`).join("")}</div>` : "";
  $("#ai-ask").onclick = async () => {
    const out = $("#ai-answer");
    out.innerHTML = "Thinking…";
    try {
      const r = await api("/api/ai/ask", { method: "POST", body: JSON.stringify({ question: $("#ai-q").value }) });
      if (r.status === "answered") out.innerHTML = `<div>${esc(r.answer)}</div>${showCitations(r.citations)}`;
      else if (r.status === "generation_pending") out.innerHTML = `<span style="color:var(--warning)">${esc(r.message)}</span>${showCitations(r.citations)}`;
      else out.innerHTML = `<span>${esc(r.answer || r.message || "")}</span>${showCitations(r.citations)}`;
    } catch (e) { out.textContent = e.message; }
  };
  $("#ai-quiz").onclick = async () => {
    const out = $("#ai-quiz-out"); out.textContent = "Generating…";
    try {
      const r = await api("/api/ai/quiz", { method: "POST", body: JSON.stringify({ topic: $("#ai-quiz-topic").value }) });
      if (r.status === "generated") {
        out.innerHTML = r.questions.map((q, i) => `<div style="margin-bottom:8px"><b>Q${i + 1}.</b> ${esc(q.question)}<br><span class="muted">Answer: ${esc(q.answer)}${q.explanation ? " — " + esc(q.explanation) : ""}</span></div>`).join("") + showCitations(r.citations);
      } else out.textContent = r.message || r.status;
    } catch (e) { out.textContent = e.message; }
  };
  $("#ai-fc").onclick = async () => {
    const out = $("#ai-fc-out"); out.textContent = "Generating…";
    try {
      const r = await api("/api/ai/flashcards", { method: "POST", body: JSON.stringify({ topic: $("#ai-fc-topic").value }) });
      if (r.status === "generated") {
        out.innerHTML = r.cards.map(c => `<div class="list-row"><span><b>${esc(c.front)}</b></span><span class="muted">${esc(c.back)}</span></div>`).join("") + showCitations(r.citations);
        toast("Deck saved to your AI library");
      } else out.textContent = r.message || r.status;
    } catch (e) { out.textContent = e.message; }
  };
  $("#p-gen").onclick = async () => {
    try {
      const r = await api("/api/ai/planner", { method: "POST", body: JSON.stringify({
        exam_name: $("#p-name").value, exam_date: $("#p-date").value,
        syllabus: $("#p-syllabus").value, hours_per_day: Number($("#p-hours").value) || 2,
      })});
      $("#p-out").innerHTML = `<p class="small muted">${r.days_left} days to go. Plan:</p>` +
        r.plan.map(d => `<div class="list-row"><span>${d.date}</span><span>${esc(d.kind)} — ${esc(d.topic)}</span><span class="muted small">${d.minutes} min</span></div>`).join("");
    } catch (e) { toast(e.message); }
  };
  document.querySelectorAll("[data-deck]").forEach(b => b.onclick = () => {
    const deck = lib.flashcard_decks.find(d => d.id == b.dataset.deck);
    let i = 0, flipped = false;
    const box = $("#deck-practice");
    const draw = () => {
      const c = deck.cards[i];
      box.innerHTML = `<div class="card" style="text-align:center;cursor:pointer" id="fc-card">
        <div class="small muted">Card ${i + 1} / ${deck.cards.length} — tap to flip</div>
        <div style="font-size:20px;margin:14px 0">${esc(flipped ? c.back : c.front)}</div></div>
        <div class="row" style="justify-content:center"><button class="secondary" id="fc-prev">← Prev</button><button class="secondary" id="fc-next">Next →</button></div>`;
      $("#fc-card").onclick = () => { flipped = !flipped; draw(); };
      $("#fc-prev").onclick = () => { i = (i - 1 + deck.cards.length) % deck.cards.length; flipped = false; draw(); };
      $("#fc-next").onclick = () => { i = (i + 1) % deck.cards.length; flipped = false; draw(); };
    };
    if (deck && deck.cards.length) draw();
  });
}

async function vJourney() {
  shell(`<h1>Our Journey</h1><div class="card">Loading…</div>`);
  const events = await api("/api/journey");
  shell(`<h1>Our Journey</h1>
  <div class="card">
    ${events.map(e => `<div class="list-row"><span>${e.kind === "achievement" ? "🏅" : e.kind === "study_date" ? "💞" : "🎯"} ${esc(e.text)}</span><span class="small muted">${e.date ? new Date(e.date).toLocaleDateString() : ""}</span></div>`).join("") || `<p class="muted small">Your journey starts with your first session together.</p>`}
  </div>`);
}

async function vNotifications() {
  shell(`<h1>Notifications</h1><div class="card">Loading…</div>`);
  const notes = await api("/api/notifications");
  shell(`<h1>Notifications</h1>
  <div class="card">
    ${notes.map(n => `<div class="list-row"><span>${n.read ? "" : "🔵 "}${esc(n.text)}</span><span class="small muted">${new Date(n.created_at).toLocaleString()}</span></div>`).join("") || `<p class="muted small">No notifications yet.</p>`}
    <div style="height:10px"></div><button class="secondary" id="n-read">Mark all read</button>
  </div>`);
  $("#n-read").onclick = async () => { await api("/api/notifications/read", { method: "POST" }); render(); };
}

async function vSettings() {
  shell(`<h1>Settings</h1><div class="card">Loading…</div>`);
  const integ = await api("/api/integrations");
  const status = (ok) => ok ? `<span style="color:var(--success)">● Connected</span>` : `<span style="color:var(--warning)">● Not connected</span>`;
  shell(`
  <h1>Settings</h1>
  ${partnerBanner()}
  <div class="card">
    <h3 style="margin-top:0">Profile & preferences</h3>
    <p class="small muted">Signed in as <b>${esc(me.user.name)}</b> (${esc(me.user.email)})</p>
    <label>Daily study goal (minutes)</label>
    <div class="row"><input id="set-goal" type="number" value="${me.daily_goal_minutes}" style="width:130px"><button id="set-goal-save">Save</button></div>
    <label>Privacy — what your partner can see</label>
    <div class="row">
      <label style="margin:0"><input type="checkbox" id="pv-activity" style="width:auto" ${me.privacy.share_activity !== false ? "checked" : ""}> Activity totals</label>
      <label style="margin:0"><input type="checkbox" id="pv-subject" style="width:auto" ${me.privacy.share_subject !== false ? "checked" : ""}> Current subject & breakdown</label>
      <label style="margin:0"><input type="checkbox" id="pv-schedule" style="width:auto" ${me.privacy.share_schedule !== false ? "checked" : ""}> Upcoming schedule</label>
      <button class="secondary" id="pv-save">Save privacy</button>
    </div>
    <p class="small muted">Private vault files are never visible to your partner unless you explicitly share a file — these toggles only affect dashboard summaries.</p>
  </div>
  <div class="card">
    <h3 style="margin-top:0">Integrations (server-side, keys masked)</h3>
    <div class="list-row"><span>LiveKit — Study Date video</span><span>${status(integ.livekit.configured)} <span class="small muted">${esc(integ.livekit.url || "")} ${esc(integ.livekit.api_key_tail || "")}</span></span></div>
    <div class="list-row"><span>Groq — AI assistant</span><span>${status(integ.groq.configured)} <span class="small muted">${esc(integ.groq.model)} ${esc(integ.groq.api_key_tail || "")}</span></span></div>
    <div class="list-row"><span>Supabase — production port</span><span>${status(integ.supabase.configured)} <span class="small muted">${esc(integ.supabase.url || "")}</span></span></div>
    <div class="list-row"><span>Database</span><span class="small muted">${esc(integ.database.kind)}</span></div>
    <p class="small muted">${esc(integ.supabase.note)}</p>
  </div>
  <div class="card">
    <h3 style="margin-top:0">Data & danger zone</h3>
    <div class="row">
      <button class="secondary" id="set-export">⬇ Export all my data</button>
      ${me.partner ? `<button class="danger" id="set-disconnect">Disconnect from partner</button>` : ""}
      <button class="danger" id="set-delete">Delete my account</button>
    </div>
    <p class="small muted">Disconnecting never exposes or transfers private files — sharing is revoked and the shared workspace is closed for both of you. Deleting your account removes your data permanently.</p>
  </div>`);
  wirePartnerBanner();
  $("#set-goal-save").onclick = async () => {
    await api("/api/me/preferences", { method: "PUT", body: JSON.stringify({ daily_goal_minutes: Number($("#set-goal").value) }) });
    toast("Saved"); await boot();
  };
  $("#pv-save").onclick = async () => {
    await api("/api/me/preferences", { method: "PUT", body: JSON.stringify({ privacy: {
      share_activity: $("#pv-activity").checked, share_subject: $("#pv-subject").checked,
      share_schedule: $("#pv-schedule").checked,
    } })});
    toast("Privacy saved"); await boot();
  };
  $("#set-export").onclick = async () => {
    const data = await api("/api/me/export");
    downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }), "duora-my-data.json");
  };
  const disc = $("#set-disconnect");
  if (disc) disc.onclick = async () => {
    if (!confirm("Disconnect from your partner? The shared workspace will close for both of you. Private files stay private.")) return;
    await api("/api/couples/disconnect", { method: "POST" });
    toast("Disconnected"); await boot();
  };
  $("#set-delete").onclick = async () => {
    if (!confirm("Delete your account and all your Duora data? This cannot be undone.")) return;
    await api("/api/me", { method: "DELETE" });
    token = ""; localStorage.removeItem("duora_token"); renderAuth();
  };
}

/* ------------------------------------------------------------ init */
document.documentElement.dataset.theme = localStorage.getItem("duora_theme") || "dark";
if (location.hash.startsWith("#token=")) {
  token = decodeURIComponent(location.hash.slice("#token=".length));
  localStorage.setItem("duora_token", token);
  history.replaceState(null, "", location.pathname);
}
const authError = new URLSearchParams(location.search).get("auth_error");
if (token) {
  boot().catch(() => renderAuth());
} else {
  renderAuth();
  if (authError) setTimeout(() => toast(authError), 300);
}
