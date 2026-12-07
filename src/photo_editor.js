'use strict';
/* Visionneuse Photos complète & Éditeur / Retouche Photo intégré pour Kane Explorer.
   - Enrichit la visionneuse : Modifier (E), Rotation 90° (R), Miroir, Favori (♥), Fond d'écran, Imprimer,
     curseur de zoom et vitesse de diaporama.
   - Éditeur complet : Recadrer & Redresser (ratios, rotation 90°, miroir, -45°..+45°),
     Réglages Lumière/Couleur/Détails (luminosité, exposition, contraste, hautes lumières, ombres,
     vignette, saturation, chaleur, teinte, clarté, netteté, flou, amélioration auto),
     12 Filtres avec intensité, Dessin & Annotations (stylo, surligneur, flèche, formes, texte, floutage, gomme),
     Redimensionner & Exporter (L×H, proportions, format PNG/JPG/WebP/BMP, qualité),
     Annuler/Rétablir (Ctrl+Z/Y), Comparer Avant/Après, Enregistrer / Enregistrer une copie. */

const PE_EDITABLE_EXT = new Set([
  'jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'tif', 'tiff', 'heic', 'heif', 'hif', 'avif',
]);

const PE_FILTERS = [
  { id: 'none', name: 'Original', adj: {} },
  { id: 'auto', name: 'Auto', adj: { contrast: 18, exposure: 8, saturation: 14, shadows: 18, highlights: -10, clarity: 15 } },
  { id: 'vivid', name: 'Éclatant', adj: { contrast: 22, saturation: 38, clarity: 18, exposure: 5 } },
  { id: 'warm', name: 'Chaud', adj: { warmth: 36, exposure: 6, saturation: 12, shadows: 10 } },
  { id: 'cool', name: 'Froid', adj: { warmth: -34, tint: 6, contrast: 10, saturation: 8 } },
  { id: 'bw', name: 'Noir & Blanc', adj: { saturation: -100, contrast: 16, clarity: 12 } },
  { id: 'bw_hi', name: 'N&B Contraste', adj: { saturation: -100, contrast: 48, highlights: 12, shadows: -18, clarity: 24 } },
  { id: 'vintage', name: 'Vintage', adj: { warmth: 24, contrast: -12, saturation: -24, shadows: 22, vignette: 35 } },
  { id: 'cinema', name: 'Cinéma', adj: { contrast: 24, warmth: -10, tint: 10, shadows: -12, saturation: -8, vignette: 28 } },
  { id: 'dramatic', name: 'Dramatique', adj: { contrast: 40, shadows: -25, highlights: -15, clarity: 35, saturation: -15, vignette: 40 } },
  { id: 'sepia', name: 'Sépia', adj: { saturation: -82, warmth: 58, contrast: 8, vignette: 22 } },
  { id: 'soft', name: 'Doux', adj: { contrast: -16, brightness: 10, shadows: 24, highlights: -12, saturation: -10 } },
];

const PE_RATIOS = [
  { id: 'free', label: 'Libre', val: null },
  { id: 'orig', label: 'Original', val: 'orig' },
  { id: '1:1', label: '1:1', val: 1 },
  { id: '16:9', label: '16:9', val: 16 / 9 },
  { id: '9:16', label: '9:16', val: 9 / 16 },
  { id: '4:3', label: '4:3', val: 4 / 3 },
  { id: '3:4', label: '3:4', val: 3 / 4 },
  { id: '3:2', label: '3:2', val: 3 / 2 },
  { id: '2:3', label: '2:3', val: 2 / 3 },
  { id: '5:4', label: '5:4', val: 5 / 4 },
];

const PE_COLORS = ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#00c7be', '#0a84ff', '#bf5af2', '#ffffff', '#8e8e93', '#000000'];

const peDefaultState = (w, h, fmt) => ({
  rot90: 0, // 0, 90, 180, 270
  flipH: false,
  flipV: false,
  straighten: 0, // -45..45
  autoZoomStraighten: true,
  crop: { x: 0, y: 0, w: 1, h: 1 },
  ratio: 'free',
  adj: {
    brightness: 0,
    exposure: 0,
    contrast: 0,
    highlights: 0,
    shadows: 0,
    vignette: 0,
    saturation: 0,
    warmth: 0,
    tint: 0,
    clarity: 0,
    sharpness: 0,
    blur: 0,
  },
  filter: 'none',
  filterStrength: 100,
  strokes: [],
  exportW: w,
  exportH: h,
  lockAspect: true,
  exportFormat: fmt || 'orig',
  exportQuality: 92,
});

const peClone = (s) => JSON.parse(JSON.stringify(s));

/* ---------------- Favoris photo ---------------- */
const PE_FAV_KEY = 'kane.photoFavorites';
const peGetFavs = () => new Set(store.get(PE_FAV_KEY, []));
const peIsFav = (path) => peGetFavs().has(path.toLowerCase());
function peToggleFav(path) {
  const favs = peGetFavs();
  const k = path.toLowerCase();
  const on = !favs.has(k);
  if (on) favs.add(k); else favs.delete(k);
  store.set(PE_FAV_KEY, [...favs]);
  if (typeof setRating === 'function') {
    const cur = (typeof ratingsMap !== 'undefined' && ratingsMap[k]) || 0;
    if (on && cur < 5) setRating([path], 5);
  }
  return on;
}

/* ---------------- Moteur de rendu (aperçu rapide & export pleine résolution) ---------------- */

function peEffectiveAdj(st) {
  const out = { ...st.adj };
  const f = PE_FILTERS.find((x) => x.id === st.filter);
  if (f && f.id !== 'none') {
    const k = (st.filterStrength ?? 100) / 100;
    for (const [key, val] of Object.entries(f.adj)) {
      out[key] = Math.max(-100, Math.min(100, (out[key] || 0) + val * k));
    }
  }
  return out;
}

function peComputeGeometry(srcW, srcH, st) {
  const swapped = st.rot90 === 90 || st.rot90 === 270;
  const rotW = swapped ? srcH : srcW;
  const rotH = swapped ? srcW : srcH;
  const c = st.crop || { x: 0, y: 0, w: 1, h: 1 };
  const outW = Math.max(1, Math.round(rotW * c.w));
  const outH = Math.max(1, Math.round(rotH * c.h));
  return { rotW, rotH, outW, outH };
}

function peRenderToCanvas(img, st, targetCanvas, opts = {}) {
  const applyCrop = opts.applyCrop !== false;
  const maxDim = opts.maxDim || 0;
  const skipAdjust = !!opts.originalOnly;

  const swapped = st.rot90 === 90 || st.rot90 === 270;
  let rotW = swapped ? img.naturalHeight : img.naturalWidth;
  let rotH = swapped ? img.naturalWidth : img.naturalHeight;

  let scale = 1;
  if (maxDim > 0 && Math.max(rotW, rotH) > maxDim) {
    scale = maxDim / Math.max(rotW, rotH);
    rotW = Math.max(1, Math.round(rotW * scale));
    rotH = Math.max(1, Math.round(rotH * scale));
  }

  // Étape 1 : géométrie (rotation 90°, miroir, redressement) sur canevas intermédiaire
  const geo = document.createElement('canvas');
  geo.width = rotW;
  geo.height = rotH;
  const gctx = geo.getContext('2d');
  gctx.save();
  gctx.translate(rotW / 2, rotH / 2);
  if (!skipAdjust) {
    if (st.flipH) gctx.scale(-1, 1);
    if (st.flipV) gctx.scale(1, -1);
    const rad = ((st.rot90 + (st.straighten || 0)) * Math.PI) / 180;
    if (st.straighten && st.autoZoomStraighten) {
      const a = Math.abs((st.straighten * Math.PI) / 180);
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const zx = (rotW * cos + rotH * sin) / rotW;
      const zy = (rotH * cos + rotW * sin) / rotH;
      const z = Math.max(zx, zy);
      gctx.scale(z, z);
    }
    gctx.rotate(rad);
  }
  const drawW = img.naturalWidth * scale;
  const drawH = img.naturalHeight * scale;
  gctx.imageSmoothingEnabled = true;
  gctx.imageSmoothingQuality = 'high';
  gctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  gctx.restore();

  // Étape 2 : recadrage + redimensionnement éventuel
  const c = applyCrop && !skipAdjust ? st.crop : { x: 0, y: 0, w: 1, h: 1 };
  const sx = Math.round(c.x * rotW);
  const sy = Math.round(c.y * rotH);
  const sw = Math.max(1, Math.round(c.w * rotW));
  const sh = Math.max(1, Math.round(c.h * rotH));

  let dstW = sw;
  let dstH = sh;
  if (opts.useExportSize && !skipAdjust && st.exportW > 0 && st.exportH > 0) {
    dstW = Math.round(st.exportW);
    dstH = Math.round(st.exportH);
  }

  targetCanvas.width = dstW;
  targetCanvas.height = dstH;
  const ctx = targetCanvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const adj = skipAdjust ? null : peEffectiveAdj(st);
  if (adj && adj.blur > 0) {
    ctx.filter = `blur(${(adj.blur / 100) * 14 * (dstW / Math.max(1, rotW))}px)`;
  } else {
    ctx.filter = 'none';
  }
  ctx.drawImage(geo, sx, sy, sw, sh, 0, 0, dstW, dstH);
  ctx.filter = 'none';

  // Étape 3 : réglages lumière / couleur / clarté / netteté / vignette
  if (adj && peHasPixelAdj(adj)) {
    peApplyPixelAdjustments(ctx, dstW, dstH, adj);
  }

  // Étape 4 : calque d'annotations vectorielles (coordonnées normalisées 0..1 sur l'image recadrée)
  if (!skipAdjust && st.strokes && st.strokes.length) {
    peDrawStrokes(ctx, dstW, dstH, st.strokes);
  }
}

function peHasPixelAdj(a) {
  return (
    a.brightness || a.exposure || a.contrast || a.highlights || a.shadows ||
    a.vignette || a.saturation || a.warmth || a.tint || a.clarity || a.sharpness
  );
}

function peApplyPixelAdjustments(ctx, w, h, a) {
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;

  const bright = (a.brightness || 0) * 1.4;
  const expMul = Math.pow(2, (a.exposure || 0) / 55);
  const contrastVal = (a.contrast || 0) + (a.clarity || 0) * 0.35;
  const cFactor = (259 * (contrastVal * 1.5 + 255)) / (255 * (259 - contrastVal * 1.5));
  const sat = 1 + (a.saturation || 0) / 100;
  const warm = (a.warmth || 0) * 0.55;
  const tint = (a.tint || 0) * 0.45;
  const hi = (a.highlights || 0) / 100;
  const sh = (a.shadows || 0) / 100;
  const vig = (a.vignette || 0) / 100;

  const cx = w / 2;
  const cy = h / 2;
  const maxR2 = cx * cx + cy * cy || 1;

  for (let y = 0; y < h; y++) {
    const dy = y - cy;
    const dy2 = dy * dy;
    let idx = y * w * 4;
    for (let x = 0; x < w; x++, idx += 4) {
      let r = d[idx];
      let g = d[idx + 1];
      let b = d[idx + 2];

      // Exposition & luminosité
      if (expMul !== 1) { r *= expMul; g *= expMul; b *= expMul; }
      if (bright !== 0) { r += bright; g += bright; b += bright; }

      // Hautes lumières / Ombres
      if (hi !== 0 || sh !== 0) {
        const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        if (hi !== 0 && lum > 0.5) {
          const wHi = (lum - 0.5) * 2;
          const delta = hi * 75 * wHi * wHi;
          r += delta; g += delta; b += delta;
        }
        if (sh !== 0 && lum < 0.5) {
          const wSh = (0.5 - lum) * 2;
          const delta = sh * 75 * wSh * wSh;
          r += delta; g += delta; b += delta;
        }
      }

      // Contraste & clarté
      if (contrastVal !== 0) {
        r = cFactor * (r - 128) + 128;
        g = cFactor * (g - 128) + 128;
        b = cFactor * (b - 128) + 128;
      }

      // Chaleur & teinte
      if (warm !== 0) { r += warm; b -= warm; }
      if (tint !== 0) { g += tint; r -= tint * 0.35; b -= tint * 0.35; }

      // Saturation
      if (sat !== 1) {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = gray + (r - gray) * sat;
        g = gray + (g - gray) * sat;
        b = gray + (b - gray) * sat;
      }

      // Vignette
      if (vig > 0) {
        const dx = x - cx;
        const r2 = (dx * dx + dy2) / maxR2;
        const v = Math.max(0, 1 - vig * r2 * 0.95);
        r *= v; g *= v; b *= v;
      }

      d[idx] = r < 0 ? 0 : r > 255 ? 255 : r;
      d[idx + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      d[idx + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }
  }

  // Netteté (unsharp mask léger 3×3)
  if ((a.sharpness || 0) > 0 && w > 2 && h > 2) {
    const amount = (a.sharpness / 100) * 1.35;
    const copy = new Uint8ClampedArray(d);
    const row = w * 4;
    for (let y = 1; y < h - 1; y++) {
      let i = y * row + 4;
      for (let x = 1; x < w - 1; x++, i += 4) {
        for (let c = 0; c < 3; c++) {
          const center = copy[i + c];
          const avg = (copy[i - 4 + c] + copy[i + 4 + c] + copy[i - row + c] + copy[i + row + c]) * 0.25;
          const v = center + (center - avg) * amount;
          d[i + c] = v < 0 ? 0 : v > 255 ? 255 : v;
        }
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

function peDrawStrokes(ctx, w, h, strokes) {
  const scaleRef = Math.max(w, h) / 1000;
  for (const s of strokes) {
    ctx.save();
    ctx.globalAlpha = s.opacity ?? 1;
    ctx.strokeStyle = s.color || '#ff3b30';
    ctx.fillStyle = s.color || '#ff3b30';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(1, (s.size || 6) * scaleRef);

    if (s.tool === 'pen' || s.tool === 'highlighter') {
      if (s.tool === 'highlighter') {
        ctx.globalAlpha = (s.opacity ?? 0.4) * 0.45;
        ctx.lineWidth = Math.max(4, (s.size || 18) * 2.2 * scaleRef);
      }
      if (s.pts && s.pts.length > 1) {
        ctx.beginPath();
        ctx.moveTo(s.pts[0][0] * w, s.pts[0][1] * h);
        for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i][0] * w, s.pts[i][1] * h);
        ctx.stroke();
      }
    } else if (s.tool === 'line' || s.tool === 'arrow') {
      const x1 = s.x1 * w, y1 = s.y1 * h, x2 = s.x2 * w, y2 = s.y2 * h;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      if (s.tool === 'arrow') {
        const ang = Math.atan2(y2 - y1, x2 - x1);
        const head = Math.max(12, ctx.lineWidth * 3.4);
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - head * Math.cos(ang - Math.PI / 6), y2 - head * Math.sin(ang - Math.PI / 6));
        ctx.lineTo(x2 - head * Math.cos(ang + Math.PI / 6), y2 - head * Math.sin(ang + Math.PI / 6));
        ctx.closePath();
        ctx.fill();
      }
    } else if (s.tool === 'rect') {
      const rx = Math.min(s.x1, s.x2) * w;
      const ry = Math.min(s.y1, s.y2) * h;
      const rw = Math.abs(s.x2 - s.x1) * w;
      const rh = Math.abs(s.y2 - s.y1) * h;
      ctx.strokeRect(rx, ry, rw, rh);
    } else if (s.tool === 'ellipse') {
      const cx = ((s.x1 + s.x2) / 2) * w;
      const cy = ((s.y1 + s.y2) / 2) * h;
      const rx = (Math.abs(s.x2 - s.x1) / 2) * w;
      const ry = (Math.abs(s.y2 - s.y1) / 2) * h;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (s.tool === 'blurbox') {
      const rx = Math.max(0, Math.floor(Math.min(s.x1, s.x2) * w));
      const ry = Math.max(0, Math.floor(Math.min(s.y1, s.y2) * h));
      const rw = Math.max(2, Math.floor(Math.abs(s.x2 - s.x1) * w));
      const rh = Math.max(2, Math.floor(Math.abs(s.y2 - s.y1) * h));
      const block = Math.max(6, Math.round((s.size || 14) * scaleRef * 1.4));
      const small = document.createElement('canvas');
      small.width = Math.max(1, Math.round(rw / block));
      small.height = Math.max(1, Math.round(rh / block));
      const sctx = small.getContext('2d');
      sctx.drawImage(ctx.canvas, rx, ry, rw, rh, 0, 0, small.width, small.height);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(small, 0, 0, small.width, small.height, rx, ry, rw, rh);
    } else if (s.tool === 'text' && s.text) {
      const fontSize = Math.max(14, (s.size || 24) * 1.8 * scaleRef);
      ctx.font = `600 ${fontSize}px "Segoe UI", system-ui, sans-serif`;
      ctx.textBaseline = 'top';
      ctx.shadowColor = 'rgba(0,0,0,0.65)';
      ctx.shadowBlur = 4 * scaleRef;
      ctx.fillText(s.text, s.x1 * w, s.y1 * h);
    }
    ctx.restore();
  }
}

/* ---------------- Interface de l'Éditeur Photo ---------------- */

let peOverlay = null;
let peCleanupKey = null;

async function openPhotoEditor(entry, onSaved) {
  if (!entry || !PE_EDITABLE_EXT.has((entry.ext || '').toLowerCase())) {
    toast('Format non pris en charge par l’éditeur photo', 'error');
    return;
  }
  closePhotoEditor();

  toast('Ouverture de l’éditeur photo…');
  let loaded;
  try {
    loaded = await invoke('read_image_for_edit', { path: entry.path });
  } catch (e) {
    toast(cleanError(e), 'error');
    return;
  }

  const img = new Image();
  try {
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new Error('Image illisible'));
      img.src = loaded.data_url;
    });
  } catch (e) {
    toast(cleanError(e), 'error');
    return;
  }

  const state = peDefaultState(img.naturalWidth, img.naturalHeight, loaded.format);
  let activeTab = 'crop'; // 'crop' | 'adjust' | 'filters' | 'draw' | 'resize'
  let drawTool = 'pen';
  let drawColor = '#ff3b30';
  let drawSize = 8;
  let drawOpacity = 100;
  let compareMode = false;
  let compareHold = false;
  let splitPos = 0.5;
  const undoList = [];
  const redoList = [];
  const pushHistory = () => {
    undoList.push(peClone(state));
    if (undoList.length > 35) undoList.shift();
    redoList.length = 0;
    updateHeader();
  };

  const PE_RAIL_ICONS = {
    crop: '<svg viewBox="0 0 24 24"><path d="M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2"/></svg>',
    adjust: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
    filters: '<svg viewBox="0 0 24 24"><circle cx="9" cy="10" r="5"/><circle cx="15" cy="10" r="5"/><circle cx="12" cy="15" r="5"/></svg>',
    draw: '<svg viewBox="0 0 24 24"><path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/></svg>',
    resize: '<svg viewBox="0 0 24 24"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>',
  };

  const overlay = document.createElement('div');
  overlay.className = 'pe-overlay';
  overlay.innerHTML = `
    <div class="pe-top">
      <div class="pe-title-wrap">
        <strong class="pe-name">${esc(entry.name)}</strong>
        <span class="pe-dims" id="pe-dims">${img.naturalWidth} × ${img.naturalHeight}</span>
      </div>
      <div class="pe-top-mid">
        <button id="pe-undo" class="pe-ico-btn" title="Annuler (Ctrl+Z)" disabled>↶</button>
        <button id="pe-redo" class="pe-ico-btn" title="Rétablir (Ctrl+Y)" disabled>↷</button>
        <span class="pe-vsep"></span>
        <button id="pe-compare" title="Cliquer pour activer le curseur Avant / Après, ou maintenir pour voir l’original">Avant / Après</button>
        <button id="pe-reset" title="Réinitialiser toutes les retouches">Réinitialiser</button>
      </div>
      <div class="pe-actions">
        <div class="pe-save-split">
          <button id="pe-save" class="pe-btn-pri" title="Enregistrer (Ctrl+S)">Enregistrer</button>
          <button id="pe-save-menu" class="pe-btn-pri pe-btn-caret" title="Autres options d’enregistrement">▾</button>
        </div>
        <button id="pe-close" class="pe-ico-btn" title="Fermer (Échap)">✕</button>
      </div>
    </div>
    <div class="pe-body">
      <nav class="pe-rail" role="tablist" aria-label="Outils de retouche">
        <button class="pe-tab active" data-tab="crop" title="Recadrer, pivoter et redresser">${PE_RAIL_ICONS.crop}<span>Recadrer</span></button>
        <button class="pe-tab" data-tab="adjust" title="Lumière, couleurs et détails">${PE_RAIL_ICONS.adjust}<span>Réglages</span></button>
        <button class="pe-tab" data-tab="filters" title="Filtres photo">${PE_RAIL_ICONS.filters}<span>Filtres</span></button>
        <button class="pe-tab" data-tab="draw" title="Dessiner, annoter, flouter">${PE_RAIL_ICONS.draw}<span>Dessiner</span></button>
        <button class="pe-tab" data-tab="resize" title="Redimensionner et choisir le format">${PE_RAIL_ICONS.resize}<span>Taille</span></button>
      </nav>
      <div class="pe-stage" id="pe-stage">
        <div class="pe-canvas-wrap" id="pe-canvas-wrap">
          <canvas id="pe-canvas"></canvas>
          <canvas id="pe-orig-canvas" hidden></canvas>
          <div class="pe-split-line" id="pe-split-line" hidden><span>Avant | Après</span></div>
          <div class="pe-crop-box" id="pe-crop-box" hidden>
            <div class="pe-crop-grid"></div>
            <span class="pe-h nw" data-h="nw"></span>
            <span class="pe-h n" data-h="n"></span>
            <span class="pe-h ne" data-h="ne"></span>
            <span class="pe-h e" data-h="e"></span>
            <span class="pe-h se" data-h="se"></span>
            <span class="pe-h s" data-h="s"></span>
            <span class="pe-h sw" data-h="sw"></span>
            <span class="pe-h w" data-h="w"></span>
          </div>
        </div>
      </div>
      <aside class="pe-panel" id="pe-panel"></aside>
    </div>
  `;
  document.body.append(overlay);
  peOverlay = overlay;

  const canvas = overlay.querySelector('#pe-canvas');
  const origCanvas = overlay.querySelector('#pe-orig-canvas');
  const canvasWrap = overlay.querySelector('#pe-canvas-wrap');
  const splitLine = overlay.querySelector('#pe-split-line');
  const cropBox = overlay.querySelector('#pe-crop-box');
  const panel = overlay.querySelector('#pe-panel');
  const dimsEl = overlay.querySelector('#pe-dims');
  const btnUndo = overlay.querySelector('#pe-undo');
  const btnRedo = overlay.querySelector('#pe-redo');
  const btnCompare = overlay.querySelector('#pe-compare');

  let rafId = 0;
  function scheduleRender() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      renderCanvas();
    });
  }

  function updateHeader() {
    const g = peComputeGeometry(img.naturalWidth, img.naturalHeight, state);
    const outW = activeTab === 'resize' || state.exportW !== g.outW ? state.exportW : g.outW;
    const outH = activeTab === 'resize' || state.exportH !== g.outH ? state.exportH : g.outH;
    dimsEl.textContent = `${outW} × ${outH}`;
    btnUndo.disabled = undoList.length === 0;
    btnRedo.disabled = redoList.length === 0;
    btnCompare.classList.toggle('active', compareMode || compareHold);
  }

  function syncExportDimsFromCrop() {
    const g = peComputeGeometry(img.naturalWidth, img.naturalHeight, state);
    state.exportW = g.outW;
    state.exportH = g.outH;
  }

  function renderCanvas() {
    const inCropTab = activeTab === 'crop';
    peRenderToCanvas(img, state, canvas, {
      applyCrop: !inCropTab,
      maxDim: 1400,
      originalOnly: compareHold,
    });
    if (compareMode && !inCropTab) {
      peRenderToCanvas(img, state, origCanvas, {
        applyCrop: true,
        maxDim: 1400,
        originalOnly: true,
      });
      origCanvas.hidden = false;
      splitLine.hidden = false;
      origCanvas.style.clipPath = `inset(0 ${(1 - splitPos) * 100}% 0 0)`;
      splitLine.style.left = `${splitPos * 100}%`;
    } else {
      origCanvas.hidden = true;
      splitLine.hidden = true;
    }

    if (inCropTab) {
      cropBox.hidden = false;
      const c = state.crop;
      cropBox.style.left = `${c.x * 100}%`;
      cropBox.style.top = `${c.y * 100}%`;
      cropBox.style.width = `${c.w * 100}%`;
      cropBox.style.height = `${c.h * 100}%`;
    } else {
      cropBox.hidden = true;
    }
    canvas.style.cursor = activeTab === 'draw' ? 'crosshair' : (compareMode ? 'ew-resize' : 'default');
    updateHeader();
  }

  /* ---- Interaction Recadrage ---- */
  let cropDrag = null;
  cropBox.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    const h = ev.target.dataset.h || 'move';
    const rect = canvas.getBoundingClientRect();
    pushHistory();
    cropDrag = {
      h,
      rect,
      startX: ev.clientX,
      startY: ev.clientY,
      orig: { ...state.crop },
    };
    cropBox.setPointerCapture(ev.pointerId);
  });
  cropBox.addEventListener('pointermove', (ev) => {
    if (!cropDrag) return;
    const dx = (ev.clientX - cropDrag.startX) / cropDrag.rect.width;
    const dy = (ev.clientY - cropDrag.startY) / cropDrag.rect.height;
    const o = cropDrag.orig;
    let { x, y, w, h } = o;
    const min = 0.05;
    if (cropDrag.h === 'move') {
      x = Math.max(0, Math.min(1 - w, o.x + dx));
      y = Math.max(0, Math.min(1 - h, o.y + dy));
    } else {
      if (cropDrag.h.includes('e')) w = Math.max(min, Math.min(1 - x, o.w + dx));
      if (cropDrag.h.includes('s')) h = Math.max(min, Math.min(1 - y, o.h + dy));
      if (cropDrag.h.includes('w')) {
        const nx = Math.max(0, Math.min(o.x + o.w - min, o.x + dx));
        w = o.w + (o.x - nx);
        x = nx;
      }
      if (cropDrag.h.includes('n')) {
        const ny = Math.max(0, Math.min(o.y + o.h - min, o.y + dy));
        h = o.h + (o.y - ny);
        y = ny;
      }
      // Contrainte de ratio si activée
      const rDef = PE_RATIOS.find((r) => r.id === state.ratio);
      if (rDef && rDef.val) {
        const imgAspect = canvas.width / (canvas.height || 1);
        const target = rDef.val === 'orig' ? imgAspect : rDef.val;
        const normRatio = target / imgAspect;
        h = w / normRatio;
        if (y + h > 1) { h = 1 - y; w = h * normRatio; }
        if (x + w > 1) { w = 1 - x; h = w / normRatio; }
      }
    }
    state.crop = { x, y, w, h };
    syncExportDimsFromCrop();
    scheduleRender();
  });
  cropBox.addEventListener('pointerup', () => { cropDrag = null; });

  /* ---- Interaction Comparaison Avant/Après (glisser la ligne) ---- */
  canvasWrap.addEventListener('pointermove', (ev) => {
    if (!compareMode || activeTab === 'crop' || !(ev.buttons & 1)) return;
    const rect = canvas.getBoundingClientRect();
    splitPos = Math.max(0.02, Math.min(0.98, (ev.clientX - rect.left) / rect.width));
    scheduleRender();
  });

  /* ---- Interaction Dessin & Annotations ---- */
  let activeStroke = null;
  canvas.addEventListener('pointerdown', (ev) => {
    if (activeTab !== 'draw' || ev.button !== 0) return;
    const rect = canvas.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
    if (drawTool === 'eraser') {
      if (state.strokes.length) {
        pushHistory();
        // Supprime le trait le plus proche du clic (ou le dernier)
        let best = state.strokes.length - 1;
        let bestD = 0.08;
        state.strokes.forEach((s, idx) => {
          const pts = s.pts || [[s.x1, s.y1], [s.x2 ?? s.x1, s.y2 ?? s.y1]];
          for (const [px, py] of pts) {
            const d = Math.hypot(px - nx, py - ny);
            if (d < bestD) { bestD = d; best = idx; }
          }
        });
        state.strokes.splice(best, 1);
        scheduleRender();
      }
      return;
    }
    if (drawTool === 'text') {
      const prevIn = canvasWrap.querySelector('.pe-inline-text');
      if (prevIn) prevIn.remove();
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'pe-inline-text';
      inp.placeholder = 'Tapez votre texte (Entrée)';
      inp.style.left = `${nx * 100}%`;
      inp.style.top = `${ny * 100}%`;
      inp.style.color = drawColor;
      canvasWrap.append(inp);
      inp.focus();
      let committed = false;
      const commit = (ok) => {
        if (committed) return;
        committed = true;
        const txt = inp.value.trim();
        inp.remove();
        if (ok && txt) {
          pushHistory();
          state.strokes.push({
            tool: 'text', text: txt, x1: nx, y1: ny,
            color: drawColor, size: drawSize, opacity: drawOpacity / 100,
          });
          scheduleRender();
        }
      };
      inp.addEventListener('keydown', (ke) => {
        ke.stopPropagation();
        if (ke.key === 'Enter') { ke.preventDefault(); commit(true); }
        else if (ke.key === 'Escape') { ke.preventDefault(); commit(false); }
      });
      inp.addEventListener('blur', () => commit(true));
      return;
    }
    pushHistory();
    if (drawTool === 'pen' || drawTool === 'highlighter') {
      activeStroke = {
        tool: drawTool, pts: [[nx, ny]],
        color: drawColor, size: drawSize, opacity: drawOpacity / 100,
      };
    } else {
      activeStroke = {
        tool: drawTool, x1: nx, y1: ny, x2: nx, y2: ny,
        color: drawColor, size: drawSize, opacity: drawOpacity / 100,
      };
    }
    state.strokes.push(activeStroke);
    canvas.setPointerCapture(ev.pointerId);
    scheduleRender();
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!activeStroke) return;
    const rect = canvas.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
    if (activeStroke.pts) activeStroke.pts.push([nx, ny]);
    else { activeStroke.x2 = nx; activeStroke.y2 = ny; }
    scheduleRender();
  });
  canvas.addEventListener('pointerup', () => { activeStroke = null; });

  /* ---- Panneaux d'outils à droite ---- */
  function renderPanel() {
    if (activeTab === 'crop') {
      panel.innerHTML = `
        <div class="pe-sec">
          <h4>Rotation et miroir</h4>
          <div class="pe-grid-4">
            <button data-pe="rot-ccw" title="Pivoter de 90° à gauche">⟲ 90°</button>
            <button data-pe="rot-cw" title="Pivoter de 90° à droite">⟳ 90°</button>
            <button data-pe="flip-h" title="Miroir horizontal">⇄ H</button>
            <button data-pe="flip-v" title="Miroir vertical">⇅ V</button>
          </div>
        </div>
        <div class="pe-sec">
          <div class="pe-row-lbl"><span>Redresser</span><strong id="pe-str-v">${state.straighten}°</strong></div>
          <input type="range" id="pe-straighten" min="-45" max="45" step="0.5" value="${state.straighten}">
          <label class="pe-chk"><input type="checkbox" id="pe-autozoom" ${state.autoZoomStraighten ? 'checked' : ''}> Remplir automatiquement les bords</label>
        </div>
        <div class="pe-sec">
          <h4>Format de recadrage</h4>
          <div class="pe-ratios">
            ${PE_RATIOS.map((r) => `<button class="${state.ratio === r.id ? 'active' : ''}" data-ratio="${r.id}">${r.label}</button>`).join('')}
          </div>
          <button class="pe-full-btn" data-pe="reset-crop">Réinitialiser le recadrage</button>
        </div>
      `;
      panel.querySelector('[data-pe="rot-ccw"]').onclick = () => { pushHistory(); state.rot90 = (state.rot90 + 270) % 360; state.crop = { x: 0, y: 0, w: 1, h: 1 }; syncExportDimsFromCrop(); scheduleRender(); };
      panel.querySelector('[data-pe="rot-cw"]').onclick = () => { pushHistory(); state.rot90 = (state.rot90 + 90) % 360; state.crop = { x: 0, y: 0, w: 1, h: 1 }; syncExportDimsFromCrop(); scheduleRender(); };
      panel.querySelector('[data-pe="flip-h"]').onclick = () => { pushHistory(); state.flipH = !state.flipH; scheduleRender(); };
      panel.querySelector('[data-pe="flip-v"]').onclick = () => { pushHistory(); state.flipV = !state.flipV; scheduleRender(); };
      panel.querySelector('[data-pe="reset-crop"]').onclick = () => { pushHistory(); state.crop = { x: 0, y: 0, w: 1, h: 1 }; state.straighten = 0; state.ratio = 'free'; syncExportDimsFromCrop(); renderPanel(); scheduleRender(); };
      const strEl = panel.querySelector('#pe-straighten');
      strEl.onpointerdown = () => pushHistory();
      strEl.oninput = () => { state.straighten = parseFloat(strEl.value); panel.querySelector('#pe-str-v').textContent = `${state.straighten}°`; scheduleRender(); };
      strEl.ondblclick = () => { pushHistory(); state.straighten = 0; strEl.value = 0; panel.querySelector('#pe-str-v').textContent = '0°'; scheduleRender(); };
      panel.querySelector('#pe-autozoom').onchange = (e) => { state.autoZoomStraighten = e.target.checked; scheduleRender(); };
      panel.querySelectorAll('[data-ratio]').forEach((b) => {
        b.onclick = () => {
          pushHistory();
          state.ratio = b.dataset.ratio;
          const rDef = PE_RATIOS.find((r) => r.id === state.ratio);
          if (rDef && rDef.val) {
            const imgAspect = canvas.width / (canvas.height || 1);
            const target = rDef.val === 'orig' ? imgAspect : rDef.val;
            const normRatio = target / imgAspect;
            let w = 1, h = 1 / normRatio;
            if (h > 1) { h = 1; w = normRatio; }
            state.crop = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
            syncExportDimsFromCrop();
          }
          renderPanel();
          scheduleRender();
        };
      });
    } else if (activeTab === 'adjust') {
      const sliders = [
        { group: 'Lumière', items: [
          ['brightness', 'Luminosité', -100, 100],
          ['exposure', 'Exposition', -100, 100],
          ['contrast', 'Contraste', -100, 100],
          ['highlights', 'Hautes lumières', -100, 100],
          ['shadows', 'Ombres', -100, 100],
          ['vignette', 'Vignette', 0, 100],
        ]},
        { group: 'Couleur', items: [
          ['saturation', 'Saturation', -100, 100],
          ['warmth', 'Chaleur', -100, 100],
          ['tint', 'Teinte', -100, 100],
        ]},
        { group: 'Détails', items: [
          ['clarity', 'Clarté', -100, 100],
          ['sharpness', 'Netteté', 0, 100],
          ['blur', 'Flou', 0, 100],
        ]},
      ];
      panel.innerHTML = `
        <div class="pe-sec">
          <button class="pe-full-btn pe-accent-btn" id="pe-auto-enh">✦ Amélioration automatique</button>
        </div>
        ${sliders.map((g) => `
          <div class="pe-sec">
            <h4>${g.group}</h4>
            ${g.items.map(([k, lbl, min, max]) => `
              <div class="pe-slider-row">
                <div class="pe-row-lbl"><span>${lbl}</span><strong data-val="${k}">${state.adj[k]}</strong></div>
                <input type="range" data-adj="${k}" min="${min}" max="${max}" value="${state.adj[k]}" title="Double-clic pour remettre à 0">
              </div>
            `).join('')}
          </div>
        `).join('')}
      `;
      panel.querySelector('#pe-auto-enh').onclick = () => {
        pushHistory();
        Object.assign(state.adj, { contrast: 18, exposure: 8, saturation: 14, shadows: 18, highlights: -10, clarity: 16, sharpness: 15 });
        renderPanel();
        scheduleRender();
      };
      panel.querySelectorAll('[data-adj]').forEach((sl) => {
        const k = sl.dataset.adj;
        sl.onpointerdown = () => pushHistory();
        sl.oninput = () => {
          state.adj[k] = parseInt(sl.value, 10);
          panel.querySelector(`[data-val="${k}"]`).textContent = state.adj[k];
          scheduleRender();
        };
        sl.ondblclick = () => {
          pushHistory();
          state.adj[k] = 0;
          sl.value = 0;
          panel.querySelector(`[data-val="${k}"]`).textContent = '0';
          scheduleRender();
        };
      });
    } else if (activeTab === 'filters') {
      panel.innerHTML = `
        <div class="pe-sec">
          <div class="pe-row-lbl"><span>Intensité du filtre</span><strong id="pe-fstr-v">${state.filterStrength}%</strong></div>
          <input type="range" id="pe-fstr" min="0" max="100" value="${state.filterStrength}">
        </div>
        <div class="pe-sec">
          <h4>Filtres</h4>
          <div class="pe-filter-grid" id="pe-fgrid">
            ${PE_FILTERS.map((f) => `
              <button class="pe-fcard ${state.filter === f.id ? 'active' : ''}" data-fid="${f.id}">
                <canvas data-fprev="${f.id}" width="96" height="64"></canvas>
                <span>${f.name}</span>
              </button>
            `).join('')}
          </div>
        </div>
      `;
      const fstr = panel.querySelector('#pe-fstr');
      fstr.onpointerdown = () => pushHistory();
      fstr.oninput = () => { state.filterStrength = parseInt(fstr.value, 10); panel.querySelector('#pe-fstr-v').textContent = `${state.filterStrength}%`; scheduleRender(); };
      panel.querySelectorAll('[data-fid]').forEach((b) => {
        b.onclick = () => {
          pushHistory();
          state.filter = b.dataset.fid;
          panel.querySelectorAll('.pe-fcard').forEach((c) => c.classList.toggle('active', c.dataset.fid === state.filter));
          scheduleRender();
        };
      });
      // Génère les miniatures de filtres
      for (const f of PE_FILTERS) {
        const fc = panel.querySelector(`[data-fprev="${f.id}"]`);
        if (fc) {
          const tmpSt = peClone(state);
          tmpSt.filter = f.id;
          tmpSt.filterStrength = 100;
          tmpSt.strokes = [];
          peRenderToCanvas(img, tmpSt, fc, { applyCrop: true, maxDim: 110 });
        }
      }
    } else if (activeTab === 'draw') {
      const tools = [
        ['pen', 'Stylo'], ['highlighter', 'Surligneur'], ['arrow', 'Flèche'],
        ['rect', 'Rectangle'], ['ellipse', 'Ellipse'], ['line', 'Ligne'],
        ['text', 'Texte'], ['blurbox', 'Flouter zone'], ['eraser', 'Gomme'],
      ];
      panel.innerHTML = `
        <div class="pe-sec">
          <h4>Outil d’annotation</h4>
          <div class="pe-ratios">
            ${tools.map(([id, lbl]) => `<button class="${drawTool === id ? 'active' : ''}" data-tool="${id}">${lbl}</button>`).join('')}
          </div>
        </div>
        <div class="pe-sec">
          <h4>Couleur</h4>
          <div class="pe-swatches">
            ${PE_COLORS.map((c) => `<button class="pe-swatch ${drawColor === c ? 'active' : ''}" data-col="${c}" style="background:${c}"></button>`).join('')}
            <input type="color" id="pe-col-pick" value="${drawColor}" title="Couleur personnalisée">
          </div>
        </div>
        <div class="pe-sec">
          <div class="pe-row-lbl"><span>Épaisseur / Taille</span><strong id="pe-sz-v">${drawSize} px</strong></div>
          <input type="range" id="pe-sz" min="2" max="60" value="${drawSize}">
          <div class="pe-row-lbl" style="margin-top:8px"><span>Opacité</span><strong id="pe-op-v">${drawOpacity}%</strong></div>
          <input type="range" id="pe-op" min="15" max="100" value="${drawOpacity}">
        </div>
        <div class="pe-sec">
          <button class="pe-full-btn" id="pe-clear-draw">Effacer toutes les annotations</button>
        </div>
      `;
      panel.querySelectorAll('[data-tool]').forEach((b) => {
        b.onclick = () => { drawTool = b.dataset.tool; renderPanel(); };
      });
      panel.querySelectorAll('[data-col]').forEach((b) => {
        b.onclick = () => { drawColor = b.dataset.col; renderPanel(); };
      });
      panel.querySelector('#pe-col-pick').oninput = (e) => { drawColor = e.target.value; };
      panel.querySelector('#pe-sz').oninput = (e) => { drawSize = parseInt(e.target.value, 10); panel.querySelector('#pe-sz-v').textContent = `${drawSize} px`; };
      panel.querySelector('#pe-op').oninput = (e) => { drawOpacity = parseInt(e.target.value, 10); panel.querySelector('#pe-op-v').textContent = `${drawOpacity}%`; };
      panel.querySelector('#pe-clear-draw').onclick = () => {
        if (!state.strokes.length) return;
        pushHistory();
        state.strokes = [];
        scheduleRender();
      };
    } else if (activeTab === 'resize') {
      const g = peComputeGeometry(img.naturalWidth, img.naturalHeight, state);
      const ratio = g.outW / (g.outH || 1);
      panel.innerHTML = `
        <div class="pe-sec">
          <h4>Dimensions de sortie</h4>
          <div class="pe-dim-inputs">
            <label>Largeur<input type="number" id="pe-rw" min="16" max="16384" value="${state.exportW}"></label>
            <label>Hauteur<input type="number" id="pe-rh" min="16" max="16384" value="${state.exportH}"></label>
          </div>
          <label class="pe-chk"><input type="checkbox" id="pe-lock" ${state.lockAspect ? 'checked' : ''}> Conserver les proportions</label>
          <div class="pe-ratios" style="margin-top:8px">
            <button data-scale="1">100%</button>
            <button data-scale="0.75">75%</button>
            <button data-scale="0.5">50%</button>
            <button data-scale="0.25">25%</button>
            <button data-max="3840">4K</button>
            <button data-max="2560">QHD</button>
            <button data-max="1920">Full HD</button>
            <button data-max="1280">HD</button>
          </div>
        </div>
        <div class="pe-sec">
          <h4>Format & Qualité</h4>
          <select id="pe-fmt" class="pe-select">
            <option value="orig" ${state.exportFormat === 'orig' ? 'selected' : ''}>Format d’origine (${loaded.format.toUpperCase()})</option>
            <option value="png" ${state.exportFormat === 'png' ? 'selected' : ''}>PNG (sans perte)</option>
            <option value="jpg" ${state.exportFormat === 'jpg' ? 'selected' : ''}>JPEG</option>
            <option value="webp" ${state.exportFormat === 'webp' ? 'selected' : ''}>WebP</option>
            <option value="bmp" ${state.exportFormat === 'bmp' ? 'selected' : ''}>BMP</option>
          </select>
          <div class="pe-row-lbl" style="margin-top:10px"><span>Qualité JPEG</span><strong id="pe-qv">${state.exportQuality}%</strong></div>
          <input type="range" id="pe-q" min="10" max="100" value="${state.exportQuality}">
        </div>
      `;
      const rw = panel.querySelector('#pe-rw');
      const rh = panel.querySelector('#pe-rh');
      rw.onchange = () => {
        state.exportW = Math.max(16, parseInt(rw.value, 10) || g.outW);
        if (state.lockAspect) { state.exportH = Math.max(16, Math.round(state.exportW / ratio)); rh.value = state.exportH; }
        updateHeader();
      };
      rh.onchange = () => {
        state.exportH = Math.max(16, parseInt(rh.value, 10) || g.outH);
        if (state.lockAspect) { state.exportW = Math.max(16, Math.round(state.exportH * ratio)); rw.value = state.exportW; }
        updateHeader();
      };
      panel.querySelector('#pe-lock').onchange = (e) => { state.lockAspect = e.target.checked; };
      panel.querySelectorAll('[data-scale]').forEach((b) => {
        b.onclick = () => {
          const s = parseFloat(b.dataset.scale);
          state.exportW = Math.max(16, Math.round(g.outW * s));
          state.exportH = Math.max(16, Math.round(g.outH * s));
          rw.value = state.exportW; rh.value = state.exportH;
          updateHeader();
        };
      });
      panel.querySelectorAll('[data-max]').forEach((b) => {
        b.onclick = () => {
          const m = parseInt(b.dataset.max, 10);
          const curMax = Math.max(g.outW, g.outH);
          const s = curMax > m ? m / curMax : 1;
          state.exportW = Math.max(16, Math.round(g.outW * s));
          state.exportH = Math.max(16, Math.round(g.outH * s));
          rw.value = state.exportW; rh.value = state.exportH;
          updateHeader();
        };
      });
      panel.querySelector('#pe-fmt').onchange = (e) => { state.exportFormat = e.target.value; };
      panel.querySelector('#pe-q').oninput = (e) => { state.exportQuality = parseInt(e.target.value, 10); panel.querySelector('#pe-qv').textContent = `${state.exportQuality}%`; };
    }
  }

  /* ---- Onglets & Boutons du haut ---- */
  overlay.querySelectorAll('.pe-tab').forEach((b) => {
    b.onclick = () => {
      activeTab = b.dataset.tab;
      overlay.querySelectorAll('.pe-tab').forEach((t) => t.classList.toggle('active', t === b));
      renderPanel();
      scheduleRender();
    };
  });

  function doUndo() {
    if (!undoList.length) return;
    redoList.push(peClone(state));
    Object.assign(state, undoList.pop());
    renderPanel();
    scheduleRender();
  }
  function doRedo() {
    if (!redoList.length) return;
    undoList.push(peClone(state));
    Object.assign(state, redoList.pop());
    renderPanel();
    scheduleRender();
  }

  btnUndo.onclick = doUndo;
  btnRedo.onclick = doRedo;
  btnCompare.onclick = () => { compareMode = !compareMode; scheduleRender(); };
  btnCompare.onpointerdown = () => { compareHold = true; scheduleRender(); };
  btnCompare.onpointerup = () => { compareHold = false; scheduleRender(); };
  btnCompare.onpointerleave = () => { if (compareHold) { compareHold = false; scheduleRender(); } };

  overlay.querySelector('#pe-reset').onclick = () => {
    pushHistory();
    Object.assign(state, peDefaultState(img.naturalWidth, img.naturalHeight, loaded.format));
    renderPanel();
    scheduleRender();
  };

  async function doSave(overwrite) {
    const saveBtn = overlay.querySelector('#pe-save');
    const oldTxt = saveBtn.textContent;
    saveBtn.disabled = true;
    saveBtn.textContent = 'Enregistrement…';
    try {
      const fullCanvas = document.createElement('canvas');
      peRenderToCanvas(img, state, fullCanvas, { applyCrop: true, maxDim: 0, useExportSize: true });
      const dataUrl = fullCanvas.toDataURL('image/png');
      const fmt = state.exportFormat === 'orig' ? null : state.exportFormat;
      const savedPath = await invoke('save_edited_image', {
        path: entry.path,
        dataB64: dataUrl,
        format: fmt,
        quality: state.exportQuality,
        overwrite,
      });
      toast(overwrite ? 'Image enregistrée' : `Copie enregistrée : ${savedPath.split(/[\\/]/).pop()}`);
      closePhotoEditor();
      if (typeof onSaved === 'function') await onSaved(savedPath, overwrite);
      else if (typeof refresh === 'function' && tab && tab.path !== HOME && !tab.virtual) await refresh(true);
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = oldTxt;
    }
  }

  overlay.querySelector('#pe-save').onclick = () => doSave(true);
  overlay.querySelector('#pe-save-menu').onclick = (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    showMenu(r.right - 210, r.bottom + 6, [
      { label: 'Enregistrer (remplacer)', kbd: 'Ctrl+S', run: () => doSave(true) },
      { label: 'Enregistrer une copie', kbd: 'Ctrl+Maj+S', run: () => doSave(false) },
      '-',
      { label: 'Redimensionner / Changer le format…', run: () => overlay.querySelector('.pe-tab[data-tab="resize"]')?.click() },
    ]);
  };
  overlay.querySelector('#pe-close').onclick = closePhotoEditor;

  const onKey = (ev) => {
    if (!peOverlay) return;
    if (ev.target.closest('input, textarea, select')) {
      if (ev.key === 'Escape') { ev.stopImmediatePropagation(); closePhotoEditor(); }
      return;
    }
    ev.stopImmediatePropagation();
    if (ev.key === 'Escape') { ev.preventDefault(); closePhotoEditor(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') { ev.preventDefault(); if (ev.shiftKey) doRedo(); else doUndo(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y') { ev.preventDefault(); doRedo(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); doSave(!ev.shiftKey); }
  };
  document.addEventListener('keydown', onKey, true);
  peCleanupKey = () => document.removeEventListener('keydown', onKey, true);

  renderPanel();
  renderCanvas();
}

function closePhotoEditor() {
  if (peCleanupKey) { peCleanupKey(); peCleanupKey = null; }
  if (peOverlay) { peOverlay.remove(); peOverlay = null; }
}

/* ---------------- Enrichissement épuré de la visionneuse existante ---------------- */

const PE_VW_ICONS = {
  edit: '<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  rot: '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
  info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.01"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>',
};

(function enhanceViewer() {
  if (typeof openViewer !== 'function' || typeof showViewerItem !== 'function') return;

  const baseOpenViewer = openViewer;
  openViewer = function (list, i) {
    baseOpenViewer(list, i);
    const top = viewerEl.querySelector('.vw-top');
    if (top && !top.dataset.peClean) {
      top.dataset.peClean = '1';
      top.classList.add('vw-top-clean');

      // Masquer les boutons secondaires redondants (les raccourcis clavier et le menu « Plus » y donnent toujours accès)
      for (const k of ['upscale', 'beforeafter', 'open', 'openwith', 'keep', 'tag', 'rate', 'bg', 'show']) {
        const el = top.querySelector(`[data-v="${k}"]`);
        if (el) el.classList.add('vw-hidden-slot');
      }

      // Transformer Copier, Corbeille et Infos en icônes sobres
      const copyBtn = top.querySelector('[data-v="copy"]');
      if (copyBtn) { copyBtn.classList.add('ico'); copyBtn.innerHTML = PE_VW_ICONS.copy; }
      const trashBtn = top.querySelector('[data-v="trash"]');
      if (trashBtn) { trashBtn.classList.add('ico'); trashBtn.innerHTML = PE_VW_ICONS.trash; }
      const infoBtn = top.querySelector('[data-v="info"]');
      if (infoBtn) { infoBtn.classList.add('ico'); infoBtn.innerHTML = PE_VW_ICONS.info; }

      // Insérer le groupe d'actions principal épuré avant Copier
      const anchor = copyBtn || top.querySelector('.grow')?.nextElementSibling;
      if (anchor) {
        anchor.insertAdjacentHTML('beforebegin', `
          <button data-v="edit" class="vw-primary" title="Modifier / Retoucher la photo (E)">${PE_VW_ICONS.edit}<span>Modifier</span></button>
          <button data-v="rot90" class="ico" title="Pivoter de 90° à droite (R)">${PE_VW_ICONS.rot}</button>
          <button data-v="fav" class="ico" title="Favori (L)">♡</button>
          <span class="vw-sep"></span>
        `);
      }

      // Insérer Trier ▾ et ⋯ Plus juste après Corbeille
      if (trashBtn) {
        trashBtn.insertAdjacentHTML('afterend', `
          <button data-v="triage-menu" title="Garder, Étiquette ou Note">Trier ▾</button>
          <button data-v="more-menu" class="ico" title="Plus d’actions (Agrandir IA, Fond d’écran, Imprimer, Diaporama…)">${PE_VW_ICONS.more}</button>
          <span class="vw-sep"></span>
        `);
      }

      // Placer Infos juste avant Miniatures (groupe de droite)
      const stripBtn = top.querySelector('[data-v="strip"]');
      if (infoBtn && stripBtn) stripBtn.insertAdjacentElement('beforebegin', infoBtn);
    }

    const zbar = viewerEl.querySelector('.vw-zoom');
    if (zbar && !zbar.querySelector('.vw-zrange')) {
      const zout = zbar.querySelector('[data-v="zout"]');
      const range = document.createElement('input');
      range.type = 'range';
      range.className = 'vw-zrange';
      range.min = '100';
      range.max = '800';
      range.value = '100';
      range.title = 'Curseur de zoom';
      range.addEventListener('input', () => {
        if (!vw?.z) return;
        const target = parseInt(range.value, 10) / 100;
        if (typeof zoomAt === 'function' && vw.z.s > 0) zoomAt(target / vw.z.s);
      });
      zout?.insertAdjacentElement('afterend', range);
    }
    updatePhotoViewerButtons();
  };

  const baseShowItem = showViewerItem;
  showViewerItem = function () {
    baseShowItem();
    updatePhotoViewerButtons();
  };

  if (typeof zoomApply === 'function') {
    const baseZoomApply = zoomApply;
    zoomApply = function () {
      baseZoomApply();
      const r = viewerEl.querySelector('.vw-zrange');
      if (r && vw?.z) r.value = String(Math.max(100, Math.min(800, Math.round(vw.z.s * 100))));
    };
  }

  function updatePhotoViewerButtons() {
    if (!vw || vw.mode !== 'single') return;
    const e = vw.list[vw.i];
    if (!e) return;
    const isImg = PE_EDITABLE_EXT.has((e.ext || '').toLowerCase());
    for (const key of ['edit', 'rot90']) {
      const btn = viewerEl.querySelector(`[data-v="${key}"]`);
      if (btn) btn.hidden = !isImg;
    }
    const favBtn = viewerEl.querySelector('[data-v="fav"]');
    if (favBtn) {
      const on = peIsFav(e.path);
      favBtn.textContent = on ? '♥' : '♡';
      favBtn.classList.toggle('active', on);
      favBtn.style.color = on ? '#ff4d6d' : '';
    }
  }

  async function reloadViewerImage(savedPath, overwrite) {
    if (typeof refresh === 'function' && tab && tab.path !== HOME && !tab.virtual) {
      await refresh(true);
    }
    if (!vw || vw.mode !== 'single') return;
    if (overwrite) {
      const cur = vw.list[vw.i];
      if (cur) cur.modified = Date.now();
      showViewerItem();
      const stageImg = viewerEl.querySelector('.vw-stage img');
      if (stageImg && stageImg.src) {
        const sep = stageImg.src.includes('?') ? '&' : '?';
        stageImg.src = stageImg.src.replace(/([?&])pe_t=\d+/, '') + `${sep}pe_t=${Date.now()}`;
      }
    } else if (typeof viewerInsert === 'function') {
      viewerInsert([savedPath]);
    }
  }

  function buildViewerMoreItems(e) {
    const isImg = PE_EDITABLE_EXT.has((e.ext || '').toLowerCase());
    const items = [];
    if (isImg) {
      items.push(
        { label: 'Modifier / Retoucher la photo', kbd: 'E', run: () => openPhotoEditor(e, reloadViewerImage) },
        {
          label: 'Pivoter de 90° à droite',
          kbd: 'R',
          run: async () => {
            try {
              const out = await invoke('quick_transform_image', { path: e.path, op: 'rot90', overwrite: true });
              toast('Pivotée de 90°');
              await reloadViewerImage(out, true);
            } catch (err) { toast(cleanError(err), 'error'); }
          },
        },
        {
          label: 'Miroir horizontal',
          run: async () => {
            try {
              const out = await invoke('quick_transform_image', { path: e.path, op: 'fliph', overwrite: true });
              toast('Miroir appliqué');
              await reloadViewerImage(out, true);
            } catch (err) { toast(cleanError(err), 'error'); }
          },
        },
        '-'
      );
      if (typeof UPSCALE_EXT !== 'undefined' && UPSCALE_EXT.has(e.ext)) {
        items.push({ label: 'Agrandir par IA…', kbd: 'U', run: () => openUpscale([e], viewerInsert) });
      }
      const orig = typeof findOriginal === 'function' ? findOriginal(e, [...vw.list, ...(tab?.items || [])]) : null;
      if (orig) {
        items.push({ label: 'Comparer avec l’original (Avant / Après)', kbd: 'A', run: () => openSlider(orig, e, { list: vw.list, i: vw.i }) });
      }
      items.push(
        {
          label: 'Définir comme fond d’écran',
          run: () => invoke('set_wallpaper', { path: e.path }).then(() => toast('Fond d’écran appliqué')).catch((err) => toast(cleanError(err), 'error')),
        },
        {
          label: 'Imprimer…',
          kbd: 'Ctrl+P',
          run: () => invoke('print_file', { path: e.path }).catch((err) => toast(cleanError(err), 'error')),
        }
      );
    } else {
      items.push({ label: 'Capturer l’image de la vidéo (PNG)', kbd: 'S', run: () => viewerCaptureFrame() });
    }
    items.push(
      '-',
      { label: 'Copier l’image', kbd: 'Ctrl+C', run: () => copyImage(e) },
      { label: 'Ouvrir (application par défaut)', kbd: 'Entrée', run: () => invoke('open_path', { path: e.path }).catch((err) => toast(cleanError(err), 'error')) },
      { label: 'Ouvrir avec…', kbd: 'O', run: () => openWith(e.path) },
      '-',
      { label: 'Changer le fond (sombre / damier / clair)', kbd: 'B', run: () => cycleViewerBg() },
      { label: vw.show ? 'Arrêter le diaporama' : 'Lancer le diaporama', kbd: 'P', run: () => toggleSlideshow() }
    );
    return items;
  }

  // Clic gauche (sans glisser / hors double-clic) ou clic droit sur l'image -> ouvre le menu d'actions (…)
  let imgClickTimer = 0;
  let imgDownPos = null;
  viewerEl.addEventListener('pointerdown', (ev) => {
    if (vw?.mode === 'single' && ev.button === 0 && ev.target.closest('.vw-stage img')) {
      imgDownPos = { x: ev.clientX, y: ev.clientY };
    } else {
      imgDownPos = null;
    }
  }, true);
  viewerEl.addEventListener('click', (ev) => {
    if (vw?.mode !== 'single' || !ev.target.closest('.vw-stage img') || peOverlay) return;
    if (!imgDownPos || Math.hypot(ev.clientX - imgDownPos.x, ev.clientY - imgDownPos.y) > 5) return;
    if (vw.z && vw.z.s > 1.05) return; // en mode zoom, on laisse le déplacement / double-clic libre
    if (ev.detail >= 2) { clearTimeout(imgClickTimer); return; }
    if (!els.menu.hidden) { hideMenu(); return; }
    const cx = ev.clientX;
    const cy = ev.clientY;
    const e = vw.list[vw.i];
    clearTimeout(imgClickTimer);
    imgClickTimer = setTimeout(() => {
      if (viewerEl.hidden || !vw || vw.mode !== 'single' || peOverlay) return;
      if (e) showMenu(cx, cy, buildViewerMoreItems(e));
    }, 210);
  });
  viewerEl.addEventListener('contextmenu', (ev) => {
    if (vw?.mode !== 'single' || !ev.target.closest('.vw-stage img') || peOverlay) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    clearTimeout(imgClickTimer);
    const e = vw.list[vw.i];
    if (e) showMenu(ev.clientX, ev.clientY, buildViewerMoreItems(e));
  }, true);

  viewerEl.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-v]');
    if (!b || !vw || vw.mode !== 'single') return;
    const e = vw.list[vw.i];
    if (!e) return;
    switch (b.dataset.v) {
      case 'edit':
        ev.stopImmediatePropagation();
        openPhotoEditor(e, reloadViewerImage);
        break;
      case 'rot90':
        ev.stopImmediatePropagation();
        try {
          const out = await invoke('quick_transform_image', { path: e.path, op: 'rot90', overwrite: true });
          toast('Pivotée de 90°');
          await reloadViewerImage(out, true);
        } catch (err) { toast(cleanError(err), 'error'); }
        break;
      case 'fav':
        ev.stopImmediatePropagation();
        peToggleFav(e.path);
        updatePhotoViewerButtons();
        break;
      case 'triage-menu': {
        ev.stopImmediatePropagation();
        const r = b.getBoundingClientRect();
        showMenu(r.left, r.bottom + 6, [
          { label: 'Garder (étiquette verte)', kbd: 'G', run: () => viewerTag('vert', true) },
          { label: 'Étiquette de couleur…', kbd: '1–6', run: () => tagMenu([e.path]) },
          { label: 'Note ★…', kbd: 'Alt+1–5', run: () => ratingMenu([e.path]) },
          '-',
          { label: peIsFav(e.path) ? 'Retirer des favoris' : 'Ajouter aux favoris', kbd: 'L', run: () => { peToggleFav(e.path); updatePhotoViewerButtons(); } },
        ]);
        break;
      }
      case 'more-menu': {
        ev.stopImmediatePropagation();
        const r = b.getBoundingClientRect();
        showMenu(r.right - 260, r.bottom + 6, buildViewerMoreItems(e));
        break;
      }
    }
  }, true);

  document.addEventListener('keydown', (ev) => {
    if (viewerEl.hidden || !vw || vw.mode !== 'single' || !modal.hidden || peOverlay) return;
    const e = vw.list[vw.i];
    if (!e) return;
    const isImg = PE_EDITABLE_EXT.has((e.ext || '').toLowerCase());
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'p' && isImg) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      invoke('print_file', { path: e.path }).catch((err) => toast(cleanError(err), 'error'));
    } else if (!ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      if (ev.key.toLowerCase() === 'e' && isImg) {
        ev.preventDefault(); ev.stopImmediatePropagation();
        openPhotoEditor(e, reloadViewerImage);
      } else if (ev.key.toLowerCase() === 'r' && isImg) {
        ev.preventDefault(); ev.stopImmediatePropagation();
        viewerEl.querySelector('[data-v="rot90"]')?.click();
      } else if (ev.key.toLowerCase() === 'l') {
        ev.preventDefault(); ev.stopImmediatePropagation();
        viewerEl.querySelector('[data-v="fav"]')?.click();
      }
    }
  }, true);

  // Permettre de déplacer / agrandir la fenêtre Kane Explorer depuis la barre haute de la visionneuse,
  // de l'éditeur photo et de l'éditeur PDF (comme la barre d'onglets principale).
  document.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0 || typeof appWin === 'undefined' || !appWin) return;
    const bar = ev.target.closest('.vw-top, .pe-top');
    if (!bar || ev.target.closest('button, input, select, textarea, a')) return;
    ev.preventDefault();
    if (ev.detail === 2) appWin.toggleMaximize();
    else appWin.startDragging();
  });
})();
