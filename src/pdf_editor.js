'use strict';
/* Éditeur & Visionneuse PDF natif performant pour Kane Explorer.
   - Rendu à la demande via Windows.Data.Pdf (ouverture instantanée même sur gros PDF)
   - Gestion des pages : miniatures, réorganisation (glisser-déposer / ↑↓), rotation 90°,
     duplication, suppression, ajout de page blanche, extraction de pages sélectionnées, fusion PDF
   - Outils d'annotation : Texte en ligne, Surligneur, Stylo/Signature, Flèche, Rectangle, Ellipse,
     Caviardage (masquer infos sensibles), Tampons (VALIDÉ, CONFIDENTIEL, BROUILLON, URGENT, Date), Gomme
   - Annuler/Rétablir (Ctrl+Z/Y), Zoom, Impression (Ctrl+P), Enregistrer / Copie / Export PNG/JPG */

const PDF_RAIL_ICONS = {
  hand: '<svg viewBox="0 0 24 24"><path d="M5 12V6a1.5 1.5 0 0 1 3 0v4M8 10V4.5a1.5 1.5 0 0 1 3 0V10M11 10V5.5a1.5 1.5 0 0 1 3 0V10M14 10V7a1.5 1.5 0 0 1 3 0v7a6 6 0 0 1-6 6H9a5 5 0 0 1-4.5-2.8L3 14.5a1.5 1.5 0 0 1 2.4-1.7L6 13.5"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M4 7V4h16v3M9 20h6M12 4v16"/></svg>',
  highlighter: '<svg viewBox="0 0 24 24"><path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg>',
  pen: '<svg viewBox="0 0 24 24"><path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/></svg>',
  shape: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="m7 17 10-10M12 7h5v5"/></svg>',
  redact: '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="12" rx="2" fill="currentColor" opacity="0.25"/><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 12h10"/></svg>',
  stamp: '<svg viewBox="0 0 24 24"><path d="M5 20h14M7 16h10l-1-4H8l-1 4zM10 12V8a2 2 0 1 1 4 0v4"/></svg>',
  eraser: '<svg viewBox="0 0 24 24"><path d="m7 21-4.3-4.3a2 2 0 0 1 0-2.8L13 3.6a2 2 0 0 1 2.8 0l5.6 5.6a2 2 0 0 1 0 2.8L13 20.4H7zM22 21H7"/></svg>',
};

const PDF_COLORS = ['#e11d48', '#2563eb', '#16a34a', '#d97706', '#7c3aed', '#000000', '#ffffff', '#facc15'];
const PDF_STAMPS = [
  { id: 'VALIDE', label: 'VALIDÉ', color: '#16a34a' },
  { id: 'CONFIDENTIEL', label: 'CONFIDENTIEL', color: '#dc2626' },
  { id: 'BROUILLON', label: 'BROUILLON', color: '#64748b' },
  { id: 'URGENT', label: 'URGENT', color: '#ea580c' },
  { id: 'PAYE', label: 'PAYÉ', color: '#2563eb' },
  { id: 'DATE', label: 'DATE DU JOUR', color: '#0f172a' },
];

let pdfOverlay = null;
let pdfCleanupKey = null;

function closePdfEditor() {
  if (pdfCleanupKey) { pdfCleanupKey(); pdfCleanupKey = null; }
  if (pdfOverlay) { pdfOverlay.remove(); pdfOverlay = null; }
}

async function openPdfEditor(entry) {
  if (!entry || (entry.ext || '').toLowerCase() !== 'pdf') {
    toast('Sélectionnez un fichier PDF', 'error');
    return;
  }
  closePdfEditor();

  toast('Ouverture de l’Éditeur PDF…');
  let info;
  try {
    info = await invoke('pdf_info', { path: entry.path });
  } catch (e) {
    toast(cleanError(e), 'error');
    return;
  }
  if (!info || !info.page_count) {
    toast('Ce PDF ne contient aucune page', 'error');
    return;
  }

  // État des pages : chaque page garde sa source, sa rotation, ses annotations vectorielles et sa sélection
  let nextUid = 1;
  let pages = info.pages.map((p) => ({
    uid: nextUid++,
    kind: 'source',
    path: entry.path,
    page_index: p.index,
    width: p.width,
    height: p.height,
    rot90: 0,
    strokes: [],
    checked: false,
  }));

  let curIdx = 0;
  let tool = 'hand'; // hand | text | highlighter | pen | arrow | rect | ellipse | redact | stamp | eraser
  let color = '#e11d48';
  let size = 6;
  let stampId = 'VALIDE';
  let zoom = 1.0; // 1.0 = ajusté
  const pageCache = new Map(); // key: `${path}#${page_index}@${maxDim}` -> HTMLImageElement
  const undoStackPdf = [];
  const redoStackPdf = [];

  const snapshot = () => JSON.parse(JSON.stringify({ pages, curIdx }));
  const pushHist = () => {
    undoStackPdf.push(snapshot());
    if (undoStackPdf.length > 35) undoStackPdf.shift();
    redoStackPdf.length = 0;
    syncTop();
  };

  const overlay = document.createElement('div');
  overlay.className = 'pe-overlay pdf-overlay';
  overlay.innerHTML = `
    <div class="pe-top">
      <div class="pe-title-wrap">
        <strong class="pe-name">${esc(entry.name)}</strong>
        <span class="pe-dims" id="pdf-page-ind">Page 1 / ${pages.length}</span>
      </div>
      <div class="pe-top-mid">
        <button id="pdf-prev" class="pe-ico-btn" title="Page précédente (←)">‹</button>
        <button id="pdf-next" class="pe-ico-btn" title="Page suivante (→)">›</button>
        <span class="pe-vsep"></span>
        <button id="pdf-zout" class="pe-ico-btn" title="Zoom arrière">−</button>
        <span class="pe-dims" id="pdf-zpct" style="min-width:44px;text-align:center">Ajusté</span>
        <button id="pdf-zin" class="pe-ico-btn" title="Zoom avant">+</button>
        <button id="pdf-zfit" title="Ajuster à la fenêtre">Ajuster</button>
        <span class="pe-vsep"></span>
        <button id="pdf-undo" class="pe-ico-btn" title="Annuler (Ctrl+Z)" disabled>↶</button>
        <button id="pdf-redo" class="pe-ico-btn" title="Rétablir (Ctrl+Y)" disabled>↷</button>
      </div>
      <div class="pe-actions">
        <button id="pdf-print" title="Imprimer le PDF (Ctrl+P)">Imprimer</button>
        <div class="pe-save-split">
          <button id="pdf-save" class="pe-btn-pri" title="Enregistrer le PDF (Ctrl+S)">Enregistrer</button>
          <button id="pdf-save-menu" class="pe-btn-pri pe-btn-caret" title="Autres options d’enregistrement / export">▾</button>
        </div>
        <button id="pdf-close" class="pe-ico-btn" title="Fermer (Échap)">✕</button>
      </div>
    </div>

    <div class="pdf-subbar" id="pdf-subbar" hidden></div>

    <div class="pe-body">
      <nav class="pe-rail" aria-label="Outils PDF">
        <button class="pe-tab active" data-pt="hand" title="Navigation / Main">${PDF_RAIL_ICONS.hand}<span>Main</span></button>
        <button class="pe-tab" data-pt="text" title="Ajouter du texte sur la page">${PDF_RAIL_ICONS.text}<span>Texte</span></button>
        <button class="pe-tab" data-pt="highlighter" title="Surligneur">${PDF_RAIL_ICONS.highlighter}<span>Surligner</span></button>
        <button class="pe-tab" data-pt="pen" title="Stylo / Signature">${PDF_RAIL_ICONS.pen}<span>Stylo</span></button>
        <button class="pe-tab" data-pt="shape" title="Formes (Flèche, Rectangle, Ellipse)">${PDF_RAIL_ICONS.shape}<span>Formes</span></button>
        <button class="pe-tab" data-pt="redact" title="Caviarder / Masquer une zone sensible">${PDF_RAIL_ICONS.redact}<span>Masquer</span></button>
        <button class="pe-tab" data-pt="stamp" title="Tampon (VALIDÉ, CONFIDENTIEL, Date…)">${PDF_RAIL_ICONS.stamp}<span>Tampon</span></button>
        <button class="pe-tab" data-pt="eraser" title="Gomme (cliquer une annotation pour l’effacer)">${PDF_RAIL_ICONS.eraser}<span>Gomme</span></button>
      </nav>

      <aside class="pdf-thumbs-pane">
        <div class="pdf-thumbs-head">
          <span>Pages (${pages.length})</span>
          <button id="pdf-add-blank" title="Insérer une page blanche A4">+ Page</button>
        </div>
        <div class="pdf-thumbs-list" id="pdf-thumbs"></div>
        <div class="pdf-thumbs-foot" id="pdf-page-actions">
          <button id="pdf-pg-up" title="Monter la page">↑</button>
          <button id="pdf-pg-dn" title="Descendre la page">↓</button>
          <button id="pdf-pg-rot" title="Pivoter la page de 90°">⟳</button>
          <button id="pdf-pg-dup" title="Dupliquer la page">⧉</button>
          <button id="pdf-pg-del" title="Supprimer la page" style="color:#f87171">✕</button>
        </div>
      </aside>

      <div class="pe-stage pdf-stage" id="pdf-stage">
        <div class="pe-canvas-wrap pdf-canvas-wrap" id="pdf-canvas-wrap">
          <canvas id="pdf-canvas"></canvas>
        </div>
      </div>
    </div>
  `;
  document.body.append(overlay);
  pdfOverlay = overlay;

  const canvas = overlay.querySelector('#pdf-canvas');
  const canvasWrap = overlay.querySelector('#pdf-canvas-wrap');
  const thumbsEl = overlay.querySelector('#pdf-thumbs');
  const subbar = overlay.querySelector('#pdf-subbar');
  const pageInd = overlay.querySelector('#pdf-page-ind');
  const zpctEl = overlay.querySelector('#pdf-zpct');
  const btnUndo = overlay.querySelector('#pdf-undo');
  const btnRedo = overlay.querySelector('#pdf-redo');

  let shapeSub = 'arrow'; // arrow | rect | ellipse | line

  async function loadPageImage(pg, maxDim) {
    if (pg.kind === 'blank') return null;
    const key = `${pg.path}#${pg.page_index}@${maxDim}`;
    if (pageCache.has(key)) return pageCache.get(key);
    const dataUrl = await invoke('pdf_render_page', {
      path: pg.path,
      pageIndex: pg.page_index,
      maxDim,
    });
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = dataUrl; });
    pageCache.set(key, img);
    return img;
  }

  function syncTop() {
    pageInd.textContent = `Page ${curIdx + 1} / ${pages.length}`;
    overlay.querySelector('.pdf-thumbs-head span').textContent = `Pages (${pages.length})`;
    zpctEl.textContent = Math.abs(zoom - 1) < 0.02 ? 'Ajusté' : `${Math.round(zoom * 100)}%`;
    btnUndo.disabled = undoStackPdf.length === 0;
    btnRedo.disabled = redoStackPdf.length === 0;
    overlay.querySelector('#pdf-prev').disabled = curIdx <= 0;
    overlay.querySelector('#pdf-next').disabled = curIdx >= pages.length - 1;
  }

  function renderSubbar() {
    if (tool === 'hand') { subbar.hidden = true; return; }
    subbar.hidden = false;
    if (tool === 'eraser') {
      subbar.innerHTML = `
        <span>Cliquez sur une annotation pour l’effacer</span>
        <span class="grow"></span>
        <button class="ep-chip" id="pdf-clear-page">Effacer toutes les annotations de cette page</button>
      `;
      subbar.querySelector('#pdf-clear-page').onclick = () => {
        const pg = pages[curIdx];
        if (!pg?.strokes.length) return;
        pushHist();
        pg.strokes = [];
        renderCurrentPage();
      };
      return;
    }
    const shapeHtml = tool === 'shape' ? `
      <div class="pdf-sub-grp">
        ${[['arrow', 'Flèche'], ['rect', 'Rectangle'], ['ellipse', 'Ellipse'], ['line', 'Ligne']].map(([id, l]) =>
          `<button class="ep-chip ${shapeSub === id ? 'ep-chip-accent' : ''}" data-sh="${id}">${l}</button>`
        ).join('')}
      </div>
      <span class="pe-vsep"></span>
    ` : '';
    const stampHtml = tool === 'stamp' ? `
      <div class="pdf-sub-grp">
        ${PDF_STAMPS.map((s) => `<button class="ep-chip ${stampId === s.id ? 'ep-chip-accent' : ''}" data-st="${s.id}">${s.label}</button>`).join('')}
      </div>
    ` : '';
    const colorsHtml = tool !== 'stamp' ? `
      <div class="pdf-sub-grp">
        ${PDF_COLORS.map((c) => `<button class="pe-swatch ${color === c ? 'active' : ''}" data-pc="${c}" style="background:${c};width:20px;height:20px"></button>`).join('')}
        <input type="color" id="pdf-cpick" value="${color}" style="width:24px;height:22px;padding:0;border:0;background:none;cursor:pointer">
      </div>
      <span class="pe-vsep"></span>
      <label class="pdf-sz-lbl">Taille <input type="range" id="pdf-sz" min="2" max="48" value="${size}"> <strong>${size}</strong></label>
    ` : '';
    subbar.innerHTML = `${shapeHtml}${stampHtml}${colorsHtml}`;
    subbar.querySelectorAll('[data-sh]').forEach((b) => { b.onclick = () => { shapeSub = b.dataset.sh; renderSubbar(); }; });
    subbar.querySelectorAll('[data-st]').forEach((b) => { b.onclick = () => { stampId = b.dataset.st; renderSubbar(); }; });
    subbar.querySelectorAll('[data-pc]').forEach((b) => { b.onclick = () => { color = b.dataset.pc; renderSubbar(); }; });
    const cp = subbar.querySelector('#pdf-cpick');
    if (cp) cp.oninput = (e) => { color = e.target.value; };
    const sz = subbar.querySelector('#pdf-sz');
    if (sz) sz.oninput = (e) => { size = parseInt(e.target.value, 10); subbar.querySelector('.pdf-sz-lbl strong').textContent = size; };
  }

  function drawPdfStrokes(ctx, w, h, strokes) {
    const k = Math.max(w, h) / 1000;
    for (const s of strokes) {
      ctx.save();
      ctx.strokeStyle = s.color || '#e11d48';
      ctx.fillStyle = s.color || '#e11d48';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(1.5, (s.size || 6) * k);
      if (s.tool === 'pen') {
        if (s.pts?.length > 1) {
          ctx.beginPath();
          ctx.moveTo(s.pts[0][0] * w, s.pts[0][1] * h);
          for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i][0] * w, s.pts[i][1] * h);
          ctx.stroke();
        }
      } else if (s.tool === 'highlighter') {
        ctx.globalAlpha = 0.36;
        ctx.lineWidth = Math.max(10, (s.size || 14) * 2.4 * k);
        if (s.pts?.length > 1) {
          ctx.beginPath();
          ctx.moveTo(s.pts[0][0] * w, s.pts[0][1] * h);
          for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i][0] * w, s.pts[i][1] * h);
          ctx.stroke();
        }
      } else if (s.tool === 'redact') {
        const rx = Math.min(s.x1, s.x2) * w;
        const ry = Math.min(s.y1, s.y2) * h;
        const rw = Math.abs(s.x2 - s.x1) * w;
        const rh = Math.abs(s.y2 - s.y1) * h;
        ctx.fillStyle = s.color === '#ffffff' ? '#ffffff' : '#000000';
        ctx.fillRect(rx, ry, rw, rh);
      } else if (s.tool === 'rect') {
        ctx.strokeRect(Math.min(s.x1, s.x2) * w, Math.min(s.y1, s.y2) * h, Math.abs(s.x2 - s.x1) * w, Math.abs(s.y2 - s.y1) * h);
      } else if (s.tool === 'ellipse') {
        ctx.beginPath();
        ctx.ellipse(((s.x1 + s.x2) / 2) * w, ((s.y1 + s.y2) / 2) * h, Math.max(1, Math.abs(s.x2 - s.x1) * w / 2), Math.max(1, Math.abs(s.y2 - s.y1) * h / 2), 0, 0, Math.PI * 2);
        ctx.stroke();
      } else if (s.tool === 'line' || s.tool === 'arrow') {
        const x1 = s.x1 * w, y1 = s.y1 * h, x2 = s.x2 * w, y2 = s.y2 * h;
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
        if (s.tool === 'arrow') {
          const ang = Math.atan2(y2 - y1, x2 - x1);
          const hd = Math.max(12, ctx.lineWidth * 3.4);
          ctx.beginPath();
          ctx.moveTo(x2, y2);
          ctx.lineTo(x2 - hd * Math.cos(ang - Math.PI / 6), y2 - hd * Math.sin(ang - Math.PI / 6));
          ctx.lineTo(x2 - hd * Math.cos(ang + Math.PI / 6), y2 - hd * Math.sin(ang + Math.PI / 6));
          ctx.closePath(); ctx.fill();
        }
      } else if (s.tool === 'text' && s.text) {
        const fs = Math.max(14, (s.size || 16) * 1.9 * k);
        ctx.font = `600 ${fs}px "Segoe UI", system-ui, sans-serif`;
        ctx.textBaseline = 'top';
        ctx.fillText(s.text, s.x1 * w, s.y1 * h);
      } else if (s.tool === 'stamp' && s.text) {
        const fs = Math.max(18, 28 * k);
        ctx.font = `800 ${fs}px "Segoe UI", system-ui, sans-serif`;
        const tw = ctx.measureText(s.text).width;
        const padX = 14 * k, padY = 8 * k;
        const bw = tw + padX * 2, bh = fs + padY * 2;
        ctx.translate(s.x1 * w, s.y1 * h);
        ctx.rotate(-0.14);
        ctx.strokeStyle = s.color;
        ctx.fillStyle = s.color;
        ctx.lineWidth = Math.max(2, 3.2 * k);
        ctx.strokeRect(-bw / 2, -bh / 2, bw, bh);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(s.text, 0, 1);
      }
      ctx.restore();
    }
  }

  async function renderPageOnto(pg, targetCanvas, maxDim) {
    const img = await loadPageImage(pg, maxDim);
    let w = img ? img.naturalWidth : 1240;
    let h = img ? img.naturalHeight : 1754;
    const swapped = pg.rot90 === 90 || pg.rot90 === 270;
    const cw = swapped ? h : w;
    const ch = swapped ? w : h;
    targetCanvas.width = cw;
    targetCanvas.height = ch;
    const ctx = targetCanvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cw, ch);
    if (img) {
      ctx.save();
      ctx.translate(cw / 2, ch / 2);
      ctx.rotate((pg.rot90 * Math.PI) / 180);
      ctx.drawImage(img, -w / 2, -h / 2, w, h);
      ctx.restore();
    }
    if (pg.strokes.length) drawPdfStrokes(ctx, cw, ch, pg.strokes);
  }

  async function renderCurrentPage() {
    const pg = pages[curIdx];
    if (!pg) return;
    syncTop();
    try {
      await renderPageOnto(pg, canvas, 1500);
      canvas.style.transform = Math.abs(zoom - 1) < 0.02 ? '' : `scale(${zoom})`;
      canvas.style.transformOrigin = 'top center';
      canvas.style.cursor = tool === 'hand' ? 'default' : (tool === 'text' ? 'text' : 'crosshair');
    } catch (e) { toast(cleanError(e), 'error'); }
  }

  function renderThumbs() {
    thumbsEl.innerHTML = pages.map((pg, idx) => `
      <div class="pdf-thumb ${idx === curIdx ? 'active' : ''}" data-pi="${idx}" draggable="true">
        <div class="pdf-thumb-top">
          <input type="checkbox" class="pdf-tchk" data-pi="${idx}" ${pg.checked ? 'checked' : ''} title="Sélectionner pour extraire">
          <span>${idx + 1}${pg.strokes.length ? ' •' : ''}</span>
        </div>
        <div class="pdf-thumb-img" data-tuid="${pg.uid}">
          ${pg.kind === 'blank' ? '<div class="pdf-blank-ph">Page blanche</div>' : '<div class="pdf-blank-ph">…</div>'}
        </div>
      </div>
    `).join('');

    // Charger paresseusement les miniatures visibles
    pages.forEach(async (pg, idx) => {
      if (pg.kind === 'blank') return;
      const slot = thumbsEl.querySelector(`[data-tuid="${pg.uid}"]`);
      if (!slot) return;
      try {
        const img = await loadPageImage(pg, 220);
        if (!slot.isConnected) return;
        const c = document.createElement('canvas');
        const swapped = pg.rot90 === 90 || pg.rot90 === 270;
        c.width = swapped ? img.naturalHeight : img.naturalWidth;
        c.height = swapped ? img.naturalWidth : img.naturalHeight;
        const ctx = c.getContext('2d');
        ctx.translate(c.width / 2, c.height / 2);
        ctx.rotate((pg.rot90 * Math.PI) / 180);
        ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
        slot.innerHTML = '';
        slot.append(c);
      } catch (_) {}
    });

    // Clic & glisser-déposer pour réordonner
    let dragFrom = -1;
    thumbsEl.querySelectorAll('.pdf-thumb').forEach((el) => {
      const idx = +el.dataset.pi;
      el.addEventListener('click', (ev) => {
        if (ev.target.classList.contains('pdf-tchk')) {
          pages[idx].checked = ev.target.checked;
          return;
        }
        curIdx = idx;
        thumbsEl.querySelectorAll('.pdf-thumb').forEach((t, j) => t.classList.toggle('active', j === curIdx));
        renderCurrentPage();
      });
      el.addEventListener('dragstart', () => { dragFrom = idx; el.style.opacity = '0.45'; });
      el.addEventListener('dragend', () => { el.style.opacity = ''; });
      el.addEventListener('dragover', (ev) => ev.preventDefault());
      el.addEventListener('drop', (ev) => {
        ev.preventDefault();
        if (dragFrom < 0 || dragFrom === idx) return;
        pushHist();
        const [moved] = pages.splice(dragFrom, 1);
        pages.splice(idx, 0, moved);
        curIdx = idx;
        renderThumbs();
        renderCurrentPage();
      });
    });
  }

  /* ---- Interaction dessin / texte / tampon / gomme sur la page ---- */
  let activeStroke = null;
  canvas.addEventListener('pointerdown', (ev) => {
    if (tool === 'hand' || ev.button !== 0) return;
    const pg = pages[curIdx];
    if (!pg) return;
    const rect = canvas.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));

    if (tool === 'eraser') {
      if (!pg.strokes.length) return;
      pushHist();
      let best = pg.strokes.length - 1;
      let bestD = 0.08;
      pg.strokes.forEach((s, idx) => {
        const pts = s.pts || [[s.x1, s.y1], [s.x2 ?? s.x1, s.y2 ?? s.y1]];
        for (const [px, py] of pts) {
          const d = Math.hypot(px - nx, py - ny);
          if (d < bestD) { bestD = d; best = idx; }
        }
      });
      pg.strokes.splice(best, 1);
      renderCurrentPage();
      return;
    }

    if (tool === 'stamp') {
      const def = PDF_STAMPS.find((s) => s.id === stampId) || PDF_STAMPS[0];
      const text = def.id === 'DATE' ? new Date().toLocaleDateString('fr-FR') : def.label;
      pushHist();
      pg.strokes.push({ tool: 'stamp', text, x1: nx, y1: ny, color: def.color });
      renderCurrentPage();
      return;
    }

    if (tool === 'text') {
      const prev = canvasWrap.querySelector('.pe-inline-text');
      if (prev) prev.remove();
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'pe-inline-text';
      inp.placeholder = 'Texte à insérer (Entrée)';
      inp.style.left = `${nx * 100}%`;
      inp.style.top = `${ny * 100}%`;
      inp.style.color = color;
      canvasWrap.append(inp);
      inp.focus();
      let done = false;
      const commit = (ok) => {
        if (done) return;
        done = true;
        const txt = inp.value.trim();
        inp.remove();
        if (ok && txt) {
          pushHist();
          pg.strokes.push({ tool: 'text', text: txt, x1: nx, y1: ny, color, size });
          renderCurrentPage();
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

    pushHist();
    const actualTool = tool === 'shape' ? shapeSub : tool;
    if (actualTool === 'pen' || actualTool === 'highlighter') {
      activeStroke = { tool: actualTool, pts: [[nx, ny]], color: actualTool === 'highlighter' && color === '#e11d48' ? '#facc15' : color, size };
    } else {
      activeStroke = { tool: actualTool, x1: nx, y1: ny, x2: nx, y2: ny, color, size };
    }
    pg.strokes.push(activeStroke);
    canvas.setPointerCapture(ev.pointerId);
    renderCurrentPage();
  });

  canvas.addEventListener('pointermove', (ev) => {
    if (!activeStroke) return;
    const rect = canvas.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
    if (activeStroke.pts) activeStroke.pts.push([nx, ny]);
    else { activeStroke.x2 = nx; activeStroke.y2 = ny; }
    renderCurrentPage();
  });
  canvas.addEventListener('pointerup', () => { activeStroke = null; });

  /* ---- Actions rail, pages, zoom, sauvegarde ---- */
  overlay.querySelectorAll('[data-pt]').forEach((b) => {
    b.onclick = () => {
      tool = b.dataset.pt;
      if (tool === 'highlighter' && color === '#e11d48') color = '#facc15';
      if (tool === 'redact') color = '#000000';
      overlay.querySelectorAll('[data-pt]').forEach((x) => x.classList.toggle('active', x === b));
      renderSubbar();
      renderCurrentPage();
    };
  });

  overlay.querySelector('#pdf-prev').onclick = () => { if (curIdx > 0) { curIdx--; renderThumbs(); renderCurrentPage(); } };
  overlay.querySelector('#pdf-next').onclick = () => { if (curIdx < pages.length - 1) { curIdx++; renderThumbs(); renderCurrentPage(); } };
  overlay.querySelector('#pdf-zin').onclick = () => { zoom = Math.min(3, zoom + 0.25); renderCurrentPage(); };
  overlay.querySelector('#pdf-zout').onclick = () => { zoom = Math.max(0.5, zoom - 0.25); renderCurrentPage(); };
  overlay.querySelector('#pdf-zfit').onclick = () => { zoom = 1; renderCurrentPage(); };

  const doUndo = () => {
    if (!undoStackPdf.length) return;
    redoStackPdf.push(snapshot());
    const st = undoStackPdf.pop();
    pages = st.pages; curIdx = Math.min(st.curIdx, pages.length - 1);
    renderThumbs(); renderCurrentPage();
  };
  const doRedo = () => {
    if (!redoStackPdf.length) return;
    undoStackPdf.push(snapshot());
    const st = redoStackPdf.pop();
    pages = st.pages; curIdx = Math.min(st.curIdx, pages.length - 1);
    renderThumbs(); renderCurrentPage();
  };
  btnUndo.onclick = doUndo;
  btnRedo.onclick = doRedo;

  overlay.querySelector('#pdf-add-blank').onclick = () => {
    pushHist();
    pages.splice(curIdx + 1, 0, { uid: nextUid++, kind: 'blank', width: 595, height: 842, rot90: 0, strokes: [], checked: false });
    curIdx++;
    renderThumbs(); renderCurrentPage();
  };
  overlay.querySelector('#pdf-pg-up').onclick = () => {
    if (curIdx <= 0) return;
    pushHist();
    [pages[curIdx - 1], pages[curIdx]] = [pages[curIdx], pages[curIdx - 1]];
    curIdx--;
    renderThumbs(); renderCurrentPage();
  };
  overlay.querySelector('#pdf-pg-dn').onclick = () => {
    if (curIdx >= pages.length - 1) return;
    pushHist();
    [pages[curIdx + 1], pages[curIdx]] = [pages[curIdx], pages[curIdx + 1]];
    curIdx++;
    renderThumbs(); renderCurrentPage();
  };
  overlay.querySelector('#pdf-pg-rot').onclick = () => {
    pushHist();
    pages[curIdx].rot90 = (pages[curIdx].rot90 + 90) % 360;
    renderThumbs(); renderCurrentPage();
  };
  overlay.querySelector('#pdf-pg-dup').onclick = () => {
    pushHist();
    const clone = JSON.parse(JSON.stringify(pages[curIdx]));
    clone.uid = nextUid++;
    pages.splice(curIdx + 1, 0, clone);
    curIdx++;
    renderThumbs(); renderCurrentPage();
  };
  overlay.querySelector('#pdf-pg-del').onclick = () => {
    if (pages.length <= 1) { toast('Impossible de supprimer la dernière page', 'error'); return; }
    pushHist();
    pages.splice(curIdx, 1);
    curIdx = Math.min(curIdx, pages.length - 1);
    renderThumbs(); renderCurrentPage();
  };

  async function buildSpecs(list) {
    const specs = [];
    for (const pg of list) {
      if (pg.strokes.length > 0) {
        const off = document.createElement('canvas');
        await renderPageOnto(pg, off, 2000);
        specs.push({ kind: 'image', data_b64: off.toDataURL('image/jpeg', 0.92) });
      } else if (pg.kind === 'blank') {
        specs.push({ kind: 'blank' });
      } else {
        specs.push({ kind: 'source', path: pg.path, page_index: pg.page_index, rot90: pg.rot90 });
      }
    }
    return specs;
  }

  async function savePdf(overwrite, subset = null) {
    const saveBtn = overlay.querySelector('#pdf-save');
    const oldTxt = saveBtn.textContent;
    saveBtn.disabled = true;
    saveBtn.textContent = 'Enregistrement…';
    try {
      const targetPages = subset || pages;
      const specs = await buildSpecs(targetPages);
      const outPath = await invoke('pdf_save_pages', {
        path: entry.path,
        pages: specs,
        overwrite: subset ? false : overwrite,
      });
      toast(overwrite && !subset ? 'PDF enregistré' : `PDF créé : ${outPath.split(/[\\/]/).pop()}`);
      if (!subset) closePdfEditor();
      if (typeof refresh === 'function' && tab && tab.path !== HOME && !tab.virtual) await refresh(true);
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = oldTxt;
    }
  }

  overlay.querySelector('#pdf-save').onclick = () => savePdf(true);
  overlay.querySelector('#pdf-save-menu').onclick = (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    const checked = pages.filter((p) => p.checked);
    showMenu(Math.max(8, r.right - 250), r.bottom + 6, [
      { label: 'Enregistrer (remplacer)', kbd: 'Ctrl+S', run: () => savePdf(true) },
      { label: 'Enregistrer une copie', kbd: 'Ctrl+Maj+S', run: () => savePdf(false) },
      '-',
      {
        label: checked.length ? `Extraire ${checked.length} page(s) cochée(s) en PDF` : 'Extraire la page courante en PDF',
        run: () => savePdf(false, checked.length ? checked : [pages[curIdx]]),
      },
      {
        label: 'Exporter toutes les pages en PNG',
        run: () => invoke('pdf_to_images', { paths: [entry.path], format: 'png' }).then(() => { toast('Pages exportées en PNG'); refresh(true); }).catch((e) => toast(cleanError(e), 'error')),
      },
      {
        label: 'Exporter toutes les pages en JPG',
        run: () => invoke('pdf_to_images', { paths: [entry.path], format: 'jpg' }).then(() => { toast('Pages exportées en JPG'); refresh(true); }).catch((e) => toast(cleanError(e), 'error')),
      },
    ]);
  };
  overlay.querySelector('#pdf-print').onclick = () => invoke('print_file', { path: entry.path }).catch((e) => toast(cleanError(e), 'error'));
  overlay.querySelector('#pdf-close').onclick = closePdfEditor;

  const onKey = (ev) => {
    if (!pdfOverlay) return;
    if (ev.target.closest('input, textarea')) {
      if (ev.key === 'Escape') { ev.stopImmediatePropagation(); closePdfEditor(); }
      return;
    }
    ev.stopImmediatePropagation();
    if (ev.key === 'Escape') { ev.preventDefault(); closePdfEditor(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') { ev.preventDefault(); if (ev.shiftKey) doRedo(); else doUndo(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y') { ev.preventDefault(); doRedo(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); savePdf(!ev.shiftKey); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'p') { ev.preventDefault(); invoke('print_file', { path: entry.path }).catch((e) => toast(cleanError(e), 'error')); }
    else if (ev.key === 'ArrowLeft' || ev.key === 'PageUp') { ev.preventDefault(); overlay.querySelector('#pdf-prev').click(); }
    else if (ev.key === 'ArrowRight' || ev.key === 'PageDown') { ev.preventDefault(); overlay.querySelector('#pdf-next').click(); }
  };
  document.addEventListener('keydown', onKey, true);
  pdfCleanupKey = () => document.removeEventListener('keydown', onKey, true);

  renderThumbs();
  renderCurrentPage();
}
