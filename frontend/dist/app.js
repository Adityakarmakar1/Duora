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
          <div class="auth-ring-wrap">
            <svg viewBox="0 0 44 44" class="auth-ring"><circle cx="22" cy="22" r="19" fill="none" stroke="var(--border)" stroke-width="5"/><circle cx="22" cy="22" r="19" fill="none" stroke="var(--success)" stroke-width="5" stroke-linecap="round" stroke-dasharray="119.4" stroke-dashoffset="19" transform="rotate(-90 22 22)"/></svg>
            <span class="auth-ring-num">84%</span>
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
  bulb: `<path d="M9 18h6M10 22h4"/><path d="M12 2a7 7 0 0 0-4.9 12c.8.7 1.4 1.6 1.7 2.6l.2 1.4h6l.2-1.4c.3-1 .9-1.9 1.7-2.6A7 7 0 0 0 12 2z"/>`,
  doc: `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/>`,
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
  video: `<path d="m22 8-6 4 6 4V8Z"/><rect x="2" y="6" width="14" height="12" rx="2"/>`,
  mic: `<path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v1a7 7 0 0 1-14 0v-1M12 18v4M8 22h8"/>`,
  monitor: `<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 8v5M9.5 10.5 12 8l2.5 2.5M8 21h8M12 17v4"/>`,
  phone: `<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.13.96.36 1.9.7 2.8a2 2 0 0 1-.45 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.45c.9.34 1.84.57 2.8.7A2 2 0 0 1 22 16.9z"/>`,
  smile: `<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/>`,
  pin: `<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z"/>`,
  pip: `<rect x="2" y="4" width="20" height="14" rx="2"/><rect x="12.5" y="11.5" width="6" height="4.5" rx="1" fill="currentColor" stroke="none"/>`,
  checkcircle: `<circle cx="12" cy="12" r="9.2"/><path d="m8.4 12.4 2.4 2.4 4.8-5.4"/>`,
  trophy: `<path d="M8 21h8M12 17.5V21M7.5 4h9v5a4.5 4.5 0 0 1-9 0z"/><path d="M7.5 5.5H4.2A1.2 1.2 0 0 0 3 6.7C3 8.9 4.6 10.2 7.5 10.2M16.5 5.5h3.3A1.2 1.2 0 0 1 21 6.7c0 2.2-1.6 3.5-4.5 3.5"/>`,
  code: `<path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/>`,
  laptop: `<path d="M3 19h18"/><path d="M5 6a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v9H5z"/>`,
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
  initWheel();
  postRenderFx();
  // Warm the cache for the main screens so switching feels instant.
  if (!window.__prefetched) {
    window.__prefetched = true;
    const warm = () => ["/api/dashboard", "/api/calendar", "/api/subjects", "/api/sessions", "/api/tasks", "/api/exams", "/api/rooms", "/api/plant"].forEach((u) => api(u).catch(() => {}));
    if (window.requestIdleCallback) requestIdleCallback(warm, { timeout: 2500 }); else setTimeout(warm, 1200);
  }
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
      <div class="timer-stage ${active ? (active.status === "paused" ? "stage-paused" : "stage-live") : "stage-idle"}" id="timer-stage">
      <div class="ring-wrap ${active ? (active.status === "paused" ? "paused" : "live") : ""}" id="ring-wrap">
        <div class="glass-sphere" aria-hidden="true"></div>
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
      <div class="timer-pill" id="timer-pill" aria-hidden="true">
        <span class="tp-group"><span class="tp-num" id="tp-min">25</span><span class="tp-lab">MIN.</span></span>
        <span class="tp-orb"></span>
        <span class="tp-group"><span class="tp-num" id="tp-sec">00</span><span class="tp-lab">SEC.</span></span>
        <span class="tp-reflect"></span>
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
  const stage = $("#timer-stage"), tpMin = $("#tp-min"), tpSec = $("#tp-sec");
  /* the Pinterest morph: while a session runs, the sphere softly expands
     into the MIN. / orb / SEC. pill; the pill numbers mirror the sphere */
  const setPill = (totalSecs) => {
    const t = Math.max(0, Math.floor(totalSecs));
    if (tpMin) tpMin.textContent = String(Math.floor(t / 60)).padStart(2, "0");
    if (tpSec) tpSec.textContent = String(t % 60).padStart(2, "0");
  };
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
    setPill(idleMins() * 60);
  };
  const tick = () => {
    if (!cur || !timeEl) return;
    const el = sessionElapsed(cur);
    if (pomoLive) {
      const total = pomoLive * 60, remain = total - el;
      if (remain >= 0) { timeEl.textContent = fmtMS(remain); labelEl.textContent = "Focus Time left"; setRing(el / total * 100); setPill(remain); }
      else { timeEl.textContent = fmtHMS(el); labelEl.textContent = "Focus complete · overtime"; setRing(100); setPill(el); }
    } else {
      timeEl.textContent = fmtHMS(el);
      labelEl.textContent = cur.status === "paused" ? "Paused" : cur.session_type;
      setRing((el % 3600) / 36);
      setPill(el);
    }
  };
  clearInterval(timerInterval); timerInterval = setInterval(tick, 1000);

  function paintSession() {
    if (chipZone) chipZone.innerHTML = `${icon("activity", 15)}<span>Study Session</span>${cur ? `<span class="live-tag ${cur.status === "paused" ? "paused" : ""}">${cur.status === "paused" ? "PAUSED" : "● LIVE"}</span>` : ""}`;
    if (wrap) wrap.className = `ring-wrap ${cur ? (cur.status === "paused" ? "paused" : "live") : "editable"}`;
    if (stage) stage.className = `timer-stage ${cur ? (cur.status === "paused" ? "stage-paused" : "stage-live") : "stage-idle"}`;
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
  /* Liquid-glass bounce: the sphere squashes and rebounds with a sheen
     sweep on every tap, like pressing a droplet. */
  const sphere = wrap ? wrap.querySelector(".glass-sphere") : null;
  const bounceSphere = () => {
    if (sphere && sphere.animate) {
      sphere.animate([
        { transform: "translate(-50%, -50%) scale(1, 1)" },
        { transform: "translate(-50%, -50%) scale(1.07, 0.9)", offset: 0.28 },
        { transform: "translate(-50%, -50%) scale(0.96, 1.06)", offset: 0.55 },
        { transform: "translate(-50%, -50%) scale(1.015, 0.99)", offset: 0.78 },
        { transform: "translate(-50%, -50%) scale(1, 1)" }
      ], { duration: 620, easing: "cubic-bezier(.3, 1.4, .4, 1)" });
    }
    if (wrap) { wrap.classList.remove("sheen"); void wrap.offsetWidth; wrap.classList.add("sheen"); }
    if (navigator.vibrate) { try { navigator.vibrate(5); } catch (_) {} }
  };
  if (wrap) wrap.addEventListener("pointerdown", bounceSphere);
  /* Tap the timer to edit the focus time — locked while a session runs. */
  if (wrap) wrap.onclick = () => {
    if (cur) {
      bounceSphere();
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


/* Ecobee-style time dial (owner's reference, Duora-themed): a blurred
   liquid-glass panel, a huge thin minutes number, and a CURVED dotted
   rail — the dots bow toward the number on a gentle arc and the circled
   bubble glides along that arc as you drag. Dots above the bubble are
   pale violet, below it pink — the thermostat's white/orange, translated
   into Duora's colours. */

function openTimeDial(initialMins, onSave) {
  const MIN = 5, MAX = 180, STEP = 5;
  let val = Math.min(MAX, Math.max(MIN, Math.round(initialMins || 25)));
  const div = document.createElement("div");
  div.className = "dial-overlay";
  /* Curved dial: the dots sit on a gentle arc that bows toward the big
     number in the middle (depth 15px), and the bubble travels along the
     same arc. curveXAt(t) is shared by the dots, the arc line and the
     bubble so all three always agree. t=0 is the top (MAX), t=1 the
     bottom (MIN). */
  const CURVE = 15;
  const curveXAt = (t) => -CURVE * Math.sin(Math.PI * t);
  let dotsHtml = "";
  const dotCount = (MAX - MIN) / STEP + 1;
  for (let i = 0; i < dotCount; i++) {
    const v = MAX - i * STEP, t = i / (dotCount - 1);
    dotsHtml += `<span class="dial-dot" data-v="${v}" style="top:${(t * 100).toFixed(2)}%;transform:translate(-50%,-50%) translateX(${curveXAt(t).toFixed(1)}px)"></span>`;
  }
  let arcD = "";
  for (let s = 0; s <= 20; s++) {
    const t = s / 20;
    arcD += `${s === 0 ? "M" : "L"}${(27 + curveXAt(t)).toFixed(1)} ${(t * 100).toFixed(1)} `;
  }
  div.innerHTML = `
  <div class="dial-panel">
    <div class="dial-flame">${icon("flame", 22)}</div>
    <div class="dial-head">FOCUS LENGTH</div>
    <div class="dial-mid">
      <div class="dial-left">
        <div class="dial-big" id="dial-big">${val}</div>
        <div class="dial-unit">minutes of focus</div>
        <div class="dial-break" id="dial-break"></div>
        <div class="dial-stepper">
          <button type="button" class="dial-step" id="dial-minus" aria-label="One minute less">−</button>
          <button type="button" class="dial-step" id="dial-plus" aria-label="One minute more">+</button>
        </div>
      </div>
      <div class="dial-rail" id="dial-rail">
        <svg class="dial-arc" viewBox="0 0 54 100" preserveAspectRatio="none" aria-hidden="true"><path d="${arcD}" vector-effect="non-scaling-stroke"/></svg>
        ${dotsHtml}
        <div class="dial-bubble" id="dial-bubble">${val}</div>
      </div>
    </div>
    <div class="dial-chips">
      ${[15, 25, 50, 90, 120].map(m => `<button type="button" class="dial-chip" data-m="${m}">${m} min</button>`).join("")}
    </div>
    <button class="cta-big" id="dial-set" style="margin-top:14px">Set focus time</button>
    <button class="secondary dial-cancel" id="dial-cancel">Cancel</button>
    <p class="small muted" style="text-align:center;margin:10px 0 0">Drag the dial · scroll · + / − for single minutes</p>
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
    bubble.style.transform = `translate(-50%, -50%) translate(${curveXAt(frac).toFixed(1)}px, ${((frac - 0.5) * railH).toFixed(1)}px)`;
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
  /* Fine steppers: exactly ±1 minute (the rail itself stays in 5-minute
     steps), with the same liquid-glass bounce as the sphere and
     hold-to-repeat for bigger jumps. */
  const bounceEl = (el) => {
    if (!el || !el.animate) return;
    el.animate([
      { transform: "scale(1, 1)" },
      { transform: "scale(1.16, 0.84)", offset: 0.28 },
      { transform: "scale(0.94, 1.08)", offset: 0.55 },
      { transform: "scale(1.02, 0.99)", offset: 0.78 },
      { transform: "scale(1, 1)" }
    ], { duration: 500, easing: "cubic-bezier(.3, 1.4, .4, 1)" });
  };
  const stepBy = (d) => {
    const nv = Math.min(MAX, Math.max(MIN, val + d));
    if (nv === val) return;
    val = nv; paint();
    big.classList.remove("pop"); void big.offsetWidth; big.classList.add("pop");
    if (navigator.vibrate) { try { navigator.vibrate(4); } catch (_) {} }
  };
  const wireStep = (sel, d) => {
    const b = div.querySelector(sel);
    let holdT = null, repT = null;
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      bounceEl(b); stepBy(d);
      holdT = setTimeout(() => { repT = setInterval(() => stepBy(d), 110); }, 380);
    });
    const stop = () => { clearTimeout(holdT); clearInterval(repT); holdT = repT = null; };
    b.addEventListener("pointerup", stop);
    b.addEventListener("pointerleave", stop);
    b.addEventListener("pointercancel", stop);
  };
  wireStep("#dial-minus", -1);
  wireStep("#dial-plus", 1);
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
/* ------------------------------------------------ Vault (neon redesign)
   Inspired by the owner's reference: neon-violet hero with a glowing
   safe, dashed dropzone, quick-action tiles, folder cards, filter chips,
   a file table and a Vault Insights strip — built only from real vault
   data (no invented quota, rating or folder counts: the backend has
   none). Every class is vault-prefixed so nothing here can collide with
   the Tracker sphere or the auth ring again. */
let vaultState = { files: [], folders: [], sharedWithMe: [], scope: "private", filter: "all", sort: "newest" };

function vaultExt(f) {
  const m = String(f.name || "").toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : "";
}
function vaultKind(f) {
  const e = vaultExt(f);
  if (["jpg", "jpeg", "png", "webp", "gif"].includes(e)) return "image";
  if (["pdf", "doc", "docx", "ppt", "pptx", "txt", "csv", "xls", "xlsx"].includes(e)) return "doc";
  return "other";
}
function vaultTypeLabel(f) {
  const e = vaultExt(f);
  if (!e) return "File";
  if (vaultKind(f) === "image") return "Image";
  return e.toUpperCase();
}
function fmtSize(b) {
  const n = Number(b) || 0;
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
  return n + " B";
}
const VAULT_KIND_STYLE = {
  doc:   { bg: "linear-gradient(140deg,#8B5CF6,#6D28D9)", label: "DOC" },
  image: { bg: "linear-gradient(140deg,#34D399,#0EA371)", label: "IMG" },
  other: { bg: "linear-gradient(140deg,#F0A6CA,#D96BA8)", label: "FILE" },
};
const VAULT_EXT_STYLE = {
  pdf:  { bg: "linear-gradient(140deg,#FB7185,#E11D48)", label: "PDF" },
  png:  { bg: "linear-gradient(140deg,#34D399,#0EA371)", label: "PNG" },
  jpg:  { bg: "linear-gradient(140deg,#34D399,#0EA371)", label: "JPG" },
  jpeg: { bg: "linear-gradient(140deg,#34D399,#0EA371)", label: "JPG" },
  webp: { bg: "linear-gradient(140deg,#34D399,#0EA371)", label: "WEBP" },
  docx: { bg: "linear-gradient(140deg,#60A5FA,#2563EB)", label: "DOCX" },
  doc:  { bg: "linear-gradient(140deg,#60A5FA,#2563EB)", label: "DOC" },
  pptx: { bg: "linear-gradient(140deg,#FB923C,#EA580C)", label: "PPTX" },
  ppt:  { bg: "linear-gradient(140deg,#FB923C,#EA580C)", label: "PPT" },
  zip:  { bg: "linear-gradient(140deg,#A78BFA,#7C3AED)", label: "ZIP" },
  txt:  { bg: "linear-gradient(140deg,#94A3B8,#64748B)", label: "TXT" },
  csv:  { bg: "linear-gradient(140deg,#2DD4BF,#0D9488)", label: "CSV" },
  xlsx: { bg: "linear-gradient(140deg,#4ADE80,#16A34A)", label: "XLSX" },
  xls:  { bg: "linear-gradient(140deg,#4ADE80,#16A34A)", label: "XLS" },
};
function vaultFileStyle(f) { return VAULT_EXT_STYLE[vaultExt(f)] || VAULT_KIND_STYLE[vaultKind(f)]; }
const VAULT_FOLDER_HUES = [
  "linear-gradient(140deg,#A78BFA,#7C3AED)",
  "linear-gradient(140deg,#60A5FA,#2563EB)",
  "linear-gradient(140deg,#F0A6CA,#DB2777)",
  "linear-gradient(140deg,#34D399,#059669)",
  "linear-gradient(140deg,#FBBF24,#D97706)",
];

function vaultFilteredFiles() {
  let rows = [...vaultState.files];
  const flt = vaultState.filter;
  if (flt === "doc") rows = rows.filter(f => vaultKind(f) === "doc");
  else if (flt === "image") rows = rows.filter(f => vaultKind(f) === "image");
  else if (flt === "other") rows = rows.filter(f => vaultKind(f) === "other");
  else if (flt === "starred") rows = rows.filter(f => f.favourite);
  const s = vaultState.sort;
  if (s === "oldest") rows.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  else if (s === "largest") rows.sort((a, b) => (b.size || 0) - (a.size || 0));
  else if (s === "name") rows.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  else rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  return rows;
}

async function vVault(scope) {
  vaultScope = scope;
  const isShared = scope === "shared";
  shell(`<h1>${isShared ? "Shared Vault" : "My Vault"}</h1><div class="card">Loading…</div>`);
  const [files, folders, sharedWithMe] = await Promise.all([
    api(`/api/vault/files?scope=${scope}`),
    api(`/api/vault/folders?scope=${scope}`),
    isShared ? Promise.resolve([]) : api("/api/vault/files?scope=shared_with_me"),
  ]);
  vaultState = { files, folders, sharedWithMe, scope, filter: "all", sort: "newest" };
  const totalSize = files.reduce((a, f) => a + (Number(f.size) || 0), 0);
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
  const thisWeek = files.filter(f => new Date(f.created_at).getTime() >= weekAgo).length;
  const starred = files.filter(f => f.favourite).length;
  const counts = {
    all: files.length,
    doc: files.filter(f => vaultKind(f) === "doc").length,
    image: files.filter(f => vaultKind(f) === "image").length,
    other: files.filter(f => vaultKind(f) === "other").length,
  };
  shell(`
  <div class="vault-page">
    <div class="vault-hero">
      <span class="spark" style="top:16%;left:44%;--dl:0s"></span>
      <span class="spark" style="top:64%;left:56%;--dl:1.1s"></span>
      <span class="spark" style="top:26%;left:66%;--dl:2s"></span>
      <span class="spark" style="top:78%;left:38%;--dl:.6s"></span>
      <div class="vault-hero-text">
        <h1 class="vault-title"><span class="vault-title-icon"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20.5a2.5 2.5 0 0 1-2.34 2.5H6.34A2.34 2.34 0 0 1 4 20.66V6.5A2.5 2.5 0 0 1 6.5 4h4.879a2 2 0 0 1 1.6.72l1.382 1.988A2 2 0 0 0 16 7.5h3.5A2.5 2.5 0 0 1 22 10v4.879"/></svg></span>${isShared ? "Shared Vault" : "My Vault"}</h1>
        <p class="vault-sub">${isShared ? "Everything you and your partner keep together, in one place." : "Store, organize and access your study resources anytime."}</p>
        ${!isShared && !me.partner ? `<span class="vault-privacy-chip">🔒 Yours alone — your partner can only see a file if you explicitly share it</span>` : ""}
        ${isShared ? `<span class="vault-privacy-chip">💜 Shared space — everything here is visible to both of you</span>` : ""}
      </div>
      <div class="vault-safe" aria-hidden="true">
        <span class="vault-safe-chip chip-a">🖼️</span>
        <span class="vault-safe-chip chip-b">📄</span>
        <span class="vault-safe-chip chip-c">🎧</span>
        <svg viewBox="0 0 120 120" class="vault-safe-svg">
          <defs><linearGradient id="vsafe" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#A78BFA"/><stop offset="1" stop-color="#6D28D9"/></linearGradient></defs>
          <ellipse cx="60" cy="106" rx="42" ry="7" fill="#7C3AED" opacity="0.35"/>
          <rect x="22" y="18" width="76" height="84" rx="14" fill="url(#vsafe)"/>
          <rect x="30" y="26" width="60" height="68" rx="10" fill="#2A1650"/>
          <circle cx="60" cy="60" r="17" fill="none" stroke="#C4B5FD" stroke-width="4"/>
          <path d="M60 70.5c-6.5-4.6-9.5-8-9.5-11.6 0-2.9 2.2-4.9 4.9-4.9 1.9 0 3.7 1 4.6 2.6.9-1.6 2.7-2.6 4.6-2.6 2.7 0 4.9 2 4.9 4.9 0 3.6-3 7-9.5 11.6z" fill="#F0A6CA"/>
          <circle cx="38" cy="34" r="2.4" fill="#EDE9FE"/><circle cx="82" cy="34" r="2.4" fill="#EDE9FE"/>
          <circle cx="38" cy="86" r="2.4" fill="#EDE9FE"/><circle cx="82" cy="86" r="2.4" fill="#EDE9FE"/>
        </svg>
        <span class="vault-safe-orbit"></span>
      </div>
    </div>

    <div class="vault-searchrow">
      <div class="vault-search"><span class="vault-search-ic">🔍</span><input id="v-search" placeholder="Search in your vault…"></div>
      <select id="v-sort" aria-label="Sort files">
        <option value="newest">Newest First</option>
        <option value="oldest">Oldest First</option>
        <option value="largest">Largest First</option>
        <option value="name">Name A–Z</option>
      </select>
    </div>

    <div class="vault-drop" id="v-drop">
      <div class="vault-drop-cloud"><svg viewBox="0 0 24 24" width="46" height="46" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 6.9"/><path d="M12 12v9"/><path d="m8 17 4-4 4 4"/></svg></div>
      <div class="vault-drop-text">
        <div class="vault-drop-title">Drag &amp; drop files here</div>
        <div class="small muted">or browse from your device</div>
        <div class="vault-drop-actions">
          <button id="v-browse" class="vault-browse-btn">📁 Browse Files</button>
          <button id="v-upload" class="vault-upload-btn" style="display:none">Upload</button>
        </div>
        <div class="small muted" id="v-chosen"></div>
        <input id="v-tags" placeholder="Tags for the next upload (comma separated)" class="vault-tags">
        <input type="file" id="v-file" hidden>
      </div>
      <div class="vault-drop-side small muted">Supported: PDF, DOCX, PPTX, Images, ZIP &amp; more<br>Max size: 15MB<br><span class="vault-drop-note">Text is extracted from documents for the AI assistant — only for you (and anyone you share with).</span></div>
    </div>

    <div class="vault-tiles">
      <button class="vault-tile" id="vt-folder"><span class="vault-tile-ic" style="background:linear-gradient(140deg,#A78BFA,#7C3AED)">📁</span><span class="vault-tile-tx"><b>New Folder</b><small>Organize better</small></span><span class="vault-tile-arrow">›</span></button>
      <button class="vault-tile" id="vt-upload"><span class="vault-tile-ic" style="background:linear-gradient(140deg,#60A5FA,#2563EB)">⬆️</span><span class="vault-tile-tx"><b>Upload File</b><small>Add resources</small></span><span class="vault-tile-arrow">›</span></button>
      <button class="vault-tile" id="vt-starred"><span class="vault-tile-ic" style="background:linear-gradient(140deg,#FBBF24,#D97706)">⭐</span><span class="vault-tile-tx"><b>Starred</b><small>${starred} favourite${starred === 1 ? "" : "s"}</small></span><span class="vault-tile-arrow">›</span></button>
      ${!isShared
        ? `<button class="vault-tile" id="vt-shared"><span class="vault-tile-ic" style="background:linear-gradient(140deg,#F0A6CA,#DB2777)">💜</span><span class="vault-tile-tx"><b>Shared With Me</b><small>${sharedWithMe.length} file${sharedWithMe.length === 1 ? "" : "s"} from your partner</small></span><span class="vault-tile-arrow">›</span></button>`
        : `<button class="vault-tile" id="vt-all"><span class="vault-tile-ic" style="background:linear-gradient(140deg,#34D399,#059669)">🗂️</span><span class="vault-tile-tx"><b>All Files</b><small>Show everything</small></span><span class="vault-tile-arrow">›</span></button>`}
    </div>

    <div class="vault-folder-row" id="vault-folder-row" style="display:none">
      <input id="v-folder-name" placeholder="New folder name" class="grow">
      <button id="v-folder-add">Create folder</button>
    </div>

    ${folders.length ? `<div class="vault-folders">
      ${folders.map((f, i) => `<div class="vault-folder-card" style="--i:${i}"><span class="vault-folder-ic" style="background:${VAULT_FOLDER_HUES[i % VAULT_FOLDER_HUES.length]}"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20.5a2.5 2.5 0 0 1-2.34 2.5H6.34A2.34 2.34 0 0 1 4 20.66V6.5A2.5 2.5 0 0 1 6.5 4h4.879a2 2 0 0 1 1.6.72l1.382 1.988A2 2 0 0 0 16 7.5h3.5A2.5 2.5 0 0 1 22 10v4.879"/></svg></span><span class="vault-folder-name">${esc(f.name)}</span><button class="vault-folder-del" data-delfolder="${f.id}" title="Delete folder" aria-label="Delete folder">✕</button></div>`).join("")}
    </div>` : ""}

    <div class="vault-chips" id="v-chips">
      <button class="vault-chip on" data-vfilter="all">📁 All Files <span class="vault-chip-n">${counts.all}</span></button>
      <button class="vault-chip" data-vfilter="doc">📄 Documents <span class="vault-chip-n">${counts.doc}</span></button>
      <button class="vault-chip" data-vfilter="image">🖼️ Images <span class="vault-chip-n">${counts.image}</span></button>
      <button class="vault-chip" data-vfilter="other">🧩 Others <span class="vault-chip-n">${counts.other}</span></button>
      <button class="vault-chip" data-vfilter="starred">⭐ Starred <span class="vault-chip-n">${starred}</span></button>
    </div>

    <div class="vault-list-card">
      <div class="vault-list-head"><span></span><span>Name</span><span>Type</span><span>Size</span><span>Modified</span><span></span></div>
      <div id="v-list"></div>
    </div>

    ${!isShared ? `<div class="vault-shared-sec" id="vault-shared-sec">
      <h3 class="vault-sec-title">Shared with me</h3>
      <div class="vault-list-card">
        ${sharedWithMe.map(f => fileRow(f, false, true)).join("") || `<p class="muted small" style="padding:16px 18px;margin:0">Nothing shared with you yet.</p>`}
      </div>
    </div>` : ""}

    <div class="vault-bottom">
      <div class="vault-insights">
        <div class="vault-insights-head"><span>📊 Vault Insights</span><span class="small muted">${isShared ? "Shared vault" : "My vault"} · live from your files</span></div>
        <div class="vault-insights-grid">
          <div class="vault-stat"><span class="vault-stat-ic" style="background:linear-gradient(140deg,#A78BFA,#7C3AED)">📄</span><b>${files.length}</b><small>Total Files</small></div>
          <div class="vault-stat"><span class="vault-stat-ic" style="background:linear-gradient(140deg,#34D399,#059669)">💾</span><b>${fmtSize(totalSize)}</b><small>Used Storage</small></div>
          <div class="vault-stat"><span class="vault-stat-ic" style="background:linear-gradient(140deg,#60A5FA,#2563EB)">🗓️</span><b>${thisWeek}</b><small>Added This Week</small></div>
          <div class="vault-stat"><span class="vault-stat-ic" style="background:linear-gradient(140deg,#FBBF24,#D97706)">⭐</span><b>${starred}</b><small>Starred</small></div>
        </div>
      </div>
      <div class="vault-super">
        <span class="vault-super-heart">💜</span>
        <div class="vault-super-text">Your knowledge<br>is your superpower ✨</div>
      </div>
    </div>
  </div>`);
  renderVaultList();
  wireVaultPage(scope, isShared);
}

function renderVaultList() {
  const el = $("#v-list");
  if (!el) return;
  const rows = vaultFilteredFiles();
  el.innerHTML = rows.map(f => fileRow(f, vaultState.scope === "shared")).join("") ||
    `<p class="muted small" style="padding:18px;margin:0">${vaultState.files.length ? "No files match this filter." : "No files yet — drop your first file above."}</p>`;
  wireFileRows();
}

function wireVaultPage(scope, isShared) {
  const drop = $("#v-drop"), fileInput = $("#v-file");
  const setChosen = () => {
    const c = $("#v-chosen"), up = $("#v-upload");
    if (fileInput.files && fileInput.files.length) {
      c.textContent = "Selected: " + fileInput.files[0].name + " (" + fmtSize(fileInput.files[0].size) + ")";
      up.style.display = "";
    } else { c.textContent = ""; up.style.display = "none"; }
  };
  $("#v-browse").onclick = () => fileInput.click();
  fileInput.onchange = setChosen;
  ["dragenter", "dragover"].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("dragging"); }));
  ["dragleave", "drop"].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("dragging"); }));
  drop.addEventListener("drop", (e) => {
    const dt = e.dataTransfer;
    if (dt && dt.files && dt.files.length) {
      try { fileInput.files = dt.files; } catch (_) {}
      setChosen();
      toast(dt.files.length > 1 ? "Only the first file will be uploaded" : "File ready — tap Upload");
    }
  });
  $("#v-upload").onclick = async () => {
    if (!fileInput.files.length) return toast("Choose a file first");
    const fd = new FormData();
    fd.append("file", fileInput.files[0]);
    fd.append("scope", scope);
    fd.append("tags", $("#v-tags").value);
    try {
      const res = await apiRaw("/api/vault/upload", { method: "POST", body: fd });
      const data = await res.json();
      toast(data.text_extracted ? `Uploaded — ${data.chunks} text chunks indexed for AI` : "Uploaded (no extractable text found)");
      render();
    } catch (e) { toast(e.message); }
  };
  $("#vt-upload").onclick = () => { drop.scrollIntoView({ behavior: "smooth", block: "center" }); setTimeout(() => fileInput.click(), 350); };
  const folderRow = $("#vault-folder-row");
  $("#vt-folder").onclick = () => {
    const show = folderRow.style.display === "none";
    folderRow.style.display = show ? "flex" : "none";
    if (show) { folderRow.scrollIntoView({ behavior: "smooth", block: "center" }); setTimeout(() => $("#v-folder-name").focus(), 350); }
  };
  $("#v-folder-add").onclick = async () => {
    try {
      await api("/api/vault/folders", { method: "POST", body: JSON.stringify({ name: $("#v-folder-name").value, scope }) });
      render();
    } catch (e) { toast(e.message); }
  };
  const setFilter = (flt) => {
    vaultState.filter = flt;
    document.querySelectorAll("[data-vfilter]").forEach(c => c.classList.toggle("on", c.dataset.vfilter === flt));
    renderVaultList();
  };
  document.querySelectorAll("[data-vfilter]").forEach(c => c.onclick = () => setFilter(c.dataset.vfilter));
  const starredTile = $("#vt-starred");
  if (starredTile) starredTile.onclick = () => { setFilter(vaultState.filter === "starred" ? "all" : "starred"); $("#v-chips").scrollIntoView({ behavior: "smooth", block: "center" }); };
  const allTile = $("#vt-all");
  if (allTile) allTile.onclick = () => setFilter("all");
  const sharedTile = $("#vt-shared");
  if (sharedTile) sharedTile.onclick = () => { const s = $("#vault-shared-sec"); if (s) s.scrollIntoView({ behavior: "smooth", block: "start" }); };
  $("#v-sort").onchange = (e) => { vaultState.sort = e.target.value; renderVaultList(); };
  let searchTimer = 0;
  $("#v-search").oninput = (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const rows = await api(`/api/vault/files?scope=${scope}&search=${encodeURIComponent(e.target.value)}`);
      vaultState.files = rows;
      renderVaultList();
    }, 250);
  };
  document.querySelectorAll("[data-delfolder]").forEach(a => a.onclick = async (e) => {
    e.preventDefault();
    await api(`/api/vault/folders/${a.dataset.delfolder}`, { method: "DELETE" }); render();
  });
  /* Liquid bounce on tiles, folder cards and chips — the same squash-and-
     rebound the timer sphere uses, so every tap in the vault feels alive. */
  if (window.matchMedia && window.matchMedia("(pointer: fine)").matches) {
    document.querySelectorAll(".vault-page .vault-tile, .vault-page .vault-folder-card, .vault-page .vault-chip, .vault-page .vault-browse-btn").forEach(el => {
      el.addEventListener("pointerdown", () => {
        if (!el.animate) return;
        el.animate([
          { transform: "scale(1, 1)" },
          { transform: "scale(1.06, 0.92)", offset: 0.28 },
          { transform: "scale(0.97, 1.04)", offset: 0.55 },
          { transform: "scale(1.01, 0.99)", offset: 0.78 },
          { transform: "scale(1, 1)" }
        ], { duration: 560, easing: "cubic-bezier(.3, 1.4, .4, 1)" });
        if (navigator.vibrate) { try { navigator.vibrate(5); } catch (_) {} }
      });
    });
  }
}

function fileRow(f, isShared, sharedWithMe = false) {
  const mine = f.owner_id === me.user.id;
  const st = vaultFileStyle(f);
  const when = new Date(f.created_at);
  const whenTxt = when.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) + " · " + when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return `<div class="vault-file-row">
    <span class="vault-file-ic" style="background:${st.bg}">${st.label}</span>
    <span class="vault-file-main"><b>${f.favourite ? "⭐ " : ""}${esc(f.name)}</b>
      <span class="small muted">${f.tags ? esc(f.tags) + " · " : ""}${f.shared_by ? "shared by " + esc(f.shared_by) + " · " : ""}${f.has_text ? "AI-indexed" : "Stored safely"}</span></span>
    <span class="vault-type-badge">${vaultTypeLabel(f)}</span>
    <span class="vault-file-size">${fmtSize(f.size)}</span>
    <span class="vault-file-date">${whenTxt}</span>
    <span class="vault-file-actions">
      <button class="vault-act" data-dl="${f.id}" data-name="${esc(f.name)}" title="Download">⬇️</button>
      ${f.has_text ? `<button class="vault-act" data-preview="${f.id}" title="Preview text">👁️</button>` : ""}
      ${mine && !isShared && !sharedWithMe ? `<button class="vault-act" data-fav="${f.id}" title="${f.favourite ? "Unstar" : "Star"}">${f.favourite ? "⭐" : "☆"}</button>
      <button class="vault-act" data-share="${f.id}" title="Share with partner">💜</button>
      <button class="vault-act" data-revoke="${f.id}" title="Revoke sharing">🚫</button>
      <button class="vault-act danger" data-del="${f.id}" title="Delete">🗑️</button>` : ""}
      ${isShared && mine ? `<button class="vault-act danger" data-del="${f.id}" title="Delete">🗑️</button>` : ""}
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
/* ------------------------------------------------------------ Study Date
   Redesigned after the owner's neon mockup: romantic hero, partner
   banner, quick-action tiles, a big Upcoming card with Join Room, a
   real study-dates calendar, honest stats (computed from rooms +
   sessions + plant APIs — nothing invented), popular themes that
   prefill a real room, and session memories from real Study Date
   sessions. Themes are a per-device accent stored locally; the room
   itself (name, subject, schedule) is real server data. */
const SD_THEMES = [
  { key: "dsa", label: "DSA Practice", icon: "code", subject: "DSA", grad: "linear-gradient(135deg,#A78BFA,#7C3AED)", amb: "nebula" },
  { key: "maths", label: "Maths Together", icon: "book", subject: "Maths", grad: "linear-gradient(135deg,#60A5FA,#2563EB)", amb: "library" },
  { key: "project", label: "Project Work", icon: "laptop", subject: "Project", grad: "linear-gradient(135deg,#2DD4BF,#0D9488)", amb: "lofi" },
  { key: "revision", label: "Revision Marathon", icon: "flame", subject: "Revision", grad: "linear-gradient(135deg,#FBBF24,#D97706)", amb: "fireplace" },
  { key: "fun", label: "Fun Study", icon: "studydate", subject: "Fun Study", grad: "linear-gradient(135deg,#F0A6CA,#DB2777)", amb: "rain" },
  { key: "nebula", label: "Nebula Night", icon: "ai", subject: "", grad: "linear-gradient(135deg,#C084FC,#6D28D9)", amb: "nebula" },
];
const sdThemeOf = (roomId) => { try { return SD_THEMES.find(t => t.key === localStorage.getItem("duora_theme_room_" + roomId)) || null; } catch (_) { return null; } };
const sdSetTheme = (roomId, key) => { try { if (key) localStorage.setItem("duora_theme_room_" + roomId, key); } catch (_) {} };
let sdState = { rooms: [], sessions: [], plant: null, cal: null, sel: null, showAll: false };
function sdDayKey(d) { return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }
function sdRoomWhen(r) { return r.scheduled_at ? new Date(r.scheduled_at) : new Date(r.created_at); }
function sdFmtTime(d) { return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
function sdInitial(name) { return esc((name || "?").trim().charAt(0).toUpperCase() || "?"); }

const SD_SCENE = `<svg class="sd-scene" viewBox="0 0 360 200" fill="none" aria-hidden="true" preserveAspectRatio="xMaxYMax meet">
  <defs>
    <radialGradient id="sdGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#FF8AC2" stop-opacity=".55"/><stop offset="100%" stop-color="#FF8AC2" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="sdWin" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#1D0B40"/><stop offset="1" stop-color="#4C1D95"/>
    </linearGradient>
    <linearGradient id="sdDesk" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#170A30" stop-opacity=".92"/><stop offset="1" stop-color="#0D0620"/>
    </linearGradient>
  </defs>
  <g fill="#fff">
    <circle class="sd-star" cx="128" cy="26" r="1.5"/>
    <circle class="sd-star" style="animation-delay:.7s" cx="176" cy="14" r="1.1"/>
    <circle class="sd-star" style="animation-delay:1.3s" cx="222" cy="34" r="1.4"/>
    <circle class="sd-star" style="animation-delay:.4s" cx="150" cy="58" r="1"/>
    <circle class="sd-star" style="animation-delay:1.8s" cx="252" cy="12" r="1.2"/>
    <circle class="sd-star" style="animation-delay:1.1s" cx="104" cy="48" r="1.1"/>
    <circle class="sd-star" style="animation-delay:2.2s" cx="196" cy="66" r="1"/>
    <circle class="sd-star" style="animation-delay:.9s" cx="238" cy="78" r="1.1"/>
  </g>
  <rect x="272" y="14" width="76" height="126" rx="9" fill="url(#sdWin)" stroke="rgba(255,255,255,.35)" stroke-width="1.4"/>
  <path d="M310 14 v126 M272 77 h76" stroke="rgba(255,255,255,.28)" stroke-width="1.4"/>
  <circle cx="330" cy="34" r="8.5" fill="#FDE68A"/>
  <circle cx="326.5" cy="31" r="7.5" fill="#2A1454"/>
  <g fill="#fff"><circle cx="288" cy="52" r="1.2"/><circle cx="296" cy="98" r="1"/><circle cx="336" cy="66" r="1.1"/><circle cx="284" cy="118" r="1"/></g>
  <rect x="0" y="158" width="360" height="42" fill="url(#sdDesk)"/>
  <g class="sd-plant">
    <path d="M96 158 q-6 -34 14 -52 q4 26 -8 40 q12 -22 30 -26 q-4 20 -18 30 q16 -10 28 -6 q-10 14 -28 16 l-4 8 z" fill="#123B2A"/>
    <path d="M96 158 q-6 -34 14 -52 q4 26 -8 40 q12 -22 30 -26 q-4 20 -18 30 q16 -10 28 -6 q-10 14 -28 16 l-4 8 z" fill="#1E5B40" opacity=".55" transform="translate(2,-2) scale(.96)"/>
  </g>
  <path d="M84 158 h52 l-6 24 a6 6 0 0 1 -6 5 h-28 a6 6 0 0 1 -6 -5 z" fill="#2A1650" stroke="rgba(255,255,255,.16)"/>
  <rect x="176" y="140" width="58" height="10" rx="3.5" fill="#DB2777"/>
  <rect x="180" y="150" width="52" height="10" rx="3.5" fill="#2563EB"/>
  <ellipse cx="212" cy="146" rx="52" ry="14" fill="url(#sdGlow)"/>
  <g class="sd-neon-heart">
    <path transform="translate(181,64) scale(2.6)" fill="rgba(255,110,180,.13)" stroke="#FF8AC2" stroke-width="1.15" stroke-linejoin="round" d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>
  </g>
  <rect x="196" y="128" width="34" height="7" rx="3" fill="#7C3AED"/>
  <rect x="188" y="135" width="48" height="7" rx="3" fill="#9333EA"/>
</svg>`;

function openStudyDateModal(opts = {}) {
  const div = document.createElement("div");
  div.className = "sd-overlay";
  let themeKey = opts.theme || null;
  let mins = 50;
  const theme0 = SD_THEMES.find(t => t.key === themeKey);
  div.innerHTML = `
  <div class="sd-modal">
    <div class="row" style="align-items:flex-start">
      <h3 style="margin:0" class="grow">Create Study Date 💜</h3>
      <button class="secondary" id="sdm-close" aria-label="Close">${icon("x", 16)}</button>
    </div>
    <label class="sd-lab">Title</label>
    <input id="sdm-name" placeholder="e.g. DSA Revision Session" value="${theme0 ? esc(theme0.label) : esc(opts.name || "")}">
    <label class="sd-lab">Subject (optional)</label>
    <input id="sdm-subject" placeholder="e.g. DSA" value="${theme0 ? esc(theme0.subject) : ""}">
    <div class="row">
      <div class="grow"><label class="sd-lab">Date</label><input id="sdm-date" type="date" value="${opts.date || ""}"></div>
      <div class="grow"><label class="sd-lab">Time</label><input id="sdm-time" type="time" value="19:00"></div>
    </div>
    <label class="sd-lab">Duration</label>
    <div class="sd-mins">${[25, 50, 90, 120].map(m => `<button type="button" class="sd-min-chip ${m === 50 ? "on" : ""}" data-mins="${m}">${m} min</button>`).join("")}</div>
    <label class="sd-lab">Theme</label>
    <div class="sd-theme-grid" id="sdm-themes">
      ${SD_THEMES.map(t => `<button type="button" class="sd-theme-pick ${t.key === themeKey ? "on" : ""}" data-theme="${t.key}"><span class="sd-theme-dot" style="background:${t.grad}"></span>${icon(t.icon, 15)} ${t.label}</button>`).join("")}
    </div>
    <label class="sd-lab">Message for your partner (optional)</label>
    <input id="sdm-msg" placeholder="Bring your notes!">
    <button class="cta-big" id="sdm-create" style="margin-top:16px">Create Study Date</button>
    <p class="small muted" style="text-align:center;margin:10px 0 0">Leave the date empty for an instant date — the room opens right away.</p>
  </div>`;
  document.body.appendChild(div);
  const close = () => div.remove();
  div.querySelector("#sdm-close").onclick = close;
  div.addEventListener("click", (e) => { if (e.target === div) close(); });
  div.querySelectorAll(".sd-min-chip").forEach(c => c.onclick = () => { mins = Number(c.dataset.mins); div.querySelectorAll(".sd-min-chip").forEach(x => x.classList.toggle("on", x === c)); });
  div.querySelectorAll(".sd-theme-pick").forEach(b => b.onclick = () => {
    themeKey = themeKey === b.dataset.theme ? null : b.dataset.theme;
    div.querySelectorAll(".sd-theme-pick").forEach(x => x.classList.toggle("on", x.dataset.theme === themeKey));
    const t = SD_THEMES.find(x => x.key === themeKey);
    if (t) {
      const nameEl = div.querySelector("#sdm-name"), subjEl = div.querySelector("#sdm-subject");
      if (!nameEl.value) nameEl.value = t.label;
      if (!subjEl.value) subjEl.value = t.subject;
    }
  });
  if (opts.focus === "date") setTimeout(() => div.querySelector("#sdm-date").focus(), 60);
  if (opts.focus === "time") setTimeout(() => div.querySelector("#sdm-time").focus(), 60);
  if (opts.focus === "theme") setTimeout(() => { const g = div.querySelector("#sdm-themes"); g.scrollIntoView({ block: "center" }); g.classList.add("pulse"); }, 60);
  div.querySelector("#sdm-create").onclick = async () => {
    try {
      const dateVal = div.querySelector("#sdm-date").value;
      const timeVal = div.querySelector("#sdm-time").value || "19:00";
      const room = await api("/api/rooms", { method: "POST", body: JSON.stringify({
        name: div.querySelector("#sdm-name").value || "Study Date",
        subject_name: div.querySelector("#sdm-subject").value,
        scheduled_at: dateVal ? `${dateVal}T${timeVal}` : null,
        expected_minutes: mins,
        message: div.querySelector("#sdm-msg").value,
      })});
      sdSetTheme(room.id, themeKey);
      close();
      if (dateVal) { toast("Study Date scheduled ✔"); render(); }
      else { currentRoom = room.id; render(); }
    } catch (e) { toast(e.message); }
  };
}

function sdJoin(id) { currentRoom = Number(id); render(); }

function paintSdRooms() {
  const el = $("#sd-allrooms");
  if (!el) return;
  const next = sdNextRoom();
  const others = sdState.rooms.filter(r => !next || r.id !== next.id);
  el.innerHTML = sdState.showAll
    ? (others.map(r => {
        const th = sdThemeOf(r.id); const w = sdRoomWhen(r);
        return `<div class="list-row"><span><b>${esc(r.name)}</b> ${r.subject_name ? "· " + esc(r.subject_name) : ""}<br>
        <span class="small muted">${r.scheduled_at ? w.toLocaleString() : "Instant"} · ${r.expected_minutes} min ${th ? "· " + esc(th.label) : ""}</span></span>
        <button data-join="${r.id}">Open room</button></div>`;
      }).join("") || `<p class="muted small">No other rooms yet.</p>`)
    : "";
  el.querySelectorAll("[data-join]").forEach(b => b.onclick = () => sdJoin(b.dataset.join));
}

function sdNextRoom() {
  const now = Date.now() - 15 * 60000;
  const up = sdState.rooms.filter(r => r.scheduled_at && new Date(r.scheduled_at).getTime() >= now)
    .sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
  return up[0] || sdState.rooms[0] || null;
}

function paintSdCal() {
  const grid = $("#sd-cal-grid");
  if (!grid) return;
  const cur = sdState.cal, y = cur.getFullYear(), m = cur.getMonth();
  $("#sd-cal-title").textContent = cur.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const roomDays = {};
  sdState.rooms.forEach(r => { const k = sdDayKey(sdRoomWhen(r)); (roomDays[k] = roomDays[k] || []).push(r); });
  const startDay = new Date(y, m, 1).getDay();
  const days = new Date(y, m + 1, 0).getDate();
  const todayK = sdDayKey(new Date());
  let cells = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(d => `<span class="sd-cal-dow">${d}</span>`).join("");
  for (let i = 0; i < startDay; i++) cells += `<span></span>`;
  for (let d = 1; d <= days; d++) {
    const k = sdDayKey(new Date(y, m, d));
    cells += `<button type="button" class="sd-cal-day ${k === todayK ? "today" : ""} ${sdState.sel === k ? "sel" : ""}" data-day="${k}">${d}${roomDays[k] ? "<i></i>" : ""}</button>`;
  }
  grid.innerHTML = cells;
  grid.querySelectorAll("[data-day]").forEach(b => b.onclick = () => { sdState.sel = b.dataset.day; paintSdCal(); });
  const list = $("#sd-day-list");
  if (list) {
    const dayRooms = sdState.sel ? (roomDays[sdState.sel] || []) : [];
    list.innerHTML = !sdState.sel ? "" : dayRooms.length
      ? dayRooms.map(r => `<div class="list-row"><span><b>${esc(r.name)}</b><br><span class="small muted">${sdFmtTime(sdRoomWhen(r))} · ${r.expected_minutes} min</span></span><button data-join="${r.id}">Join</button></div>`).join("")
      : `<p class="small muted" style="margin:8px 0 0">No study dates this day. <button class="linklike" id="sd-day-add">Plan one →</button></p>`;
    list.querySelectorAll("[data-join]").forEach(b => b.onclick = () => sdJoin(b.dataset.join));
    const add = list.querySelector("#sd-day-add");
    if (add) add.onclick = () => openStudyDateModal({ date: sdState.sel });
  }
}

async function vStudyDate() {
  shell(`<h1>Study Date</h1><div class="card">Loading…</div>`);
  const [rooms, sessions, plant] = await Promise.all([api("/api/rooms"), api("/api/sessions"), api("/api/plant")]);
  if (currentRoom) {
    const room = rooms.find(r => r.id === currentRoom);
    if (room) return vRoom(room);
    currentRoom = null;
  }
  sdState.rooms = rooms; sdState.sessions = sessions; sdState.plant = plant;
  if (!sdState.cal) { const n = new Date(); sdState.cal = new Date(n.getFullYear(), n.getMonth(), 1); }
  const partner = me.partner;
  const next = sdNextRoom();
  const nextTheme = next ? sdThemeOf(next.id) : null;
  const nw = next ? sdRoomWhen(next) : null;
  const nEnd = next ? new Date(nw.getTime() + (next.expected_minutes || 50) * 60000) : null;
  /* honest stats, this month, from real rooms + sessions */
  const nowD = new Date();
  const inMonth = (iso) => { const d = new Date(iso); return d.getFullYear() === nowD.getFullYear() && d.getMonth() === nowD.getMonth(); };
  const monthSessions = sessions.filter(s => inMonth(s.started_at));
  const together = monthSessions.filter(s => s.session_type === "Study Date");
  const sharePct = monthSessions.length ? Math.round((together.length / monthSessions.length) * 100) : 0;
  const togetherSecs = together.reduce((a, s) => a + (s.duration_seconds || 0), 0);
  const togetherLabel = togetherSecs >= 3600 ? (togetherSecs / 3600).toFixed(1) + "h" : Math.round(togetherSecs / 60) + "m";
  const totalDates = rooms.filter(r => inMonth(r.scheduled_at || r.created_at)).length;
  const C = 213.63;
  const memories = sessions.filter(s => s.session_type === "Study Date").slice(0, 5);
  const roomName = (id) => { const r = rooms.find(x => x.id === id); return r ? r.name : null; };
  shell(`
  <div class="sd-page">
    <section class="sd-hero">
      <div class="sd-hero-text">
        <h1>${icon("studydate", 30)} Study Date</h1>
        <p>Plan special study sessions with your partner. 💜</p>
      </div>
      ${SD_SCENE}
    </section>
    ${partnerBanner()}
    <section class="sd-banner">
      <div class="sd-avatars"><span class="sd-av me">${sdInitial(me.user.name)}</span><span class="sd-av pa">${partner ? sdInitial(partner.name) : "?"}</span></div>
      <div class="grow">
        <b>${partner ? "Study together, grow together!" : "Study dates are better together"}</b>
        <div class="small muted">${partner ? `Plan your next study date with ${esc(partner.name)} and make it count.` : "Connect your partner to plan study dates together — or start a solo room now."}</div>
      </div>
      <button class="sd-cta" id="sd-create-btn">Create Study Date →</button>
    </section>
    <section class="sd-tiles">
      <button class="sd-tile" id="sd-tile-date"><span class="sd-tile-ic">${icon("calendar", 20)}</span><b>Pick a Date</b><span>Choose when to study</span></button>
      <button class="sd-tile" id="sd-tile-time"><span class="sd-tile-ic">${icon("tracker", 20)}</span><b>Set Time</b><span>Set your study slot</span></button>
      <button class="sd-tile" id="sd-tile-meeting"><span class="sd-tile-ic">${icon("video", 20)}</span><b>Add Meeting</b><span>Start a study call now</span></button>
      <button class="sd-tile" id="sd-tile-theme"><span class="sd-tile-ic">${icon("ai", 20)}</span><b>Add Theme</b><span>Make it special</span></button>
    </section>
    <section class="card sd-upcoming">
      <div class="row"><h3 style="margin:0" class="grow">⭐ Upcoming Study Date</h3><button class="linklike" id="sd-viewall">${sdState.showAll ? "Hide" : "View All →"}</button></div>
      ${next ? `
      <div class="sd-next" ${nextTheme ? `style="--sdgrad:${nextTheme.grad}"` : ""}>
        <div class="sd-dateblock"><span>${nw.toLocaleDateString("en-US", { month: "short" }).toUpperCase()}</span><b>${nw.getDate()}</b><span>${nw.toLocaleDateString("en-US", { weekday: "short" })}</span></div>
        <div class="grow">
          <div class="sd-next-name">${esc(next.name)} 💜 ${next.subject_name ? `<span class="badge">${esc(next.subject_name)}</span>` : ""} <span class="badge">Together</span></div>
          <div class="small muted" style="margin-top:5px">🕖 ${next.scheduled_at ? `${sdFmtTime(nw)} – ${sdFmtTime(nEnd)}` : "Instant room · join anytime"} · 📍 Online ${nextTheme ? "· " + esc(nextTheme.label) : ""}</div>
          ${next.message ? `<div class="small" style="margin-top:4px">“${esc(next.message)}”</div>` : ""}
        </div>
        <button class="sd-join" data-join="${next.id}">▶ Join Room</button>
      </div>` : `<p class="muted">No study dates yet — create your first one above. 💜</p>`}
      <div id="sd-allrooms" style="margin-top:10px"></div>
    </section>
    <div class="sd-grid2">
      <section class="card sd-cal">
        <div class="row"><h3 style="margin:0" class="grow">Study Dates Calendar</h3>
          <button class="secondary" id="sd-cal-prev">${icon("chevronL", 15)}</button>
          <b id="sd-cal-title" style="min-width:130px;text-align:center"></b>
          <button class="secondary" id="sd-cal-next">${icon("chevron", 15)}</button></div>
        <div class="sd-cal-grid" id="sd-cal-grid"></div>
        <div id="sd-day-list"></div>
      </section>
      <section class="card sd-stats">
        <div class="row"><h3 style="margin:0" class="grow">📊 Study Date Stats</h3><span class="badge">This Month</span></div>
        <div class="sd-stats-main">
          <div class="sd-donut">
            <svg viewBox="0 0 84 84">
              <circle cx="42" cy="42" r="34" fill="none" stroke="rgba(255,255,255,.13)" stroke-width="9"/>
              ${sharePct > 0 ? `<circle cx="42" cy="42" r="34" fill="none" stroke="url(#sdDonutGrad)" stroke-width="9" stroke-linecap="round" stroke-dasharray="${C}" stroke-dashoffset="${(C * (1 - sharePct / 100)).toFixed(1)}" transform="rotate(-90 42 42)"/>` : ""}
              <defs><linearGradient id="sdDonutGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#A78BFA"/><stop offset=".55" stop-color="#60A5FA"/><stop offset="1" stop-color="#F0A6CA"/></linearGradient></defs>
            </svg>
            <div class="sd-donut-c"><span class="sd-donut-heart">${icon("studydate", 13)}</span><b>${sharePct}%</b><span>together</span></div>
          </div>
          <div class="sd-stat-rows">
            <div class="sd-stat"><span class="sd-stat-ic pink">${icon("studydate", 17)}</span><div><b>${totalDates}</b><span>Total Dates</span></div></div>
            <div class="sd-stat"><span class="sd-stat-ic violet">${icon("tracker", 17)}</span><div><b>${togetherLabel}</b><span>Together</span></div></div>
            <div class="sd-stat"><span class="sd-stat-ic green">${icon("journey", 17)}</span><div><b>${plant.connected ? esc(plant.stage) : "—"}</b><span>${plant.connected ? `Study Couple · ${plant.energy} energy` : "Connect a partner to grow your plant"}</span></div></div>
          </div>
        </div>
        <p class="sd-tip">💡 A perfect study date is the perfect blend of focus and fun! ✨</p>
      </section>
    </div>
    <section class="card sd-themes">
      <div class="row"><h3 style="margin:0" class="grow">🔥 Popular Themes</h3><span class="small muted">Tap one to plan with it</span></div>
      <div class="sd-theme-chips">
        ${SD_THEMES.slice(0, 5).map(t => `<button class="sd-theme-chip" data-theme="${t.key}"><span class="sd-theme-dot" style="background:${t.grad}"></span>${icon(t.icon, 15)} ${t.label}</button>`).join("")}
      </div>
    </section>
    <section class="card sd-memories">
      <h3 style="margin-top:0">🕰️ Session Memories</h3>
      ${memories.map(s => `<div class="list-row"><span><b>${esc(roomName(s.room_id) || s.subject_name || "Study Date")}</b><br><span class="small muted">${new Date(s.started_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })} · ${esc(s.subject_name || "Together")}</span></span><span class="badge">${fmtHMS(s.duration_seconds)}</span></div>`).join("") || `<p class="muted small">No study dates yet — your finished dates will live here as memories.</p>`}
    </section>
  </div>`);
  wirePartnerBanner();
  paintSdRooms();
  paintSdCal();
  $("#sd-create-btn").onclick = () => openStudyDateModal();
  $("#sd-tile-date").onclick = () => openStudyDateModal({ focus: "date", date: sdDayKey(new Date()) });
  $("#sd-tile-time").onclick = () => openStudyDateModal({ focus: "time", date: sdDayKey(new Date()) });
  $("#sd-tile-theme").onclick = () => openStudyDateModal({ focus: "theme" });
  $("#sd-tile-meeting").onclick = async () => {
    try {
      const room = await api("/api/rooms", { method: "POST", body: JSON.stringify({ name: "Study Date", expected_minutes: 50 }) });
      toast("Instant Study Date created 🎥");
      currentRoom = room.id; render();
    } catch (e) { toast(e.message); }
  };
  const va = $("#sd-viewall");
  if (va) va.onclick = () => { sdState.showAll = !sdState.showAll; va.textContent = sdState.showAll ? "Hide" : "View All →"; paintSdRooms(); };
  document.querySelectorAll(".sd-upcoming [data-join]").forEach(b => b.onclick = () => sdJoin(b.dataset.join));
  $("#sd-cal-prev").onclick = () => { sdState.cal = new Date(sdState.cal.getFullYear(), sdState.cal.getMonth() - 1, 1); paintSdCal(); };
  $("#sd-cal-next").onclick = () => { sdState.cal = new Date(sdState.cal.getFullYear(), sdState.cal.getMonth() + 1, 1); paintSdCal(); };
  document.querySelectorAll(".sd-theme-chip").forEach(c => c.onclick = () => openStudyDateModal({ theme: c.dataset.theme }));
}


async function vRoom(room) {
  shell(`<h1>${esc(room.name)}</h1><div class="card">Loading room…</div>`);
  const [tokenInfo, workspace] = await Promise.all([
    api(`/api/rooms/${room.id}/token`, { method: "POST" }),
    api(`/api/rooms/${room.id}/workspace`),
  ]);
  const myInitial = sdInitial(me.user.name);
  const paInitial = me.partner ? sdInitial(me.partner.name) : "?";
  shell(`
  <div class="room-shell" id="room-shell">
  <div class="rm-head">
    <button class="secondary" id="room-back">← All rooms</button>
    <h1 class="rm-title">${esc(room.name)}</h1>
    <span class="badge">${room.silent_mode ? "🤫 Silent mode on" : "Silent mode off"}</span>
    <span class="rm-pills">
      <span class="rm-pill" id="rm-pill-video"><i class="rm-dot"></i><span>Video off</span></span>
      <span class="rm-pill" id="rm-pill-mic"><i class="rm-dot"></i><span>Mic off</span></span>
    </span>
  </div>
  <div class="card room-together">
    <div class="sd-avatars"><span class="sd-av me">${myInitial}</span><span class="sd-av pa">${paInitial}</span></div>
    <div class="grow">
      <b>${esc(me.user.name)} & ${me.partner ? esc(me.partner.name) : "your partner"}</b>
      <div class="small muted" id="room-presence">${me.partner ? `Just you here for now — ${esc(me.partner.name)} can join from their Study Date page.` : "Connect a partner to study together."}</div>
    </div>
  </div>
  <div class="room-amb">
    <span class="small muted">Ambience</span>
    ${[["nebula", "🌌 Nebula"], ["rain", "🌧 Rain"], ["library", "📚 Library"], ["fireplace", "🔥 Fireplace"], ["lofi", "🎧 Lo-fi"]].map(([k, l]) => `<button type="button" class="room-amb-chip" data-amb-chip="${k}">${l}</button>`).join("")}
  </div>
  <div class="rm-grid">
    <div class="rm-main">
      <section class="card rm-stage-card" id="rm-stage-card" data-amb="nebula">
        <div class="rm-vid-head"><h3 style="margin:0">Video</h3><span class="rm-conn" id="rm-conn">● Camera off</span></div>
        <div class="rm-tiles" id="rm-tiles">
          <div class="rm-tile rm-tile-local">
            <div class="rm-media" id="lk-local"></div>
            <div class="rm-placeholder" id="rm-local-ph"><span class="rm-ph-av">${myInitial}</span><span>Your camera is off</span></div>
            <div class="rm-tag"><span class="rm-tag-av">${myInitial}</span><span class="rm-tag-name">${esc(me.user.name)}</span><span class="rm-live" id="rm-local-live" hidden>● LIVE</span></div>
            <div class="rm-tile-btns">
              <button class="rm-tile-btn" id="rm-pin-local" title="Pin my video — make it the large one">${icon("pin", 15)}</button>
              <button class="rm-tile-btn" id="rm-pip-local" title="Pop my video out in picture-in-picture">${icon("pip", 15)}</button>
            </div>
          </div>
          <div class="rm-tile rm-tile-remote">
            <div class="rm-media" id="lk-remote"></div>
            <div class="rm-placeholder" id="rm-remote-ph"><span class="rm-ph-av">${paInitial}</span><span>${me.partner ? `${esc(me.partner.name)} hasn't joined yet` : "No partner connected"}</span></div>
            <div class="rm-tag"><span class="rm-tag-av">${paInitial}</span><span class="rm-tag-name">${me.partner ? esc(me.partner.name) : "Partner"}</span><span class="rm-live" id="rm-remote-live" hidden>● LIVE</span></div>
            <div class="rm-tile-btns">
              <button class="rm-tile-btn" id="rm-pin-remote" title="Pin partner's video — make it the large one">${icon("pin", 15)}</button>
              <button class="rm-tile-btn" id="rm-pip-remote" title="Pop partner's video out in picture-in-picture">${icon("pip", 15)}</button>
            </div>
          </div>
        </div>
        <div class="rm-share" id="rm-share" hidden>
          <div class="rm-share-head">
            <span class="rm-share-label" id="rm-share-label"></span>
            <button class="rm-tile-btn" id="rm-share-pip" title="Pop the shared screen out in picture-in-picture">${icon("pip", 15)}</button>
          </div>
          <div class="rm-media rm-share-media" id="lk-screen-share"></div>
        </div>
        ${tokenInfo.configured
          ? `<div class="rm-joinrow" id="rm-joinrow">
               <button id="lk-join">${icon("video", 16)} Join with camera & mic</button>
               <p class="small muted" style="margin:8px 0 0">Camera and mic stay off until you join. Sharing uses your browser's own permission prompt — nothing is ever captured silently.</p>
             </div>
             <div class="rm-controls" id="rm-controls" hidden>
               <button class="rm-ctl" id="lk-mic" title="Mute or unmute">${icon("mic", 20)}</button>
               <button class="rm-ctl" id="lk-cam" title="Camera on or off">${icon("video", 20)}</button>
               <button class="rm-ctl" id="lk-screen" title="Share your screen">${icon("monitor", 20)}</button>
               <button class="rm-leave" id="lk-leave">${icon("phone", 16)} Leave Call</button>
             </div>`
          : `<p class="small" style="color:var(--warning)">${esc(tokenInfo.message || "Video pending — LiveKit is not configured on this server.")}</p>
             <p class="small muted">Everything else in this room works now: chat, shared Pomodoro, notes and whiteboard.</p>`}
      </section>
      <section class="card rm-pomo">
        <div class="rm-pomo-top">
          <span class="rm-pomo-label">⏱ Shared Pomodoro · <span class="rm-pomo-state" id="rm-pomo-state">No focus session running</span></span>
          <select id="room-pomo" style="width:118px"><option value="25/5">25 / 5</option><option value="50/10">50 / 10</option><option value="90/15">90 / 15</option></select>
        </div>
        <div class="rm-pomo-time" id="rm-pomo-time">--:--</div>
        <div class="rm-pomo-bar"><i id="rm-pomo-fill"></i></div>
        <div class="row" style="flex-wrap:wrap">
          <button id="room-pomo-start">Start focus session together</button>
          <button class="secondary" id="rm-pomo-pause" hidden>⏸ Pause</button>
          <button class="danger" id="rm-pomo-end" hidden>End session</button>
        </div>
        <div id="room-active" class="small" style="margin-top:8px"></div>
        <div class="rm-silent-row">
          <span>🤫 Silent Study Mode</span>
          <button class="rm-switch ${room.silent_mode ? "on" : ""}" id="room-silent" role="switch" aria-checked="${room.silent_mode}" aria-label="Silent study mode"><i></i></button>
        </div>
      </section>
    </div>
    <div class="rm-side">
      <section class="card rm-chat-card">
        <div class="rm-stage-head"><h3 style="margin:0">Live chat</h3><span class="rm-conn ok">● Live</span></div>
        <div class="rm-chat-msgs" id="chat-box"></div>
        <div class="row rm-reactions">
          ${["❤️","👍","☕","🔥","📚","✨"].map(e => `<button class="secondary" data-react="${e}">${e}</button>`).join("")}
        </div>
        <div class="row" style="margin-top:8px">
          <button class="secondary rm-emoji-btn" id="chat-emoji" title="Emoji">${icon("smile", 19)}</button>
          <input id="chat-input" placeholder="Message…" class="grow">
          <button id="chat-send">Send</button>
        </div>
        <div class="emoji-panel" id="emoji-panel" hidden>
          <input id="emoji-search" placeholder="Search emoji" autocomplete="off">
          <div class="emoji-grid" id="emoji-grid"></div>
        </div>
      </section>
      <section class="card rm-notes">
        <h3 style="margin-top:0">Shared notes</h3>
        <textarea id="room-notes" rows="6" placeholder="Notes you both can edit…">${esc(workspace.notes || "")}</textarea>
        <div style="height:8px"></div><button id="notes-save">Save notes</button>
      </section>
    </div>
  </div>
  <section class="card rm-board">
    <h3 style="margin-top:0">Whiteboard</h3>
    <canvas class="whiteboard" id="wb" width="640" height="360"></canvas>
    <div class="row" style="margin-top:8px">
      <button class="secondary" id="wb-save">Save board</button>
      <button class="danger" id="wb-clear">Clear board</button>
    </div>
  </section>
  </div>`);
  $("#room-back").onclick = () => { currentRoom = null; render(); };
  /* Together bar: ambience picker (tints the stage), presence, call state. */
  const roomShellEl = $("#room-shell");
  const stageCard = $("#rm-stage-card");
  const setPresence = (t) => { const el = $("#room-presence"); if (el) el.textContent = t; };
  const ambFromTheme = { dsa: "nebula", maths: "library", project: "lofi", revision: "fireplace", fun: "rain", nebula: "nebula" };
  let ambSaved = null, themeSaved = null;
  try { ambSaved = localStorage.getItem("duora_amb_room_" + room.id); themeSaved = localStorage.getItem("duora_theme_room_" + room.id); } catch (_) {}
  const setAmb = (a) => {
    if (stageCard) stageCard.dataset.amb = a;
    document.querySelectorAll("[data-amb-chip]").forEach(c => c.classList.toggle("on", c.dataset.ambChip === a));
    try { localStorage.setItem("duora_amb_room_" + room.id, a); } catch (_) {}
  };
  setAmb(ambSaved || ambFromTheme[themeSaved] || "nebula");
  document.querySelectorAll("[data-amb-chip]").forEach(c => c.onclick = () => setAmb(c.dataset.ambChip));
  /* Call state: pills, connection line, placeholders. */
  let inCall = false, remoteIn = false, micOn = true, camOn = true;
  const paintCall = () => {
    const pv = $("#rm-pill-video"), pm = $("#rm-pill-mic"), conn = $("#rm-conn");
    if (pv) { pv.querySelector("span").textContent = inCall && camOn ? "Video on" : "Video off"; pv.classList.toggle("on", inCall && camOn); }
    if (pm) { pm.querySelector("span").textContent = inCall && micOn ? "Mic on" : "Mic off"; pm.classList.toggle("on", inCall && micOn); }
    if (conn) conn.textContent = !inCall ? "● Camera off"
      : remoteIn ? "● 2 participants · Connected" : "● 1 participant · Waiting for partner";
    const jl = $("#rm-local-live"), rl = $("#rm-remote-live");
    if (jl) jl.hidden = !(inCall && camOn);
    if (rl) rl.hidden = !remoteIn;
    const lph = $("#rm-local-ph"), rph = $("#rm-remote-ph");
    if (lph) lph.style.display = inCall && camOn ? "none" : "";
    if (rph) rph.style.display = remoteIn ? "none" : "";
    const jr = $("#rm-joinrow"), ct = $("#rm-controls");
    if (jr) jr.hidden = inCall;
    if (ct) ct.hidden = !inCall;
    const mic = $("#lk-mic"), cam = $("#lk-cam");
    if (mic) { mic.classList.toggle("off", inCall && !micOn); mic.classList.toggle("live", inCall && micOn); }
    if (cam) { cam.classList.toggle("off", inCall && !camOn); cam.classList.toggle("live2", inCall && camOn); }
    if (conn) conn.classList.toggle("ok", inCall && remoteIn);
  };
  paintCall();
  /* Pin, picture-in-picture and the Zoom-style screen-share layout.
     Pin is single-select: one video pinned at a time (tap again to
     unpin). A pinned video goes large with the other as a small floating
     cutout; while a screen is shared the shared screen stays large and
     the pin only highlights one of the two small video cutouts. */
  let pinned = null, sharing = null;
  const setPin = (who) => {
    pinned = pinned === who ? null : who;
    const tiles = $("#rm-tiles");
    if (tiles) { if (pinned) tiles.dataset.pinned = pinned; else delete tiles.dataset.pinned; }
    const pl = $("#rm-pin-local"), pr = $("#rm-pin-remote");
    if (pl) pl.classList.toggle("on", pinned === "local");
    if (pr) pr.classList.toggle("on", pinned === "remote");
  };
  const setSharing = (info) => {
    sharing = info;
    const stage = $("#rm-stage-card"), share = $("#rm-share");
    if (share) share.hidden = !info;
    if (stage) stage.classList.toggle("rm-sharing", !!info);
    const lbl = $("#rm-share-label");
    if (lbl) lbl.textContent = info
      ? (info.who === "me" ? "You are sharing your screen" : `${info.name} is sharing their screen`)
      : "";
    const sb = $("#lk-screen");
    if (sb) sb.classList.toggle("live2", !!(info && info.who === "me"));
    if (!info) { const s = $("#lk-screen-share"); if (s) s.innerHTML = ""; }
  };
  const pipVideo = async (el) => {
    if (!el) { toast("There's no video to pop out yet — turn the camera on first"); return; }
    if (document.pictureInPictureElement === el) {
      try { await document.exitPictureInPicture(); } catch (_) {}
      return;
    }
    if (!("requestPictureInPicture" in el)) { toast("Picture-in-picture isn't supported in this browser"); return; }
    if (!el.srcObject) { toast("There's no video to pop out yet — turn the camera on first"); return; }
    try { await el.play(); await el.requestPictureInPicture(); }
    catch (e) { toast("Couldn't pop out the video: " + e.message); }
  };
  $("#rm-pin-local").onclick = () => setPin("local");
  $("#rm-pin-remote").onclick = () => setPin("remote");
  $("#rm-pip-local").onclick = () => pipVideo($("#lk-local video"));
  $("#rm-pip-remote").onclick = () => pipVideo($("#lk-remote video"));
  $("#rm-share-pip").onclick = () => pipVideo($("#lk-screen-share video"));
  /* Shared Pomodoro bar. */
  let roomSession = null, rmTotalSec = 0;
  const paintRoomTimer = () => {
    const timeEl = $("#rm-pomo-time"), stateEl = $("#rm-pomo-state"), fill = $("#rm-pomo-fill");
    const startBtn = $("#room-pomo-start"), pauseBtn = $("#rm-pomo-pause"), endBtn = $("#rm-pomo-end");
    if (!timeEl) return;
    if (!roomSession) {
      timeEl.textContent = "--:--";
      stateEl.textContent = "No focus session running";
      if (fill) fill.style.width = "0%";
      if (startBtn) startBtn.hidden = false;
      if (pauseBtn) pauseBtn.hidden = true;
      if (endBtn) endBtn.hidden = true;
      return;
    }
    const elapsed = sessionElapsed(roomSession);
    timeEl.textContent = fmtHMS(elapsed) + (rmTotalSec ? " / " + fmtHMS(rmTotalSec) : "");
    stateEl.textContent = roomSession.status === "paused" ? "Focus Session Paused" : "Focus Session Active";
    if (fill) fill.style.width = rmTotalSec ? Math.min(100, 100 * elapsed / rmTotalSec) + "%" : "0%";
    if (startBtn) startBtn.hidden = true;
    if (pauseBtn) { pauseBtn.hidden = false; pauseBtn.textContent = roomSession.status === "paused" ? "▶ Resume" : "⏸ Pause"; }
    if (endBtn) endBtn.hidden = false;
  };
  const loadRoomSession = async () => {
    try {
      const a = await api("/api/sessions/active");
      // The backend relabels preset sessions as "Pomodoro", so a room
      // session is recognised by its room_id, not its type.
      roomSession = a && (a.room_id === room.id || a.session_type === "Study Date") ? a : null;
      if (roomSession) {
        try { rmTotalSec = Number(localStorage.getItem("duora_rpt_" + roomSession.id)) || 0; } catch (_) { rmTotalSec = 0; }
      }
    } catch (_) { roomSession = null; }
    paintRoomTimer();
  };
  loadRoomSession();
  const roomTimerIv = setInterval(() => {
    if (!roomShellEl || !document.body.contains(roomShellEl)) { clearInterval(roomTimerIv); return; }
    paintRoomTimer();
  }, 1000);
  // chat — fixed-height scroll area. Sending is optimistic: the message
  // paints instantly and the 3s poll reconciles it with the server copy
  // (pending copies are dropped once the server echoes them back).
  let lastMsgs = [], pendingMsgs = [];
  const renderChat = (msgs) => {
    const box = $("#chat-box");
    if (!box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 90;
    pendingMsgs = pendingMsgs.filter(p => !msgs.some(m =>
      m.user_id === me.user.id && m.kind === p.kind && m.text === p.text &&
      new Date(m.created_at).getTime() > p.ts - 8000));
    const all = msgs.concat(pendingMsgs.map(p => ({
      user_id: me.user.id, author: me.user.name, text: p.text, kind: p.kind,
      created_at: new Date(p.ts).toISOString(), pending: true,
    })));
    box.innerHTML = all.map(m => m.kind === "reaction"
      ? `<div class="chatmsg ${m.user_id === me.user.id ? "mine" : ""}" style="font-size:20px">${esc(m.text)}</div>`
      : `<div class="chatmsg ${m.user_id === me.user.id ? "mine" : ""}"${m.pending ? ' style="opacity:.6"' : ""}><b>${esc(m.author)}</b> · <span class="small">${new Date(m.created_at).toLocaleTimeString()}</span><br>${esc(m.text)}</div>`).join("");
    if (nearBottom) box.scrollTop = box.scrollHeight;
  };
  const loadChat = async () => {
    try { lastMsgs = await api(`/api/rooms/${room.id}/chat`); renderChat(lastMsgs); } catch (_) {}
  };
  await loadChat();
  { const box = $("#chat-box"); if (box) box.scrollTop = box.scrollHeight; }
  chatInterval = setInterval(loadChat, 3000);
  const sendChat = async (text, kind = "text") => {
    if (!text) return;
    const p = { text, kind, ts: Date.now() };
    pendingMsgs.push(p);
    renderChat(lastMsgs);
    { const box = $("#chat-box"); if (box) box.scrollTop = box.scrollHeight; }
    if (kind === "text") $("#chat-input").value = "";
    try {
      await api(`/api/rooms/${room.id}/chat`, { method: "POST", body: JSON.stringify({ text, kind }) });
      loadChat();
    } catch (e) {
      pendingMsgs = pendingMsgs.filter(x => x !== p);
      renderChat(lastMsgs);
      toast("Message failed: " + e.message);
    }
  };
  $("#chat-send").onclick = () => sendChat($("#chat-input").value.trim());
  $("#chat-input").onkeydown = (e) => { if (e.key === "Enter") sendChat($("#chat-input").value.trim()); };
  document.querySelectorAll("[data-react]").forEach(b => b.onclick = () => sendChat(b.dataset.react, "reaction"));
  // Emoji picker (WhatsApp-style): search + grid, inserts at the cursor.
  const EMOJIS = [
    ["😀","grinning happy smile"],["😁","beaming smile teeth"],["😂","joy laugh tears"],["🤣","rofl laughing"],["😊","blush smile happy"],["😍","heart eyes love"],["😘","kiss blowing"],["😎","cool sunglasses"],["🤩","star struck wow"],["🥳","party celebrate"],["😴","sleepy tired"],["🤯","mind blown explode"],["🥺","pleading puppy eyes"],["😢","cry sad tear"],["😭","sob crying loud"],["😅","sweat smile relief"],["🙂","slight smile"],["🙃","upside down silly"],["😉","wink"],["😋","yum tasty food"],["🤓","nerd glasses geek"],["🧐","monocle curious"],["😇","angel innocent halo"],["🥰","in love hearts"],["😌","relieved calm"],["🤔","thinking hmm"],["🤨","raised eyebrow sceptical"],["😐","neutral straight"],["🙄","eye roll annoyed"],["😬","grimace awkward"],["🤐","zipper mouth secret"],["😷","mask sick"],["🤒","thermometer ill"],["😈","devil purple evil"],["💀","skull dead"],["👻","ghost"],["🤖","robot"],["🎃","pumpkin halloween"],
    ["👍","thumbs up yes ok"],["👎","thumbs down no"],["👏","clap applause bravo"],["🙌","raised hands celebrate"],["🙏","pray please thanks folded"],["💪","muscle strong flex"],["🤝","handshake deal together"],["✌️","peace victory"],["🤞","fingers crossed luck"],["👌","ok perfect"],["👋","wave hello hi bye"],["🫡","salute respect"],["🤙","call me hang loose"],["🖐️","hand raised stop"],["✋","hand stop high five"],["👊","fist bump power"],["🫶","heart hands love"],["❤️","red heart love"],["🧡","orange heart"],["💛","yellow heart"],["💚","green heart"],["💙","blue heart"],["💜","purple heart"],["🖤","black heart"],["🤍","white heart"],["💔","broken heart sad"],["💕","two hearts"],["💖","sparkling heart"],["💯","hundred perfect score"],["🔥","fire hot lit"],["⭐","star"],["🌟","glowing star"],["✨","sparkles magic"],["💡","idea bulb light"],["🎯","target goal dart"],["🏆","trophy win champion"],["🥇","gold medal first"],["🎉","party popper celebrate"],["🎊","confetti party"],["🎂","birthday cake"],["🍕","pizza food"],["☕","coffee tea hot"],["🍔","burger food"],["🍟","fries food"],["🍩","donut sweet"],["🍫","chocolate sweet"],["🍿","popcorn movie"],["🥤","drink soda cup"],
    ["📚","books study read"],["📖","open book reading"],["✏️","pencil write"],["📝","memo notes write"],["📌","pin location mark"],["📎","paperclip attach"],["✂️","scissors cut"],["📐","ruler triangle maths"],["🧮","abacus maths count"],["💻","laptop computer"],["📱","phone mobile"],["🎧","headphones music study"],["⏰","alarm clock time"],["⌛","hourglass time wait"],["📅","calendar date"],["✅","check mark done"],["❌","cross wrong no"],["❓","question mark doubt"],["❗","exclamation important"],["💬","speech bubble chat"],["💭","thought bubble think"],["👀","eyes look watch"],["🧠","brain smart think"],["🎓","graduation cap degree"],["🏫","school building"],["✍️","writing hand pen"],["🔍","search magnifier find"],["🔬","microscope science"],["🧪","test tube experiment"],["🌍","globe earth world"],["🌙","moon night"],["☀️","sun day bright"],["⚡","lightning energy fast"],["🚀","rocket launch fast"],["🎮","game controller play"],["🎵","music note"],["🎸","guitar music"],["⚽","football soccer sport"],["🏀","basketball sport"],["🏏","cricket sport"],["🚴","bicycle cycle ride"],["🏃","running runner fast"],["💤","zzz sleep"],["🤝","handshake"],["👩‍💻","woman technologist coder"],["👨‍💻","man technologist coder"]
  ];
  const emojiPanel = $("#emoji-panel"), emojiGrid = $("#emoji-grid"), emojiSearch = $("#emoji-search");
  if (emojiPanel && emojiGrid && emojiSearch) {
    const paintEmojiGrid = (q) => {
      const query = (q || "").trim().toLowerCase();
      const list = EMOJIS.filter(([, n]) => !query || n.includes(query));
      emojiGrid.innerHTML = list.length
        ? list.map(([e]) => `<button type="button" class="emoji-cell" data-emoji="${e}">${e}</button>`).join("")
        : `<div class="small muted" style="grid-column:1/-1;padding:8px">No emoji matches that search.</div>`;
      emojiGrid.querySelectorAll("[data-emoji]").forEach(b => b.onclick = () => {
        const inp = $("#chat-input");
        const a = inp.selectionStart ?? inp.value.length, b2 = inp.selectionEnd ?? inp.value.length;
        inp.value = inp.value.slice(0, a) + b.dataset.emoji + inp.value.slice(b2);
        inp.focus();
        try { inp.setSelectionRange(a + b.dataset.emoji.length, a + b.dataset.emoji.length); } catch (_) {}
      });
    };
    paintEmojiGrid("");
    $("#chat-emoji").onclick = (ev) => {
      ev.stopPropagation();
      emojiPanel.hidden = !emojiPanel.hidden;
      if (!emojiPanel.hidden) emojiSearch.focus();
    };
    emojiSearch.oninput = () => paintEmojiGrid(emojiSearch.value);
    emojiPanel.addEventListener("click", (ev) => ev.stopPropagation());
    const onDocClick = () => {
      if (!document.body.contains(emojiPanel)) { document.removeEventListener("click", onDocClick); return; }
      if (!emojiPanel.hidden) emojiPanel.hidden = true;
    };
    document.addEventListener("click", onDocClick);
  }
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
      const preset = $("#room-pomo").value;
      const s = await api("/api/sessions/start", { method: "POST", body: JSON.stringify({
        session_type: "Study Date", pomodoro_preset: preset,
        subject_name: room.subject_name || "", room_id: room.id,
      })});
      roomSession = s;
      rmTotalSec = (parseInt(preset.split("/")[0], 10) || 25) * 60;
      try { localStorage.setItem("duora_rpt_" + s.id, String(rmTotalSec)); } catch (_) {}
      paintRoomTimer();
      setPresence("Focus session running together 💜 — the timer in this room is shared.");
      $("#room-active").innerHTML = `Focus session running (started ${new Date(s.started_at).toLocaleTimeString()}). It counts toward both your history and this room.`;
    } catch (e) { toast(e.message); }
  };
  $("#rm-pomo-pause").onclick = async () => {
    if (!roomSession) return;
    const action = roomSession.status === "paused" ? "resume" : "pause";
    try {
      await api(`/api/sessions/${roomSession.id}/${action}`, { method: "POST" });
      await loadRoomSession();
    } catch (e) { toast(e.message); }
  };
  $("#rm-pomo-end").onclick = async () => {
    if (!roomSession) return;
    try {
      await api(`/api/sessions/${roomSession.id}/end`, { method: "POST" });
      roomSession = null; rmTotalSec = 0;
      $("#room-active").innerHTML = "";
      paintRoomTimer();
      toast("Focus session ended ✔");
    } catch (e) { toast(e.message); }
  };
  // LiveKit
  if (tokenInfo.configured) {
    let lkRoom = null;
    // (Re)attach the current camera track, dropping any stale video
    // element left by the previous camera session. LiveKit re-acquires
    // the camera on unmute, so the track can be a new one while the old
    // element is still in the tile — skipping the attach then left a dead
    // frame and the camera never visibly came back on.
    const attachLocalCamera = () => {
      if (!lkRoom) return;
      const camPub = lkRoom.localParticipant.getTrackPublication(LivekitClient.Track.Source.Camera);
      const local = $("#lk-local");
      if (!camPub || !camPub.track || !local) return;
      local.querySelectorAll("video").forEach((v) => v.remove());
      local.appendChild(camPub.track.attach());
    };
    $("#lk-join").onclick = async () => {
      try {
        if (!window.LivekitClient) throw new Error("LiveKit client failed to load");
        lkRoom = new LivekitClient.Room({ adaptiveStream: true });
        lkRoom.on(LivekitClient.RoomEvent.TrackSubscribed, (track, _pub, participant) => {
          if (track.kind === "audio") { $("#lk-remote").appendChild(track.attach()); return; }
          if (track.kind !== "video") return;
          const el = track.attach();
          if (track.source === LivekitClient.Track.Source.ScreenShare) {
            // Screen share is its own large view — it never replaces a camera.
            $("#lk-screen-share").appendChild(el);
            setSharing({ who: "partner", name: (participant && participant.name) || (me.partner && me.partner.name) || "Your partner" });
          } else {
            $("#lk-remote").appendChild(el);
            remoteIn = true; paintCall();
            setPresence("Together now 💜 — you're studying side by side.");
          }
        });
        lkRoom.on(LivekitClient.RoomEvent.TrackUnsubscribed, (track) => {
          if (track.source === LivekitClient.Track.Source.ScreenShare) setSharing(null);
          if (track.kind === "video" && track.source === LivekitClient.Track.Source.Camera) { remoteIn = false; paintCall(); }
          track.detach().forEach((el) => el.remove());
        });
        lkRoom.on(LivekitClient.RoomEvent.TrackMuted, (pub, participant) => {
          if (pub.source === LivekitClient.Track.Source.Camera && participant && !participant.isLocal) { remoteIn = false; paintCall(); }
        });
        lkRoom.on(LivekitClient.RoomEvent.TrackUnmuted, (pub, participant) => {
          if (pub.source === LivekitClient.Track.Source.Camera && participant && !participant.isLocal) { remoteIn = true; paintCall(); }
        });
        lkRoom.localParticipant.on(LivekitClient.ParticipantEvent.LocalTrackPublished, (pub) => {
          if (pub.source === LivekitClient.Track.Source.ScreenShare && pub.track) {
            $("#lk-screen-share").appendChild(pub.track.attach());
            setSharing({ who: "me", name: "You" });
          }
          if (pub.source === LivekitClient.Track.Source.Camera && pub.track) attachLocalCamera();
        });
        lkRoom.localParticipant.on(LivekitClient.ParticipantEvent.LocalTrackUnpublished, (pub) => {
          if (pub.source === LivekitClient.Track.Source.ScreenShare) setSharing(null);
        });
        lkRoom.on(LivekitClient.RoomEvent.ParticipantDisconnected, () => {
          remoteIn = false;
          const r = $("#lk-remote"); if (r) r.innerHTML = "";
          if (sharing && sharing.who === "partner") setSharing(null);
          paintCall();
          setPresence("Your partner left the video — the room is still open.");
        });
        await lkRoom.connect(tokenInfo.ws_url, tokenInfo.token);
        await lkRoom.localParticipant.enableCameraAndMicrophone();
        attachLocalCamera();
        inCall = true; micOn = true; camOn = true;
        paintCall();
        setPresence("You're in 🎥 — waiting for your partner to join the video.");
        toast("Connected 🎥");
      } catch (e) { toast("Video: " + e.message); }
    };
    $("#lk-mic").onclick = async () => {
      if (!lkRoom) return;
      const next = !micOn;
      try {
        await lkRoom.localParticipant.setMicrophoneEnabled(next);
        micOn = next;
      } catch (e) { toast("Mic: " + e.message); }
      paintCall();
    };
    $("#lk-cam").onclick = async () => {
      if (!lkRoom) return;
      const next = !camOn;
      try {
        await lkRoom.localParticipant.setCameraEnabled(next);
        camOn = next;
        if (camOn) attachLocalCamera();
      } catch (e) { toast("Camera: " + e.message); }
      paintCall();
    };
    $("#lk-screen").onclick = async () => {
      try {
        if (!lkRoom) throw new Error("Join the video first");
        const start = !(sharing && sharing.who === "me");
        await lkRoom.localParticipant.setScreenShareEnabled(start);
        if (start) {
          const pub = lkRoom.localParticipant.getTrackPublication(LivekitClient.Track.Source.ScreenShare);
          if (pub && pub.track) {
            $("#lk-screen-share").appendChild(pub.track.attach());
            setSharing({ who: "me", name: "You" });
          }
        }
      } catch (e) { toast("Screen share: " + e.message); }
    };
    $("#lk-leave").onclick = async () => {
      if (lkRoom) {
        const r = lkRoom; lkRoom = null;
        try {
          await Promise.race([r.disconnect(), new Promise((res) => setTimeout(res, 1500))]);
        } catch (_) { /* the reset below must run even if disconnect fails */ }
        try {
          r.localParticipant.getTrackPublications().forEach((p) => { if (p.track && p.track.stop) p.track.stop(); });
        } catch (_) {}
      }
      $("#lk-local").innerHTML = ""; $("#lk-remote").innerHTML = "";
      inCall = false; remoteIn = false;
      setSharing(null); setPin(null);
      paintCall();
      setPresence(me.partner ? `Just you here for now — ${me.partner.name} can join from their Study Date page.` : "Connect a partner to study together.");
    };
  }
}


/* ------------------------------------------------ Tasks & Planner (neon redesign)
   Inspired by the owner's reference: hero with a night-sky couple scene,
   quick-add bar, filter chips, task rows with big round checkboxes, a
   mini month calendar dotted from real deadlines/exam dates, quick
   actions and a productivity ring. Every number is computed from the
   real tasks/exams/analytics APIs — the backend has no task
   "categories", so the chips are real filters (Open/Done/Shared/
   Personal/High priority), not invented labels. All classes are
   tasks-prefixed to avoid collisions with other pages. */
let tasksState = { tasks: [], exams: [], filter: "all", sort: "due", query: "", cal: null, selDay: null, streak: 0, studySecs: 0 };

function tasksDayKey(d) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function fmtDeadline(iso) {
  if (!iso) return "No deadline";
  const d = new Date(iso);
  if (isNaN(d)) return "No deadline";
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const tmr = new Date(today); tmr.setDate(tmr.getDate() + 1);
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  let label;
  if (day.getTime() === today.getTime()) label = "Today";
  else if (day.getTime() === tmr.getTime()) label = "Tomorrow";
  else label = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const hasTime = d.getHours() !== 0 || d.getMinutes() !== 0;
  return "📅 " + label + (hasTime ? " · " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "");
}
const TASKS_SUBJ_HUES = [
  "linear-gradient(140deg,#A78BFA,#7C3AED)", "linear-gradient(140deg,#60A5FA,#2563EB)",
  "linear-gradient(140deg,#F0A6CA,#DB2777)", "linear-gradient(140deg,#34D399,#059669)",
  "linear-gradient(140deg,#FBBF24,#D97706)", "linear-gradient(140deg,#2DD4BF,#0D9488)",
];
function tasksSubjHue(name) {
  let h = 0; for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return TASKS_SUBJ_HUES[h % TASKS_SUBJ_HUES.length];
}
function tasksVisible() {
  let rows = [...tasksState.tasks];
  const q = tasksState.query.trim().toLowerCase();
  if (q) rows = rows.filter(t => (t.title + " " + (t.subject_name || "")).toLowerCase().includes(q));
  if (tasksState.selDay) rows = rows.filter(t => t.deadline && tasksDayKey(new Date(t.deadline)) === tasksState.selDay);
  const f = tasksState.filter;
  if (f === "open") rows = rows.filter(t => !t.done);
  else if (f === "done") rows = rows.filter(t => t.done);
  else if (f === "shared") rows = rows.filter(t => t.shared);
  else if (f === "personal") rows = rows.filter(t => !t.shared);
  else if (f === "high") rows = rows.filter(t => t.priority === "high");
  const prioRank = { high: 0, medium: 1, low: 2 };
  const s = tasksState.sort;
  rows.sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1; // open first, done sink
    if (s === "priority") return (prioRank[a.priority] ?? 1) - (prioRank[b.priority] ?? 1);
    if (s === "newest") return new Date(b.created_at) - new Date(a.created_at);
    if (s === "title") return String(a.title).localeCompare(String(b.title));
    // due: earliest deadline first, no-deadline last
    const da = a.deadline ? new Date(a.deadline).getTime() : Infinity;
    const db = b.deadline ? new Date(b.deadline).getTime() : Infinity;
    return da - db;
  });
  return rows;
}

async function vTasks() {
  shell(`<h1>Tasks & Planner</h1><div class="card">Loading…</div>`);
  const [tasks, exams, analytics] = await Promise.all([
    api("/api/tasks"), api("/api/exams"),
    api("/api/analytics").catch(() => null),
  ]);
  const now = new Date();
  tasksState = {
    tasks, exams, filter: "all", sort: "due", query: "", selDay: null,
    cal: new Date(now.getFullYear(), now.getMonth(), 1),
    streak: analytics && analytics.mine ? analytics.mine.streak_days || 0 : 0,
    studySecs: analytics && analytics.mine ? analytics.mine.total_seconds || 0 : 0,
  };
  shell(`
  <div class="tasks-page">
    <div class="tasks-hero">
      <span class="spark" style="top:18%;left:52%;--dl:.2s"></span>
      <span class="spark" style="top:64%;left:44%;--dl:1.3s"></span>
      <span class="spark" style="top:30%;left:66%;--dl:2.1s"></span>
      <div class="tasks-hero-text">
        <h1 class="tasks-title"><span class="tasks-title-icon"><svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></span>Tasks &amp; Planner</h1>
        <p class="tasks-sub">Plan smarter, achieve together. 💜</p>
      </div>
      <svg class="tasks-scene" viewBox="0 0 300 120" aria-hidden="true" preserveAspectRatio="xMidYMax slice">
        <defs>
          <linearGradient id="tsky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7C3AED" stop-opacity="0"/><stop offset="1" stop-color="#7C3AED" stop-opacity=".28"/></linearGradient>
          <linearGradient id="taurora" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#F0A6CA" stop-opacity="0"/><stop offset=".5" stop-color="#C084FC" stop-opacity=".55"/><stop offset="1" stop-color="#818CF8" stop-opacity="0"/></linearGradient>
        </defs>
        <rect x="0" y="0" width="300" height="120" fill="url(#tsky)"/>
        <path d="M0 34 C 70 6, 150 40, 220 16 C 260 4, 290 14, 300 10 L300 44 C 220 58, 120 30, 0 52 Z" fill="url(#taurora)"/>
        <circle cx="42" cy="20" r="1.6" fill="#fff" opacity=".9"/><circle cx="120" cy="12" r="1.2" fill="#fff" opacity=".7"/>
        <circle cx="205" cy="26" r="1.4" fill="#fff" opacity=".8"/><circle cx="268" cy="40" r="1.1" fill="#fff" opacity=".6"/>
        <circle cx="86" cy="38" r="1" fill="#fff" opacity=".55"/><circle cx="160" cy="44" r="1" fill="#fff" opacity=".5"/>
        <path d="M0 96 L52 66 L104 88 L150 60 L206 90 L252 70 L300 92 L300 120 L0 120 Z" fill="#241243" opacity=".85"/>
        <path d="M0 108 L70 84 L140 102 L214 82 L300 104 L300 120 L0 120 Z" fill="#180B30"/>
        <g fill="#0E061E">
          <rect x="196" y="34" width="2.6" height="30" rx="1.3"/>
          <path d="M198.6 35 L214 39.5 L198.6 44 Z" fill="#F0A6CA"/>
          <circle cx="168" cy="66" r="6.4"/><path d="M156 92 q2-20 12-20 q10 0 12 20 q-12 3.4-24 0 Z"/>
          <circle cx="188" cy="67" r="5.8"/><path d="M177 92 q2-19 11-19 q9 0 11 19 q-11 3.2-22 0 Z"/>
          <path d="M150 94 q30-6 56 0 l0 4 q-26-5-56 0 Z"/>
        </g>
        <path d="M120 30 q3.4-4.6 8 0 q-4 4.4-8 0" fill="#F0A6CA" opacity=".9"/>
      </svg>
    </div>

    <div class="tasks-addbar">
      <span class="tasks-addbar-spark">✨</span>
      <input id="t-title" placeholder="Add a new task… (e.g. Finish DSA problems)">
      <button id="t-add" class="tasks-send" title="Add task" aria-label="Add task"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M3.4 20.4 21.8 12 3.4 3.6 3.3 10.1 14.9 12 3.3 13.9Z"/></svg></button>
    </div>
    <div class="tasks-details">
      <input id="t-subject" placeholder="Subject (optional)">
      <select id="t-priority" aria-label="Priority"><option value="low">Low priority</option><option value="medium" selected>Medium priority</option><option value="high">High priority</option></select>
      <input id="t-deadline" type="date" aria-label="Deadline">
      <label class="tasks-shared-label"><input type="checkbox" id="t-shared" style="width:auto"> Shared with partner</label>
    </div>

    <div class="tasks-searchrow">
      <div class="tasks-search"><span>🔍</span><input id="t-search" placeholder="Search tasks, notes…"></div>
      <select id="t-sort" aria-label="Sort tasks">
        <option value="due">Sort by: Due Date</option>
        <option value="priority">Sort by: Priority</option>
        <option value="newest">Sort by: Newest</option>
        <option value="title">Sort by: Title A–Z</option>
      </select>
    </div>

    <div class="tasks-chips" id="t-chips"></div>

    <div class="tasks-main-grid">
      <div class="tasks-list-card">
        <div id="t-selday" class="tasks-selday" style="display:none"></div>
        <div id="t-list"></div>
      </div>
      <div class="tasks-cal-card" id="t-cal"></div>
    </div>

    <div class="tasks-bottom-grid">
      <div class="tasks-actions-card">
        <h3 class="tasks-card-title">Quick Actions</h3>
        <div class="tasks-actions">
          <button class="tasks-action" id="ta-task"><span class="tasks-action-ic" style="background:linear-gradient(140deg,#A78BFA,#7C3AED)">⚡</span>Add Task</button>
          <button class="tasks-action" id="ta-event"><span class="tasks-action-ic" style="background:linear-gradient(140deg,#60A5FA,#2563EB)">📅</span>Add Event</button>
          <button class="tasks-action" id="ta-exam"><span class="tasks-action-ic" style="background:linear-gradient(140deg,#F0A6CA,#DB2777)">🎓</span>Add Exam</button>
          <button class="tasks-action" id="ta-date"><span class="tasks-action-ic" style="background:linear-gradient(140deg,#34D399,#059669)">💚</span>Add Study Date</button>
        </div>
      </div>
      <div class="tasks-prod-card">
        <h3 class="tasks-card-title">Your Productivity</h3>
        <div class="tasks-prod" id="t-prod"></div>
      </div>
    </div>

    <div class="tasks-exams-card" id="tasks-exams">
      <h3 class="tasks-card-title">Exams</h3>
      <div class="tasks-exam-add">
        <input id="e-name" placeholder="Exam name" class="grow">
        <input id="e-date" type="date" aria-label="Exam date">
        <input id="e-syllabus" type="number" min="0" max="100" placeholder="% done" aria-label="Syllabus percent done">
        <button id="e-add" class="tasks-exam-addbtn">Add exam</button>
      </div>
      <div id="t-exams"></div>
    </div>
  </div>`);
  renderTasksChips();
  renderTasksList();
  renderTasksCal();
  renderTasksProd();
  renderTasksExams();
  wireTasksPage();
}

function renderTasksChips() {
  const el = $("#t-chips");
  if (!el) return;
  const ts = tasksState.tasks;
  const defs = [
    ["all", "All", ts.length],
    ["open", "Open", ts.filter(t => !t.done).length],
    ["done", "Done", ts.filter(t => t.done).length],
    ["personal", "Personal", ts.filter(t => !t.shared).length],
    ["shared", "Shared", ts.filter(t => t.shared).length],
    ["high", "🔥 High", ts.filter(t => t.priority === "high").length],
  ];
  el.innerHTML = defs.map(([k, label, n]) =>
    `<button class="tasks-chip ${tasksState.filter === k ? "on" : ""}" data-tfilter="${k}">${label} <span class="tasks-chip-n">${n}</span></button>`).join("");
  el.querySelectorAll("[data-tfilter]").forEach(c => c.onclick = () => {
    tasksState.filter = c.dataset.tfilter;
    renderTasksChips(); renderTasksList(); wireTasksBounce();
  });
}

function taskRowHtml(t) {
  const mine = t.user_id === me.user.id;
  const prio = t.priority === "high"
    ? `<span class="tasks-prio prio-high">🔥 High</span>`
    : t.priority === "low"
      ? `<span class="tasks-prio prio-low">● Low</span>`
      : `<span class="tasks-prio prio-med">● Medium</span>`;
  const cat = t.shared
    ? `<span class="tasks-cat" style="background:linear-gradient(140deg,#34D399,#059669)">Shared</span>`
    : t.subject_name
      ? `<span class="tasks-cat" style="background:${tasksSubjHue(t.subject_name)}">${esc(t.subject_name)}</span>`
      : `<span class="tasks-cat tasks-cat-personal">Personal</span>`;
  return `<div class="tasks-row ${t.done ? "done" : ""}" data-trow="${t.id}">
    <button class="tasks-check ${t.done ? "checked" : ""}" data-tasktoggle="${t.id}" title="${t.done ? "Mark as not done" : "Mark as done"}" aria-label="Toggle done">${t.done ? "✓" : ""}</button>
    <span class="tasks-row-main">
      <span class="tasks-row-title">${esc(t.title)}</span>
      <span class="tasks-row-meta">${cat}<span class="tasks-due ${t.deadline && !t.done && new Date(t.deadline) < new Date() ? "overdue" : ""}">${fmtDeadline(t.deadline)}</span>${prio}</span>
    </span>
    ${mine ? `<button class="tasks-del" data-deltask="${t.id}" title="Delete task" aria-label="Delete task">🗑️</button>` : `<span class="tasks-owner" title="Your partner's task">💜</span>`}
  </div>`;
}

function renderTasksList() {
  const el = $("#t-list");
  if (!el) return;
  const rows = tasksVisible();
  el.innerHTML = rows.map(taskRowHtml).join("") ||
    `<p class="muted small" style="padding:18px;margin:0">${tasksState.tasks.length ? "Nothing matches this filter." : "No tasks yet — add your first one above."}</p>`;
  const sd = $("#t-selday");
  if (sd) {
    if (tasksState.selDay) {
      const d = new Date(tasksState.selDay + "T12:00:00");
      sd.style.display = "flex";
      sd.innerHTML = `<span>📅 Showing tasks due <b>${d.toLocaleDateString("en-US", { month: "long", day: "numeric" })}</b></span><button class="tasks-selday-x" id="t-selday-clear">✕ Show all</button>`;
      $("#t-selday-clear").onclick = () => { tasksState.selDay = null; renderTasksList(); renderTasksCal(); wireTasksBounce(); };
    } else sd.style.display = "none";
  }
  wireTaskRows();
}

function renderTasksCal() {
  const el = $("#t-cal");
  if (!el) return;
  const cur = tasksState.cal;
  const year = cur.getFullYear(), month = cur.getMonth();
  const first = new Date(year, month, 1);
  const startOffset = (first.getDay() + 6) % 7; // Monday start
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayKey = tasksDayKey(new Date());
  const taskDays = new Set(tasksState.tasks.filter(t => t.deadline).map(t => tasksDayKey(new Date(t.deadline))));
  const examDays = new Set(tasksState.exams.map(e => tasksDayKey(new Date(e.exam_date))));
  let cells = "";
  for (let i = 0; i < startOffset; i++) cells += `<span class="tasks-cal-cell empty"></span>`;
  for (let d = 1; d <= daysInMonth; d++) {
    const key = tasksDayKey(new Date(year, month, d));
    const dots = `${taskDays.has(key) ? '<i class="dot dot-task"></i>' : ""}${examDays.has(key) ? '<i class="dot dot-exam"></i>' : ""}`;
    cells += `<button class="tasks-cal-cell ${key === todayKey ? "today" : ""} ${tasksState.selDay === key ? "selected" : ""}" data-calday="${key}"><span>${d}</span><span class="tasks-cal-dots">${dots}</span></button>`;
  }
  el.innerHTML = `
    <div class="tasks-cal-head">
      <span class="tasks-cal-title">📅 ${first.toLocaleDateString("en-US", { month: "long", year: "numeric" })}</span>
      <span class="tasks-cal-nav"><button id="t-cal-prev" title="Previous month">‹</button><button id="t-cal-next" title="Next month">›</button></span>
    </div>
    <div class="tasks-cal-week">${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(d => `<span>${d}</span>`).join("")}</div>
    <div class="tasks-cal-grid">${cells}</div>
    <div class="tasks-cal-legend"><span><i class="dot dot-task"></i> Task due</span><span><i class="dot dot-exam"></i> Exam</span><span class="small muted">Tap a day to filter</span></div>`;
  $("#t-cal-prev").onclick = () => { tasksState.cal = new Date(year, month - 1, 1); renderTasksCal(); wireTasksBounce(); };
  $("#t-cal-next").onclick = () => { tasksState.cal = new Date(year, month + 1, 1); renderTasksCal(); wireTasksBounce(); };
  el.querySelectorAll("[data-calday]").forEach(b => b.onclick = () => {
    tasksState.selDay = tasksState.selDay === b.dataset.calday ? null : b.dataset.calday;
    renderTasksCal(); renderTasksList(); wireTasksBounce();
  });
}

function renderTasksProd() {
  const el = $("#t-prod");
  if (!el) return;
  const total = tasksState.tasks.length;
  const done = tasksState.tasks.filter(t => t.done).length;
  const pct = total ? Math.round(done / total * 100) : 0;
  const C = 2 * Math.PI * 40;
  const hrs = tasksState.studySecs / 3600;
  const hrsTxt = hrs >= 10 ? hrs.toFixed(1) : hrs.toFixed(1);
  el.innerHTML = `
    <div class="tasks-ringbox">
      <svg viewBox="0 0 100 100" class="tasks-ring">
        <circle cx="50" cy="50" r="40" class="tasks-ring-bg"/>
        <circle cx="50" cy="50" r="40" class="tasks-ring-fg" stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${(C * (1 - pct / 100)).toFixed(1)}"/>
      </svg>
      <div class="tasks-ring-center"><b>${pct}%</b><small>Tasks Done</small></div>
    </div>
    <div class="tasks-prod-stats">
      <div class="tasks-prod-row"><span class="tasks-prod-ic" style="background:linear-gradient(140deg,#34D399,#059669)">✔</span><span><b>${done} / ${total}</b> Tasks Done</span></div>
      <div class="tasks-prod-row"><span class="tasks-prod-ic" style="background:linear-gradient(140deg,#FB923C,#EA580C)">🔥</span><span><b>${tasksState.streak}</b> Day Study Streak</span></div>
      <div class="tasks-prod-row"><span class="tasks-prod-ic" style="background:linear-gradient(140deg,#60A5FA,#2563EB)">⏱</span><span><b>${hrsTxt}h</b> Study Time</span></div>
    </div>`;
}

function renderTasksExams() {
  const el = $("#t-exams");
  if (!el) return;
  el.innerHTML = tasksState.exams.map(e => `
    <div class="tasks-exam-row">
      <span class="tasks-exam-main"><b>📝 ${esc(e.name)}</b>
        <span class="small muted">${new Date(e.exam_date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}</span></span>
      <span class="badge">${e.days_left} days left</span>
      <span class="tasks-exam-prog"><span class="tasks-exam-bar"><i style="width:${e.syllabus_percent}%"></i></span>
        <input type="number" min="0" max="100" value="${e.syllabus_percent}" data-syllabus="${e.id}" title="Syllabus % done" aria-label="Syllabus percent done"><span class="small muted">% syllabus</span></span>
      <button class="tasks-del" data-delexam="${e.id}" title="Delete exam" aria-label="Delete exam">🗑️</button>
    </div>`).join("") || `<p class="muted small" style="margin:4px 0 0">No exams yet.</p>`;
  el.querySelectorAll("[data-syllabus]").forEach(inp => inp.onchange = async () => {
    const ex = tasksState.exams.find(x => x.id == inp.dataset.syllabus);
    if (ex) ex.syllabus_percent = Number(inp.value) || 0;
    renderTasksExams();
    try {
      await api(`/api/exams/${inp.dataset.syllabus}`, { method: "PATCH", body: JSON.stringify({ syllabus_percent: Number(inp.value) || 0 }) });
      toast("Syllabus progress saved");
    } catch (e) { toast(e.message); }
  });
  el.querySelectorAll("[data-delexam]").forEach(b => b.onclick = async () => {
    try { await api(`/api/exams/${b.dataset.delexam}`, { method: "DELETE" }); render(); }
    catch (e) { toast(e.message); }
  });
}

function wireTaskRows() {
  document.querySelectorAll("[data-tasktoggle]").forEach(b => b.onclick = async () => {
    const t = tasksState.tasks.find(x => x.id == b.dataset.tasktoggle);
    if (!t) return;
    t.done = !t.done; // optimistic, same tick — like the Tracker
    renderTasksList(); renderTasksChips(); renderTasksProd(); wireTasksBounce();
    try {
      await api(`/api/tasks/${t.id}`, { method: "PATCH", body: JSON.stringify({ done: t.done }) });
    } catch (e) { t.done = !t.done; renderTasksList(); renderTasksChips(); renderTasksProd(); toast(e.message); }
  });
  document.querySelectorAll("[data-deltask]").forEach(b => b.onclick = async () => {
    try { await api(`/api/tasks/${b.dataset.deltask}`, { method: "DELETE" }); render(); }
    catch (e) { toast(e.message); }
  });
}

/* Liquid bounce for the Tasks page — same WAAPI squash-and-rebound as
   the timer sphere and the vault tiles. Re-applied after re-renders. */
function wireTasksBounce() {
  if (!(window.matchMedia && window.matchMedia("(pointer: fine)").matches)) return;
  document.querySelectorAll(".tasks-page .tasks-chip, .tasks-page .tasks-action, .tasks-page .tasks-send, .tasks-page .tasks-cal-cell, .tasks-page .tasks-check").forEach(el => {
    if (el.dataset.tbounce) return;
    el.dataset.tbounce = "1";
    el.addEventListener("pointerdown", () => {
      if (!el.animate) return;
      el.animate([
        { transform: "scale(1, 1)" },
        { transform: "scale(1.07, 0.91)", offset: 0.28 },
        { transform: "scale(0.96, 1.05)", offset: 0.55 },
        { transform: "scale(1.01, 0.99)", offset: 0.78 },
        { transform: "scale(1, 1)" }
      ], { duration: 560, easing: "cubic-bezier(.3, 1.4, .4, 1)" });
      if (navigator.vibrate) { try { navigator.vibrate(5); } catch (_) {} }
    });
  });
}

function wireTasksPage() {
  const addTask = async () => {
    const title = $("#t-title").value.trim();
    if (!title) { toast("Give the task a title first"); $("#t-title").focus(); return; }
    try {
      await api("/api/tasks", { method: "POST", body: JSON.stringify({
        title, subject_name: $("#t-subject").value,
        priority: $("#t-priority").value, deadline: $("#t-deadline").value || null,
        shared: $("#t-shared").checked,
      })});
      render();
    } catch (e) { toast(e.message); }
  };
  $("#t-add").onclick = addTask;
  $("#t-title").addEventListener("keydown", (e) => { if (e.key === "Enter") addTask(); });
  let searchTimer = 0;
  $("#t-search").oninput = (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { tasksState.query = e.target.value; renderTasksList(); wireTasksBounce(); }, 200);
  };
  $("#t-sort").onchange = (e) => { tasksState.sort = e.target.value; renderTasksList(); wireTasksBounce(); };
  $("#ta-task").onclick = () => { $("#t-title").scrollIntoView({ behavior: "smooth", block: "center" }); setTimeout(() => $("#t-title").focus(), 350); };
  $("#ta-event").onclick = () => {
    $("#t-deadline").scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => { $("#t-title").focus(); toast("Events here are tasks with a deadline — add the title, then pick its date"); }, 350);
  };
  $("#ta-exam").onclick = () => { $("#tasks-exams").scrollIntoView({ behavior: "smooth", block: "center" }); setTimeout(() => $("#e-name").focus(), 350); };
  $("#ta-date").onclick = () => navigateTo("studydate");
  $("#e-add").onclick = async () => {
    try {
      await api("/api/exams", { method: "POST", body: JSON.stringify({
        name: $("#e-name").value, exam_date: $("#e-date").value,
        syllabus_percent: Number($("#e-syllabus").value) || 0,
      })});
      render();
    } catch (e) { toast(e.message); }
  };
  wireTasksBounce();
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


/* ------------------------------------------------------------ Analytics
   Redesigned after the owner's neon mockup: period switch (7/28 days —
   partner daily history is only available for 28 days, so 30 would be
   a lie), four gradient stat tiles with real sparklines and an honest
   delta, a smooth progress chart with Study Time / Sessions / Tasks
   tabs and a hover tooltip, a subject donut, partner consistency
   rings, a real activity timeline, the stronger-together journey card,
   and the weekly report + exports kept from before. Every number is
   computed from the analytics/sessions/tasks/achievements/plant APIs. */
let anState = { days: 28, tab: "time", showAll: false };
let anData = null, anPeriodCache = null;
const AN_SUBJ_COLORS = ["#A78BFA", "#60A5FA", "#F472B6", "#34D399", "#FBBF24", "#2DD4BF"];
function anDayKey(d) { return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }
function relTime(iso) {
  const t = new Date(iso).getTime();
  if (isNaN(t)) return "";
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return Math.round(s / 60) + " minutes ago";
  if (s < 86400) return Math.round(s / 3600) + (s < 7200 ? " hour ago" : " hours ago");
  const d = Math.round(s / 86400);
  return d === 1 ? "1 day ago" : d + " days ago";
}
function anSpark(vals, color) {
  const w = 120, h = 30, max = Math.max(1, ...vals);
  const pts = vals.map((v, i) => `${(i * (w / Math.max(1, vals.length - 1))).toFixed(1)},${(h - 3 - (v / max) * (h - 8)).toFixed(1)}`).join(" ");
  return `<svg class="an-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity=".85"/></svg>`;
}
function anCountUp(el, target, fmt) {
  if (!el) return;
  const t0 = performance.now(), dur = 800;
  const step = (t) => {
    const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(target * e);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
function anComputePeriod() {
  const { a, sessions, tasks } = anData;
  const N = anState.days;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = [];
  for (let i = N - 1; i >= 0; i--) { const d = new Date(today); d.setDate(d.getDate() - i); days.push(d); }
  const keySet = new Set(days.map(anDayKey));
  const prevSet = new Set();
  for (let i = 2 * N - 1; i >= N; i--) { const d = new Date(today); d.setDate(d.getDate() - i); prevSet.add(anDayKey(d)); }
  const mySecs = {}, myCount = {}, due = {}, subj = {};
  let myTotal = 0, prevTotal = 0;
  sessions.forEach(s => {
    const k = anDayKey(new Date(s.started_at)), sec = s.duration_seconds || 0;
    if (keySet.has(k)) {
      mySecs[k] = (mySecs[k] || 0) + sec; myCount[k] = (myCount[k] || 0) + 1; myTotal += sec;
      const sn = s.subject_name || "Unspecified"; subj[sn] = (subj[sn] || 0) + sec;
    }
    if (prevSet.has(k)) prevTotal += sec;
  });
  tasks.forEach(t => { if (t.deadline) { const k = anDayKey(new Date(t.deadline)); if (keySet.has(k)) due[k] = (due[k] || 0) + 1; } });
  const pMap = {};
  ((a.partner && a.partner.daily_last_28) || []).forEach(d => { pMap[d.date] = d.seconds; });
  let paTotal = 0, paActive = 0;
  const paSecs = {};
  days.forEach(d => { const v = pMap[anDayKey(d)] || 0; paSecs[anDayKey(d)] = v; paTotal += v; if (v > 0) paActive++; });
  const myActive = days.filter(d => (mySecs[anDayKey(d)] || 0) > 0).length;
  return { days, mySecs, myCount, due, subj, myTotal, prevTotal, paTotal, paSecs,
           myConsistency: Math.round(100 * myActive / N), paConsistency: Math.round(100 * paActive / N) };
}
function anChartSeries() {
  const P = anPeriodCache;
  if (anState.tab === "sessions") return { vals: P.days.map(d => P.myCount[anDayKey(d)] || 0), fmt: v => `${Math.round(v)} session${Math.round(v) === 1 ? "" : "s"}`, sub: "Your sessions per day" };
  if (anState.tab === "tasks") return { vals: P.days.map(d => P.due[anDayKey(d)] || 0), fmt: v => `${Math.round(v)} due`, sub: "Tasks due per day (by deadline)" };
  return { vals: P.days.map(d => (P.mySecs[anDayKey(d)] || 0) / 3600), fmt: v => `${v.toFixed(1)}h`, sub: "Your daily study time" };
}
function anSmoothPath(pts) {
  if (pts.length < 2) return pts.length ? `M${pts[0][0]},${pts[0][1]}` : "";
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    d += `C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)},${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(1)} ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(1)},${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(1)} ${p2[0]},${p2[1]}`;
  }
  return d;
}
function paintAnChart() {
  const wrap = $("#an-chart-wrap");
  if (!wrap || !anPeriodCache) return;
  const { vals, fmt, sub } = anChartSeries();
  const days = anPeriodCache.days;
  $("#an-chart-sub").textContent = sub;
  document.querySelectorAll(".an-tab").forEach(t => t.classList.toggle("on", t.dataset.tab === anState.tab));
  const w = 660, h = 216, pl = 38, pr = 14, pt = 18, pb = 28;
  const rawMax = Math.max(1, ...vals);
  const max = rawMax * 1.18;
  const X = (i) => pl + (w - pl - pr) * (vals.length === 1 ? 0.5 : i / (vals.length - 1));
  const Y = (v) => pt + (h - pt - pb) * (1 - v / max);
  const pts = vals.map((v, i) => [X(i), Y(v)]);
  const line = anSmoothPath(pts);
  const area = `${line}L${X(vals.length - 1)},${h - pb}L${X(0)},${h - pb}Z`;
  const ticks = [0, rawMax / 2, rawMax].map(v => `<text x="${pl - 7}" y="${Y(v) + 4}" text-anchor="end" class="an-axis">${anState.tab === "time" ? v.toFixed(v % 1 ? 1 : 0) + "h" : Math.round(v)}</text><line x1="${pl}" x2="${w - pr}" y1="${Y(v)}" y2="${Y(v)}" class="an-grid"/>`).join("");
  const step = Math.max(1, Math.ceil(vals.length / 7));
  const xlab = days.map((d, i) => i % step === 0 || i === days.length - 1 ? `<text x="${X(i)}" y="${h - 8}" text-anchor="middle" class="an-axis">${vals.length <= 7 ? d.toLocaleDateString("en-US", { weekday: "short" }) : d.toLocaleDateString("en-US", { month: "short", day: "numeric" })}</text>` : "").join("");
  const dots = pts.map((p, i) => `<circle cx="${p[0]}" cy="${p[1]}" r="3.4" class="an-dot"/>`).join("");
  wrap.innerHTML = `
    <svg class="an-chart" viewBox="0 0 ${w} ${h}">
      <defs><linearGradient id="anArea" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#A78BFA" stop-opacity=".42"/><stop offset="1" stop-color="#A78BFA" stop-opacity=".02"/>
      </linearGradient></defs>
      ${ticks}
      <path d="${area}" fill="url(#anArea)" class="an-area"/>
      <path d="${line}" class="an-line" pathLength="1"/>
      ${dots}
      <circle id="an-hl" r="6.5" class="an-hl" opacity="0"/>
      ${xlab}
    </svg>
    <div class="an-tip" id="an-tip"></div>`;
  const svg = wrap.querySelector("svg"), tip = $("#an-tip"), hl = $("#an-hl");
  wrap.onpointermove = (e) => {
    const r = svg.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    const i = Math.max(0, Math.min(vals.length - 1, Math.round((fx * w - pl) / ((w - pl - pr) / Math.max(1, vals.length - 1)))));
    hl.setAttribute("cx", pts[i][0]); hl.setAttribute("cy", pts[i][1]); hl.setAttribute("opacity", "1");
    tip.style.display = "block";
    tip.style.left = (pts[i][0] / w * 100) + "%";
    tip.style.top = (pts[i][1] / h * 100) + "%";
    tip.innerHTML = `<b>${fmt(vals[i])}</b><span>${days[i].toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}</span>`;
  };
  wrap.onpointerleave = () => { tip.style.display = "none"; hl.setAttribute("opacity", "0"); };
}
function anActivityItems() {
  const { sessions, ach, rooms } = anData;
  const items = [];
  sessions.slice(0, 10).forEach(s => items.push({ t: s.ended_at || s.started_at, icon: "tracker", cls: "violet", text: `You completed a ${fmtHMS(s.duration_seconds)} study session${s.subject_name ? " · " + esc(s.subject_name) : ""}` }));
  ach.catalogue.filter(c => c.unlocked && c.unlocked_at).forEach(c => items.push({ t: c.unlocked_at, icon: "goals", cls: "amber", text: `Achievement unlocked: ${esc(c.label)} 👑` }));
  rooms.slice(0, 6).forEach(r => items.push({ t: r.created_at, icon: "studydate", cls: "pink", text: `${r.created_by === me.user.id ? "You" : (me.partner ? esc(me.partner.name) : "Partner")} planned a study date: ${esc(r.name)}` }));
  return items.filter(i => i.t).sort((x, y) => new Date(y.t) - new Date(x.t));
}
function paintAnActivity() {
  const el = $("#an-activity");
  if (!el) return;
  const items = anActivityItems();
  const show = anState.showAll ? items.slice(0, 12) : items.slice(0, 5);
  el.innerHTML = show.map(i => `
    <div class="an-act">
      <span class="an-act-ic ${i.cls}">${icon(i.icon, 15)}</span>
      <div class="grow"><div class="an-act-text">${i.text}</div></div>
      <span class="small muted">${relTime(i.t)}</span>
    </div>`).join("") || `<p class="muted small">No activity yet — finish a session and it will show up here.</p>`;
}

async function vAnalytics() {
  shell(`<h1>Analytics</h1><div class="card">Loading…</div>`);
  const [a, sessions, tasks, ach, plant, report, rooms] = await Promise.all([
    api("/api/analytics"), api("/api/sessions"), api("/api/tasks"),
    api("/api/achievements"), api("/api/plant"), api("/api/reports/weekly"), api("/api/rooms"),
  ]);
  anData = { a, sessions, tasks, ach, plant, report, rooms };
  anPeriodCache = anComputePeriod();
  const P = anPeriodCache;
  const hours = P.myTotal / 3600;
  const hoursFmt = (v) => (v >= 100 ? Math.round(v) : Math.round(v * 10) / 10) + "h";
  const delta = P.prevTotal > 0 ? Math.round(100 * (P.myTotal - P.prevTotal) / P.prevTotal) : null;
  const doneTasks = tasks.filter(t => t.done).length;
  const taskPct = tasks.length ? Math.round(100 * doneTasks / tasks.length) : 0;
  const stages = ["Seed", "Sprout", "Seedling", "Young plant", "Blooming", "Flourishing", "Garden"];
  const level = plant.connected ? Math.max(1, stages.indexOf(plant.stage) + 1) : 0;
  const last7 = (obj) => P.days.slice(-7).map(d => obj[anDayKey(d)] || 0);
  const subjEntries = Object.entries(P.subj).sort((x, y) => y[1] - x[1]);
  const topSubj = subjEntries.slice(0, 4);
  const otherSecs = subjEntries.slice(4).reduce((acc, [, v]) => acc + v, 0);
  if (otherSecs > 0) topSubj.push(["Others", otherSecs]);
  const C = 213.63;
  let acc = 0;
  const donutSegs = P.myTotal > 0 ? topSubj.map(([k, v], i) => {
    const frac = v / P.myTotal;
    const seg = `<circle cx="42" cy="42" r="34" fill="none" stroke="${AN_SUBJ_COLORS[i % AN_SUBJ_COLORS.length]}" stroke-width="9" stroke-dasharray="${(frac * C).toFixed(1)} ${C.toFixed(1)}" stroke-dashoffset="${(-acc * C).toFixed(1)}" transform="rotate(-90 42 42)" class="an-dseg" style="animation-delay:${(i * 0.09).toFixed(2)}s"/>`;
    acc += frac;
    return seg;
  }).join("") : "";
  const ring = (pct, grad) => {
    const c = 157.08;
    return `<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="25" fill="none" stroke="rgba(255,255,255,.12)" stroke-width="7"/>
      <circle cx="32" cy="32" r="25" fill="none" stroke="${grad}" stroke-width="7" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${(c * (1 - pct / 100)).toFixed(1)}" transform="rotate(-90 32 32)"/></svg>`;
  };
  shell(`
  <div class="an-page">
    <div class="an-head">
      <div class="grow">
        <h1>${icon("analytics", 30)} Analytics</h1>
        <p>Track progress, find insights, and grow together. 💜</p>
      </div>
      <svg class="an-head-deco" viewBox="0 0 120 64" aria-hidden="true">
        <g fill="#A78BFA" opacity=".5"><rect x="58" y="38" width="9" height="22" rx="3"/><rect x="72" y="30" width="9" height="30" rx="3"/><rect x="86" y="20" width="9" height="40" rx="3" fill="#C084FC"/><rect x="100" y="10" width="9" height="50" rx="3" fill="#F0A6CA"/></g>
        <path d="M52 40 L78 26 L92 30 L112 8" stroke="#F0A6CA" stroke-width="2.6" fill="none" stroke-linecap="round"/>
        <path d="M104 6 h10 v10" stroke="#F0A6CA" stroke-width="2.6" fill="none" stroke-linecap="round"/>
      </svg>
      <div class="an-seg" role="group" aria-label="Period">
        <button data-days="7" class="${anState.days === 7 ? "on" : ""}">Last 7 days</button>
        <button data-days="28" class="${anState.days === 28 ? "on" : ""}">Last 28 days</button>
      </div>
    </div>
    <section class="an-tiles">
      <button class="an-tile t-violet">
        <span class="an-tile-ic">${icon("tracker", 19)}</span>
        <b id="an-tv-time">${hoursFmt(hours)}</b><span>Total Study Time</span>
        <span class="an-tile-sub">${delta === null ? `${sessions.length} sessions all time` : `<i class="${delta >= 0 ? "up" : "down"}">${delta >= 0 ? "↑" : "↓"} ${Math.abs(delta)}%</i> vs previous ${anState.days} days`}</span>
        ${anSpark(last7(P.mySecs).map(v => v / 3600), "#C4B5FD")}
      </button>
      <button class="an-tile t-pink">
        <span class="an-tile-ic">${icon("flame", 19)}</span>
        <b id="an-tv-streak">${a.mine.streak_days} days</b><span>Current Streak</span>
        <span class="an-tile-sub">Active ${P.days.filter(d => (P.mySecs[anDayKey(d)] || 0) > 0).length} of last ${anState.days} days</span>
        ${anSpark(last7(P.mySecs).map(v => v / 3600), "#FDA4AF")}
      </button>
      <button class="an-tile t-teal">
        <span class="an-tile-ic">${icon("checkcircle", 19)}</span>
        <b id="an-tv-task">${taskPct}%</b><span>Task Completion</span>
        <span class="an-tile-sub">${doneTasks} of ${tasks.length} tasks done</span>
        ${anSpark(last7(P.due), "#5EEAD4")}
      </button>
      <button class="an-tile t-amber">
        <span class="an-tile-ic">${icon("trophy", 19)}</span>
        <b id="an-tv-level">${plant.connected ? "Level " + level : "—"}</b><span>Study Partner Rank</span>
        <span class="an-tile-sub">${plant.connected ? `${esc(plant.stage)} plant · ${plant.energy} energy ${level >= 7 ? "👑" : "🌱"}` : "Connect a partner to grow"}</span>
        ${anSpark(last7(P.myCount), "#FCD34D")}
      </button>
    </section>
    <section class="card an-chart-card">
      <div class="row" style="flex-wrap:wrap;gap:10px">
        <h3 style="margin:0" class="grow">📊 Study Progress Overview</h3>
        <div class="an-tabs">
          <button class="an-tab ${anState.tab === "time" ? "on" : ""}" data-tab="time">Study Time</button>
          <button class="an-tab ${anState.tab === "sessions" ? "on" : ""}" data-tab="sessions">Sessions</button>
          <button class="an-tab ${anState.tab === "tasks" ? "on" : ""}" data-tab="tasks">Tasks</button>
        </div>
      </div>
      <p class="small muted" id="an-chart-sub" style="margin:6px 0 0"></p>
      <div class="an-chart-wrap" id="an-chart-wrap"></div>
      <div class="an-insights">
        <span>⏰ Most productive hour: <b>${a.mine.most_productive_hour === null ? "—" : a.mine.most_productive_hour + ":00"}</b></span>
        <span>🎯 Avg session: <b>${fmtHMS(a.mine.average_session_seconds)}</b></span>
        <span>🍅 Pomodoros: <b>${a.mine.pomodoro_count}</b></span>
        ${a.focus_compatibility ? `<span>🤝 ${esc(a.focus_compatibility.message)}</span>` : ""}
      </div>
    </section>
    <div class="an-grid2">
      <section class="card an-subjects">
        <div class="row"><h3 style="margin:0" class="grow">📚 Subject Performance</h3><span class="badge">Last ${anState.days} days</span></div>
        <div class="an-subj-main">
          <div class="an-donut">
            <svg viewBox="0 0 84 84">
              <circle cx="42" cy="42" r="34" fill="none" stroke="rgba(255,255,255,.1)" stroke-width="9"/>
              ${donutSegs}
            </svg>
            <div class="an-donut-c"><b>${hoursFmt(hours)}</b><span>Total</span></div>
          </div>
          <div class="an-legend">
            ${topSubj.map(([k, v], i) => `<div class="an-leg"><i style="background:${AN_SUBJ_COLORS[i % AN_SUBJ_COLORS.length]}"></i><span class="grow">${esc(k)}</span><b>${P.myTotal ? Math.round(100 * v / P.myTotal) : 0}%</b></div>`).join("") || `<p class="muted small">No sessions in this period yet.</p>`}
          </div>
        </div>
      </section>
      <section class="card an-partner">
        <h3 style="margin-top:0">👥 Study Partner Stats</h3>
        ${a.partner ? `
        <div class="an-rings">
          <div class="an-ring-box">${ring(P.myConsistency, "#A78BFA")}<b>${P.myConsistency}%</b><span>Your Progress</span></div>
          <div class="an-ring-box">${ring(P.paConsistency, "#F472B6")}<b>${P.paConsistency}%</b><span>${esc(me.partner.name)}'s Progress</span></div>
          <div class="an-together">
            <span class="an-together-heart">${icon("studydate", 16)}</span>
            <span class="small muted">Together</span>
            <b>${hoursFmt((P.myTotal + P.paTotal) / 3600)}</b>
            <span class="small muted">This period</span>
            ${anSpark(P.days.map(d => ((P.mySecs[anDayKey(d)] || 0) + (P.paSecs[anDayKey(d)] || 0)) / 3600), "#F0A6CA")}
          </div>
        </div>
        <p class="small muted" style="margin:10px 0 0">Progress = share of days with study time in the period — consistency, not a contest.</p>` : `<p class="muted">Connect with your partner to see how you grow together.</p>`}
      </section>
    </div>
    <div class="an-grid2">
      <section class="card an-activity-card">
        <div class="row"><h3 style="margin:0" class="grow">⚡ Recent Activity</h3><button class="linklike" id="an-viewall">${anState.showAll ? "Show less" : "View All →"}</button></div>
        <div id="an-activity" style="margin-top:8px"></div>
      </section>
      <section class="an-journey">
        <div class="an-journey-text">
          <h3>Stronger together 💜</h3>
          <p>${a.combined ? `You've studied for <b>${hoursFmt(a.combined.total_seconds / 3600)}</b> together, across ${a.combined.session_count} sessions.` : `You've studied <b>${hoursFmt(a.mine.total_seconds / 3600)}</b> so far — connect a partner to grow together.`}</p>
          <button class="sd-cta" id="an-journey-btn">View Journey →</button>
        </div>
        <svg class="an-journey-scene" viewBox="0 0 200 120" aria-hidden="true">
          <g fill="#fff"><circle cx="24" cy="16" r="1.3"/><circle cx="70" cy="8" r="1"/><circle cx="150" cy="14" r="1.2"/><circle cx="182" cy="30" r="1"/><circle cx="110" cy="22" r=".9"/></g>
          <circle cx="168" cy="20" r="7" fill="#FDE68A" opacity=".9"/>
          <path d="M0 96 Q60 84 120 92 T200 90 V120 H0 Z" fill="#0D0620"/>
          <g fill="#0A0518">
            <circle cx="86" cy="76" r="7"/><path d="M72 98 q2 -16 14 -16 q12 0 14 16 z"/>
            <circle cx="112" cy="76" r="7"/><path d="M98 98 q2 -16 14 -16 q12 0 14 16 z"/>
          </g>
          <path transform="translate(93,52) scale(.85)" fill="#F472B6" d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>
        </svg>
      </section>
    </div>
    <section class="card an-weekly">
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
      <p class="small muted">All numbers on this page are computed from your stored sessions, tasks and plant — nothing is estimated.</p>
    </section>
  </div>`);
  paintAnChart();
  paintAnActivity();
  anCountUp($("#an-tv-time"), hours, hoursFmt);
  anCountUp($("#an-tv-task"), taskPct, (v) => Math.round(v) + "%");
  document.querySelectorAll(".an-seg button").forEach(b => b.onclick = () => { anState.days = Number(b.dataset.days); render(); });
  document.querySelectorAll(".an-tab").forEach(t => t.onclick = () => { anState.tab = t.dataset.tab; paintAnChart(); });
  const va = $("#an-viewall");
  if (va) va.onclick = () => { anState.showAll = !anState.showAll; va.textContent = anState.showAll ? "Show less" : "View All →"; paintAnActivity(); };
  const jb = $("#an-journey-btn");
  if (jb) jb.onclick = () => { const n = document.querySelector('.navitem[data-nav="journey"]'); if (n) n.click(); };
  $("#exp-csv").onclick = async () => {
    const res = await apiRaw("/api/export/sessions.csv");
    downloadBlob(await res.blob(), "duora-sessions.csv");
  };
  $("#exp-json").onclick = async () => {
    const data = await api("/api/me/export");
    downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }), "duora-my-data.json");
  };
}


/* ------------------------------------------------------------ AI Assistant
   Redesigned after the owner's neon mockup: a robot-buddy hero, quick
   action chips, a real chat (the existing document-grounded /api/ai/ask
   with citations — answers still come only from the user's documents),
   honest Study Insights computed from /api/analytics (no invented
   "AI confidence"), the AI library as Recent Topics, and the existing
   quiz / flashcard / planner generators kept working below. Copy and
   Save to Vault on answers are real (clipboard + the vault upload API). */
let aiAnswers = [];
const AI_BOT = `<svg class="ai-bot" viewBox="0 0 210 176" fill="none" aria-hidden="true">
  <defs>
    <linearGradient id="aiHead" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#F1ECFF"/><stop offset="1" stop-color="#B79CFF"/>
    </linearGradient>
    <linearGradient id="aiBody" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#8B5CF6"/><stop offset="1" stop-color="#6D28D9"/>
    </linearGradient>
    <radialGradient id="aiGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#F0A6CA" stop-opacity=".5"/><stop offset="100%" stop-color="#F0A6CA" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <g fill="#fff">
    <circle class="ai-star" cx="18" cy="26" r="1.6"/><circle class="ai-star" style="animation-delay:.8s" cx="52" cy="10" r="1.2"/>
    <circle class="ai-star" style="animation-delay:1.5s" cx="168" cy="18" r="1.4"/><circle class="ai-star" style="animation-delay:.4s" cx="192" cy="52" r="1.1"/>
    <circle class="ai-star" style="animation-delay:2s" cx="140" cy="6" r="1"/>
  </g>
  <g class="ai-float">
    <rect x="8" y="52" width="26" height="32" rx="6" fill="#2A1B4A" stroke="#7C6BB0"/>
    <path d="M14 64h14M14 71h14M14 78h9" stroke="#A78BFA" stroke-width="2" stroke-linecap="round"/>
  </g>
  <g class="ai-float" style="animation-delay:1.2s">
    <rect x="176" y="66" width="26" height="32" rx="6" fill="#2A1B4A" stroke="#7C6BB0"/>
    <path d="M182 78h14M182 85h14M182 92h9" stroke="#F0A6CA" stroke-width="2" stroke-linecap="round"/>
  </g>
  <ellipse cx="105" cy="150" rx="62" ry="16" fill="url(#aiGlow)"/>
  <path d="M105 16 v10" stroke="#A78BFA" stroke-width="3" stroke-linecap="round"/>
  <circle cx="105" cy="12" r="5" fill="#F0A6CA"/>
  <path d="M58 52 a47 40 0 0 1 94 0" stroke="#7C3AED" stroke-width="7" fill="none" stroke-linecap="round"/>
  <rect x="52" y="46" width="17" height="30" rx="8" fill="url(#aiBody)"/>
  <rect x="141" y="46" width="17" height="30" rx="8" fill="url(#aiBody)"/>
  <rect x="60" y="26" width="90" height="72" rx="26" fill="url(#aiHead)"/>
  <rect x="70" y="36" width="70" height="52" rx="19" fill="#221344"/>
  <g class="ai-eyes" stroke="#7DD3FC" stroke-width="3.4" stroke-linecap="round" fill="none">
    <path d="M84 58 q6 -7 12 0"/>
    <path d="M114 58 q6 -7 12 0"/>
  </g>
  <path d="M97 72 q8 7 16 0" stroke="#7DD3FC" stroke-width="3.2" stroke-linecap="round" fill="none"/>
  <circle cx="79" cy="70" r="4.6" fill="#F0A6CA" opacity=".75"/>
  <circle cx="131" cy="70" r="4.6" fill="#F0A6CA" opacity=".75"/>
  <path d="M78 98 h54 l6 34 a8 8 0 0 1 -8 9 h-50 a8 8 0 0 1 -8 -9 z" fill="url(#aiBody)"/>
  <path d="M74 108 q-14 6 -12 22" stroke="#8B5CF6" stroke-width="8" fill="none" stroke-linecap="round"/>
  <path d="M136 108 q14 6 12 22" stroke="#8B5CF6" stroke-width="8" fill="none" stroke-linecap="round"/>
  <g>
    <path d="M64 128 q20 -10 41 0 v26 q-21 -10 -41 0 z" fill="#EDE9FE"/>
    <path d="M146 128 q-20 -10 -41 0 v26 q21 -10 41 0 z" fill="#DDD0FD"/>
    <path d="M105 128 v26" stroke="#B79CFF" stroke-width="2.4"/>
    <text x="105" y="146" text-anchor="middle" font-size="14" fill="#7C3AED" font-weight="800">∞</text>
  </g>
  <ellipse cx="30" cy="164" rx="34" ry="9" fill="#1B1035" opacity=".65"/>
  <ellipse cx="182" cy="166" rx="30" ry="8" fill="#1B1035" opacity=".65"/>
  <ellipse cx="105" cy="170" rx="70" ry="7" fill="#1B1035" opacity=".55"/>
</svg>`;

async function vAI() {
  shell(`<h1>AI Study Assistant</h1><div class="card">Loading…</div>`);
  const [lib, integrations, a, plant] = await Promise.all([
    api("/api/ai/library"), api("/api/integrations"), api("/api/analytics"), api("/api/plant"),
  ]);
  const groq = integrations.groq || {};
  const subjSorted = Object.entries(a.mine.by_subject || {}).sort((x, y) => y[1] - x[1]);
  const topSubj = subjSorted.length ? subjSorted[0][0] : null;
  const leastSubj = subjSorted.length > 1 ? subjSorted[subjSorted.length - 1][0] : null;
  const last7 = (a.mine.daily_last_28 || []).slice(-7);
  const active7 = last7.filter(d => d.seconds > 0).length;
  const consistency = Math.round(100 * active7 / 7);
  const todaySecs = last7.length ? last7[last7.length - 1].seconds : 0;
  const RC = 188.5;
  const firstName = esc((me.user.name || "").split(" ")[0] || "friend");
  shell(`
  <div class="ai-page">
    <div class="ai-titlebar"><h1>AI Study Assistant</h1><p>Your personal study buddy! 💜</p></div>
    <section class="ai-hero">
      <div class="ai-botwrap">${AI_BOT}</div>
      <div class="ai-hero-text">
        <h1>Hello, Study Buddy! ✨</h1>
        <p>Your personal AI study assistant is here to help you learn, plan and achieve more — together!</p>
      </div>
      <div class="ai-script">Dream Big,<br>Study Together <span>♡</span></div>
    </section>
    <section class="ai-actions">
      <button class="ai-action" data-act="explain"><span class="ai-action-ic a1">${icon("bulb", 18)}</span><span><b>Explain Concept</b><span>Get simple explanations</span></span></button>
      <button class="ai-action" data-act="plan"><span class="ai-action-ic a2">${icon("calendar", 18)}</span><span><b>Create Study Plan</b><span>Personalized plan</span></span></button>
      <button class="ai-action" data-act="doubt"><span class="ai-action-ic a3">${icon("code", 18)}</span><span><b>Solve Doubt</b><span>Step-by-step help</span></span></button>
      <button class="ai-action" data-act="summarize"><span class="ai-action-ic a4">${icon("doc", 18)}</span><span><b>Summarize PDF</b><span>In simple points</span></span></button>
      <button class="ai-action" data-act="tips"><span class="ai-action-ic a5">${icon("flame", 18)}</span><span><b>Get Study Tips</b><span>Boost productivity</span></span></button>
    </section>
    <div class="ai-grid">
      <section class="card ai-chat-card">
        <div class="ai-chat" id="ai-chat">
          <div class="ai-msg bot"><div class="ai-bubble bot">
            <b>Hey ${firstName}! 👋</b><br>What would you like to do today?
            <div class="ai-sugs">
              ${topSubj ? `<button class="ai-sug" data-ask="Explain the key concepts of ${esc(topSubj)} from my documents">Explain ${esc(topSubj)} concepts</button>` : ""}
              <button class="ai-sug" data-scroll="#ai-planner-card">Create a revision plan</button>
              <button class="ai-sug" data-ask="Summarize the most important points from my documents">Summarize this PDF</button>
              ${topSubj ? `<button class="ai-sug" data-quiz="${esc(topSubj)}">Give me practice questions</button>` : ""}
            </div>
          </div></div>
        </div>
        <div class="ai-inputbar">
          <input id="ai-q" placeholder="Ask me anything about your studies…" autocomplete="off">
          <button id="ai-send" class="ai-send" aria-label="Send">➤</button>
        </div>
        <p class="ai-note">Answers come <b>only</b> from documents you can access — your vault, files shared with you, and the shared vault — with citations. If nothing relevant is found, I'll say so instead of guessing. Retrieval is lexical (keyword overlap), not semantic embeddings.</p>
      </section>
      <aside class="ai-rail">
        <section class="card ai-insights" id="ai-insights-card">
          <div class="row"><h3 style="margin:0" class="grow">📊 Study Insights</h3><button class="linklike" id="ai-view-analytics">View all →</button></div>
          <div class="ai-ins-main">
            <div class="ai-ring">
              <svg viewBox="0 0 76 76">
                <circle cx="38" cy="38" r="30" fill="none" stroke="rgba(255,255,255,.12)" stroke-width="8"/>
                <circle cx="38" cy="38" r="30" fill="none" stroke="url(#aiRingGrad)" stroke-width="8" stroke-linecap="round" stroke-dasharray="${RC}" stroke-dashoffset="${(RC * (1 - consistency / 100)).toFixed(1)}" transform="rotate(-90 38 38)"/>
                <defs><linearGradient id="aiRingGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#A78BFA"/><stop offset="1" stop-color="#38BDF8"/></linearGradient></defs>
              </svg>
              <div class="ai-ring-c"><b>${consistency}%</b><span>7-day consistency</span></div>
            </div>
            <div class="ai-ins-rows">
              ${a.mine.streak_days >= 2 ? `<div class="ai-ins-row"><span class="ai-ins-ic ok">✓</span><div><b>You're on track! 🎉</b><span>${a.mine.streak_days}-day study streak</span></div></div>` : ""}
              ${leastSubj && leastSubj !== topSubj ? `<div class="ai-ins-row"><span class="ai-ins-ic ok">✓</span><div><b>Focus more on ${esc(leastSubj)}</b><span>Your least-studied subject</span></div></div>` : ""}
              ${todaySecs > 3 * 3600 ? `<div class="ai-ins-row"><span class="ai-ins-ic ok">✓</span><div><b>Take a break soon</b><span>${fmtHours(todaySecs)} studied today</span></div></div>` : ""}
              <div class="ai-ins-row"><span class="ai-ins-ic info">?</span><div><b>Ask a Doubt</b><span>Answers cite your own documents</span></div></div>
            </div>
          </div>
          <p class="small muted" style="margin:10px 0 0">${groq.configured ? `⚡ Groq connected · ${esc(groq.model || "")}` : `<span style="color:var(--warning)">AI generation is pending: GROQ_API_KEY is not set on the server. Retrieval and citations still work.</span>`}</p>
        </section>
        <section class="card ai-topics">
          <h3 style="margin-top:0">🕘 Recent Topics</h3>
          ${lib.flashcard_decks.map(d => `<div class="ai-topic"><span class="ai-topic-ic v">🃏</span><div class="grow"><b>${esc(d.title)}</b><span>${d.cards.length} flashcards</span></div><button class="secondary" data-deck="${d.id}">Practice</button></div>`).join("")}
          ${lib.quizzes.map(q => `<div class="ai-topic"><span class="ai-topic-ic p">❓</span><div class="grow"><b>${esc(q.title)}</b><span>${q.questions.length} questions</span></div><button class="secondary" data-quiztopic="${esc(q.title)}">Retry</button></div>`).join("")}
          ${(!lib.flashcard_decks.length && !lib.quizzes.length) ? `<p class="muted small">Nothing generated yet — your decks and quizzes will live here.</p>` : ""}
        </section>
        <section class="ai-grow">
          <div class="grow"><b>Together, you grow stronger. 💜</b>
          <div class="small" style="opacity:.85">${plant.connected ? `Your couple plant is a ${esc(plant.stage)} · ${plant.energy} energy 🌱` : "Connect a partner and grow together."}</div></div>
          <span class="ai-grow-ic">${icon("journey", 22)}</span>
        </section>
      </aside>
    </div>
    <div class="ai-grid2">
      <section class="card" id="ai-quiz-card"><h3 style="margin-top:0">❓ Generate a quiz</h3>
        <input id="ai-quiz-topic" placeholder="Topic covered by your documents">
        <div style="height:8px"></div><button id="ai-quiz">Generate quiz</button>
        <div id="ai-quiz-out" class="small" style="margin-top:10px"></div></section>
      <section class="card" id="ai-fc-card"><h3 style="margin-top:0">🃏 Generate flashcards</h3>
        <input id="ai-fc-topic" placeholder="Topic covered by your documents">
        <div style="height:8px"></div><button id="ai-fc">Generate flashcards</button>
        <div id="ai-fc-out" class="small" style="margin-top:10px"></div></section>
    </div>
    <section class="card" id="ai-planner-card"><h3 style="margin-top:0">🗓️ AI study planner</h3>
      <div class="row"><input id="p-name" placeholder="Exam name" class="grow">
        <input id="p-date" type="date" style="width:170px">
        <input id="p-hours" type="number" value="2" style="width:110px" title="Hours per day"></div>
      <label>Syllabus topics (comma separated)</label>
      <input id="p-syllabus" placeholder="Arrays, Trees, Graphs, Dynamic Programming">
      <div style="height:8px"></div><button id="p-gen">Generate plan</button>
      <div id="p-out" style="margin-top:10px"></div>
      <p class="small muted">The plan is a suggestion you can edit freely — it never overwrites your existing tasks or schedule.</p></section>
    <div id="deck-practice"></div>
  </div>`);
  const showCitations = (cites) => (cites && cites.length)
    ? `<div style="margin-top:8px">${cites.map(c => `<div class="small muted">📎 ${esc(c.file_name)} (chunk ${c.chunk_index}): “${esc(c.excerpt)}…”</div>`).join("")}</div>` : "";
  const chat = $("#ai-chat");
  const addMsg = (cls, html) => {
    const d = document.createElement("div");
    d.className = "ai-msg " + cls;
    d.innerHTML = html;
    chat.appendChild(d);
    chat.scrollTop = chat.scrollHeight;
    return d;
  };
  const wireActs = (root) => {
    root.querySelectorAll("[data-copy]").forEach(b => b.onclick = async () => {
      try { await navigator.clipboard.writeText(aiAnswers[Number(b.dataset.copy)] || ""); toast("Copied ✔"); }
      catch (_) { toast("Copy isn't available in this browser"); }
    });
    root.querySelectorAll("[data-save]").forEach(b => b.onclick = async () => {
      const text = aiAnswers[Number(b.dataset.save)] || "";
      if (!text) return;
      try {
        const fd = new FormData();
        fd.append("file", new Blob([text], { type: "text/plain" }), "AI answer.txt");
        fd.append("scope", "private");
        fd.append("tags", "ai-answer");
        const res = await apiRaw("/api/vault/upload", { method: "POST", body: fd });
        const data = await res.json();
        toast(data.text_extracted ? "Saved to your vault & indexed ✔" : "Saved to your vault ✔");
      } catch (e) { toast(e.message); }
    });
  };
  const ask = async (preset) => {
    const inp = $("#ai-q");
    const q = (preset !== undefined ? preset : inp.value).trim();
    if (!q) return;
    inp.value = "";
    addMsg("user", `<div class="ai-bubble user">${esc(q)}</div>`);
    const think = addMsg("bot", `<div class="ai-bubble bot"><span class="ai-typing"><i></i><i></i><i></i></span></div>`);
    try {
      const r = await api("/api/ai/ask", { method: "POST", body: JSON.stringify({ question: q }) });
      let body;
      if (r.status === "answered") body = esc(r.answer);
      else if (r.status === "generation_pending") body = `<span style="color:var(--warning)">${esc(r.message)}</span>`;
      else body = esc(r.answer || r.message || "");
      const idx = aiAnswers.length;
      aiAnswers.push(r.answer || r.message || "");
      think.innerHTML = `<div class="ai-bubble bot"><div>${body}</div>${showCitations(r.citations)}
        <div class="ai-acts">
          <button class="ai-act" data-copy="${idx}">📋 Copy</button>
          <button class="ai-act" data-save="${idx}">💾 Save to Vault</button>
        </div></div>`;
      wireActs(think);
    } catch (e) {
      think.innerHTML = `<div class="ai-bubble bot">${esc(e.message)}</div>`;
    }
    chat.scrollTop = chat.scrollHeight;
  };
  $("#ai-send").onclick = () => ask();
  $("#ai-q").addEventListener("keydown", (e) => { if (e.key === "Enter") ask(); });
  const pulseTo = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.remove("ai-pulse"); void el.offsetWidth; el.classList.add("ai-pulse");
  };
  document.querySelectorAll(".ai-sug").forEach(b => {
    if (b.dataset.ask) b.onclick = () => ask(b.dataset.ask);
    else if (b.dataset.scroll) b.onclick = () => pulseTo(b.dataset.scroll);
    else if (b.dataset.quiz) b.onclick = () => { $("#ai-quiz-topic").value = b.dataset.quiz; pulseTo("#ai-quiz-card"); };
  });
  document.querySelectorAll(".ai-action").forEach(b => b.onclick = () => {
    const act = b.dataset.act, inp = $("#ai-q");
    if (act === "explain") { inp.value = "Explain simply: "; inp.focus(); }
    else if (act === "doubt") { inp.focus(); }
    else if (act === "plan") pulseTo("#ai-planner-card");
    else if (act === "summarize") ask("Summarize the most important points from my documents, in simple bullet points");
    else if (act === "tips") pulseTo("#ai-insights-card");
  });
  const va = $("#ai-view-analytics");
  if (va) va.onclick = () => { const n = document.querySelector('.navitem[data-nav="analytics"]'); if (n) n.click(); };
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
    if (deck && deck.cards.length) { draw(); box.scrollIntoView({ behavior: "smooth", block: "center" }); }
  });
  document.querySelectorAll("[data-quiztopic]").forEach(b => b.onclick = () => {
    $("#ai-quiz-topic").value = b.dataset.quiztopic;
    pulseTo("#ai-quiz-card");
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
    <label>Your name</label>
    <p class="small muted" style="margin:2px 0 6px">This is the name your partner sees — in the room, in chat and on the dashboard. Google sign-in fills it from your Google account (or your email), so change it here if that isn't your real name.</p>
    <div class="row"><input id="set-name" value="${esc(me.user.name)}" maxlength="120" style="max-width:280px"><button id="set-name-save">Save name</button></div>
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
  $("#set-name-save").onclick = async () => {
    const name = $("#set-name").value.trim();
    if (!name) { toast("Please enter a name"); return; }
    await api("/api/me/profile", { method: "PUT", body: JSON.stringify({ name }) });
    toast("Name updated"); await boot();
  };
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
