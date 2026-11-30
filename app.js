'use strict';
/* Traço — app de decalque com câmera (PWA) */

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* ================= Armazenamento (IndexedDB) ================= */
let dbPromise;
function openDB() {
  if (!dbPromise) dbPromise = new Promise((res, rej) => {
    const r = indexedDB.open('traco', 2);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('frames')) db.createObjectStore('frames'); // chave: [sessão, índice]
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbPromise;
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function store(mode) { return (await openDB()).transaction('projects', mode).objectStore('projects'); }
const DB = {
  all: async () => req((await store('readonly')).getAll()),
  put: async p => req((await store('readwrite')).put(p)),
  del: async id => req((await store('readwrite')).delete(id)),
};
/* Fotos do time-lapse ficam no armazenamento, não na RAM */
async function fstore(mode) { return (await openDB()).transaction('frames', mode).objectStore('frames'); }
const range = s => IDBKeyRange.bound([s, 0], [s, Infinity]);
const Frames = {
  put: async (s, i, blob) => req((await fstore('readwrite')).put(blob, [s, i])),
  keys: async s => req((await fstore('readonly')).getAllKeys(range(s))),
  get: async k => req((await fstore('readonly')).get(k)),
  clear: async s => req((await fstore('readwrite')).delete(range(s))),
  clearAll: async () => req((await fstore('readwrite')).clear()),
  async thin(s) { // apaga uma foto a cada duas
    const keys = await Frames.keys(s);
    const t = (await openDB()).transaction('frames', 'readwrite'), st = t.objectStore('frames');
    keys.forEach((k, i) => { if (i % 2 === 1) st.delete(k); });
    await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); });
    return Math.ceil(keys.length / 2);
  },
};

/* ================= Estado ================= */
const DEFAULTS = {
  opacity: 0.5, mode: 'original', removeWhite: false, tolerance: 40, invert: false, flip: false,
  lineColor: '#111111', sensitivity: 55, thickness: 1, detail: 1, levels: 4, paintColor: false, grid: 0,
};
const LINE_COLORS = ['#111111', '#ffffff', '#e23b3b', '#1e6bff', '#16a34a', '#f5c400'];
const GRID_STEPS = [0, 3, 4, 6];

const S = {
  project: null, saved: false, settings: { ...DEFAULTS },
  corners: null, size: [innerWidth, innerHeight],
  hidden: false, locked: false, view: 'home',
};

const el = {
  home: $('#home'), trace: $('#trace'), video: $('#video'), overlay: $('#overlay'), grid: $('#gridCanvas'),
  gestures: $('#gestures'), handles: $$('.handle'), toast: $('#toast'), modal: $('#modal'), modalBox: $('#modalBox'),
};
const octx = el.overlay.getContext('2d');

/* ================= Utilidades de UI ================= */
let toastTimer;
function toast(msg, ms = 2200) {
  el.toast.textContent = msg; el.toast.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms);
}
function openModal(html, onClose) {
  el.modalBox.innerHTML = html; el.modal.hidden = false; el.modal._onClose = onClose;
}
function closeModal() {
  if (el.modal.hidden) return;
  el.modal.hidden = true; el.modalBox.innerHTML = '';
  const f = el.modal._onClose; el.modal._onClose = null; if (f) f();
}
el.modal.addEventListener('click', e => { if (e.target === el.modal && !el.modal.dataset.busy) closeModal(); });
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtDate = t => new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
async function share(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Traço' }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  download(blob, name);
}
const stamp = () => { const d = new Date(); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; };
function canvasBlob(c, type, q) { return new Promise(r => c.toBlob(r, type, q)); }

/* ================= Processamento da imagem ================= */
const work = document.createElement('canvas');
let srcData = null;
const MAX_WORK = 1200;

function prepareSource(img) {
  const s = Math.min(1, MAX_WORK / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * s)), h = Math.max(1, Math.round(img.height * s));
  work.width = w; work.height = h;
  const c = work.getContext('2d', { willReadFrequently: true });
  c.clearRect(0, 0, w, h); c.drawImage(img, 0, 0, w, h);
  srcData = c.getImageData(0, 0, w, h);
  el.overlay.width = w; el.overlay.height = h;
  el.overlay.style.width = w + 'px'; el.overlay.style.height = h + 'px';
}

function hexRgb(h) { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }

function boxBlur(src, w, h) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      const l = x > 0 ? src[o + x - 1] : src[o + x], r = x < w - 1 ? src[o + x + 1] : src[o + x];
      tmp[o + x] = (l + src[o + x] + r) / 3;
    }
  }
  for (let y = 0; y < h; y++) {
    const o = y * w, up = y > 0 ? o - w : o, dn = y < h - 1 ? o + w : o;
    for (let x = 0; x < w; x++) out[o + x] = (tmp[up + x] + tmp[o + x] + tmp[dn + x]) / 3;
  }
  return out;
}
function dilate(a, w, h) {
  const out = new Uint8ClampedArray(a.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; let m = a[i];
    if (x > 0 && a[i - 1] > m) m = a[i - 1];
    if (x < w - 1 && a[i + 1] > m) m = a[i + 1];
    if (y > 0 && a[i - w] > m) m = a[i - w];
    if (y < h - 1 && a[i + w] > m) m = a[i + w];
    out[i] = m;
  }
  return out;
}

function renderContour(src, d, w, h, st) {
  const n = w * h;
  let g = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = src[i * 4 + 3] / 255;
    const lum = 0.299 * src[i * 4] + 0.587 * src[i * 4 + 1] + 0.114 * src[i * 4 + 2];
    g[i] = lum * a + 255 * (1 - a);
  }
  for (let k = 0; k < st.detail; k++) g = boxBlur(g, w, h);
  const thr = 10 + (100 - st.sensitivity) * 2.4;
  const soft = thr * 0.6 + 8;
  let A = new Uint8ClampedArray(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const tl = g[i - w - 1], t = g[i - w], tr = g[i - w + 1], l = g[i - 1], r = g[i + 1], bl = g[i + w - 1], b = g[i + w], br = g[i + w + 1];
      const gx = (tr + 2 * r + br) - (tl + 2 * l + bl);
      const gy = (bl + 2 * b + br) - (tl + 2 * t + tr);
      const v = (Math.sqrt(gx * gx + gy * gy) - thr) / soft;
      A[i] = v <= 0 ? 0 : v >= 1 ? 255 : v * 255;
    }
  }
  for (let k = 1; k < st.thickness; k++) A = dilate(A, w, h);
  const [cr, cg, cb] = hexRgb(st.lineColor);
  for (let i = 0; i < n; i++) { const j = i * 4; d[j] = cr; d[j + 1] = cg; d[j + 2] = cb; d[j + 3] = A[i]; }
}

function render() {
  if (!srcData) return;
  const st = S.settings, { width: w, height: h, data: src } = srcData;
  const out = octx.createImageData(w, h), d = out.data;
  if (st.mode === 'contour') {
    renderContour(src, d, w, h, st);
  } else {
    const paint = st.mode === 'paint', L = st.levels - 1, step = 255 / L;
    const lo = 255 - st.tolerance, rw = st.removeWhite, inv = st.invert, col = st.paintColor;
    for (let i = 0; i < d.length; i += 4) {
      let r = src[i], g = src[i + 1], b = src[i + 2], a = src[i + 3];
      if (rw) {
        const mn = Math.min(r, g, b);
        if (mn >= lo) a = 0; else if (mn > lo - 25) a = a * (lo - mn) / 25;
      }
      if (paint) {
        if (col) { r = Math.round(r / step) * step; g = Math.round(g / step) * step; b = Math.round(b / step) * step; }
        else { const v = Math.round((0.299 * r + 0.587 * g + 0.114 * b) / step) * step; r = g = b = v; }
      }
      if (inv) { r = 255 - r; g = 255 - g; b = 255 - b; }
      d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = a;
    }
  }
  octx.putImageData(out, 0, 0);
}
let renderPending = false;
function scheduleRender() {
  if (renderPending) return; renderPending = true;
  requestAnimationFrame(() => { renderPending = false; render(); });
}

/* Paleta (k-means simples) */
function computePalette(k = 6) {
  const box = $('#palette'); box.innerHTML = '';
  if (!srcData) return;
  const { data, width, height } = srcData, n = width * height;
  const stepN = Math.max(1, Math.floor(n / 4000)), pts = [];
  for (let i = 0; i < n; i += stepN) { const j = i * 4; if (data[j + 3] > 128) pts.push([data[j], data[j + 1], data[j + 2]]); }
  if (pts.length < k) return;
  // início pelo ponto mais distante: garante cores bem diferentes entre si
  const dist2 = (p, c) => (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 + (p[2] - c[2]) ** 2;
  let cents = [pts[Math.floor(pts.length / 2)].slice()];
  const near = pts.map(p => dist2(p, cents[0]));
  while (cents.length < k) {
    let bi = 0; for (let i = 1; i < pts.length; i++) if (near[i] > near[bi]) bi = i;
    if (near[bi] === 0) break;
    const c = pts[bi].slice(); cents.push(c);
    for (let i = 0; i < pts.length; i++) near[i] = Math.min(near[i], dist2(pts[i], c));
  }
  k = cents.length;
  let counts = new Array(k).fill(0);
  for (let it = 0; it < 12; it++) {
    const sums = cents.map(() => [0, 0, 0]); counts = new Array(k).fill(0);
    for (const p of pts) {
      let best = 0, bd = Infinity;
      for (let c = 0; c < k; c++) { const dr = p[0] - cents[c][0], dg = p[1] - cents[c][1], db = p[2] - cents[c][2]; const dd = dr * dr + dg * dg + db * db; if (dd < bd) { bd = dd; best = c; } }
      sums[best][0] += p[0]; sums[best][1] += p[1]; sums[best][2] += p[2]; counts[best]++;
    }
    cents = cents.map((c, i) => counts[i] ? sums[i].map(v => v / counts[i]) : c);
  }
  cents.map((c, i) => ({ c, n: counts[i] })).filter(x => x.n).sort((a, b) => b.n - a.n).forEach(({ c }) => {
    const hex = '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
    const lum = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
    const b = document.createElement('button');
    b.style.background = hex; b.style.color = lum > 140 ? '#000' : '#fff'; b.textContent = hex.toUpperCase();
    b.onclick = () => { navigator.clipboard?.writeText(hex.toUpperCase()); toast('Cor ' + hex.toUpperCase() + ' copiada'); };
    box.appendChild(b);
  });
}

/* ================= Posição: 4 cantos + homografia ================= */
function solve(A, b) {
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let m = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[m][i])) m = r;
    [A[i], A[m]] = [A[m], A[i]]; [b[i], b[m]] = [b[m], b[i]];
    for (let r = i + 1; r < n; r++) { const f = A[r][i] / A[i][i]; for (let c = i; c < n; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; }
  }
  const x = new Array(n);
  for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; }
  return x;
}
function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [X, Y] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -x * X, -y * X]); b.push(X);
    A.push([0, 0, 0, x, y, 1, -x * Y, -y * Y]); b.push(Y);
  }
  const h = solve(A, b);
  if (h.some(v => !isFinite(v))) return null;
  return `matrix3d(${h[0]},${h[3]},0,${h[6]},${h[1]},${h[4]},0,${h[7]},0,0,1,0,${h[2]},${h[5]},0,1)`;
}
function applyTransform() {
  if (!S.corners || !srcData) return;
  const w = el.overlay.width, h = el.overlay.height;
  const src = S.settings.flip ? [[w, 0], [0, 0], [0, h], [w, h]] : [[0, 0], [w, 0], [w, h], [0, h]];
  const m = homography(src, S.corners);
  if (m) el.overlay.style.transform = m;
  el.handles.forEach((hd, i) => hd.style.transform = `translate(${S.corners[i][0]}px,${S.corners[i][1]}px)`);
}
function fitCorners() {
  const W = innerWidth, H = innerHeight, w = el.overlay.width, h = el.overlay.height;
  const s = Math.min(W * 0.86 / w, H * 0.58 / h);
  const cw = w * s, ch = h * s, x = (W - cw) / 2, y = (H - ch) / 2 - H * 0.05;
  S.corners = [[x, y], [x + cw, y], [x + cw, y + ch], [x, y + ch]];
}
const centroid = () => S.corners.reduce((a, [x, y]) => [a[0] + x / 4, a[1] + y / 4], [0, 0]);
function rotate90() {
  const [cx, cy] = centroid();
  S.corners = S.corners.map(([x, y]) => [cx - (y - cy), cy + (x - cx)]);
  applyTransform(); markDirty();
}
function similarity(a0, b0, a1, b1) {
  const d0 = Math.hypot(b0.x - a0.x, b0.y - a0.y), d1 = Math.hypot(b1.x - a1.x, b1.y - a1.y);
  if (d0 < 2) return;
  const m0 = { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 }, m1 = { x: (a1.x + b1.x) / 2, y: (a1.y + b1.y) / 2 };
  const s = d1 / d0, r = Math.atan2(b1.y - a1.y, b1.x - a1.x) - Math.atan2(b0.y - a0.y, b0.x - a0.x);
  const c = Math.cos(r) * s, sn = Math.sin(r) * s;
  S.corners = S.corners.map(([x, y]) => { const px = x - m0.x, py = y - m0.y; return [m1.x + c * px - sn * py, m1.y + sn * px + c * py]; });
}

/* Gestos sobre a tela */
const pts = new Map();
let tap = null;
el.gestures.addEventListener('pointerdown', e => {
  el.gestures.setPointerCapture(e.pointerId);
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  tap = pts.size === 1 ? { x: e.clientX, y: e.clientY, moved: false } : null;
});
el.gestures.addEventListener('pointermove', e => {
  if (!pts.has(e.pointerId) || S.locked || !S.corners) return;
  const prev = pts.get(e.pointerId), cur = { x: e.clientX, y: e.clientY };
  if (pts.size === 1) {
    if (tap && !tap.moved) {
      if (Math.hypot(cur.x - tap.x, cur.y - tap.y) < 8) return;
      tap.moved = true;
    }
    const dx = cur.x - prev.x, dy = cur.y - prev.y;
    S.corners = S.corners.map(([x, y]) => [x + dx, y + dy]);
  } else {
    const ids = [...pts.keys()].slice(0, 2);
    if (!ids.includes(e.pointerId)) { pts.set(e.pointerId, cur); return; }
    const a0 = pts.get(ids[0]), b0 = pts.get(ids[1]);
    const a1 = ids[0] === e.pointerId ? cur : a0, b1 = ids[1] === e.pointerId ? cur : b0;
    similarity(a0, b0, a1, b1);
  }
  pts.set(e.pointerId, cur);
  applyTransform(); markDirty();
});
function endPointer(e) {
  if (!pts.has(e.pointerId)) return;
  pts.delete(e.pointerId);
  if (tap && !tap.moved && pts.size === 0) closeSheets();
  if (pts.size === 0) tap = null;
}
el.gestures.addEventListener('pointerup', endPointer);
el.gestures.addEventListener('pointercancel', endPointer);

/* Alças de perspectiva */
el.handles.forEach(hd => {
  const i = +hd.dataset.i; let last = null;
  hd.addEventListener('pointerdown', e => { e.stopPropagation(); hd.setPointerCapture(e.pointerId); last = { x: e.clientX, y: e.clientY }; });
  hd.addEventListener('pointermove', e => {
    if (!last) return;
    S.corners[i] = [clamp(S.corners[i][0] + e.clientX - last.x, 12, innerWidth - 12), clamp(S.corners[i][1] + e.clientY - last.y, 12, innerHeight - 12)];
    last = { x: e.clientX, y: e.clientY }; applyTransform(); markDirty();
  });
  const up = () => { last = null; };
  hd.addEventListener('pointerup', up); hd.addEventListener('pointercancel', up);
});

/* ================= Grade ================= */
function drawGrid() {
  const c = el.grid, dpr = devicePixelRatio || 1, W = innerWidth, H = innerHeight;
  c.width = W * dpr; c.height = H * dpr;
  const ctx = c.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  const n = S.settings.grid; if (!n) return;
  const lines = [];
  for (let i = 1; i < n; i++) { lines.push([W * i / n, 0, W * i / n, H]); lines.push([0, H * i / n, W, H * i / n]); }
  for (const [style, width] of [['rgba(0,0,0,.35)', 3], ['rgba(255,255,255,.75)', 1]]) {
    ctx.strokeStyle = style; ctx.lineWidth = width; ctx.beginPath();
    for (const [x1, y1, x2, y2] of lines) { ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); }
    ctx.stroke();
  }
}
function updateGridBtn() {
  const n = S.settings.grid;
  $('#gridBtn').classList.toggle('on', !!n);
  $('#gridLabel').textContent = n ? `${n}×${n}` : 'Grade';
}
$('#gridBtn').onclick = () => {
  const i = GRID_STEPS.indexOf(S.settings.grid);
  S.settings.grid = GRID_STEPS[(i + 1) % GRID_STEPS.length];
  drawGrid(); updateGridBtn(); markDirty();
  toast(S.settings.grid ? `Grade ${S.settings.grid}×${S.settings.grid}` : 'Grade desligada', 1200);
};

/* ================= Câmera, lanterna e tela ligada ================= */
let stream = null, torchOn = false, wakeLock = null;
async function startCamera() {
  const msg = $('#camMsg');
  if (!navigator.mediaDevices?.getUserMedia) { msg.hidden = false; msg.textContent = 'Este navegador não dá acesso à câmera. Abra no Chrome.'; return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    el.video.srcObject = stream;
    await el.video.play().catch(() => {});
    msg.hidden = true;
    const track = stream.getVideoTracks()[0];
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    $('#torchBtn').hidden = !caps.torch;
  } catch (err) {
    msg.hidden = false;
    msg.textContent = err.name === 'NotAllowedError'
      ? 'Permita o acesso à câmera nas configurações do navegador para usar o Traço.'
      : 'Não foi possível abrir a câmera (' + err.name + ').';
  }
  requestWake();
}
function stopCamera() {
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null; torchOn = false; $('#torchBtn').classList.remove('on');
  el.video.srcObject = null;
  wakeLock?.release().catch(() => {}); wakeLock = null;
}
async function requestWake() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch { }
}
$('#torchBtn').onclick = async () => {
  const track = stream?.getVideoTracks()[0]; if (!track) return;
  torchOn = !torchOn;
  try { await track.applyConstraints({ advanced: [{ torch: torchOn }] }); } catch { torchOn = false; toast('Lanterna indisponível'); }
  $('#torchBtn').classList.toggle('on', torchOn);
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.view === 'trace') {
    if (!stream || !stream.active) startCamera(); else requestWake();
  }
});

/* ================= Controles ================= */
function setSetting(key, value) {
  S.settings[key] = value;
  if (key === 'opacity') return updateOpacity();
  if (key === 'flip') applyTransform(); else scheduleRender();
  updateGroups(); markDirty();
}
$$('[data-key]').forEach(inp => {
  inp.addEventListener('input', () => setSetting(inp.dataset.key, inp.type === 'checkbox' ? inp.checked : +inp.value));
});
$$('#modeSeg button').forEach(b => b.onclick = () => { S.settings.mode = b.dataset.mode; syncControls(); scheduleRender(); markDirty(); });
LINE_COLORS.forEach(c => {
  const b = document.createElement('button'); b.style.background = c; b.dataset.c = c;
  b.onclick = () => { S.settings.lineColor = c; syncControls(); scheduleRender(); markDirty(); };
  $('#lineColors').appendChild(b);
});
const opIn = $('#opacity');
opIn.addEventListener('input', () => { S.settings.opacity = opIn.value / 100; updateOpacity(); markDirty(); });
function updateOpacity() {
  el.overlay.style.opacity = S.hidden ? 0 : S.settings.opacity;
  $('#opacityVal').textContent = Math.round(S.settings.opacity * 100) + '%';
}
$('#eyeBtn').onclick = () => {
  S.hidden = !S.hidden; updateOpacity();
  $('#eyeBtn use').setAttribute('href', S.hidden ? '#i-eyeoff' : '#i-eye');
  $('#eyeBtn').classList.toggle('on', S.hidden);
};
function updateGroups() {
  const m = S.settings.mode;
  $$('[data-show]').forEach(x => x.hidden = x.dataset.show !== m);
  $$('[data-hide]').forEach(x => x.hidden = x.dataset.hide === m);
  $$('[data-needs]').forEach(x => x.hidden = !S.settings[x.dataset.needs]);
}
function syncControls() {
  const st = S.settings;
  $$('[data-key]').forEach(inp => { if (inp.type === 'checkbox') inp.checked = !!st[inp.dataset.key]; else inp.value = st[inp.dataset.key]; });
  $$('#modeSeg button').forEach(b => b.classList.toggle('active', b.dataset.mode === st.mode));
  $$('#lineColors button').forEach(b => b.classList.toggle('active', b.dataset.c === st.lineColor));
  opIn.value = Math.round(st.opacity * 100);
  updateOpacity(); updateGroups(); updateGridBtn(); drawGrid();
}

/* Painéis */
function closeSheets() {
  $$('.sheet.open').forEach(s => s.classList.remove('open'));
  $$('#toolbar [data-sheet]').forEach(b => b.classList.remove('active'));
}
$$('#toolbar [data-sheet]').forEach(b => b.onclick = () => {
  const sh = $('#' + b.dataset.sheet), wasOpen = sh.classList.contains('open');
  closeSheets();
  if (!wasOpen) { sh.classList.add('open'); b.classList.add('active'); }
});
// Ao arrastar um controle, o painel fica transparente para você ver o efeito na imagem
$$('.sheet input[type=range]').forEach(inp => {
  const row = inp.closest('.row'), sheet = inp.closest('.sheet');
  inp.addEventListener('pointerdown', () => { sheet.classList.add('peek'); row.classList.add('live'); });
});
const unpeek = () => $$('.sheet.peek').forEach(s => { s.classList.remove('peek'); s.querySelectorAll('.live').forEach(r => r.classList.remove('live')); });
addEventListener('pointerup', unpeek); addEventListener('pointercancel', unpeek);
function setPersp(on) {
  $('#perspective').checked = on;
  if (on) closeSheets();
  el.trace.classList.toggle('persp', on);
}
$('#perspective').addEventListener('change', e => setPersp(e.target.checked));
$('#perspDone').onclick = () => { setPersp(false); toast('Perspectiva ajustada', 1200); };
$('#perspReset').onclick = () => { fitCorners(); applyTransform(); markDirty(); };
$('#rotBtn').onclick = rotate90;
$('#resetBtn').onclick = () => { fitCorners(); applyTransform(); markDirty(); };

/* ================= Travar toque ================= */
$('#lockBtn').onclick = () => {
  closeSheets(); S.locked = true; el.trace.classList.add('locked'); pts.clear();
  toast('Tela travada. Segure o cadeado para destravar.', 2600);
};
(() => {
  const btn = $('#unlockBtn'); let t = null;
  const cancel = () => { clearTimeout(t); t = null; btn.classList.remove('holding'); };
  btn.addEventListener('pointerdown', e => {
    e.preventDefault(); btn.classList.add('holding');
    t = setTimeout(() => { cancel(); S.locked = false; el.trace.classList.remove('locked'); toast('Destravado', 1000); }, 800);
  });
  btn.addEventListener('pointerup', cancel); btn.addEventListener('pointercancel', cancel); btn.addEventListener('pointerleave', cancel);
  btn.addEventListener('contextmenu', e => e.preventDefault());
  $('#lockLayer').addEventListener('pointerdown', e => { if (e.target === $('#lockLayer')) toast('Segure o cadeado para destravar', 1400); });
})();

/* ================= Projetos: salvar e abrir ================= */
async function encodeImage(bmp) {
  const s = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  let image = await canvasBlob(c, 'image/webp', 0.92);
  if (!image || image.type !== 'image/webp') image = await canvasBlob(c, 'image/png');
  const t = document.createElement('canvas'), ts = 360 / Math.max(c.width, c.height);
  t.width = Math.round(c.width * ts); t.height = Math.round(c.height * ts);
  const tc = t.getContext('2d'); tc.fillStyle = '#fff'; tc.fillRect(0, 0, t.width, t.height); tc.drawImage(c, 0, 0, t.width, t.height);
  const thumb = await canvasBlob(t, 'image/jpeg', 0.82);
  return { image, thumb };
}
const normCorners = () => S.corners.map(([x, y]) => [x / innerWidth, y / innerHeight]);

let saveTimer = null;
function markDirty() {
  if (!S.saved) return;
  clearTimeout(saveTimer); saveTimer = setTimeout(persist, 700);
}
async function persist() {
  clearTimeout(saveTimer);
  const p = S.project; if (!p) return;
  p.settings = { ...S.settings }; p.corners = normCorners(); p.updatedAt = Date.now();
  try { await DB.put(p); } catch (e) { toast('Não foi possível salvar: ' + e.message); }
}
function updateTitle() {
  $('#titleBtn').textContent = S.project?.name || 'Sem título';
  $('#saveBtn').classList.toggle('saved', S.saved);
}
function askName(title, value, okLabel) {
  return new Promise(resolve => {
    openModal(`<h3>${esc(title)}</h3><input type="text" id="nameIn" maxlength="60" value="${esc(value)}">
      <div class="actions"><button class="btn" id="nCancel">Cancelar</button><button class="btn primary" id="nOk">${esc(okLabel)}</button></div>`, () => resolve(null));
    const inp = $('#nameIn'); setTimeout(() => { inp.focus(); inp.select(); }, 50);
    const ok = () => { const v = inp.value.trim() || value; el.modal._onClose = null; closeModal(); resolve(v); };
    $('#nOk').onclick = ok; inp.onkeydown = e => { if (e.key === 'Enter') ok(); };
    $('#nCancel').onclick = closeModal;
  });
}
$('#saveBtn').onclick = async () => {
  if (S.saved) { await persist(); toast('Já está salvo. As mudanças são guardadas sozinhas.'); return; }
  const name = await askName('Salvar no app', 'Desenho ' + new Date().toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }), 'Salvar');
  if (!name) return;
  S.project.name = name; S.saved = true;
  await persist(); updateTitle();
  navigator.storage?.persist?.();
  toast('Salvo! Fica disponível mesmo sem internet.');
};
$('#titleBtn').onclick = async () => {
  if (!S.saved) return $('#saveBtn').click();
  const name = await askName('Renomear', S.project.name, 'OK');
  if (name) { S.project.name = name; updateTitle(); persist(); }
};

async function openProject(p, saved, bmp) {
  S.project = p; S.saved = saved; S.settings = { ...DEFAULTS, ...p.settings };
  S.hidden = false; $('#eyeBtn use').setAttribute('href', '#i-eye'); $('#eyeBtn').classList.remove('on');
  const img = bmp || await createImageBitmap(p.image);
  prepareSource(img);
  S.size = [innerWidth, innerHeight];
  if (p.corners) S.corners = p.corners.map(([x, y]) => [x * innerWidth, y * innerHeight]); else fitCorners();
  $('#perspective').checked = false; el.trace.classList.remove('persp', 'locked'); S.locked = false;
  syncControls(); render(); applyTransform(); computePalette(); updateTitle(); renderResults();
  showView('trace');
  history.pushState({ v: 'trace' }, '');
  startCamera();
}
function showView(v) {
  S.view = v;
  el.home.classList.toggle('active', v === 'home');
  el.trace.classList.toggle('active', v === 'trace');
}
function leaveTrace() {
  const wasRec = TL.on;
  closeSheets(); closeModal(); stopCamera();
  if (S.saved) persist();
  showView('home'); renderHome();
  if (wasRec) tlStop(true);
}
$('#backBtn').onclick = () => history.back();
addEventListener('popstate', () => {
  if (S.view !== 'trace') return;
  if (!el.modal.hidden) { closeModal(); history.pushState({ v: 'trace' }, ''); return; }
  if (!S.saved && !confirm('Sair sem salvar esta imagem?')) { history.pushState({ v: 'trace' }, ''); return; }
  leaveTrace();
});

$('#newBtn').onclick = () => $('#fileInput').click();
$('#fileInput').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const bmp = await createImageBitmap(f);
    const { image, thumb } = await encodeImage(bmp);
    const p = { id: uid(), name: '', createdAt: Date.now(), updatedAt: Date.now(), image, thumb, settings: {}, corners: null, results: [] };
    openProject(p, false, bmp);
  } catch (err) {
    toast('Não consegui abrir essa imagem. Tente um JPG ou PNG.');
  }
});

let homeUrls = [];
async function renderHome() {
  homeUrls.forEach(URL.revokeObjectURL); homeUrls = [];
  let list = [];
  try { list = (await DB.all()).sort((a, b) => b.updatedAt - a.updatedAt); } catch { }
  const box = $('#projects'); box.innerHTML = '';
  $('#emptyMsg').hidden = list.length > 0;
  for (const p of list) {
    const url = URL.createObjectURL(p.thumb); homeUrls.push(url);
    const card = document.createElement('div'); card.className = 'proj';
    card.innerHTML = `<button class="open"><img src="${url}" alt=""><div class="meta"><b>${esc(p.name || 'Sem título')}</b><small>${fmtDate(p.updatedAt)}${p.results?.length ? ' · ' + p.results.length + ' foto' + (p.results.length > 1 ? 's' : '') : ''}</small></div></button>
      <button class="del" aria-label="Excluir"><svg class="ic"><use href="#i-trash"/></svg></button>`;
    card.querySelector('.open').onclick = () => openProject(p, true);
    card.querySelector('.del').onclick = async () => {
      if (!confirm(`Excluir "${p.name || 'Sem título'}"?`)) return;
      await DB.del(p.id); renderHome();
    };
    box.appendChild(card);
  }
}

addEventListener('resize', () => {
  if (S.corners) {
    const [w0, h0] = S.size, fx = innerWidth / w0, fy = innerHeight / h0;
    S.corners = S.corners.map(([x, y]) => [x * fx, y * fy]);
    applyTransform();
  }
  S.size = [innerWidth, innerHeight];
  if (S.view === 'trace') drawGrid();
});

/* ================= Foto do resultado + comparação ================= */
let resultUrls = [];
function renderResults() {
  resultUrls.forEach(URL.revokeObjectURL); resultUrls = [];
  const box = $('#results'); box.innerHTML = '';
  (S.project?.results || []).slice().reverse().forEach(r => {
    const url = URL.createObjectURL(r.blob); resultUrls.push(url);
    const b = document.createElement('button'); b.innerHTML = `<img src="${url}" alt="">`;
    b.onclick = () => openCompare(r); box.appendChild(b);
  });
}
$('#shotBtn').onclick = async () => {
  const v = el.video;
  if (!v.videoWidth) return toast('A câmera ainda não está pronta');
  const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  const blob = await canvasBlob(c, 'image/jpeg', 0.9);
  const fx = $('#flashFx'); fx.classList.remove('on'); void fx.offsetWidth; fx.classList.add('on');
  const r = { id: uid(), blob, at: Date.now() };
  S.project.results.push(r);
  if (S.saved) persist();
  renderResults(); openCompare(r);
  if (!S.saved) toast('Salve a imagem para guardar as fotos no app', 2600);
};
async function composeCompare(r) {
  const [a, b] = await Promise.all([createImageBitmap(S.project.image), createImageBitmap(r.blob)]);
  const H = 1080, pad = 40, label = 70;
  const wa = Math.round(a.width * H / a.height), wb = Math.round(b.width * H / b.height);
  const c = document.createElement('canvas'); c.width = wa + wb + pad * 3; c.height = H + pad * 2 + label;
  const x = c.getContext('2d');
  x.fillStyle = '#16120f'; x.fillRect(0, 0, c.width, c.height);
  x.fillStyle = '#fff'; x.fillRect(pad, pad, wa, H);
  x.drawImage(a, pad, pad, wa, H); x.drawImage(b, pad * 2 + wa, pad, wb, H);
  x.fillStyle = '#f5efe8'; x.font = '600 36px system-ui, sans-serif'; x.textAlign = 'center';
  x.fillText('Original', pad + wa / 2, pad + H + 52); x.fillText('Meu desenho', pad * 2 + wa + wb / 2, pad + H + 52);
  return canvasBlob(c, 'image/jpeg', 0.9);
}
function openCompare(r) {
  const ua = URL.createObjectURL(S.project.image), ub = URL.createObjectURL(r.blob);
  openModal(`<h3>Original × seu desenho</h3>
    <div class="compare"><figure><img src="${ua}"><figcaption>Original</figcaption></figure><figure><img src="${ub}"><figcaption>Seu desenho · ${fmtDate(r.at)}</figcaption></figure></div>
    <div class="actions">
      <button class="btn primary" id="cShare"><svg class="ic"><use href="#i-share"/></svg>Compartilhar lado a lado</button>
      <button class="btn" id="cPhoto"><svg class="ic"><use href="#i-download"/></svg>Só a foto</button>
      <button class="btn danger" id="cDel"><svg class="ic"><use href="#i-trash"/></svg>Excluir foto</button>
      <button class="btn" id="cClose">Fechar</button>
    </div>`, () => { URL.revokeObjectURL(ua); URL.revokeObjectURL(ub); });
  $('#cShare').onclick = async () => share(await composeCompare(r), `traco-comparacao-${stamp()}.jpg`);
  $('#cPhoto').onclick = () => share(r.blob, `traco-desenho-${stamp()}.jpg`);
  $('#cDel').onclick = () => {
    if (!confirm('Excluir esta foto?')) return;
    S.project.results = S.project.results.filter(x => x.id !== r.id);
    if (S.saved) persist(); renderResults(); closeModal();
  };
  $('#cClose').onclick = closeModal;
}

/* ================= Time-lapse ================= */
// As fotos vão direto para o armazenamento (IndexedDB), então a RAM fica livre.
// Ao passar de TL_MAX fotos, uma a cada duas é descartada e o intervalo dobra.
// Se o app fechar no meio, a gravação é recuperada ao abrir de novo.
const TL_MAX = 1500, TL_META = 'traco-tl';
const TL = { on: false, s: null, base: 2, every: 2, next: 0, count: 0, timer: null, tick: null, start: 0, canvas: null, busy: 0, thinning: false };
const saveMeta = () => localStorage.setItem(TL_META, JSON.stringify({ s: TL.s, start: TL.start }));
const clearMeta = () => localStorage.removeItem(TL_META);
const fmtDur = s => s >= 60 ? `${Math.floor(s / 60)}min${s % 60 ? ' ' + (s % 60) + 's' : ''}` : `${s}s`;

function tlSyncUI() {
  $$('#tlInterval button').forEach(b => b.classList.toggle('active', +b.dataset.v === TL.base));
  $('#tlToggle').textContent = TL.on ? 'Parar e gerar vídeo' : 'Iniciar gravação';
  $('#tlToggle').classList.toggle('danger', TL.on); $('#tlToggle').classList.toggle('primary', !TL.on);
  $('#tlEstimate').textContent = `1 hora desenhando vira um vídeo de ${fmtDur(Math.round(3600 / TL.base / 24))}. ` +
    'Gravações longas são compactadas sozinhas, e o vídeo final fica entre 1 e 2 minutos.';
  $('#recPill').hidden = !TL.on;
}
$$('#tlInterval button').forEach(b => b.onclick = () => {
  if (TL.on) return toast('Pare a gravação para mudar o intervalo');
  TL.base = +b.dataset.v; tlSyncUI();
});
function tlSchedule() { clearInterval(TL.timer); TL.timer = setInterval(tlGrab, TL.every * 1000); }
function tlGrab() {
  const v = el.video; if (!TL.on || TL.thinning || !v.videoWidth || document.hidden) return;
  const c = TL.canvas;
  if (!c.width) {
    const s = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight));
    c.width = Math.round(v.videoWidth * s / 2) * 2; c.height = Math.round(v.videoHeight * s / 2) * 2;
  }
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  const i = TL.next++, s = TL.s;
  TL.busy++;
  c.toBlob(async b => {
    try {
      if (!b) return;
      await Frames.put(s, i, b); TL.count++;
      if (TL.on && TL.count >= TL_MAX && !TL.thinning) tlThin();
    } catch (e) {
      toast('Sem espaço no celular para continuar gravando. Gerando o vídeo…', 3500);
      setTimeout(() => TL.on && tlStop(true), 0);
    } finally { TL.busy--; }
  }, 'image/jpeg', 0.8);
}
async function tlThin() {
  TL.thinning = true;
  try {
    while (TL.busy) await sleep(30);
    TL.count = await Frames.thin(TL.s);
    TL.every *= 2; tlSchedule();
  } finally { TL.thinning = false; }
}
function tlTick() {
  const s = Math.floor((Date.now() - TL.start) / 1000);
  $('#recTime').textContent = `${String(Math.floor(s / 3600) ? Math.floor(s / 3600) + ':' : '')}${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  $('#recFrames').textContent = `${TL.count} fotos`;
}
async function tlStartRec() {
  if (!el.video.videoWidth) return toast('A câmera ainda não está pronta');
  if (typeof MediaRecorder === 'undefined') return toast('Este navegador não grava vídeo');
  TL.canvas = document.createElement('canvas'); TL.canvas.width = 0;
  Object.assign(TL, { on: true, s: uid(), every: TL.base, next: 0, count: 0, start: Date.now() });
  saveMeta();
  navigator.storage?.persist?.();
  tlGrab(); tlSchedule(); TL.tick = setInterval(tlTick, 500); tlTick();
  tlSyncUI(); closeSheets();
  toast('Gravando time-lapse. Agora é só desenhar!');
}
async function tlStop(build = true) {
  if (!TL.on) return;
  clearInterval(TL.timer); clearInterval(TL.tick); TL.on = false; tlSyncUI();
  while (TL.busy || TL.thinning) await sleep(50);
  if (!build) { await Frames.clear(TL.s); clearMeta(); return; }
  await tlFinish(TL.s);
}
async function tlFinish(s) {
  const keys = await Frames.keys(s);
  if (keys.length < 3) { await Frames.clear(s); clearMeta(); return toast('Gravação muito curta para virar vídeo'); }
  closeSheets();
  el.modal.dataset.busy = '1';
  openModal(`<h3>Gerando seu vídeo…</h3><p class="hint">Deixe o app aberto. Leva mais ou menos o tempo do vídeo final (${fmtDur(Math.ceil(keys.length / 24) + 1)}).</p><div class="progress"><div id="tlProg"></div></div>`);
  try {
    const { blob, ext } = await tlBuild(keys, p => { const b = $('#tlProg'); if (b) b.style.width = (p * 100).toFixed(1) + '%'; });
    await Frames.clear(s); clearMeta();
    delete el.modal.dataset.busy;
    showVideo(blob, ext);
  } catch (e) {
    delete el.modal.dataset.busy; closeModal();
    toast('Erro ao gerar o vídeo. As fotos continuam guardadas; abra o app de novo para tentar.', 5000);
  }
}
async function tlBuild(keys, onProgress) {
  const fps = 24;
  const mime = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
    .find(t => MediaRecorder.isTypeSupported(t));
  if (!mime) throw new Error('formato de vídeo não suportado');
  const load = async i => createImageBitmap(await Frames.get(keys[Math.min(i, keys.length - 1)]));
  const first = await load(0);
  const c = document.createElement('canvas'), ctx = c.getContext('2d');
  c.width = first.width - first.width % 2; c.height = first.height - first.height % 2;
  ctx.drawImage(first, 0, 0, c.width, c.height); first.close();
  const cs = c.captureStream(fps);
  const rec = new MediaRecorder(cs, { mimeType: mime, videoBitsPerSecond: 8e6 });
  const chunks = []; rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise(r => rec.onstop = r);
  rec.start(1000);
  const frameMs = 1000 / fps, total = keys.length + Math.round(fps * 1.2);
  let next = performance.now(), pending = load(0);
  for (let i = 0; i < total; i++) {
    const bmp = await pending;
    pending = i + 1 < total ? load(i + 1) : null; // já carrega a próxima enquanto espera
    ctx.drawImage(bmp, 0, 0, c.width, c.height); bmp.close();
    onProgress(i / total);
    next += frameMs; const wait = next - performance.now(); if (wait > 0) await sleep(wait);
  }
  rec.stop(); await stopped; cs.getTracks().forEach(t => t.stop());
  const type = mime.split(';')[0];
  return { blob: new Blob(chunks, { type }), ext: type === 'video/mp4' ? 'mp4' : 'webm' };
}
function showVideo(blob, ext) {
  const url = URL.createObjectURL(blob), name = `traco-timelapse-${stamp()}.${ext}`;
  openModal(`<h3>Seu time-lapse está pronto</h3><video src="${url}" controls autoplay loop muted playsinline></video>
    <div class="actions">
      <button class="btn primary" id="vShare"><svg class="ic"><use href="#i-share"/></svg>Compartilhar</button>
      <button class="btn" id="vSave"><svg class="ic"><use href="#i-download"/></svg>Baixar</button>
      <button class="btn" id="vClose">Fechar</button>
    </div>
    ${ext === 'webm' ? '<p class="hint">Vídeo em WebM. Se alguma rede social não aceitar, converta para MP4.</p>' : ''}`,
    () => URL.revokeObjectURL(url));
  $('#vShare').onclick = () => share(blob, name);
  $('#vSave').onclick = () => download(blob, name);
  $('#vClose').onclick = () => { if (confirm('Fechar? Baixe ou compartilhe antes, o vídeo não fica salvo no app.')) closeModal(); };
}
$('#tlToggle').onclick = () => TL.on ? tlStop(true) : tlStartRec();
$('#recPill').onclick = () => { if (!S.locked) $('[data-sheet="sheetTimelapse"]').click(); };

/* Recupera uma gravação interrompida (app fechado, celular reiniciado etc.) */
async function tlRecover() {
  let m = null; try { m = JSON.parse(localStorage.getItem(TL_META)); } catch { }
  if (!m) { Frames.clearAll().catch(() => {}); return; }
  const keys = await Frames.keys(m.s).catch(() => []);
  if (keys.length < 3) { Frames.clear(m.s).catch(() => {}); clearMeta(); return; }
  openModal(`<h3>Time-lapse não finalizado</h3>
    <p class="hint">Uma gravação de ${new Date(m.start).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}, com ${keys.length} fotos, foi interrompida antes de virar vídeo.</p>
    <div class="actions"><button class="btn danger" id="rDrop">Descartar</button><button class="btn primary" id="rBuild">Gerar vídeo</button></div>`);
  $('#rBuild').onclick = () => { closeModal(); tlFinish(m.s); };
  $('#rDrop').onclick = async () => { if (!confirm('Descartar essa gravação?')) return; await Frames.clear(m.s); clearMeta(); closeModal(); };
}

/* ================= Instalação + offline ================= */
let installEvt = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('#installBtn').hidden = false; });
$('#installBtn').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('#installBtn').hidden = true; };
addEventListener('appinstalled', () => { $('#installBtn').hidden = true; });
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}

/* ================= Início ================= */
history.replaceState({ v: 'home' }, '');
tlSyncUI();
renderHome();
tlRecover();
