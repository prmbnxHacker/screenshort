"use strict";

// ============================================================ settings
const TEXT_DARK = "#202124";  
const TEXT_LIGHT = "#e8eaed"; 
const FONT_FAMILY = '"Segoe UI", Arial, "Helvetica Neue", sans-serif';
const FONT_SCALE = 0.65;      
const FIT_MAX_VH = 0.85;      
const DRAG_THRESHOLD = 4;     
const MIN_SEL = 4;            
const HIT_SLOP = 24;          
const SOLID_TOLERANCE = 30;   
const SOLID_FRACTION = 0.7;   
const OCR_MIN_CONF = 20;      
const OCR_WHITELIST = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-_/:?=&%# ";
const OCR_TOP = 0.22;         
const OCR_TOP_MIN = 220;

// ============================================================ state
const $ = (id) => document.getElementById(id);
const imgCanvas = $("image"), ovCanvas = $("overlay");
const imgCtx = imgCanvas.getContext("2d", { willReadFrequently: true });
const ovCtx = ovCanvas.getContext("2d");
const measureCtx = document.createElement("canvas").getContext("2d");
const stage = $("stage"), wrap = $("wrap");

let capturedDataUrl = null; 
let undoStack = [];         
let segments = [];          
let selection = null;       
let hovered = null;         
let press = null;           
let viewScale = 1;          
let edit = null;            
let ocrRun = 0;             
let ocrDone = false;
let ocrWorkerP = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const setStatus = (t, isError = false) => {
  const el = $("status");
  el.textContent = el.title = t;
  el.style.color = isError ? "#ff6b6b" : "#aaa";
  console.log("[editor] " + t);
};
const fail = (t) => setStatus(t, true);
const setOcrStatus = (t, busy = false) => {
  const el = $("ocrStatus");
  el.textContent = t;
  el.classList.toggle("busy", busy);
};

// ============================================================ PASTE & DRAG-DROP
document.addEventListener("paste", (e) => {
  const items = (e.clipboardData || window.clipboardData).items;
  for (const item of items) {
    if (item.type.indexOf("image") === 0) {
      const blob = item.getAsFile();
      const reader = new FileReader();
      reader.onload = (event) => {
        loadDataUrl(event.target.result).catch((err) => fail(err.message));
      };
      reader.readAsDataURL(blob);
      e.preventDefault();
      break;
    }
  }
});

document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
    const file = e.dataTransfer.files[0];
    if (file.type.startsWith("image/")) {
      const reader = new FileReader();
      reader.onload = (event) => {
        loadDataUrl(event.target.result).catch((err) => fail(err.message));
      };
      reader.readAsDataURL(file);
    }
  }
});

// ============================================================ display
function loadDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      closeEdit();
      capturedDataUrl = dataUrl;
      undoStack = [];
      segments = [];
      selection = hovered = null;
      $("hint").hidden = true;
      stage.hidden = false;
      setCanvasSize(img.naturalWidth, img.naturalHeight);
      imgCtx.drawImage(img, 0, 0);
      drawOverlay();
      setStatus(`${img.naturalWidth}×${img.naturalHeight} loaded. Click any text to edit it, or drag a box.`);
      startOcr();
      resolve();
    };
    img.onerror = () => reject(new Error("Could not load image."));
    img.src = dataUrl;
  });
}

function setCanvasSize(w, h) {
  imgCanvas.width = ovCanvas.width = w;
  imgCanvas.height = ovCanvas.height = h;
  layout();
}

function layout() {
  if (stage.hidden || !imgCanvas.width) return;
  const zoom = $("zoom").value;
  if (zoom === "fit") {
    const cs = getComputedStyle(wrap);
    const availW = wrap.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const availH = Math.min(
      wrap.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom),
      window.innerHeight * FIT_MAX_VH);
    viewScale = Math.min(availW / imgCanvas.width, availH / imgCanvas.height, 1);
  } else {
    viewScale = Number(zoom) / (window.devicePixelRatio || 1);
  }
  viewScale = Math.max(viewScale, 0.01);
  stage.style.width = imgCanvas.width * viewScale + "px";
  stage.style.height = imgCanvas.height * viewScale + "px";
  positionEditor();
  drawOverlay();
}
window.addEventListener("resize", layout);

function toImage(e) {
  const r = ovCanvas.getBoundingClientRect();
  return {
    x: Math.round(clamp((e.clientX - r.left) * (ovCanvas.width / r.width), 0, ovCanvas.width)),
    y: Math.round(clamp((e.clientY - r.top) * (ovCanvas.height / r.height), 0, ovCanvas.height))
  };
}

function drawOverlay() {
  ovCtx.clearRect(0, 0, ovCanvas.width, ovCanvas.height);
  const lw = Math.max(1, 1.5 / viewScale); 
  const pad = 3 / viewScale;
  const rect = (s) => [s.x0 - pad, s.y0 - pad, s.x1 - s.x0 + 2 * pad, s.y1 - s.y0 + 2 * pad];
  ovCtx.lineWidth = lw;
  ovCtx.setLineDash([]);
  if ($("showBoxes").checked) {
    ovCtx.strokeStyle = "rgba(26,115,232,.6)";
    for (const s of segments) if (!(edit && edit.seg === s)) ovCtx.strokeRect(...rect(s));
  }
  if (hovered && !(edit && edit.seg === hovered)) {
    ovCtx.fillStyle = "rgba(26,115,232,.15)";
    ovCtx.strokeStyle = "#1a73e8";
    ovCtx.fillRect(...rect(hovered));
    ovCtx.strokeRect(...rect(hovered));
  }
  if (selection) {
    const { x1, y1, x2, y2 } = selection;
    ovCtx.strokeStyle = "red";
    ovCtx.setLineDash([lw * 4, lw * 3]);
    ovCtx.strokeRect(x1, y1, x2 - x1, y2 - y1);
  }
}

// ============================================================ geometry helpers
const norm = (a, b) => ({ x1: Math.min(a.x, b.x), y1: Math.min(a.y, b.y),
  x2: Math.max(a.x, b.x), y2: Math.max(a.y, b.y) });
const union = (a, b) => ({ x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1),
  x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) });
const segBox = (s) => ({ x1: s.x0, y1: s.y0, x2: s.x1, y2: s.y1 });

function clampBox(b) {
  const W = imgCanvas.width, H = imgCanvas.height;
  const x1 = clamp(Math.floor(b.x1), 0, W - 1), y1 = clamp(Math.floor(b.y1), 0, H - 1);
  return { x1, y1, x2: clamp(Math.ceil(b.x2), x1 + 1, W), y2: clamp(Math.ceil(b.y2), y1 + 1, H) };
}

function overlap(a, b) {
  const w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  if (w <= 0 || h <= 0) return 0;
  const area = (r) => Math.max(1, (r.x2 - r.x1) * (r.y2 - r.y1));
  return (w * h) / Math.min(area(a), area(b));
}

function segmentAt(pt) {
  let best = null, bestD = Infinity, bestA = Infinity;
  for (const s of segments) {
    const dx = Math.max(s.x0 - pt.x, 0, pt.x - s.x1);
    const dy = Math.max(s.y0 - pt.y, 0, pt.y - s.y1);
    const d = Math.hypot(dx, dy), a = (s.x1 - s.x0) * (s.y1 - s.y0);
    if (d < bestD || (d === bestD && a < bestA)) { best = s; bestD = d; bestA = a; }
  }
  return bestD * viewScale <= HIT_SLOP ? best : null;
}

// ============================================================ mouse / touch
ovCanvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || !capturedDataUrl) return;
  e.preventDefault();
  commitEdit();
  press = { pt: toImage(e), cx: e.clientX, cy: e.clientY, dragging: false };
});

window.addEventListener("pointermove", (e) => {
  if (press) {
    if (!press.dragging && Math.hypot(e.clientX - press.cx, e.clientY - press.cy) < (e.pointerType === "touch" ? 12 : DRAG_THRESHOLD)) return;
    if (e.pointerType === "touch" && !$("selectMode").checked) return;
    press.dragging = true;
    hovered = null;
    selection = norm(press.pt, toImage(e));
    drawOverlay();
    return;
  }
  const h = e.target === ovCanvas ? segmentAt(toImage(e)) : null;
  ovCanvas.style.cursor = h ? "text" : "crosshair";
  if (h !== hovered) { hovered = h; drawOverlay(); }
});

window.addEventListener("pointerup", () => {
  if (!press) return;
  const p = press;
  press = null;
  if (p.dragging) {
    if (selection && selection.x2 - selection.x1 >= MIN_SEL && selection.y2 - selection.y1 >= MIN_SEL) {
      openManualEdit(selection);
    } else {
      selection = null;
      drawOverlay();
    }
    return;
  }
  selection = null;
  const seg = segmentAt(p.pt);
  if (seg) return openOcrEdit(seg);
  drawOverlay();
  setStatus(ocrDone ? "No text found here. Drag a box to edit this area by hand."
  : "Still scanning for text… You can drag a box to edit an area by hand.");
});

ovCanvas.addEventListener("pointerleave", () => {
  if (hovered && !press) { hovered = null; drawOverlay(); }
});

// ============================================================ text metrics & colour
const fontFor = (size) => `${size}px ${FONT_FAMILY}`;
const textPad = (h) => Math.max(2, Math.round(h * 0.1));

function fitFontSize(text, w, h) {
  let size = Math.max(6, Math.round(h * FONT_SCALE));
  if (!text || !$("fit").checked) return size;
  const maxW = w - 2 * textPad(h);
  measureCtx.font = fontFor(size);
  while (size > 6 && measureCtx.measureText(text).width > maxW) measureCtx.font = fontFor(--size);
  return size;
}

function deriveMetrics(seg) {
  const REF = 100;
  measureCtx.font = fontFor(REF);
  const m = measureCtx.measureText(seg.text);
  let inkRef = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
  if (!(inkRef > 1)) inkRef = REF * 0.72;
  const size = Math.max(6, (REF * (seg.y1 - seg.y0)) / inkRef);
  const k = size / REF;
  return {
    size,
    drawX: seg.x0 + m.actualBoundingBoxLeft * k,
    baseline: seg.y0 + m.actualBoundingBoxAscent * k
  };
}

function inkBox(text, size, x, baseline) {
  measureCtx.font = fontFor(size);
  const t = measureCtx.measureText(text);
  return { x1: x - t.actualBoundingBoxLeft, x2: x + t.actualBoundingBoxRight,
    y1: baseline - t.actualBoundingBoxAscent, y2: baseline + t.actualBoundingBoxDescent };
}

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

function textColorFor(bg) {
  const L = luminance(bg);
  return contrast(L, luminance(TEXT_LIGHT)) > contrast(L, luminance(TEXT_DARK)) ? TEXT_LIGHT : TEXT_DARK;
}

// ============================================================ background inpainting
const toHex = (c) => "#" + c.map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("");

function readBorder(b) {
  const W = imgCanvas.width, H = imgCanvas.height;
  const ox = Math.max(0, b.x1 - 1), oy = Math.max(0, b.y1 - 1);
  const ox2 = Math.min(W, b.x2 + 1), oy2 = Math.min(H, b.y2 + 1);
  const dw = ox2 - ox, d = imgCtx.getImageData(ox, oy, dw, oy2 - oy).data;
  const px = (x, y) => {
    const i = ((clamp(y, oy, oy2 - 1) - oy) * dw + (clamp(x, ox, ox2 - 1) - ox)) * 4;
    return [d[i], d[i + 1], d[i + 2]];
  };
  const w = b.x2 - b.x1, h = b.y2 - b.y1;
  const top = [], bottom = [], left = [], right = [];
  for (let i = 0; i < w; i++) { top.push(px(b.x1 + i, b.y1 - 1)); bottom.push(px(b.x1 + i, b.y2)); }
  for (let j = 0; j < h; j++) { left.push(px(b.x1 - 1, b.y1 + j)); right.push(px(b.x2, b.y1 + j)); }
  return { top, bottom, left, right,
    tl: px(b.x1 - 1, b.y1 - 1), tr: px(b.x2, b.y1 - 1),
    bl: px(b.x1 - 1, b.y2), br: px(b.x2, b.y2) };
}

function analyzeBackground(b) {
  const border = readBorder(b);
  const all = [...border.top, ...border.bottom, ...border.left, ...border.right];
  const counts = new Map();
  let mode = all[0] || [255, 255, 255], max = 0;
  for (const p of all) {
    const k = (p[0] << 16) | (p[1] << 8) | p[2];
    const n = (counts.get(k) || 0) + 1;
    counts.set(k, n);
    if (n > max) { max = n; mode = p; }
  }
  const sum = [0, 0, 0];
  let near = 0;
  for (const p of all) {
    if (Math.abs(p[0] - mode[0]) + Math.abs(p[1] - mode[1]) + Math.abs(p[2] - mode[2]) <= SOLID_TOLERANCE) {
      sum[0] += p[0]; sum[1] += p[1]; sum[2] += p[2]; near++;
    }
  }
  const color = toHex(near ? sum.map((v) => v / near) : mode);
  return { color, solid: near / Math.max(1, all.length) >= SOLID_FRACTION, border };
}

function smooth(arr, r = 2) {
  return arr.map((_, i) => {
    const s = [0, 0, 0];
    let n = 0;
    for (let k = Math.max(0, i - r); k <= Math.min(arr.length - 1, i + r); k++, n++) {
      s[0] += arr[k][0]; s[1] += arr[k][1]; s[2] += arr[k][2];
    }
    return s.map((v) => v / n);
  });
}

function inpaint(b) {
  const a = analyzeBackground(b);
  const w = b.x2 - b.x1, h = b.y2 - b.y1;
  if (a.solid) {
    imgCtx.fillStyle = a.color;
    imgCtx.fillRect(b.x1, b.y1, w, h);
    return a.color;
  }
  const T = smooth(a.border.top), B = smooth(a.border.bottom);
  const L = smooth(a.border.left), R = smooth(a.border.right);
  const { tl, tr, bl, br } = a.border;
  const out = imgCtx.createImageData(w, h), d = out.data;
  for (let j = 0; j < h; j++) {
    const v = (j + 1) / (h + 1);
    for (let i = 0; i < w; i++) {
      const u = (i + 1) / (w + 1), o = (j * w + i) * 4;
      for (let c = 0; c < 3; c++) {
        d[o + c] = (1 - v) * T[i][c] + v * B[i][c] + (1 - u) * L[j][c] + u * R[j][c]
        - ((1 - u) * (1 - v) * tl[c] + u * (1 - v) * tr[c] + (1 - u) * v * bl[c] + u * v * br[c]);
      }
      d[o + 3] = 255;
    }
  }
  imgCtx.putImageData(out, b.x1, b.y1);
  return a.color;
}

// ============================================================ pill clip boundary detection (mobile Chrome exact match)
function findClipRight(seg, size) {
  const box = segBox(seg);
  const W = imgCanvas.width, H = imgCanvas.height;
  const regY = Math.max(0, Math.floor(box.y1 - size * 3));
  const regH = Math.min(H - regY, Math.ceil(size * 6));
  if (regH < 12 || W < 12) return box.x2 + 1;

  const regData = imgCtx.getImageData(0, regY, W, regH).data;
  const px = (x, y) => {
    const ix = clamp(Math.round(x), 0, W - 1);
    const iy = clamp(Math.round(y), regY, regY + regH - 1) - regY;
    const i = (iy * W + ix) * 4;
    return [regData[i], regData[i + 1], regData[i + 2]];
  };

  const bgHex = analyzeBackground(clampBox({
    x1: box.x1 - 2, y1: box.y1 - 2, x2: box.x2 + 2, y2: box.y2 + 2
  })).color;
  const [br, bg, bb] = [1, 3, 5].map(i => parseInt(bgHex.slice(i, i + 2), 16));
  const diff = (r, g, b) => Math.abs(r - br) + Math.abs(g - bg) + Math.abs(b - bb);

  const midY = Math.round((box.y1 + box.y2) / 2);
  let sampleX = Math.min(W - 1, Math.round(box.x2 + size * 1.2));
  if (diff(...px(sampleX, midY)) > SOLID_TOLERANCE * 2) {
    sampleX = Math.max(0, Math.round(box.x1 - size * 0.8));
  }

  const maxScanY = Math.round(size * 3.2);
  let pillTop = midY, pillBottom = midY;
  for (let y = midY; y >= Math.max(regY, midY - maxScanY); y--) {
    if (diff(...px(sampleX, y)) <= SOLID_TOLERANCE * 1.8) pillTop = y;
    else break;
  }
  for (let y = midY; y <= Math.min(regY + regH - 1, midY + maxScanY); y++) {
    if (diff(...px(sampleX, y)) <= SOLID_TOLERANCE * 1.8) pillBottom = y;
    else break;
  }
  const pillH = pillBottom - pillTop;
  const isPill = pillH >= size * 1.5 && pillH <= size * 4.5;

  let containerRight = null;
  if (isPill) {
    const yScan = Math.min(pillBottom - 2, pillTop + Math.max(4, Math.round(pillH * 0.12)));
    let pillRight = Math.round(box.x2);
    for (let x = Math.round(box.x1); x < Math.min(W, box.x2 + size * 8); x++) {
      if (diff(...px(x, yScan)) <= SOLID_TOLERANCE * 2.0) {
        pillRight = x;
      } else {
        break;
      }
    }
    if (pillRight > box.x2 + size * 0.5) {
      // Mobile Chrome leaves ~48dp (≈1.3× pill height) on the right for the action button area
      containerRight = pillRight - Math.round(pillH * 1.3);
    }
  }

  // Scan the text band to find the true rightmost ink pixel (catches half-cut 'a', 'c', 't')
  const yLo = Math.max(regY, Math.floor(box.y1 - size * 0.15));
  const yHi = Math.min(regY + regH - 1, Math.ceil(box.y2 + size * 0.15));
  let inkMax = box.x1;
  const scanEnd = Math.min(W - 1, Math.round((containerRight !== null ? containerRight : box.x2 + size * 3) + size * 1.5));
  for (let x = Math.max(0, Math.floor(box.x1)); x <= scanEnd; x++) {
    for (let y = yLo; y <= yHi; y++) {
      const [r, g, b] = px(x, y);
      if (diff(r, g, b) > 55) {
        if (x > inkMax) inkMax = x;
        break;
      }
    }
  }

  let clipRight;
  if (containerRight !== null) {
    if (Math.abs(inkMax - containerRight) <= size * 0.9) {
      clipRight = inkMax + 1;
    } else {
      clipRight = Math.round(containerRight);
    }
  } else {
    clipRight = inkMax + 1;
  }
  return clamp(clipRight, box.x1 + 2, W - 1);
}

// ============================================================ in-place editor
function layoutFor(ed, text) {
  if (ed.kind === "manual") {
    const { x1, y1, x2, y2 } = ed.box, w = x2 - x1, h = y2 - y1;
    const size = fitFontSize(text, w, h);
    measureCtx.font = fontFor(size);
    const cap = measureCtx.measureText("H").actualBoundingBoxAscent;
    return { size, drawX: x1 + textPad(h), baseline: Math.round(y1 + (h + cap) / 2), erase: ed.box, clipRight: x2 };
  }
  const { size, drawX, baseline } = ed.m;
  const box = ed.ink;
  const padX = Math.max(2, Math.round(size * 0.08));
  const padY = Math.max(3, Math.round(size * 0.25));
  const clipRight = ed.clipRight || box.x2;
  const eraseRight = clamp(clipRight + padX, clipRight + 1, imgCanvas.width);
  const erase = clampBox({ x1: box.x1 - padX, y1: box.y1 - padY, x2: eraseRight, y2: box.y2 + padY });
  return { size, drawX, baseline, erase, clipRight };
}

function openOcrEdit(seg) {
  const m = seg.m || deriveMetrics(seg);
  const ink = segBox(seg);
  const clipRight = findClipRight(seg, m.size);
  ink.x2 = clipRight;
  startEdit({ kind: "ocr", seg, m, ink, clipRight, initial: seg.text });
}

function openManualEdit(box) {
  startEdit({ kind: "manual", box: { ...box }, initial: "" });
}

function startEdit(ed) {
  closeEdit();
  hovered = null;
  const L0 = layoutFor(ed, ed.initial);
  ed.bg = analyzeBackground(L0.erase).color;
  ed.fg = textColorFor(ed.bg);
  
  const box = document.createElement("div");
  box.className = "editBox";
  box.classList.toggle("dark", ed.fg === TEXT_LIGHT);
  box.style.background = ed.bg;
  const el = document.createElement("input");
  el.type = "text";
  el.spellcheck = false;
  el.autocomplete = "off";
  el.value = ed.initial;
  el.placeholder = ed.kind === "manual" ? "Type new text, press Enter" : "";
  el.style.color = ed.fg;
  box.appendChild(el);
  
  el.addEventListener("input", positionEditor);
  el.addEventListener("keydown", (e) => {
    e.stopPropagation(); 
    if (e.key === "Enter") { e.preventDefault(); commitEdit(); }
    else if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
  });
  el.addEventListener("blur", () => setTimeout(() => {
    if (edit === ed && document.hasFocus() && document.activeElement !== el) commitEdit();
  }, 0));
    
  ed.boxEl = box;
  ed.el = el;
  edit = ed;
  stage.appendChild(box);
  positionEditor();
  el.focus();
  el.select();
  drawOverlay();
  setStatus(ed.kind === "manual"
    ? "Type the new text and press Enter (Esc to cancel, or click Crop to Selection)."
    : "Edit the text and press Enter or click outside (Esc to cancel, empty = erase).");
}

function positionEditor() {
  if (!edit) return;
  const L = layoutFor(edit, edit.el.value.trim());
  const s = viewScale, e = L.erase;
  measureCtx.font = fontFor(L.size);
  const fm = measureCtx.measureText("Hg");
  const fa = fm.fontBoundingBoxAscent || L.size * 0.92;
  const fd = fm.fontBoundingBoxDescent || L.size * 0.23;
  const right = L.clipRight || e.x2;
  const widthImg = Math.max(1, right - e.x1);
  Object.assign(edit.boxEl.style, {
    left: e.x1 * s + "px", top: e.y1 * s + "px",
    width: widthImg * s + "px", height: (e.y2 - e.y1) * s + "px",
    overflow: "hidden"
  });
  Object.assign(edit.el.style, {
    top: (L.baseline - fa - e.y1) * s + "px",
    width: widthImg * s + "px",
    height: (fa + fd) * s + "px",
    lineHeight: (fa + fd) * s + "px",
    fontSize: L.size * s + "px",
    paddingLeft: Math.max(0, L.drawX - e.x1) * s + "px"
  });
}

function closeEdit() {
  const ed = edit;
  edit = null;
  if (ed) ed.boxEl.remove();
  return ed;
}

function cancelEdit() {
  const ed = closeEdit();
  if (!ed) return;
  drawOverlay();
  setStatus(ed.kind === "manual" ? "Cancelled. The box is kept (use it for Crop, or drag again)." : "Edit cancelled.");
}

function commitEdit() {
  const ed = closeEdit();
  if (!ed) return;
  const text = ed.el.value.trim();
  if (ed.kind === "manual" && !text) {
    drawOverlay();
    return setStatus("No text entered. The box is kept (use it for Crop, or drag again).");
  }
  if (ed.kind === "ocr" && text === ed.initial) {
    drawOverlay();
    return setStatus("Unchanged.");
  }
  applyEdit(ed, text);
}

function applyEdit(ed, text) {
  if (!capturedDataUrl) return fail("Paste an image first.");
  const L = layoutFor(ed, text);
  pushUndo();
  const bg = inpaint(L.erase);
  const fg = textColorFor(bg);
  
  if (text) {
    imgCtx.save();
    imgCtx.globalAlpha = 1;
    imgCtx.globalCompositeOperation = "source-over";
    imgCtx.beginPath();
    const clipRight = L.clipRight || L.erase.x2;
    imgCtx.rect(L.erase.x1, L.erase.y1, Math.max(1, clipRight - L.erase.x1), L.erase.y2 - L.erase.y1);
    imgCtx.clip();
    imgCtx.font = fontFor(L.size);
    imgCtx.textAlign = "left";
    imgCtx.textBaseline = "alphabetic";
    imgCtx.fillStyle = fg;
    imgCtx.fillText(text, L.drawX, L.baseline);
    imgCtx.restore();
  }
  
  if (ed.kind === "ocr") segments = segments.filter((s) => s !== ed.seg);
  else segments = segments.filter((s) => overlap(segBox(s), ed.box) < 0.5);
  if (text) {
    if (ed.kind === "ocr") {
      segments.push({
        x0: ed.ink.x1, y0: ed.ink.y1,
        x1: L.clipRight, y1: ed.ink.y2,
        text,
        m: { size: L.size, drawX: L.drawX, baseline: L.baseline }
      });
    } else {
      segments.push({
        x0: ed.box.x1, y0: ed.box.y1,
        x1: ed.box.x2, y1: ed.box.y2,
        text,
        m: { size: L.size, drawX: L.drawX, baseline: L.baseline }
      });
    }
  }
  selection = null;
  drawOverlay();
  setStatus((text ? "Applied." : "Text erased.") + " Click Download to save (Ctrl+Z to undo).");
}

// ============================================================ OCR (Tesseract.js)
function getOcrWorker() {
  if (!ocrWorkerP) {
    if (typeof Tesseract === "undefined") {
      return Promise.reject(new Error("Tesseract.js not found (check internet connection)."));
    }
    ocrWorkerP = (async () => {
      const worker = await Tesseract.createWorker("eng", Tesseract.OEM.LSTM_ONLY, {
        logger: onOcrLog,
        errorHandler: (err) => console.error("[ocr]", err)
      });
      await worker.setParameters({
        tessedit_pageseg_mode: Tesseract.PSM.SPARSE_TEXT,
        tessedit_char_whitelist: OCR_WHITELIST
      });
      return worker;
    })();
    ocrWorkerP.catch(() => { ocrWorkerP = null; });
  }
  return ocrWorkerP;
}

let ocrPhase = "";
function onOcrLog(m) {
  if (!m || !m.status) return;
  if (m.status === "recognizing text") {
    setOcrStatus(`Scanning ${ocrPhase}… ${Math.round((m.progress || 0) * 100)}%`, true);
  } else {
    setOcrStatus(m.status.charAt(0).toUpperCase() + m.status.slice(1) + "…", true);
  }
}

function boxBlurGray(gray, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  const win = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let sum = 0;
    const row = y * w;
    for (let x = -r; x <= r; x++) sum += gray[row + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / win;
      sum += gray[row + clamp(x + r + 1, 0, w - 1)] - gray[row + clamp(x - r, 0, w - 1)];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -r; y <= r; y++) sum += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / win;
      sum += tmp[clamp(y + r + 1, 0, h - 1) * w + x] - tmp[clamp(y - r, 0, h - 1) * w + x];
    }
  }
  return out;
}

function ocrInput(r, scale) {
  const src = imgCtx.getImageData(r.x, r.y, r.w, r.h).data;
  const n = r.w * r.h, gray = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) gray[i] = (0.299 * src[p] + 0.587 * src[p + 1] + 0.114 * src[p + 2]) | 0;

  const rad = Math.max(8, Math.round(Math.min(r.w, r.h) * 0.012));
  const localMean = boxBlurGray(gray, r.w, r.h, rad);

  const out = new ImageData(r.w, r.h), d = out.data;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const g = gray[i], m = localMean[i];
    let v;
    if (m < 128) {
      v = g > m + 18 ? 0 : 255;
    } else {
      v = g < m - 18 ? 0 : 255;
    }
    d[p] = d[p + 1] = d[p + 2] = v;
    d[p + 3] = 255;
  }

  const c = document.createElement("canvas");
  c.width = r.w; c.height = r.h;
  c.getContext("2d").putImageData(out, 0, 0);
  if (scale <= 1.01) return c;
  const big = document.createElement("canvas");
  big.width = Math.round(r.w * scale); big.height = Math.round(r.h * scale);
  const bctx = big.getContext("2d");
  bctx.imageSmoothingQuality = "high";
  bctx.drawImage(c, 0, 0, big.width, big.height);
  return big;
}

const isNumberOnly = (t) => !/[\p{L}.]/u.test(t);
const isSymbolJunk = (t) => t.length <= 3 && (t.match(/[\p{L}\p{N}]/gu) || []).length <= 1 &&
  /[^\p{L}\p{N}\s]/u.test(t);
const isJunkWord = (w) => {
  const t = w.text;
  if (isNumberOnly(t) && t.length <= 4) return true;
  if (isSymbolJunk(t)) return true;
  return false;
};

const hasLetters = (t) => /[\p{L}]/u.test(t);

const isUrlLike = (t) =>
  /(^|[\s/])[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(?=$|[\s/:?#])/i.test(t) ||
  /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ||
  /^localhost\b/i.test(t) ||
  /^\d{1,3}(\.\d{1,3}){3}\b/.test(t);

const isTextLike = (t) => {
  const s = t.replace(/\s+/g, " ").trim();
  if (s.length < 3 || !hasLetters(s)) return false;
  if (/[a-z0-9-]+\.[a-z]{2,}/i.test(s) || /:\/\//.test(s) || /\/[a-z0-9]/i.test(s)) return true;
  return s.length >= 5 && /^[a-z0-9._/:?=&%#-]+$/i.test(s.replace(/\s+/g, ""));
};

function extractSegments(blocks, r, scale) {
  const out = [];
  const conv = (b) => ({ x1: r.x + b.x0 / scale, y1: r.y + b.y0 / scale,
    x2: r.x + b.x1 / scale, y2: r.y + b.y1 / scale });
  for (const block of blocks || []) {
    for (const par of block.paragraphs || []) {
      for (const line of par.lines || []) {
        const words = (line.words || [])
          .filter((w) => w.text && w.text.trim() && w.confidence >= OCR_MIN_CONF)
          .map((w) => ({ text: w.text.trim(), ...conv(w.bbox) }))
          .filter((w) => !isJunkWord(w))
          .sort((a, b) => a.x1 - b.x1);
        if (!words.length) continue;
        const heights = words.map((w) => w.y2 - w.y1).sort((a, b) => a - b);
        const lineH = heights[heights.length >> 1] || 12;
        let group = [words[0]];
        const flush = () => {
          const b = group.reduce((acc, w) => union(acc, w));
          const text = group.map((w) => w.text).join(" ");
          const bw = b.x2 - b.x1, bh = b.y2 - b.y1;
          if (bw >= 8 && bh >= 6 && bw >= bh * 1.2 && (isTextLike(text) || isUrlLike(text))) {
            out.push({ x0: b.x1, y0: b.y1, x1: b.x2, y1: b.y2, text });
          }
        };
        for (let i = 1; i < words.length; i++) {
          if (words[i].x1 - group[group.length - 1].x2 > lineH * 1.4) { flush(); group = []; }
          group.push(words[i]);
        }
        flush();
      }
    }
  }
  return out;
}

function mergeSegments(found) {
  let added = 0;
  for (const s of found) {
    if (segments.some((o) => overlap(segBox(o), segBox(s)) > 0.3)) continue;
    segments.push(s);
    added++;
  }
  return added;
}

async function startOcr({ fullOnly = false } = {}) {
  const run = ++ocrRun;
  ocrDone = false;
  $("rescan").disabled = true;
  try {
    setOcrStatus("Loading OCR…", true);
    const worker = await getOcrWorker();
    if (run !== ocrRun) return;
    const W = imgCanvas.width, H = imgCanvas.height;

    const topH = Math.min(H, Math.max(OCR_TOP_MIN, Math.round(H * OCR_TOP)));
    const scaleTop = (W * 2 <= 2200) ? 2 : Math.max(1, 2200 / W);
    const scaleFull = (W > 1800) ? 1800 / W : 1;

    const passes = [];
    if (!fullOnly && topH < H) passes.push({ name: "toolbar", r: { x: 0, y: 0, w: W, h: topH }, scale: scaleTop });
    passes.push({ name: "page", r: { x: 0, y: 0, w: W, h: H }, scale: scaleFull });

    for (const pass of passes) {
      ocrPhase = pass.name;
      const input = ocrInput(pass.r, pass.scale);
      const { data } = await worker.recognize(input, {}, { text: false, blocks: true });
      if (run !== ocrRun) return;
      const added = mergeSegments(extractSegments(data.blocks, pass.r, pass.scale));
      console.log(`[ocr] ${pass.name}: +${added} text boxes (total ${segments.length})`);
      drawOverlay();
    }
    ocrDone = true;
    setOcrStatus(`${segments.length} text boxes found`);
    if (segments.length === 0) {
      setStatus("No text detected automatically. Drag a box over the URL bar by hand.", true);
    } else {
      setStatus("OCR done. Click the URL text to edit, or drag a box.");
    }
  } catch (e) {
    if (run !== ocrRun) return;
    console.error("[ocr]", e);
    setOcrStatus("OCR unavailable");
    fail("OCR failed: " + (e.message || e) + " Drag a box to edit by hand.");
  } finally {
    if (run === ocrRun) $("rescan").disabled = false;
  }
}

function restartOcrIfRunning() {
  if (!ocrDone) startOcr({ fullOnly: true });
}

// ============================================================ undo, crop, download
const copySegments = () => segments.map((s) => ({ ...s, m: s.m && { ...s.m } }));

function pushUndo() {
  undoStack.push({ img: imgCtx.getImageData(0, 0, imgCanvas.width, imgCanvas.height), segs: copySegments() });
}

function undo() {
  closeEdit();
  if (!undoStack.length) return fail("Nothing to undo.");
  const { img, segs } = undoStack.pop();
  const resized = img.width !== imgCanvas.width || img.height !== imgCanvas.height;
  setCanvasSize(img.width, img.height);
  imgCtx.putImageData(img, 0, 0);
  segments = segs;
  selection = hovered = null;
  drawOverlay();
  if (resized) restartOcrIfRunning();
  setStatus("Undone.");
}

function cropTo(x, y, w, h) {
  closeEdit();
  x = Math.max(0, Math.round(x)); y = Math.max(0, Math.round(y));
  w = Math.min(Math.round(w), imgCanvas.width - x);
  h = Math.min(Math.round(h), imgCanvas.height - y);
  if (w < 1 || h < 1) return fail("Crop area is empty.");
  pushUndo();
  const data = imgCtx.getImageData(x, y, w, h);
  setCanvasSize(w, h);
  imgCtx.putImageData(data, 0, 0);
  segments = segments
  .filter((s) => s.x0 >= x && s.y0 >= y && s.x1 <= x + w && s.y1 <= y + h)
  .map((s) => ({ ...s, x0: s.x0 - x, y0: s.y0 - y, x1: s.x1 - x, y1: s.y1 - y,
    m: s.m && { ...s.m, drawX: s.m.drawX - x, baseline: s.m.baseline - y } }));
  selection = hovered = null;
  drawOverlay();
  restartOcrIfRunning();
  setStatus(`Cropped to ${w}×${h}.`);
}

function cropEdges(top, bottom) {
  top = Math.max(0, Number(top) || 0);
  bottom = Math.max(0, Number(bottom) || 0);
  cropTo(0, top, imgCanvas.width, imgCanvas.height - top - bottom);
}

function cropToSelection() {
  if (!capturedDataUrl) return fail("Paste an image first.");
  if (!selection) return fail("Drag a box around the area to keep, then click Crop.");
  const { x1, y1, x2, y2 } = selection;
  cropTo(x1, y1, x2 - x1, y2 - y1);
}

function download() {
  if (!capturedDataUrl) return fail("Nothing to download.");
  commitEdit();
  imgCanvas.toBlob((blob) => {
    const name = "modified_screenshot.png";
    const save = () => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      setStatus("Downloaded " + name);
    };
    const file = new File([blob], name, { type: "image/png" });
    if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
      navigator.share({ files: [file] }).catch((e) => { if (e.name !== "AbortError") save(); });
    } else save();
  }, "image/png");
}

// ============================================================ wiring
$("undo").addEventListener("click", undo);
$("download").addEventListener("click", download);
$("crop").addEventListener("click", cropToSelection);
$("trim").addEventListener("click", () => {
  if (!capturedDataUrl) return fail("Paste an image first.");
  cropEdges($("trimTop").value, $("trimBottom").value);
});
$("rescan").addEventListener("click", () => {
  if (!capturedDataUrl) return fail("Paste an image first.");
  closeEdit();
  segments = [];
  hovered = null;
  drawOverlay();
  startOcr({ fullOnly: true });
});
$("zoom").addEventListener("change", layout);
$("showBoxes").addEventListener("change", drawOverlay);

document.addEventListener("keydown", (e) => {
  if (e.target.matches("input, select, textarea")) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
  else if (e.key === "Escape" && selection) { selection = null; drawOverlay(); setStatus("Selection cleared."); }
});

// ============================================================ mobile
window.addEventListener("pointercancel", () => { press = null; });
$("file").addEventListener("change", (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => loadDataUrl(reader.result).catch((err) => fail(err.message));
  reader.readAsDataURL(f);
  e.target.value = "";
});
$("selectMode").addEventListener("change", (e) => {
  ovCanvas.style.touchAction = e.target.checked ? "none" : "auto";
});
