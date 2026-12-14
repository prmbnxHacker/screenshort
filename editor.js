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
const OCR_MIN_CONF = 30;      
const OCR_WHITELIST = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-_/:?=&%# "; 
const OCR_TILE = 24;          
const OCR_TOP = 0.15;         
const OCR_TOP_MIN = 160;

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

// ============================================================ mouse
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

// ============================================================ in-place editor
// এখানেই মূল পরিবর্তন: OCR টেক্সটের মুছার বক্স আর নতুন লেখার সাইজ অনুযায়ী বাড়বে না।
// ফলে মোবাইল ব্রাউজারের মতো ডান পাশে লেখা কেটে যাবে, পিল বড় হবে না।
function layoutFor(ed, text) {
  if (ed.kind === "manual") {
    const { x1, y1, x2, y2 } = ed.box, w = x2 - x1, h = y2 - y1;
    const size = fitFontSize(text, w, h);
    measureCtx.font = fontFor(size);
    const cap = measureCtx.measureText("H").actualBoundingBoxAscent;
    return { size, drawX: x1 + textPad(h), baseline: Math.round(y1 + (h + cap) / 2), erase: ed.box };
  }
  const { size, drawX, baseline } = ed.m;
  const box = ed.ink; // আগের লেখার জায়গা, নতুন লেখা অনুযায়ী বাড়বে না
  const padX = Math.max(2, Math.round(size * 0.08));
  const padY = Math.max(3, Math.round(size * 0.25)); // descender (g, p, y) কাটা যাবে না
  const erase = clampBox({ x1: box.x1 - padX, y1: box.y1 - padY, x2: box.x2 + padX, y2: box.y2 + padY });
  return { size, drawX, baseline, erase };
}

function openOcrEdit(seg) {
  startEdit({ kind: "ocr", seg, m: seg.m || deriveMetrics(seg), ink: segBox(seg), initial: seg.text });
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
  Object.assign(edit.boxEl.style, {
    left: e.x1 * s + "px", top: e.y1 * s + "px",
    width: (e.x2 - e.x1) * s + "px", height: (e.y2 - e.y1) * s + "px"
  });
  Object.assign(edit.el.style, {
    top: (L.baseline - fa - e.y1) * s + "px",
    width: (e.x2 - e.x1) * s + "px",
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
    // ক্লিপ রেক্ট: নতুন লেখা এই বক্সের বাইরে গেলে কেটে যাবে (মোবাইলের মতো)
    imgCtx.rect(L.erase.x1, L.erase.y1, L.erase.x2 - L.erase.x1, L.erase.y2 - L.erase.y1);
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
    // নতুন সেগমেন্টের বক্সও আগের বক্সেই থাকবে, যাতে বারবার এডিট করলেও বক্স বড় না হয়
    const box = ed.kind === "ocr" ? ed.ink : ed.box;
    segments.push({ x0: box.x1, y0: box.y1, x1: box.x2, y1: box.y2, text,
      m: { size: L.size, drawX: L.drawX, baseline: L.baseline } });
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

function ocrInput(r, scale) {
  const src = imgCtx.getImageData(r.x, r.y, r.w, r.h).data;
  const n = r.w * r.h, gray = new Uint8ClampedArray(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) gray[i] = 0.299 * src[p] + 0.587 * src[p + 1] + 0.114 * src[p + 2];
  
  const tw = Math.ceil(r.w / OCR_TILE), th = Math.ceil(r.h / OCR_TILE);
  const med = new Float32Array(tw * th), hist = new Uint32Array(256);
  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      hist.fill(0);
      let cnt = 0;
      const xe = Math.min(r.w, (tx + 1) * OCR_TILE), ye = Math.min(r.h, (ty + 1) * OCR_TILE);
      for (let y = ty * OCR_TILE; y < ye; y++) {
        for (let x = tx * OCR_TILE; x < xe; x++, cnt++) hist[gray[y * r.w + x]]++;
      }
      let acc = 0, v = 0;
      while (v < 255 && (acc += hist[v]) < cnt / 2) v++;
      med[ty * tw + tx] = v;
    }
  }
  const medAt = (tx, ty) => med[clamp(ty, 0, th - 1) * tw + clamp(tx, 0, tw - 1)];
  const out = new ImageData(r.w, r.h), d = out.data;
  for (let y = 0; y < r.h; y++) {
    const fy = y / OCR_TILE - 0.5, ty = Math.floor(fy), wy = fy - ty;
    for (let x = 0; x < r.w; x++) {
      const fx = x / OCR_TILE - 0.5, tx = Math.floor(fx), wx = fx - tx;
      const bgLevel = (medAt(tx, ty) * (1 - wx) + medAt(tx + 1, ty) * wx) * (1 - wy)
      + (medAt(tx, ty + 1) * (1 - wx) + medAt(tx + 1, ty + 1) * wx) * wy;
      let g = gray[y * r.w + x];
      if (bgLevel < 128) g = 255 - g;
      const p = (y * r.w + x) * 4;
      d[p] = d[p + 1] = d[p + 2] = g;
      d[p + 3] = 255;
    }
  }
  const c = document.createElement("canvas");
  c.width = r.w; c.height = r.h;
  c.getContext("2d").putImageData(out, 0, 0);
  if (scale === 1) return c;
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
const isIconShaped = (w) => w.text.length <= 3 && (w.x2 - w.x1) <= (w.y2 - w.y1) * 1.5;
const isJunkWord = (w) => isNumberOnly(w.text) || isSymbolJunk(w.text) || isIconShaped(w);

const isUrlLike = (t) =>
/(^|[\s/])[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(?=$|[\s/:?#])/i.test(t) ||
/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ||
/^localhost\b/i.test(t) ||
/^\d{1,3}(\.\d{1,3}){3}\b/.test(t);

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
        const lineH = heights[heights.length >> 1];
        let group = [words[0]];
        const flush = () => {
          const b = group.reduce((acc, w) => union(acc, w));
          const text = group.map((w) => w.text).join(" ");
          if (b.y2 - b.y1 >= 4 && b.x2 - b.x1 >= 2 && isUrlLike(text)) {
            out.push({ x0: b.x1, y0: b.y1, x1: b.x2, y1: b.y2, text });
          }
        };
        for (let i = 1; i < words.length; i++) {
          if (words[i].x1 - group[group.length - 1].x2 > lineH * 1.2) { flush(); group = []; }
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
    const scale = W <= 2000 ? 2 : 1;
    const passes = [];
    const topH = Math.min(H, Math.max(OCR_TOP_MIN, Math.round(H * OCR_TOP)));
    if (!fullOnly && topH < H) passes.push({ name: "toolbar", r: { x: 0, y: 0, w: W, h: topH } });
    passes.push({ name: "page", r: { x: 0, y: 0, w: W, h: H } });
    
    for (const pass of passes) {
      ocrPhase = pass.name;
      const input = ocrInput(pass.r, scale);
      const { data } = await worker.recognize(input, {}, { text: false, blocks: true });
      if (run !== ocrRun) return; 
      const added = mergeSegments(extractSegments(data.blocks, pass.r, scale));
      drawOverlay();
    }
    ocrDone = true;
    setOcrStatus(`${segments.length} text boxes found`);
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
