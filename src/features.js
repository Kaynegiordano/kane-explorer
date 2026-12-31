'use strict';
/* Fonctions « créatives » de Kane Explorer : IA (Forge), vidéo, Wallpaper Engine, projets,
   visionneuse de tri, comparaison, étiquettes, épinglés, analyse disque, doublons,
   renommage en lot, conversions et bascule réseau. S'appuie sur main.js (chargé avant). */

/* ---------------- État ---------------- */

const TAG_COLORS = { rouge: '#ef4444', orange: '#f97316', jaune: '#eab308', vert: '#22c55e', bleu: '#3b82f6', violet: '#a855f7' };
const TAG_NAMES = Object.keys(TAG_COLORS);
let kTags = store.get('tags', {});        // chemin (minuscules) -> couleur
let kTools = { ffmpeg: false, git: false, code: false };
let netAdapters = [];
let lastMouse = { x: 200, y: 200 };
let pvAI = null;                          // métadonnées IA de l'aperçu affiché

const lc = (p) => p.toLowerCase();
const AI_EXT = set('png jpg jpeg webp');
const isViewable = (e) => !e.is_dir && (e.kind === 'image' || VIDEO_VIEW.has(e.ext));
const assetOrThumb = (e, size) => (IMG_VIEW.has(e.ext) ? convertFileSrc(e.path) : thumbUrl(e, size));

document.addEventListener('mousemove', (ev) => { lastMouse = { x: ev.clientX, y: ev.clientY }; }, { passive: true });

async function copyText(text, label = 'Copié') {
  // Par Windows (pas d'autorisation à demander, marche même après une attente), sinon par le moteur web
  try { await invoke('clipboard_text', { text }); toast(label); return; } catch { /* repli */ }
  try { await navigator.clipboard.writeText(text); toast(label); }
  catch { toast('Impossible de copier', 'error'); }
}

/* ---------------- OneDrive ---------------- */

const PINNED_ATTR = 0x80000;
const ICON_CLOUD = '<svg class="ficon" viewBox="0 0 48 48"><path d="M14 38a10 10 0 0 1-1.5-19.9A13 13 0 0 1 37.6 21 8.5 8.5 0 0 1 36 38z" fill="#2f80ed"/></svg>';
const CLOUD_ICONS = {
  online: '<svg class="cloud-ico" viewBox="0 0 16 16"><title>Disponible en ligne uniquement</title><path d="M4.5 12.5a3 3 0 0 1-.4-6 4.2 4.2 0 0 1 8 1 2.5 2.5 0 0 1-.3 5z" fill="none" stroke="#2f80ed" stroke-width="1.4"/></svg>',
  local: '<svg class="cloud-ico" viewBox="0 0 16 16"><title>Disponible sur cet appareil</title><circle cx="8" cy="8" r="6" fill="none" stroke="#16a34a" stroke-width="1.4"/><path d="m5.3 8.2 1.8 1.8 3.6-3.8" fill="none" stroke="#16a34a" stroke-width="1.6"/></svg>',
  pinned: '<svg class="cloud-ico" viewBox="0 0 16 16"><title>Toujours conservé sur cet appareil</title><circle cx="8" cy="8" r="6.5" fill="#16a34a"/><path d="m5.3 8.2 1.8 1.8 3.6-3.8" fill="none" stroke="#fff" stroke-width="1.6"/></svg>',
};
const CLOUD_LABELS = { online: 'Disponible en ligne uniquement', local: 'Disponible sur cet appareil', pinned: 'Toujours conservé sur cet appareil' };

const oneDriveRoots = () => shared.places.filter((p) => p.kind === 'onedrive').map((p) => lc(p.path));
function inOneDrive(path) {
  const l = lc(path);
  return oneDriveRoots().some((r) => l === r || l.startsWith(r + '\\'));
}
/** État de synchronisation façon Explorateur : nuage, coche verte, pastille verte. */
function cloudState(e) {
  if (!e.attrs || !inOneDrive(e.path)) return null;
  if (e.attrs & PINNED_ATTR) return 'pinned';
  if (e.attrs & CLOUD_ONLY) return 'online';
  return e.is_dir ? null : 'local';
}
const cloudIcon = (e) => CLOUD_ICONS[cloudState(e)] || '';
const placeIcon = (p) => (p.kind === 'onedrive' ? ICON_CLOUD : ICON_FOLDER);

async function oneDriveSet(paths, keep) {
  try {
    await invoke('onedrive_set', { paths, keep });
    toast(keep ? 'Téléchargement : les fichiers resteront sur cet appareil' : 'Espace libéré : les fichiers restent disponibles en ligne');
    for (const ms of [1500, 5000]) setTimeout(refresh, ms);
  } catch (err) { toast(cleanError(err), 'error'); }
}

/** Libère les fichiers ouverts par Kane (aperçu, vidéo survolée) avant une suppression. */
async function releaseHandles() {
  endHover();
  els.preview.querySelectorAll('video, audio').forEach((m) => { m.pause(); m.removeAttribute('src'); m.load(); });
  els.preview.querySelectorAll('img, iframe').forEach((m) => m.removeAttribute('src'));
  previewKey = '';
  await closeNative();
  await new Promise((r) => setTimeout(r, 60));
}

/* ---------------- Étiquettes de couleur ---------------- */

const tagOf = (e) => kTags[lc(e.path)] || null;
const tagDot = (e) => {
  const t = tagOf(e);
  return (t ? `<i class="tag-dot" style="background:${TAG_COLORS[t]}" title="${t}"></i>` : '') + cloudIcon(e);
};

function setTag(paths, color) {
  for (const p of paths) {
    if (color) kTags[lc(p)] = color; else delete kTags[lc(p)];
  }
  store.set('tags', kTags);
  renderWindow(true);
  previewKey = '';
  schedulePreview();
}

function moveTag(from, to) {
  moveRating(from, to); // la note suit le fichier renommé (meta.js)
  const t = kTags[lc(from)];
  if (!t) return;
  delete kTags[lc(from)];
  kTags[lc(to)] = t;
  store.set('tags', kTags);
}

function tagMenu(paths) {
  showMenu(lastMouse.x, lastMouse.y, [
    ...TAG_NAMES.map((c, i) => ({
      label: `<span class="tag-dot big" style="background:${TAG_COLORS[c]}"></span>${c[0].toUpperCase() + c.slice(1)}`,
      kbd: String(i + 1),
      run: () => setTag(paths, c),
    })),
    '-',
    { label: 'Aucune étiquette', kbd: '0', run: () => setTag(paths, null) },
  ]);
}

/* ---------------- Après chargement d'un dossier ---------------- */

/** Met à jour sur place uniquement les lignes/tuiles de sous-dossiers ayant reçu un badge (Git, projet, Wallpaper Engine),
 *  sans jamais reconstruire tout `#vwin` (les miniatures d'images et de vidéos visibles ne clignotent plus). */
function paintSubdirBadges() {
  const vwin = paneEl('vwin');
  if (!vwin || !tab?.sub?.size) return;
  for (const el of [...vwin.querySelectorAll('.item.dir[data-i]')]) {
    const i = +el.dataset.i;
    const e = tab.items[i];
    if (!e || !tab.sub.has(lc(e.path))) continue;
    el.outerHTML = itemHtml(e, i);
  }
}

/** Infos complémentaires : badges des sous-dossiers, projet / Git du dossier, prompts. */
function afterLoad(t, isRefresh = false) {
  if (t === tab) publishWindow();
  clearTimeout(t._promptTimer);
  if (!isRefresh) { t.info = null; t.git = null; }
  t.prompts = null;
  t.promptsRaw = null;
  t.aiFacets = null;
  t.previews = undefined; // aperçus des sous-dossiers (grille), lus à la demande : studio.js
  if (t.path === HOME || t.virtual || t.trash || (t.net && !t.deep)) { t.sub = null; if (t.virtual || t.trash || t.net) { t.info = null; t.git = null; } return; }
  const path = t.path;
  const still = () => t.path === path;
  if (t.entries.some((e) => e.is_dir)) {
    invoke('scan_subdirs', { dir: path }).then((list) => {
      if (!still()) return;
      const map = new Map(list.map((d) => [lc(d.path), d]));
      t.sub = map;
      if (typeof updateDirCacheField === 'function') updateDirCacheField(path, { sub: map });
      if (t === tab && list.length) { paintSubdirBadges(); previewKey = ''; schedulePreview(); }
    }).catch(() => {});
  } else t.sub = null;
  invoke('dir_info', { path }).then((info) => {
    if (!still()) return;
    t.info = info;
    if (typeof updateDirCacheField === 'function') updateDirCacheField(path, { info });
    if (t === tab) renderStatusExtra();
    if (info.git_branch && kTools.git) {
      invoke('git_status', { path }).then((g) => {
        if (!still()) return;
        t.git = g;
        if (typeof updateDirCacheField === 'function') updateDirCacheField(path, { git: g });
        if (t === tab) renderStatusExtra();
      }).catch(() => {});
    }
  }).catch(() => {});
  if (parseFilter(t.filter).mode === 'prompt') loadPrompts(t);
  else if (wantsAiScan(t)) {
    // Laisse la priorité disque aux miniatures visibles pendant les premières 130 ms
    t._promptTimer = setTimeout(() => { if (still()) loadPrompts(t, true); }, 130);
  }
  if (t === tab) renderAiBar();
}

function renderStatusExtra() {
  const el = $('status-extra');
  const t = tab;
  if (!el) return;
  if (!t || t.path === HOME || !t.info) { el.innerHTML = ''; return; }
  const parts = [];
  if (t.info.we) parts.push(`<em class="badge we">Wallpaper Engine</em>`);
  for (const k of t.info.projects) parts.push(`<em class="badge">${esc(k)}</em>`);
  if (t.info.git_branch) {
    let g = `⎇ ${esc(t.git?.branch || t.info.git_branch)}`;
    if (t.git) {
      if (t.git.changed) g += ` · ${plural(t.git.changed, 'modification')}`;
      if (t.git.ahead) g += ` · ↑${t.git.ahead}`;
      if (t.git.behind) g += ` · ↓${t.git.behind}`;
      if (!t.git.changed && !t.git.ahead && !t.git.behind) g += ' · à jour';
    }
    parts.push(`<em class="badge git">${g}</em>`);
  }
  el.innerHTML = parts.join('');
}

/* ---------------- Affichage des éléments ---------------- */

const subOf = (e) => (e.is_dir ? tab.sub?.get(lc(e.path)) : null);
const weOf = (e) => subOf(e)?.we || null;
const WE_KINDS = { video: 'vidéo', scene: 'scène', web: 'web', application: 'application', preset: 'préréglage' };
const weKindLabel = (k) => WE_KINDS[k] || k;

function itemLabel(e) {
  const we = weOf(e);
  return we?.title || displayName(e);
}

function itemType(e) {
  const we = weOf(e);
  return we ? `Wallpaper Engine · ${weKindLabel(we.kind)}` : e.type;
}

function itemBadges(e) {
  const stars = (listCols.includes('rating') ? '' : ratingBadge(e)) + deepWhere(e);
  const s = subOf(e);
  if (!s) return stars;
  let html = stars;
  if (s.git_branch) html += `<em class="badge git">⎇ ${esc(s.git_branch)}</em>`;
  for (const k of s.projects.slice(0, 2)) if (k !== 'Wallpaper Engine') html += `<em class="badge">${esc(k)}</em>`;
  return html;
}

/** Résultat d'une recherche dans les sous-dossiers : son dossier, relatif au dossier de départ (search.js). */
function deepWhere(e) {
  if (!tab.deep) return '';
  const par = (parentOf(e.path) || '').replace(/\\+$/, '');
  const root = tab.path.replace(/\\+$/, '');
  const inside = par.toLowerCase() === root.toLowerCase() || par.toLowerCase().startsWith(root.toLowerCase() + '\\');
  const rel = inside ? par.slice(root.length + 1) : par; // (recherche sur tout le PC : chemin complet)
  return `<small class="deep-where" title="${esc(par)}">${rel ? esc(rel) : 'dans ce dossier'}</small>`;
}

/** Projet Wallpaper Engine : son aperçu remplace l'icône de dossier (animé au survol). */
function weVisual(e) {
  const we = weOf(e);
  if (!we?.preview) return '';
  const p = { path: we.preview, modified: e.modified };
  return `<img class="thumb" src="${thumbUrl(p, 128)}" data-anim="${convertFileSrc(we.preview)}" decoding="async" draggable="false" alt="">`;
}

/** `silent` : lecture de fond pour la barre des filtres IA (pas de message, pas de nouvel affichage de la liste). */
function loadPrompts(t, silent = false) {
  if (t.promptsLoading || t.prompts || t.path === HOME) return;
  t.promptsLoading = true;
  if (!silent) els.count.textContent = 'Lecture des prompts…';
  const path = t.path;
  invoke('scan_prompts', { dir: path }).then((obj) => {
    t.promptsLoading = false;
    if (t.path !== path) return;
    const m = {};
    for (const [k, v] of Object.entries(obj)) m[k] = v.toLowerCase();
    t.prompts = m;
    t.promptsRaw = obj;
    t.aiFacets = null;
    if (typeof updateDirCacheField === 'function') updateDirCacheField(path, { prompts: m, promptsRaw: obj, aiFacets: null });
    if (t !== tab) return;
    // (regroupement par seed / prompt / modèle : groups.js attend ces paramètres pour afficher ses groupes)
    if (!silent || parseFilter(t.filter).mode === 'prompt' || ['seed', 'prompt', 'model'].includes(groupMode(t))) { const top = els.content.scrollTop; render(); els.content.scrollTop = top; renderWindow(true); }
    renderAiBar();
  }).catch(() => { t.promptsLoading = false; });
}

/* ---------------- Métadonnées IA (Forge / A1111) ---------------- */

/** Découpe le texte « parameters » de Forge / A1111. */
function parseParameters(text) {
  const lines = text.replace(/\r/g, '').split('\n');
  const stepsIdx = lines.findIndex((l) => /^Steps: /.test(l));
  const head = stepsIdx >= 0 ? lines.slice(0, stepsIdx) : lines;
  const paramLine = stepsIdx >= 0 ? lines.slice(stepsIdx).join(', ') : '';
  const negIdx = head.findIndex((l) => l.startsWith('Negative prompt:'));
  const prompt = (negIdx >= 0 ? head.slice(0, negIdx) : head).join('\n').trim();
  const negative = negIdx >= 0 ? head.slice(negIdx).join('\n').replace(/^Negative prompt:\s*/, '').trim() : '';
  const params = [];
  // « Clé: valeur, Clé: "valeur, avec virgules", ... »
  const re = /\s*([A-Za-z][\w .\/-]*?):\s*("(?:[^"\\]|\\.)*"|[^,]*)(?:,|$)/g;
  let m;
  while ((m = re.exec(paramLine)) && m[0]) params.push([m[1].trim(), m[2].trim().replace(/^"|"$/g, '')]);
  return { prompt, negative, params };
}

function aiMeta(meta) {
  const get = (k) => meta.find(([key]) => key === k)?.[1];
  const a1111 = get('parameters');
  if (a1111) return { source: 'Forge / A1111', raw: a1111, ...parseParameters(a1111) };
  const desc = get('Description');
  if (desc) return { source: 'NovelAI', raw: desc, prompt: desc, negative: '', params: [] };
  return null;
}

const AI_ORDER = ['Model', 'Seed', 'Steps', 'Sampler', 'Schedule type', 'CFG scale', 'Size', 'Denoising strength', 'Hires upscale', 'Hires upscaler', 'VAE', 'Lora hashes', 'Version'];
const AI_LABELS = { Model: 'Modèle', Steps: 'Étapes', 'CFG scale': 'CFG', Size: 'Taille', 'Schedule type': 'Planificateur', 'Denoising strength': 'Débruitage', 'Hires upscale': 'Agrandissement', 'Hires upscaler': 'Upscaler' };

function aiHtml(ai) {
  const sorted = [...ai.params].sort((a, b) => {
    const ia = AI_ORDER.indexOf(a[0]); const ib = AI_ORDER.indexOf(b[0]);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  const model = ai.params.find(([k]) => k === 'Model')?.[1];
  return `<section class="pv-ai">
    <div class="pv-ai-head">Génération IA <span>${esc(ai.source)}</span></div>
    ${ai.prompt ? `<div class="pv-ai-label">Prompt <button data-pv="copy-prompt">Copier</button></div><pre class="pv-ai-text">${esc(ai.prompt)}</pre>` : ''}
    ${ai.negative ? `<div class="pv-ai-label">Prompt négatif <button data-pv="copy-neg">Copier</button></div><pre class="pv-ai-text neg">${esc(ai.negative)}</pre>` : ''}
    <dl class="pv-info">${sorted.slice(0, 14).map(([k, v]) => infoRow(esc(AI_LABELS[k] || k), esc(v))).join('')}</dl>
    <div class="pv-actions">
      <button data-pv="copy-all">Copier tout</button>
      ${ai.params.some(([k]) => k === 'Seed') ? '<button data-pv="copy-seed">Copier le seed</button>' : ''}
      ${model ? '<button data-pv="same-model">Même modèle ici</button>' : ''}
    </div>
  </section>`;
}

/* ---------------- Volet d'aperçu : compléments ---------------- */

function extraActions(e) {
  let h = '';
  if (isViewable(e)) h += '<button data-pv="viewer">Visionneuse</button>';
  if (IMG_VIEW.has(e.ext)) h += '<button data-pv="wallpaper">Fond d’écran</button>';
  if ((e.is_dir || e.kind === 'code') && kTools.code) h += '<button data-pv="code">VS Code</button>';
  if (!e.is_dir) h += `<button data-pv="rate">${ratingOf(e) ? '<span class="stars">' + '★'.repeat(ratingOf(e)) + '</span>' : 'Note ★'}</button>`;
  h += `<button data-pv="pin">${isPinned(e.path) ? 'Désépingler' : 'Épingler'}</button>`;
  const cloud = cloudState(e);
  if (cloud === 'online' || (e.is_dir && inOneDrive(e.path) && cloud !== 'pinned')) h += '<button data-pv="od-keep">Conserver sur cet appareil</button>';
  if (cloud === 'local' || cloud === 'pinned') h += '<button data-pv="od-free">Libérer de l’espace</button>';
  return h;
}

function multiPreviewExtras(sel) {
  if (!sel.length) return '';
  const media = sel.filter(isViewable);
  const imgs = sel.filter((e) => e.kind === 'image');
  let h = '';
  if (imgs.length >= 2 && imgs.length <= 4 && imgs.length === sel.length) h += '<button class="primary" data-pv="compare">Comparer côte à côte</button>';
  if (media.length) h += '<button data-pv="viewer">Visionneuse</button>';
  if (sel.length > 1) h += '<button data-pv="batch">Renommer en lot</button>';
  h += '<button data-pv="tag">Étiquette</button>';
  return `<div class="pv-actions">${h}</div>`;
}

async function previewExtras(e, token, addInfo) {
  const live = () => token === previewToken;
  pvAI = null;
  const info = $('pv-info');
  const addOnce = (k, v) => {
    if (!live() || !v) return;
    if ([...info.querySelectorAll('dt')].some((dt) => dt.textContent === k)) return;
    addInfo(k, v);
  };
  const tag = tagOf(e);
  if (tag) addOnce('Étiquette', `<i class="tag-dot" style="background:${TAG_COLORS[tag]}"></i>${tag}`);
  const cloud = cloudState(e);
  if (cloud) addOnce('OneDrive', `${CLOUD_ICONS[cloud]} ${CLOUD_LABELS[cloud]}`);
  if (isCloudOnly(e)) return; // ne rien lire : cela téléchargerait le fichier

  if (e.is_dir) {
    const d = subOf(e) || await invoke('dir_info', { path: e.path }).catch(() => null);
    if (!live() || !d) return;
    if (d.projects.length) addOnce('Projet', esc(d.projects.join(', ')));
    if (d.git_branch) addOnce('Git', `⎇ ${esc(d.git_branch)}`);
    if (d.we) {
      addOnce('Wallpaper Engine', esc(weKindLabel(d.we.kind)));
      const name = els.preview.querySelector('.pv-name');
      if (name && d.we.title) name.textContent = d.we.title;
      if (d.we.preview) els.preview.querySelector('.pv-visual').innerHTML = `<img src="${convertFileSrc(d.we.preview)}" alt="">`;
    }
    return;
  }

  if (['video', 'audio', 'image'].includes(e.kind)) {
    invoke('media_props', { path: e.path }).then((props) => {
      if (!live()) return;
      const map = Object.fromEntries(props);
      if (map.Largeur && map.Hauteur) addOnce('Résolution', esc(`${map.Largeur.replace(/\D/g, '')} × ${map.Hauteur.replace(/\D/g, '')}`));
      for (const [k, v] of props) if (!['Largeur', 'Hauteur'].includes(k)) addOnce(k, esc(v));
    }).catch(() => {});
  }

  if (AI_EXT.has(e.ext)) {
    const meta = await invoke('image_meta', { path: e.path }).catch(() => []);
    if (!live()) return;
    const ai = aiMeta(meta);
    if (ai) {
      pvAI = ai;
      els.preview.querySelector('.pv-actions')?.insertAdjacentHTML('afterend', aiHtml(ai));
    }
  }
}

function previewAction(a, e, btn) {
  const sel = selectedEntries();
  switch (a) {
    case 'viewer': openViewerFromSelection(); break;
    case 'compare': openCompare(sel.filter((x) => x.kind === 'image')); break;
    case 'batch': openBatchRename(); break;
    case 'tag': tagMenu(selectedPaths()); break;
    case 'wallpaper': setWallpaper(e); break;
    case 'rate': ratingMenu([e.path]); break;
    case 'extract': extractVirtual([e]); break;
    case 'restore': trashRestore([e]); break; // Corbeille (trash.js)
    case 'nuke': trashDeleteForever([e]); break;
    case 'origin': navigate(parentOf(e.origin) || HOME, { select: e.origin }); break;
    case 'code': openCode(e.path); break;
    case 'pin': togglePins([e]); btn.textContent = isPinned(e.path) ? 'Désépingler' : 'Épingler'; break;
    case 'od-keep': oneDriveSet([e.path], true); break;
    case 'od-free': oneDriveSet([e.path], false); break;
    case 'copy-prompt': copyText(pvAI?.prompt || '', 'Prompt copié'); break;
    case 'copy-neg': copyText(pvAI?.negative || '', 'Prompt négatif copié'); break;
    case 'copy-all': copyText(pvAI?.raw || '', 'Paramètres copiés'); break;
    case 'copy-seed': copyText(pvAI?.params.find(([k]) => k === 'Seed')?.[1] || '', 'Seed copié'); break;
    case 'same-model': {
      const model = pvAI?.params.find(([k]) => k === 'Model')?.[1];
      if (model) { els.search.value = `p: model: ${model}`; els.search.dispatchEvent(new Event('input')); }
      break;
    }
  }
}

/* ---------------- Actions ---------------- */

async function setWallpaper(e) {
  try { await invoke('set_wallpaper', { path: e.path }); toast('Fond d’écran défini'); }
  catch (err) { toast(cleanError(err), 'error'); }
}

function openCode(path) {
  if (!kTools.code) { toast('VS Code n’est pas installé (commande « code » introuvable)', 'error'); return; }
  winCall('open_in_code', { path });
}

// [format, ce qu'il est, explication] : images par Kane lui-même (fileops.rs), vidéo et son par ffmpeg (extras.rs)
const CONVERSIONS = {
  video: [
    ['discord', 'MP4 léger pour Discord (< 10 Mo)', 'MP4 compressé sous 10 Mo, prêt à envoyer sur Discord.'],
    ['mp4', 'MP4 H.264, lu partout', 'La vidéo la plus compatible : téléphones, navigateurs, logiciels de montage.'],
    ['h265', 'MP4 H.265, deux fois plus léger', 'Même qualité que le H.264 pour environ la moitié de la taille. Conversion plus lente.'],
    ['webm', 'WebM VP9, pour le web', 'Format libre des sites web, léger. Conversion lente.'],
    ['mkv', 'MKV, sans réencoder', 'Change seulement le conteneur : instantané, aucune perte de qualité.'],
    ['gif', 'GIF animé', 'GIF animé de 480 px de large à 15 images par seconde.'],
    ['mp3', 'Son seul en MP3', 'Extrait la bande son en MP3.'],
    ['wav', 'Son seul en WAV', 'Extrait la bande son en WAV, sans compression (montage).'],
  ],
  image: [
    ['jpg', 'JPG, photos, lu partout', 'Le plus compatible. La transparence devient un fond blanc.'],
    ['png', 'PNG, sans perte', 'Aucune perte de qualité, garde la transparence. Fichier plus lourd.'],
    ['webp', 'WebP, sans perte', 'Sans perte et plus léger que le PNG, garde la transparence.'],
    ['avif', 'AVIF, très léger', 'Le plus léger à qualité visuelle égale (sans transparence). Lu par Windows 11 et les navigateurs récents. Demande ffmpeg.'],
    ['gif', 'GIF, 256 couleurs', 'Image fixe en 256 couleurs (logos, pixel art).'],
    ['bmp', 'BMP, non compressé', 'Image brute non compressée, pour les vieux logiciels.'],
    ['tif', 'TIFF, impression', 'Sans perte, accepté par les imprimeurs et les logiciels de mise en page.'],
    ['ico', 'ICO, icône Windows', 'Icône Windows en 16 à 256 px, l’image est centrée sur un carré.'],
    ['pdf', 'PDF, document', 'Un PDF avec une page par image (plusieurs images sélectionnées : un seul PDF, dans l’ordre de la liste).'],
  ],
  pdf: [
    ['png', 'PNG, sans perte', 'Une image par page, nette (192 ppp). Plusieurs pages : un dossier du nom du PDF.'],
    ['jpg', 'JPG, léger', 'Une image par page, lue partout. Plusieurs pages : un dossier du nom du PDF.'],
    ['webp', 'WebP, sans perte', 'Une image par page, sans perte et plus légère que le PNG. Plusieurs pages : un dossier.'],
  ],
  audio: [
    ['mp3', 'MP3, lu partout', 'Le format de son le plus compatible.'],
    ['m4a', 'M4A (AAC), léger', 'Plus léger que le MP3 à qualité égale (iPhone, Apple).'],
    ['opus', 'Opus, très léger', 'Le plus léger à qualité égale (voix, Discord, web).'],
    ['flac', 'FLAC, sans perte', 'Compression sans aucune perte de qualité.'],
    ['wav', 'WAV, non compressé', 'Son brut, pour le montage et l’enregistrement.'],
  ],
};
const convName = (p) => ({ discord: 'Discord', webp: 'WebP', webm: 'WebM', h265: 'H.265', tif: 'TIFF', opus: 'Opus' })[p] || p.toUpperCase();
// Formats d'image produits par ffmpeg (beaucoup plus rapide que l'encodeur intégré)
const FFMPEG_IMG = new Set(['avif']);
/** Même format (rien à convertir) ? jpg = jpeg, tif = tiff. */
const sameFormat = (ext, p) => ext === p || (p === 'jpg' && ext === 'jpeg') || (p === 'tif' && ext === 'tiff');

async function convertFiles(list, preset) {
  if (!kTools.ffmpeg) { showFfmpegHelp(); return; }
  for (const e of list) {
    if (sameFormat(e.ext, preset)) continue;
    toast(`Conversion de « ${e.name} »…`);
    try {
      const out = await invoke('convert', { path: e.path, preset });
      toast(`Créé : ${basename(out)}`);
    } catch (err) { toast(cleanError(err), 'error'); }
  }
}

/** Genre de la sélection pour les conversions (tous les éléments du même genre) : image, video, audio, pdf, sinon null. */
function convKind(sel) {
  if (!sel.length || sel.some((e) => e.is_dir || e.virtual)) return null;
  if (sel.every((e) => e.kind === 'video')) return 'video';
  if (sel.every((e) => e.kind === 'audio')) return 'audio';
  if (sel.every((e) => e.ext === 'pdf')) return 'pdf';
  if (sel.every((e) => e.kind === 'image' && (IMG_VIEW.has(e.ext) || NATIVE_IMG.has(e.ext)))) return 'image';
  return null;
}

/** Rien à faire pour ce format ? (déjà dans ce format ; PDF : seulement les images que Kane sait lire) */
const convOff = (sel, kind, preset) => sel.every((e) => sameFormat(e.ext, preset)) || (kind === 'image' && preset === 'pdf' && !sel.every((e) => NATIVE_IMG.has(e.ext)));

/** Lance la conversion `preset` d'une sélection de ce genre (menu « Convertir en » et menu circulaire). */
function runConversion(sel, kind, preset) {
  if (kind === 'pdf') return convertPdfPages(sel, preset);
  if (kind === 'image' && preset === 'pdf') return imagesToPdf(sel);
  const native = kind === 'image' && sel.every((e) => NATIVE_IMG.has(e.ext));
  return native && !FFMPEG_IMG.has(preset) ? convertImagesNative(sel, preset) : convertFiles(sel, preset);
}

/** Affiche le fichier ou le dossier le plus récent (s'il est dans le dossier affiché) et le sélectionne. */
async function showCreated(done) {
  const last = done[done.length - 1];
  if (last && samePath(parentOf(last), tab.path)) { await refresh(true); selectPath(last); }
}

/** PDF en images : une page = un fichier, plusieurs pages = un dossier du nom du PDF (lecteur PDF de Windows, pdf.rs). */
async function convertPdfPages(list, format) {
  toast(list.length === 1 ? `Conversion de « ${list[0].name} »…` : `Conversion de ${list.length} PDF…`);
  try {
    const [done, errors] = await invoke('pdf_to_images', { paths: list.map((e) => e.path), format });
    errors.forEach((m) => toast(m, 'error'));
    if (done.length) toast(done.length === 1 ? `Créé : ${basename(done[0])}` : `${done.length} éléments créés`);
    await showCreated(done);
  } catch (err) { toast(cleanError(err), 'error'); }
}

/** Images en un seul PDF (une page par image, dans l'ordre de la liste). */
async function imagesToPdf(list) {
  toast(list.length === 1 ? `Création du PDF de « ${list[0].name} »…` : `Création d’un PDF de ${list.length} images…`);
  try {
    const out = await invoke('images_to_pdf', { paths: list.map((e) => e.path) });
    toast(`Créé : ${basename(out)}`);
    await showCreated([out]);
  } catch (err) { toast(cleanError(err), 'error'); }
}

/* ---------------- Conversion d'images native, empreintes, déblocage ---------------- */

// HEIC / HEIF / AVIF : lus par les codecs de Windows (« Extensions d'image HEIF »), EXIF des photos recopié (heif.rs)
const NATIVE_IMG = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'tif', 'tiff', 'heic', 'heif', 'hif', 'avif']);

/** Images converties par Kane lui-même (crate `image`), sans ffmpeg. Les prompts des PNG ne suivent pas : copie « pour partager ». */
async function convertImagesNative(list, format) {
  const todo = list.filter((e) => !sameFormat(e.ext, format));
  if (!todo.length) { toast('Déjà dans ce format'); return; }
  toast(todo.length === 1 ? `Conversion de « ${todo[0].name} »…` : `Conversion de ${todo.length} images…`);
  // Avancement (lots de photos) : le dernier message de la pile est mis à jour
  const progress = els.toasts.lastElementChild;
  const off = todo.length > 1 ? await listen('convert-progress', ({ payload: [n, total] }) => {
    if (!progress) return;
    progress.textContent = `Conversion : ${n} / ${total} images…`;
    if (!progress.isConnected) els.toasts.append(progress); // reste affiché jusqu'à la fin du lot
  }) : null;
  try {
    const [done, errors] = await invoke('convert_images', { paths: todo.map((e) => e.path), format, quality: 92 }).finally(() => { off?.(); if (todo.length > 1) progress?.remove(); });
    errors.forEach((m) => toast(m, 'error'));
    if (done.length) toast(done.length === 1 ? `Créé : ${basename(done[0])}` : `${done.length} images converties`);
    const last = done[done.length - 1];
    if (last && samePath(parentOf(last), tab.path)) { await refresh(true); selectPath(last); }
  } catch (err) { toast(cleanError(err), 'error'); }
}

async function unblockFiles(list) {
  try {
    const n = await invoke('unblock_files', { paths: list.map((e) => e.path) });
    toast(n ? `${plural(n, 'fichier')} débloqué${n > 1 ? 's' : ''}` : 'Rien à débloquer : aucune marque Internet');
  } catch (err) { toast(cleanError(err), 'error'); }
}

/** Fenêtre des empreintes : copier chacune, ou coller celle du site de téléchargement pour vérifier le fichier. */
async function openHashes(e) {
  openModal(`<h2>Empreintes du fichier</h2><p class="lead">${esc(e.name)} · calcul en cours…</p>`);
  let h;
  try { h = await invoke('file_hashes', { path: e.path }); }
  catch (err) { closeModal(); toast(cleanError(err), 'error'); return; }
  if (modal.hidden) return;
  const rows = [['SHA-256', h.sha256], ['SHA-1', h.sha1], ['MD5', h.md5]];
  modalBox.innerHTML = `<h2>Empreintes du fichier</h2>
    <p class="lead">${esc(e.name)} · ${fmtSize(h.size)}</p>
    ${rows.map(([k, v], i) => `<div style="margin:8px 0"><b>${k}</b>
      <div style="display:flex;gap:8px;align-items:center"><code style="flex:1;word-break:break-all;user-select:all">${v}</code>
      <button class="btn" data-x="copy" data-i="${i}">Copier</button></div></div>`).join('')}
    <label style="display:block;margin-top:14px"><b>Vérifier</b> : collez l’empreinte indiquée par le site</label>
    <input id="hash-check" type="text" spellcheck="false" placeholder="Empreinte attendue" style="width:100%;margin-top:6px">
    <div id="hash-result" class="lead" style="min-height:22px"></div>
    <div class="foot"><span></span><button class="btn primary" data-x="close">Fermer</button></div>`;
  const input = $('hash-check');
  const check = () => {
    const want = input.value.replace(/[^0-9a-f]/gi, '').toLowerCase();
    const out = $('hash-result');
    if (!want) { out.textContent = ''; return; }
    const hit = rows.find(([, v]) => v === want);
    out.innerHTML = hit ? `<span style="color:#2e9d57">✓ Identique (${hit[0]}) : le fichier est intact</span>`
      : `<span style="color:#d6453d">✗ Différente : le fichier est corrompu ou n’est pas le bon</span>`;
  };
  input.oninput = check;
  modalBox.onclick = (ev) => {
    const b = ev.target.closest('[data-x]');
    if (!b) return;
    if (b.dataset.x === 'copy') copyText(rows[+b.dataset.i][1], `${rows[+b.dataset.i][0]} copiée`);
    if (b.dataset.x === 'close') closeModal();
  };
  input.focus();
}

/* ---------------- Images d'une vidéo (PNG) ---------------- */

/** Première / dernière image (which = 'first' | 'last' | 'both') ou image à l'instant `time` ('at'), en PNG à côté de la vidéo. */
async function saveVideoFrames(list, which, time) {
  if (!kTools.ffmpeg) { showFfmpegHelp(); return; }
  toast(list.length > 1 ? `Extraction des images de ${list.length} vidéos…` : 'Extraction de l’image…');
  try {
    const [done, errors] = await invoke('video_frames', { paths: list.map((e) => e.path), which, time: time ?? null });
    errors.forEach((m) => toast(m, 'error'));
    if (done.length) toast(done.length === 1 ? `Créé : ${basename(done[0])}` : `${done.length} images enregistrées`);
    const last = done[done.length - 1];
    if (last && samePath(parentOf(last), tab.path)) { await refresh(true); if (viewerEl.hidden) selectPath(last); }
  } catch (err) { toast(cleanError(err), 'error'); }
}

function videoFramesMenu(sel) {
  const many = sel.length > 1;
  return [
    { label: many ? 'Enregistrer la première image de chaque vidéo' : 'Enregistrer la première image', run: () => saveVideoFrames(sel, 'first') },
    { label: many ? 'Enregistrer la dernière image de chaque vidéo' : 'Enregistrer la dernière image', run: () => saveVideoFrames(sel, 'last') },
    { label: 'Enregistrer la première et la dernière image', run: () => saveVideoFrames(sel, 'both') },
  ];
}

function fileToolsMenu(sel, one) {
  const items = [];
  if (one && !one.is_dir) items.push({ label: 'Empreintes (SHA-256, SHA-1, MD5)…', run: () => openHashes(one) });
  items.push({ label: 'Débloquer (retirer la marque « téléchargé »)', run: () => unblockFiles(sel) });
  return items;
}

function showFfmpegHelp() {
  openModal(`<h2>Conversions : ffmpeg requis</h2>
    <p class="lead">Kane utilise <b>ffmpeg</b>, l’outil gratuit de référence, pour convertir vidéos, sons et images.
    Il n’est pas installé sur ce PC. Pour l’installer, ouvrez un terminal et lancez :</p>
    <pre class="cmd">winget install Gyan.FFmpeg</pre>
    <p class="lead">Redémarrez ensuite Kane Explorer.</p>
    <div class="foot"><button class="btn" data-x="copy">Copier la commande</button>
      <div style="display:flex;gap:8px"><button class="btn" data-x="check">Revérifier</button><button class="btn primary" data-x="close">Fermer</button></div></div>`);
  modalBox.onclick = async (ev) => {
    const x = ev.target.closest('[data-x]')?.dataset.x;
    if (x === 'copy') copyText('winget install Gyan.FFmpeg', 'Commande copiée');
    if (x === 'close') closeModal();
    if (x === 'check') {
      kTools = await invoke('tools').catch(() => kTools);
      toast(kTools.ffmpeg ? 'ffmpeg détecté !' : 'ffmpeg toujours introuvable', kTools.ffmpeg ? undefined : 'error');
      if (kTools.ffmpeg) closeModal();
    }
  };
}

/* ---------------- Agrandir les images (IA, Real-ESRGAN) ---------------- */
// Le modèle agrandit ×4 sur la carte graphique, puis Lanczos ramène à ×2 ou ×3 (bords encore plus propres).
// Résultat enregistré à côté de l'original (nom_x2.png), prompts IA des PNG conservés. Réglages : kane.upscale.

const UPSCALE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'tif', 'tiff']);
const UPSCALE_WARN_MP = 120; // au-delà (mégapixels en sortie), prévenir que ce sera long et lourd
let upscaleBusy = false;

/** `onDone(chemins créés)` : utilisé par la visionneuse pour afficher le résultat. */
async function openUpscale(list, onDone) {
  if (upscaleBusy) { toast('Un agrandissement est déjà en cours', 'error'); return; }
  let info;
  try { info = await invoke('upscale_info', { paths: list.map((e) => e.path) }); }
  catch (err) { toast(cleanError(err), 'error'); return; }
  const files = list.filter((_, i) => info.dims[i]);
  const dims = info.dims.filter(Boolean);
  if (!files.length) { toast('Format d’image non pris en charge', 'error'); return; }
  const st = { model: 'illustration', factor: 2, tta: false, ...store.get('upscale', {}) };
  const radio = (name, value, label, on) =>
    `<label class="opt"><input type="radio" name="${name}" value="${value}"${on ? ' checked' : ''}> ${label}</label>`;

  openModal(`<h2>Agrandir ${files.length > 1 ? `${files.length} images` : 'l’image'}</h2>
    <p class="lead">Agrandissement par IA sur la carte graphique (Real-ESRGAN) : bords nets, sans flou ni pixels.
      L’original n’est pas touché, le résultat est enregistré à côté (<b>nom_x2</b>…).</p>
    <fieldset><legend>Type d’image</legend>
      ${radio('up-model', 'illustration', 'Illustration, dessin, image générée par IA', st.model !== 'photo')}
      ${radio('up-model', 'photo', 'Photo', st.model === 'photo')}
    </fieldset>
    <fieldset><legend>Agrandissement</legend>
      <div class="up-row">${[2, 3, 4].map((f) => radio('up-factor', f, `×${f}`, st.factor === f)).join('')}</div>
      <p class="up-size" id="up-size"></p>
    </fieldset>
    <fieldset><legend>Finition</legend>
      <label class="opt"><input type="checkbox" id="up-tta"${st.tta ? ' checked' : ''}> Qualité maximale : l’image est traitée 8 fois sous tous les angles (encore plus propre, environ 8 fois plus lent)</label>
    </fieldset>
    ${info.engine ? '' : '<p class="lead up-note">Le moteur d’agrandissement (Real-ESRGAN, gratuit) sera d’abord téléchargé une seule fois depuis GitHub (45 Mo).</p>'}
    <div class="foot"><span></span><div style="display:flex;gap:8px">
      <button class="btn" data-x="cancel">Annuler</button>
      <button class="btn primary" data-x="go">${info.engine ? 'Agrandir' : 'Télécharger et agrandir'}</button></div></div>`);

  const read = () => ({
    model: modalBox.querySelector('[name=up-model]:checked').value,
    factor: +modalBox.querySelector('[name=up-factor]:checked').value,
    tta: modalBox.querySelector('#up-tta').checked,
  });
  // Les gestionnaires de modalBox restent posés après fermeture : ne rien faire si la fenêtre a changé
  const showSize = () => {
    if (!$('up-size')) return;
    const f = read().factor;
    const mp = Math.max(...dims.map(([w, h]) => (w * f * h * f) / 1e6));
    const size = dims.length === 1
      ? `${dims[0][0]} × ${dims[0][1]} px → <b>${dims[0][0] * f} × ${dims[0][1] * f} px</b>`
      : `${dims.length} images, chacune ${f} fois plus grande`;
    $('up-size').innerHTML = size + (mp > UPSCALE_WARN_MP ? `<br><span class="up-warn">Très grande image en sortie (${Math.round(mp)} mégapixels) : ce sera long et gourmand en mémoire.</span>` : '');
  };
  showSize();
  modalBox.onchange = showSize;
  modalBox.onclick = (ev) => {
    const x = $('up-size') && ev.target.closest('[data-x]')?.dataset.x;
    if (x === 'cancel') closeModal();
    if (x === 'go') { const opts = read(); store.set('upscale', opts); runUpscale(files, opts, !info.engine, onDone); }
  };
}

async function runUpscale(files, opts, needEngine, onDone) {
  upscaleBusy = true;
  const label = (t) => { const el = $('up-label'); if (el) el.textContent = t; };
  modalBox.innerHTML = `<h2>Agrandissement</h2><p class="lead" id="up-label"></p>
    <div class="up-bar"><i id="up-fill"></i></div>
    <div class="foot"><span class="up-hint">Vous pouvez fermer cette fenêtre : le travail continue.</span>
      <button class="btn" data-x="stop">Arrêter</button></div>`;
  modalBox.onchange = null;
  modalBox.onclick = (ev) => {
    if ($('up-fill') && ev.target.closest('[data-x=stop]')) { invoke('upscale_cancel').catch(() => {}); label('Arrêt…'); }
  };
  const off = await window.__TAURI__.event.listen('upscale-progress', ({ payload: p }) => {
    if (p.window !== myLabel) return;
    const fill = $('up-fill');
    if (fill) fill.style.width = `${((p.index + p.pct / 100) / p.total) * 100}%`;
    label(`${p.total > 1 ? `Image ${p.index + 1} sur ${p.total} : ` : ''}${files[p.index]?.name ?? ''} (${Math.floor(p.pct)} %)`);
  });
  try {
    if (needEngine) {
      label('Téléchargement du moteur d’agrandissement (45 Mo)…');
      await invoke('upscale_download');
    }
    const r = await invoke('upscale_run', { paths: files.map((e) => e.path), model: opts.model, factor: opts.factor, tta: opts.tta });
    if ($('up-fill')) closeModal();
    r.errors.forEach((e) => toast(e, 'error'));
    if (r.cancelled) toast(r.done.length ? `Arrêté : ${r.done.length} image(s) agrandie(s)` : 'Agrandissement arrêté');
    else if (r.done.length) toast(r.done.length === 1 ? `Créé : ${basename(r.done[0])}` : `${r.done.length} images agrandies`);
    const last = r.done[r.done.length - 1];
    if (last && samePath(parentOf(last), tab.path)) { await refresh(true); selectPath(last); }
    onDone?.(r.done);
  } catch (err) {
    if ($('up-fill')) closeModal();
    toast(cleanError(err), 'error');
  } finally {
    off();
    upscaleBusy = false;
  }
}

/* ---------------- Image et IA : copier, prompts, copie à partager ---------------- */

const STRIP_EXT = new Set(['png', 'jpg', 'jpeg', 'webp']);

/** Copies « nom_partage » sans prompt ni EXIF (les pixels ne sont pas réencodés). */
async function stripMeta(list) {
  try {
    const [done, errors] = await invoke('strip_metadata', { paths: list.map((e) => e.path) });
    errors.forEach((m) => toast(m, 'error'));
    if (done.length) toast(done.length === 1 ? `Créé sans informations cachées : ${basename(done[0])}` : `${done.length} copies sans informations cachées`);
    const last = done[done.length - 1];
    if (last && samePath(parentOf(last), tab.path)) { await refresh(true); selectPath(last); }
  } catch (err) { toast(cleanError(err), 'error'); }
}

function imageAiMenu(sel, one) {
  const items = [];
  if (one) items.push({ label: 'Copier l’image (à coller dans Discord, Forge…)', run: () => copyImage(one) });
  if (sel.length === 2) items.push({ label: 'Avant / après (curseur)', run: () => openSlider(sel[0], sel[1]) });
  const orig = one && findOriginal(one, tab.items);
  if (orig) items.push({ label: `Avant / après avec « ${esc(orig.name)} »`, run: () => openSlider(orig, one) });
  if (one && AI_EXT.has(one.ext)) {
    items.push(
      { label: 'Copier le prompt', run: () => copyAiField(one, 'prompt') },
      { label: 'Copier le prompt négatif', run: () => copyAiField(one, 'negative') },
      { label: 'Copier tous les paramètres', run: () => copyAiField(one, 'all') },
    );
  }
  if (sel.every((e) => STRIP_EXT.has(e.ext))) {
    if (items.length) items.push('-');
    items.push({ label: sel.length > 1 ? `Copies sans prompt ni EXIF (${sel.length}), pour partager` : 'Copie sans prompt ni EXIF, pour partager', run: () => stripMeta(sel) });
  }
  return items;
}

/* ---------------- Menus contextuels ---------------- */

function featureItemMenu(sel, one) {
  const items = ['-'];
  const media = sel.filter(isViewable);
  const imgs = sel.filter((e) => e.kind === 'image');
  if (media.length) items.push({ label: 'Visionneuse (tri rapide)', kbd: 'Espace', run: openViewerFromSelection });
  if (imgs.length >= 2 && imgs.length <= 4 && imgs.length === sel.length) items.push({ label: 'Comparer côte à côte', run: () => openCompare(imgs) });
  if (one && IMG_VIEW.has(one.ext)) items.push({ label: 'Définir comme fond d’écran', run: () => setWallpaper(one) });
  if (sel.length && sel.every((e) => !e.virtual && UPSCALE_EXT.has(e.ext))) {
    items.push({ label: 'Agrandir (IA, sans perte de netteté)…', run: () => openUpscale(sel) });
    const sub = imageAiMenu(sel, one);
    if (sub.length) items.push({ label: 'Image et IA', kbd: '›', run: () => showMenu(menuPos.x + 6, menuPos.y + 6, sub) });
  }
  if (sel.length && sel.every((e) => e.kind === 'video' && !e.virtual)) {
    items.push({ label: 'Images de la vidéo', kbd: '›', run: () => showMenu(menuPos.x + 6, menuPos.y + 6, videoFramesMenu(sel)) });
  }
  // Conversions (même type pour toute la sélection)
  const kind = convKind(sel);
  if (kind) {
    const needsFfmpeg = kind === 'video' || kind === 'audio';
    const conv = CONVERSIONS[kind].map(([preset, label]) => ({
      label: `<b>${convName(preset)}</b> · ${label.replace(/^[^,]*, ?/, '')}`,
      disabled: convOff(sel, kind, preset),
      run: () => runConversion(sel, kind, preset),
    }));
    items.push({ label: !needsFfmpeg || kTools.ffmpeg ? 'Convertir en' : 'Convertir en (ffmpeg requis)', kbd: '›', run: () => showMenu(menuPos.x + 6, menuPos.y + 6, conv) });
  }
  if (sel.length && sel.every((e) => !e.virtual)) {
    items.push({ label: 'Outils du fichier', kbd: '›', run: () => showMenu(menuPos.x + 6, menuPos.y + 6, fileToolsMenu(sel, one)) });
  }
  if (one?.is_dir || one?.kind === 'code') items.push({ label: 'Ouvrir dans VS Code', disabled: !kTools.code, run: () => openCode(one.path) });
  if (sel.length) {
    const all = sel.every((e) => isPinned(e.path));
    items.push({ label: all ? 'Désépingler de la barre latérale' : sel.length > 1 ? `Épingler ${sel.length} éléments` : 'Épingler dans la barre latérale', run: () => togglePins(sel) });
  }
  if (one?.is_dir) {
    items.push(
      { label: 'Analyser l’espace', run: () => openDiskUsage(one.path) },
      { label: 'Rechercher les doublons', run: () => openDuplicates(one.path) },
      { label: 'Rechercher les images similaires', run: () => openSimilar(one.path) },
    );
  }
  if (sel.some((e) => inOneDrive(e.path))) {
    const paths = sel.map((e) => e.path);
    items.push(
      { label: 'OneDrive : toujours conserver sur cet appareil', run: () => oneDriveSet(paths, true) },
      { label: 'OneDrive : libérer de l’espace', run: () => oneDriveSet(paths, false) },
    );
  }
  items.push({ label: 'Étiquette de couleur…', run: () => tagMenu(sel.map((e) => e.path)) });
  if (sel.length > 1) items.push({ label: 'Renommer en lot…', kbd: 'F2', run: openBatchRename });
  items.push(...toolItemMenu(sel, one));
  return items;
}

function featureBlankMenu() {
  const p = tab.path;
  return [
    '-',
    { label: isPinned(p) ? 'Désépingler ce dossier' : 'Épingler ce dossier', run: () => (isPinned(p) ? unpinFolder(p) : pinFolder(p)) },
    { label: 'Visionneuse du dossier', kbd: 'Espace', disabled: !tab.items.some(isViewable), run: () => openViewer(tab.items.filter(isViewable), 0) },
    tab.items.some((e) => e.kind === 'image') && { label: 'Vue Photos (par mois de prise de vue)', run: photoView },
    { label: 'Analyser l’espace de ce dossier', run: () => openDiskUsage(p) },
    { label: 'Rechercher les doublons ici', run: () => openDuplicates(p) },
    { label: 'Rechercher les images similaires ici', run: () => openSimilar(p) },
    { label: 'Ouvrir dans VS Code', disabled: !kTools.code, run: () => openCode(p) },
    ...toolBlankMenu(),
  ];
}

// Cartes de l'accueil : analyse de l'espace, épingler / désépingler
els.content.addEventListener('contextmenu', (ev) => {
  const card = ev.target.closest('.card');
  if (!card || ev.shiftKey) return;
  const p = card.dataset.path;
  if (p === NETWORK || p === TRASH) return;
  const pinned = isPinned(p);
  setTimeout(() => {
    els.menu.insertAdjacentHTML('beforeend',
      (card.dataset.file ? '' : '<hr><button data-x="du"><span>Analyser l’espace</span></button>') +
      `<button data-x="pin"><span>${pinned ? 'Désépingler' : 'Épingler'}</span></button>`);
    const du = els.menu.querySelector('[data-x="du"]');
    if (du) du.onclick = (e) => { e.stopPropagation(); hideMenu(); openDiskUsage(p); };
    els.menu.querySelector('[data-x="pin"]').onclick = (e) => {
      e.stopPropagation(); hideMenu();
      if (pinned) unpinFolder(p); else pinMany([{ path: p, isDir: !card.dataset.file }]);
    };
  });
});

/* ---------------- Survol dans la grille : vidéos et GIF ---------------- */

let hoverState = null;
let hoverTimer = 0;

function startHover(tile) {
  const e = tab.items[+tile.dataset.i];
  const img = tile.querySelector('img.thumb');
  if (!e || !img || isCloudOnly(e)) return; // fichier OneDrive non téléchargé : on ne le lit pas
  if (VIDEO_VIEW.has(e.ext)) {
    // Délai 220 ms pour éviter une rafale de décodages vidéo quand la souris balaie la grille
    hoverTimer = setTimeout(() => {
      hoverTimer = 0;
      if (!tile.isConnected || !img.isConnected || prefs.view !== 'grid' || (typeof peekEl !== 'undefined' && peekEl)) return;
      const v = document.createElement('video');
      v.className = 'thumb';
      v.muted = true;
      v.preload = 'auto';
      v.playsInline = true;
      v.src = convertFileSrc(e.path);
      hoverState = { tile, img, v, seeking: false };
      v.onloadeddata = () => { if (hoverState?.v === v && img.isConnected) img.replaceWith(v); };
      v.onseeked = () => { if (hoverState?.v === v) hoverState.seeking = false; };
      tile.addEventListener('pointermove', scrubHover);
    }, 220);
    return;
  }
  const anim = img.dataset.anim || (e.ext === 'gif' ? convertFileSrc(e.path) : null);
  if (anim) { hoverState = { tile, img, orig: img.src }; img.src = anim; }
}

function scrubHover(ev) {
  const h = hoverState;
  if (!h?.v || !h.v.duration || h.seeking) return;
  const r = h.tile.getBoundingClientRect();
  const f = Math.min(0.999, Math.max(0, (ev.clientX - r.left) / r.width));
  h.seeking = true;
  h.v.currentTime = f * h.v.duration;
  h.tile.style.setProperty('--scrub', `${(f * 100).toFixed(1)}%`);
}

function endHover() {
  clearTimeout(hoverTimer);
  hoverTimer = 0;
  const h = hoverState;
  if (!h) return;
  hoverState = null;
  if (h.v) {
    h.tile.removeEventListener('pointermove', scrubHover);
    h.tile.style.removeProperty('--scrub');
    if (h.v.isConnected) h.v.replaceWith(h.img);
    h.v.removeAttribute('src');
    h.v.load();
  } else if (h.orig && h.img.isConnected) h.img.src = h.orig;
}

els.content.addEventListener('pointerover', (ev) => {
  if (prefs.view !== 'grid') return;
  const tile = ev.target.closest('.tile');
  if (tile === hoverState?.tile) return;
  endHover();
  if (tile) startHover(tile);
});
els.content.addEventListener('pointerleave', endHover);

/* ---------------- Visionneuse (tri rapide) et comparaison ---------------- */

let vw = null; // { list, i, info, mode }
const viewerEl = document.createElement('div');
viewerEl.className = 'viewer';
viewerEl.hidden = true;
document.body.append(viewerEl);

// Conserver la cible avant la capture du pointeur par le déplacement de l'image.
// Un glisser, ou un clic sur l'image, ne doit jamais être pris pour un clic sur le fond.
let viewerBackdropPress = null;
const isViewerBackdrop = (target) => target === viewerEl || target.matches('.vw-stage, .vw-main, .vw-help');
viewerEl.addEventListener('pointerdown', (ev) => {
  viewerBackdropPress = ev.button === 0 && vw?.mode === 'single'
    ? { id: ev.pointerId, x: ev.clientX, y: ev.clientY, background: isViewerBackdrop(ev.target), moved: false }
    : null;
}, true);
viewerEl.addEventListener('pointermove', (ev) => {
  const press = viewerBackdropPress;
  if (press?.id === ev.pointerId && Math.hypot(ev.clientX - press.x, ev.clientY - press.y) > 5) press.moved = true;
}, true);
viewerEl.addEventListener('pointercancel', () => { viewerBackdropPress = null; }, true);

function openViewerFromSelection() {
  const sel = selectedEntries();
  const list = sel.length > 1 ? sel.filter(isViewable) : tab.items.filter(isViewable);
  if (!list.length) { if (sel.length === 1) openEntry(sel[0]); return; }
  openViewer(list, Math.max(0, list.findIndex((e) => e.path === sel[0]?.path)));
}

function showViewerShell(mode) {
  viewerBackdropPress = null;
  hideMenu();
  if (nativeOpen) invoke('native_preview_visible', { visible: false }).catch(() => {});
  viewerEl.hidden = false;
  viewerEl.dataset.mode = mode;
  viewerEl.dataset.bg = store.get('viewerBg', 'dark');
}

function closeViewer() {
  if (viewerEl.hidden) return;
  if (vw?.mode === 'slider' && vw.back) { openViewer(vw.back.list, vw.back.i); return; }
  const last = vw?.mode === 'single' ? vw.list[vw.i] : null;
  clearInterval(vw?.show);
  if (viewerEl.classList.contains('fs')) viewerFullscreen(false);
  viewerEl.classList.remove('fs', 'idle');
  viewerEl.hidden = true;
  viewerEl.innerHTML = '';
  viewerBackdropPress = null;
  vw = null;
  if (nativeOpen) invoke('native_preview_visible', { visible: true }).catch(() => {});
  if (last) selectPath(last.path);
  els.content.focus();
}

const VW_ICONS = {
  bg: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 12h16M12 4v16"/></svg>',
  strip: '<svg viewBox="0 0 24 24"><rect x="3" y="7" width="18" height="10" rx="2"/><path d="M9 7v10M15 7v10"/></svg>',
  show: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  fs: '<svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
};

function openViewer(list, i) {
  if (!list.length) return;
  vw = { list: [...list], i, info: store.get('viewerInfo', true), strip: store.get('viewerStrip', true), mode: 'single' };
  showViewerShell('single');
  viewerEl.innerHTML = `
    <div class="vw-top">
      <span class="vw-title"></span><span class="vw-dims"></span><span class="vw-count"></span><span class="grow"></span>
      <button data-v="upscale" class="accent" title="Agrandir par IA, sans perte de netteté (U)">Agrandir IA</button>
      <button data-v="beforeafter" title="Comparer avec l’original, curseur avant / après (A)" hidden>Avant / après</button>
      <button data-v="frame" class="accent" title="Enregistrer l’image affichée de la vidéo en PNG (S)" hidden>Capturer l’image</button>
      <button data-v="copy" title="Copier l’image, à coller dans Discord, Forge… (Ctrl+C) · Ctrl+Maj+C : copier le prompt">Copier</button>
      <button data-v="open" title="Ouvrir avec l’application par défaut (Entrée)">Ouvrir</button>
      <button data-v="openwith" title="Ouvrir avec un autre logiciel (O)">Ouvrir avec…</button>
      <button data-v="info" title="Infos et prompt (I)">Infos</button>
      <button data-v="keep" title="Étiquette verte (G)">Garder</button>
      <button data-v="tag" title="Étiquette (1-6)">Étiquette</button>
      <button data-v="rate" title="Note (Alt+1 à Alt+5)">Note ★</button>
      <button data-v="trash" class="danger" title="Corbeille (Suppr)">Corbeille</button>
      <span class="vw-sep"></span>
      <button data-v="bg" class="ico" title="Fond : sombre, damier (transparence), clair (B)">${VW_ICONS.bg}</button>
      <button data-v="strip" class="ico" title="Bande de miniatures (T)">${VW_ICONS.strip}</button>
      <button data-v="show" class="ico" title="Diaporama (P)">${VW_ICONS.show}</button>
      <button data-v="fs" class="ico" title="Plein écran (F11)">${VW_ICONS.fs}</button>
      <button data-v="close" title="Fermer (Échap)">✕</button>
    </div>
    <div class="vw-main"><button class="vw-nav prev" data-v="prev">‹</button><div class="vw-stage"></div><button class="vw-nav next" data-v="next">›</button><aside class="vw-info"></aside>
      <div class="vw-zoom"><button data-v="zout" title="Zoom arrière (−)">−</button><span class="vw-pct" title="Niveau de zoom"></span><button data-v="zin" title="Zoom avant (+)">+</button><button data-v="zreal" title="Taille réelle / ajuster (Z ou double-clic)">1:1</button><button data-v="zfit" title="Ajuster à la fenêtre (F)">Ajuster</button></div></div>
    <div class="vw-strip"></div>
    <div class="vw-help">Molette : zoom · glisser l’image : l’envoyer vers un autre logiciel (zoomée : la déplacer) · ← → image suivante · U agrandir IA · S capturer l’image (vidéo) · Ctrl+C copier · B fond · T miniatures · P diaporama · F11 plein écran · G garder · Suppr Corbeille · Échap fermer</div>`;
  const stage = viewerEl.querySelector('.vw-stage');
  stage.addEventListener('pointerdown', zoomPanStart);
  // (pendant un déplacement, la capture du pointeur fait de la scène la cible : on ne teste pas l'image)
  stage.addEventListener('dblclick', (ev) => zoomToggleReal(ev.clientX, ev.clientY));
  showViewerItem();
}

/* ----- Zoom de la visionneuse ----- */

const ZOOM_MAX = 32; // en pixels d'écran par pixel de l'image
const zoomImg = () => (vw?.mode === 'single' ? viewerEl.querySelector('.vw-stage img') : null);
/** Rapport entre la taille affichée (ajustée à la fenêtre) et la taille réelle de l'image, en pixels d'écran. */
const zoomFit = (img) => (img.naturalWidth ? (img.offsetWidth * devicePixelRatio) / img.naturalWidth : 1);

function zoomApply() {
  const img = zoomImg();
  if (!img || !vw.z) return;
  const z = vw.z;
  const f = zoomFit(img);
  const st = viewerEl.querySelector('.vw-stage');
  z.s = Math.min(Math.max(z.s, 1), Math.max(1, ZOOM_MAX / f));
  const mx = Math.max(0, (img.offsetWidth * z.s - st.clientWidth) / 2);
  const my = Math.max(0, (img.offsetHeight * z.s - st.clientHeight) / 2);
  z.x = Math.min(Math.max(z.x, -mx), mx);
  z.y = Math.min(Math.max(z.y, -my), my);
  const zoomed = z.s > 1.001;
  img.style.transform = zoomed ? `translate(${z.x}px, ${z.y}px) scale(${z.s})` : '';
  st.classList.toggle('zoomed', zoomed);
  viewerEl.querySelector('.vw-pct').textContent = img.naturalWidth ? `${Math.round(z.s * f * 100)} %` : '';
  // Format non affichable par le moteur web : miniature plus grande dès qu'on dépasse sa définition
  const e = vw.list[vw.i];
  if (zoomed && !vw.hi && !IMG_VIEW.has(e.ext) && z.s * f > 0.9) {
    vw.hi = true;
    const big = new Image();
    big.onload = () => { if (vw?.list[vw.i] === e && zoomImg()) { zoomImg().src = big.src; zoomApply(); } };
    big.src = thumbUrl(e, 4096 / devicePixelRatio);
  }
}

/** Multiplie le zoom par `factor` en gardant fixe le point (cx, cy) de l'écran (le centre si absent). */
function zoomAt(factor, cx, cy, box) {
  if (vw?.mode === 'compare') return cmpZoomAt(factor, cx, cy, box);
  if (vw?.mode === 'slider') return sliderZoomAt(factor, cx, cy);
  const img = zoomImg();
  if (!img) return;
  const r = viewerEl.querySelector('.vw-stage').getBoundingClientRect();
  const z = vw.z;
  const px = (cx ?? r.left + r.width / 2) - (r.left + r.width / 2);
  const py = (cy ?? r.top + r.height / 2) - (r.top + r.height / 2);
  const s = Math.min(Math.max(z.s * factor, 1), Math.max(1, ZOOM_MAX / zoomFit(img)));
  const k = s / z.s;
  z.x = px - k * (px - z.x);
  z.y = py - k * (py - z.y);
  z.s = s;
  zoomApply();
}

function zoomReset() {
  if (vw?.mode === 'slider') { vw.z = { s: 1, x: 0, y: 0 }; sliderApply(); return; }
  if (vw?.mode === 'compare') { vw.cz = { s: 1, nx: 0, ny: 0 }; cmpApply(); return; }
  if (!vw?.z) return;
  vw.z.s = 1; vw.z.x = 0; vw.z.y = 0;
  zoomApply();
}

/** Bascule entre « ajusté » et la taille réelle (ou 2× si l'image est déjà affichée à sa taille réelle). */
function zoomToggleReal(cx, cy, box) {
  if (vw?.mode === 'compare') {
    const img = (box || viewerEl.querySelector('.cmp-img')).querySelector('img');
    if (vw.cz.s > 1.001) zoomReset(); else cmpZoomAt(Math.max(1 / zoomFit(img), 2), cx, cy, box);
    return;
  }
  const img = zoomImg();
  if (!img) return;
  if (vw.z.s > 1.001) { zoomReset(); return; }
  zoomAt(Math.max(1 / zoomFit(img), 2), cx, cy);
}

/** Glisser l'image affichée (non zoomée, ou avec Alt) vers un autre logiciel : Discord, Forge, un dossier… */
function viewerDragOut(ev) {
  const e = vw.list[vw.i];
  const sx = ev.clientX, sy = ev.clientY;
  const stop = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', stop);
    window.removeEventListener('pointercancel', stop);
  };
  const move = (m) => {
    if (Math.hypot(m.clientX - sx, m.clientY - sy) < 8) return;
    stop();
    viewerBackdropPress = null;
    showDragBar();
    invoke('start_drag', { paths: [e.path] }).catch((err) => toast(cleanError(err), 'error')).finally(hideDragBar);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', stop);
  window.addEventListener('pointercancel', stop);
}

function zoomPanStart(ev) {
  if (ev.button === 0 && zoomImg() && ev.target === zoomImg() && (vw.z.s <= 1.001 || ev.altKey)) { viewerDragOut(ev); return; }
  if (ev.button !== 0 || !zoomImg() || vw.z.s <= 1.001) return;
  ev.preventDefault();
  const stage = ev.currentTarget;
  stage.setPointerCapture(ev.pointerId);
  stage.classList.add('panning');
  let lx = ev.clientX, ly = ev.clientY;
  const move = (m) => {
    if (!vw?.z) return;
    vw.z.x += m.clientX - lx; vw.z.y += m.clientY - ly;
    lx = m.clientX; ly = m.clientY;
    zoomApply();
  };
  const up = () => {
    stage.classList.remove('panning');
    stage.removeEventListener('pointermove', move);
    stage.removeEventListener('pointerup', up);
    stage.removeEventListener('pointercancel', up);
  };
  stage.addEventListener('pointermove', move);
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
}

/* Comparaison : un seul zoom et un seul décalage (en fraction de l'image) pour toutes les images */

function cmpApply() {
  if (vw?.mode !== 'compare') return;
  const c = vw.cz;
  const imgs = [...viewerEl.querySelectorAll('.cmp-img img')];
  c.s = Math.min(Math.max(c.s, 1), Math.min(...imgs.map((i) => Math.max(1, ZOOM_MAX / zoomFit(i)))));
  const zoomed = c.s > 1.001;
  for (const img of imgs) {
    const box = img.parentElement;
    const mx = Math.max(0, (img.offsetWidth * c.s - box.clientWidth) / 2) / (img.offsetWidth || 1);
    const my = Math.max(0, (img.offsetHeight * c.s - box.clientHeight) / 2) / (img.offsetHeight || 1);
    c.nx = Math.min(Math.max(c.nx, -mx), mx);
    c.ny = Math.min(Math.max(c.ny, -my), my);
  }
  for (const img of imgs) {
    const box = img.parentElement;
    const mx = Math.max(0, (img.offsetWidth * c.s - box.clientWidth) / 2) / (img.offsetWidth || 1);
    const my = Math.max(0, (img.offsetHeight * c.s - box.clientHeight) / 2) / (img.offsetHeight || 1);
    const nx = Math.min(Math.max(c.nx, -mx), mx), ny = Math.min(Math.max(c.ny, -my), my);
    img.style.transform = zoomed ? `translate(${nx * img.offsetWidth}px, ${ny * img.offsetHeight}px) scale(${c.s})` : '';
    box.classList.toggle('zoomed', zoomed);
  }
  viewerEl.querySelector('.vw-pct').textContent = zoomed ? `×${c.s.toFixed(1)}` : 'ajusté';
}

function cmpZoomAt(factor, cx, cy, box) {
  const c = vw.cz;
  box = box || viewerEl.querySelector('.cmp-img');
  const img = box.querySelector('img');
  const r = box.getBoundingClientRect();
  const px = (cx ?? r.left + r.width / 2) - (r.left + r.width / 2);
  const py = (cy ?? r.top + r.height / 2) - (r.top + r.height / 2);
  const s = Math.min(Math.max(c.s * factor, 1), Math.max(1, ZOOM_MAX / zoomFit(img)));
  const k = s / c.s;
  c.nx = (px - k * (px - c.nx * img.offsetWidth)) / (img.offsetWidth || 1);
  c.ny = (py - k * (py - c.ny * img.offsetHeight)) / (img.offsetHeight || 1);
  c.s = s;
  cmpApply();
}

function cmpPanStart(ev) {
  if (ev.button !== 0 || !vw?.cz || vw.cz.s <= 1.001) return;
  ev.preventDefault();
  const box = ev.currentTarget;
  const img = box.querySelector('img');
  box.setPointerCapture(ev.pointerId);
  const stages = [...viewerEl.querySelectorAll('.cmp-img')];
  stages.forEach((b) => b.classList.add('panning'));
  let lx = ev.clientX, ly = ev.clientY;
  const move = (m) => {
    if (vw?.mode !== 'compare') return;
    vw.cz.nx += (m.clientX - lx) / (img.offsetWidth || 1);
    vw.cz.ny += (m.clientY - ly) / (img.offsetHeight || 1);
    lx = m.clientX; ly = m.clientY;
    cmpApply();
  };
  const up = () => {
    stages.forEach((b) => b.classList.remove('panning'));
    box.removeEventListener('pointermove', move);
    box.removeEventListener('pointerup', up);
    box.removeEventListener('pointercancel', up);
  };
  box.addEventListener('pointermove', move);
  box.addEventListener('pointerup', up);
  box.addEventListener('pointercancel', up);
}

window.addEventListener('resize', () => { if (!viewerEl.hidden && vw) { zoomApply(); cmpApply(); } });

function showViewerItem() {
  const e = vw.list[vw.i];
  const stage = viewerEl.querySelector('.vw-stage');
  const isVideo = VIDEO_VIEW.has(e.ext);
  if (vw.shown !== e) { // nouvelle image : on repart ajusté (une étiquette ou les infos gardent le zoom)
    vw.shown = e;
    vw.z = { s: 1, x: 0, y: 0 };
    vw.hi = false;
    stage.classList.remove('zoomed', 'panning');
    stage.innerHTML = isVideo
      ? `<video src="${convertFileSrc(e.path)}" controls autoplay loop></video>`
      : `<img src="${assetOrThumb(e, 1024)}" alt="" draggable="false">`;
    const dims = viewerEl.querySelector('.vw-dims');
    dims.textContent = '';
    stage.querySelector('img')?.addEventListener('load', (ev) => {
      zoomApply();
      // (les formats non affichables passent par une miniature : ses dimensions ne sont pas celles du fichier)
      if (IMG_VIEW.has(e.ext)) dims.textContent = `${ev.target.naturalWidth} × ${ev.target.naturalHeight}`;
    });
    stage.querySelector('video')?.addEventListener('loadedmetadata', (ev) => { dims.textContent = `${ev.target.videoWidth} × ${ev.target.videoHeight}`; });
  }
  viewerEl.querySelector('.vw-zoom').hidden = isVideo;
  viewerEl.querySelector('[data-v="upscale"]').hidden = !UPSCALE_EXT.has(e.ext);
  viewerEl.querySelector('[data-v="frame"]').hidden = !isVideo;
  viewerEl.querySelector('[data-v="beforeafter"]').hidden = !findOriginal(e, [...vw.list, ...tab.items]);
  zoomApply();
  renderStrip();
  viewerEl.querySelector('.vw-title').innerHTML = `${tagDot(e)}${esc(e.name)} ${ratingBadge(e)}`;
  viewerEl.querySelector('.vw-count').textContent = `${vw.i + 1} / ${vw.list.length}`;
  viewerEl.querySelector('.vw-info').hidden = !vw.info;
  viewerEl.querySelector('[data-v="info"]').classList.toggle('on', vw.info);
  if (vw.info) loadViewerInfo(e);
  // Précharge l'image suivante : navigation instantanée
  for (const n of [vw.list[vw.i + 1], vw.list[vw.i - 1]]) if (n && IMG_VIEW.has(n.ext)) new Image().src = convertFileSrc(n.path);
}

async function loadViewerInfo(e) {
  const box = viewerEl.querySelector('.vw-info');
  box.innerHTML = `<dl class="pv-info">${infoRow('Taille', fmtSize(e.size))}${infoRow('Modifié le', fmtDate(e.modified))}</dl>`;
  const [meta, props] = await Promise.all([
    AI_EXT.has(e.ext) ? invoke('image_meta', { path: e.path }).catch(() => []) : [],
    invoke('media_props', { path: e.path }).catch(() => []),
  ]);
  if (vw?.list[vw.i] !== e) return;
  const dl = box.querySelector('dl');
  for (const [k, v] of props) if (!['Largeur', 'Hauteur'].includes(k)) dl.insertAdjacentHTML('beforeend', infoRow(esc(k), esc(v)));
  const ai = aiMeta(meta);
  if (ai) { pvAI = ai; box.insertAdjacentHTML('beforeend', aiHtml(ai)); }
}

async function viewerTrash() {
  const e = vw.list[vw.i];
  if (e.deleted) { toast('Déjà dans la Corbeille (clic droit → Supprimer définitivement)'); return; }
  // Libère l'image / la vidéo affichée avant de la supprimer
  const stage = viewerEl.querySelector('.vw-stage');
  stage.querySelectorAll('video').forEach((v) => { v.pause(); v.removeAttribute('src'); v.load(); });
  stage.innerHTML = '';
  vw.shown = null;
  await releaseHandles();
  try {
    if (await invoke('trash_paths', { paths: [e.path] })) { toast('Opération annulée'); showViewerItem(); return; }
    toast(`« ${e.name} » → Corbeille (Ctrl+Z pour la récupérer)`);
  } catch (err) { toast(cleanError(err), 'error'); showViewerItem(); return; }
  // Ctrl+Z (ici ou dans le dossier) : le fichier revient, et reprend sa place dans la visionneuse si elle est encore ouverte
  const list = vw.list, at = vw.i;
  pushUndo(`Corbeille : ${e.name}`, async () => {
    await undoTrash([e.path]);
    if (vw?.mode !== 'single' || vw.list !== list || viewerEl.hidden) return;
    list.splice(Math.min(at, list.length), 0, e);
    vw.i = Math.min(at, list.length - 1);
    vw.shown = null;
    stripReset();
    showViewerItem();
  });
  vw.list.splice(vw.i, 1);
  stripReset();
  if (!vw.list.length) { closeViewer(); return; }
  vw.i = Math.min(vw.i, vw.list.length - 1);
  showViewerItem();
}

function viewerTag(color, advance) {
  const e = vw.list[vw.i];
  setTag([e.path], color);
  toast(color ? `Étiquette ${color}` : 'Étiquette retirée');
  if (advance && vw.i < vw.list.length - 1) vw.i++;
  showViewerItem();
}

/** Vidéo de la visionneuse : met en pause et enregistre l'image affichée (instant exact) en PNG. */
function viewerCaptureFrame() {
  const v = viewerEl.querySelector('.vw-stage video');
  if (!v || vw?.mode !== 'single') return;
  v.pause();
  saveVideoFrames([vw.list[vw.i]], 'at', v.currentTime);
}

function viewerGo(d) {
  const n = vw.list.length;
  vw.i = Math.max(0, Math.min(n - 1, vw.i + d));
  showViewerItem();
}

/* ----- Bande de miniatures : seules ~80 miniatures autour de l'image affichée sont dans le DOM ----- */

const STRIP_SPAN = 40;
function renderStrip() {
  const strip = viewerEl.querySelector('.vw-strip');
  if (!strip || !vw) return;
  strip.hidden = !vw.strip || vw.list.length < 2;
  viewerEl.querySelector('[data-v="strip"]')?.classList.toggle('on', vw.strip);
  if (strip.hidden) return;
  const r = vw.stripRange;
  // Reconstruire seulement près des bords de la plage affichée (ou si la liste a changé)
  const inside = r && r.list === vw.list.length && vw.i >= r.from && vw.i < r.to
    && (vw.i - r.from >= 10 || r.from === 0) && (r.to - vw.i > 10 || r.to === vw.list.length);
  if (!inside) {
    const from = Math.max(0, vw.i - STRIP_SPAN), to = Math.min(vw.list.length, vw.i + STRIP_SPAN + 1);
    vw.stripRange = { from, to, list: vw.list.length };
    strip.innerHTML = vw.list.slice(from, to).map((e, k) =>
      `<button class="vw-th" data-v="goto" data-k="${from + k}" title="${esc(e.name)}"><img src="${thumbUrl(e, 88)}" alt="" loading="lazy" draggable="false"></button>`).join('');
  }
  strip.querySelector('.cur')?.classList.remove('cur');
  const cur = strip.querySelector(`[data-k="${vw.i}"]`);
  cur?.classList.add('cur');
  cur?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: inside ? 'smooth' : 'auto' });
}

/** La liste a changé (Corbeille, image ajoutée) : la bande sera reconstruite. */
const stripReset = () => { if (vw) vw.stripRange = null; };

/* ----- Plein écran (la fenêtre entière), barres masquées quand la souris ne bouge plus ----- */

async function viewerFullscreen(on) {
  const cur = await appWin.isFullscreen().catch(() => false);
  if (on === undefined) on = !cur;
  if (on !== cur) await appWin.setFullscreen(on).catch((err) => toast(cleanError(err), 'error'));
  viewerEl.classList.toggle('fs', on && !viewerEl.hidden);
  viewerEl.querySelector('[data-v="fs"]')?.classList.toggle('on', on);
  viewerIdle();
}

let vwIdleTimer = 0;
function viewerIdle() {
  viewerEl.classList.remove('idle');
  clearTimeout(vwIdleTimer);
  if (viewerEl.classList.contains('fs')) vwIdleTimer = setTimeout(() => viewerEl.classList.add('idle'), 2200);
}
viewerEl.addEventListener('pointermove', viewerIdle);

/* ----- Diaporama, fond ----- */

const SLIDE_MS = 3500;
function toggleSlideshow(on = !vw.show) {
  clearInterval(vw.show);
  vw.show = on ? setInterval(() => {
    if (!vw || viewerEl.hidden) return;
    if (vw.i >= vw.list.length - 1) { toggleSlideshow(false); toast('Fin du diaporama'); } else viewerGo(1);
  }, SLIDE_MS) : null;
  viewerEl.querySelector('[data-v="show"]')?.classList.toggle('on', !!vw.show);
  if (on) toast(`Diaporama : une image toutes les ${SLIDE_MS / 1000} s (P pour arrêter)`);
}

const VW_BGS = ['dark', 'checker', 'light'];
const VW_BG_LABELS = { dark: 'Fond sombre', checker: 'Fond en damier (transparence visible)', light: 'Fond clair' };
function cycleViewerBg() {
  const next = VW_BGS[(VW_BGS.indexOf(viewerEl.dataset.bg) + 1) % VW_BGS.length];
  viewerEl.dataset.bg = next;
  store.set('viewerBg', next);
  toast(VW_BG_LABELS[next]);
}

/* ----- Copier l'image / le prompt (aussi depuis le clic droit) ----- */

async function copyImage(e) {
  try {
    if (UPSCALE_EXT.has(e.ext)) {
      await invoke('clipboard_image', { path: e.path });
      toast('Image copiée : collez-la dans Discord, Forge, un logiciel de dessin… ou un dossier');
    } else {
      await invoke('clipboard_set', { paths: [e.path], cut: false });
      toast('Fichier copié');
    }
  } catch (err) { toast(cleanError(err), 'error'); }
}

async function copyAiField(e, field) {
  const ai = aiMeta(await invoke('image_meta', { path: e.path }).catch(() => []));
  const text = ai && (field === 'prompt' ? ai.prompt : field === 'negative' ? ai.negative : ai.raw);
  if (!text) { toast(ai ? 'Rien à copier' : 'Aucun paramètre de génération IA dans ce fichier', 'error'); return; }
  copyText(text, field === 'prompt' ? 'Prompt copié' : field === 'negative' ? 'Prompt négatif copié' : 'Paramètres copiés (à coller dans l’onglet PNG Info de Forge)');
}

/** Images créées depuis la visionneuse (agrandissement) : affichées juste après l'image d'origine. */
function viewerInsert(paths) {
  if (!vw || vw.mode !== 'single' || !paths.length) return;
  const entries = paths.map((p) => tab.items.find((x) => samePath(x.path, p))
    || { name: basename(p), path: p, ext: p.split('.').pop().toLowerCase(), kind: 'image', size: 0, modified: 0 });
  vw.list.splice(vw.i + 1, 0, ...entries);
  vw.i++;
  stripReset();
  showViewerItem();
}

/** Comparaison de 2 à 4 images avec leurs réglages de génération. */
function openCompare(list) {
  if (list.length < 2) return;
  vw = { list: [...list], mode: 'compare', cz: { s: 1, nx: 0, ny: 0 } };
  showViewerShell('compare');
  viewerEl.innerHTML = `
    <div class="vw-top"><span class="vw-title">Comparaison · ${list.length} images</span>
      <div class="vw-zoom"><button data-v="zout" title="Zoom arrière (−)">−</button><span class="vw-pct" title="Zoom commun à toutes les images"></span><button data-v="zin" title="Zoom avant (+)">+</button><button data-v="zfit" title="Ajuster (F)">Ajuster</button></div>
      <span class="grow"></span>
      ${list.length === 2 ? '<button data-v="slider" title="Superposer les deux images avec un curseur">Avant / après</button>' : ''}
      <button data-v="close" title="Fermer (Échap)">✕</button></div>
    <div class="vw-compare" style="grid-template-columns:repeat(${list.length},1fr)">
      ${list.map((e, k) => `<figure data-k="${k}"><div class="cmp-img"><img src="${assetOrThumb(e, 1024)}" alt=""></div>
        <figcaption><b>${tagDot(e)}${esc(e.name)}</b><span class="cmp-meta"></span>
        <span class="cmp-actions"><button data-v="ckeep" data-k="${k}">Garder</button><button data-v="ctrash" data-k="${k}" class="danger">Corbeille</button></span></figcaption></figure>`).join('')}
    </div>`;
  viewerEl.querySelectorAll('.cmp-img').forEach((box) => {
    box.addEventListener('pointerdown', cmpPanStart);
    box.addEventListener('dblclick', (ev) => zoomToggleReal(ev.clientX, ev.clientY, box));
    box.querySelector('img').addEventListener('load', cmpApply);
  });
  list.forEach(async (e, k) => {
    if (!AI_EXT.has(e.ext)) return;
    const ai = aiMeta(await invoke('image_meta', { path: e.path }).catch(() => []));
    const span = viewerEl.querySelector(`figure[data-k="${k}"] .cmp-meta`);
    if (!ai || !span) return;
    const pick = ['Seed', 'Model', 'Steps', 'CFG scale', 'Sampler'];
    span.innerHTML = ai.params.filter(([key]) => pick.includes(key)).map(([key, v]) => `${esc(AI_LABELS[key] || key)} : ${esc(v)}`).join('<br>');
  });
}

viewerEl.addEventListener('click', async (ev) => {
  const press = viewerBackdropPress;
  viewerBackdropPress = null;
  if (vw?.mode === 'single' && ev.detail > 0 && press?.background && !press.moved && isViewerBackdrop(ev.target)) {
    closeViewer();
    return;
  }
  // Boutons du panneau Infos (copier le prompt, le seed…) : mêmes actions que le volet d'aperçu
  const pv = ev.target.closest('[data-pv]');
  if (pv && vw?.mode === 'single') {
    previewAction(pv.dataset.pv, vw.list[vw.i], pv);
    if (pv.dataset.pv === 'same-model') closeViewer();
    return;
  }
  const b = ev.target.closest('[data-v]');
  if (!b || !vw) return;
  const k = +b.dataset.k;
  switch (b.dataset.v) {
    case 'close': closeViewer(); break;
    case 'goto': vw.i = k; showViewerItem(); break;
    case 'frame': viewerCaptureFrame(); break;
    case 'swap': sliderSwap(); break;
    case 'slider': openSlider(vw.list[0], vw.list[1]); break;
    case 'beforeafter': { const e = vw.list[vw.i]; const o = findOriginal(e, [...vw.list, ...tab.items]); if (o) openSlider(o, e, { list: vw.list, i: vw.i }); break; }
    case 'upscale': openUpscale([vw.list[vw.i]], viewerInsert); break;
    case 'copy': copyImage(vw.list[vw.i]); break;
    case 'openwith': openWith(vw.list[vw.i].path); break;
    case 'bg': cycleViewerBg(); break;
    case 'strip': vw.strip = !vw.strip; store.set('viewerStrip', vw.strip); renderStrip(); zoomApply(); break;
    case 'show': toggleSlideshow(); break;
    case 'fs': viewerFullscreen(); break;
    case 'prev': viewerGo(-1); break;
    case 'next': viewerGo(1); break;
    case 'zin': zoomAt(1.5); break;
    case 'zout': zoomAt(1 / 1.5); break;
    case 'zfit': zoomReset(); break;
    case 'zreal': zoomToggleReal(); break;
    case 'open': invoke('open_path', { path: vw.list[vw.i].path }).catch((err) => toast(cleanError(err), 'error')); break;
    case 'info': vw.info = !vw.info; store.set('viewerInfo', vw.info); showViewerItem(); break;
    case 'keep': viewerTag('vert', true); break;
    case 'tag': tagMenu([vw.list[vw.i].path]); break;
    case 'rate': ratingMenu([vw.list[vw.i].path]); break;
    case 'trash': viewerTrash(); break;
    case 'ckeep': setTag([vw.list[k].path], 'vert'); b.textContent = '✓ Gardée'; break;
    case 'ctrash': {
      const fig = b.closest('figure');
      const img = fig.querySelector('img');
      const src = img.src;
      img.removeAttribute('src');
      await releaseHandles();
      try {
        const gone = vw.list[k];
        if (await invoke('trash_paths', { paths: [gone.path] })) img.src = src;
        else {
          fig.classList.add('gone');
          pushUndo(`Corbeille : ${gone.name}`, async () => {
            await undoTrash([gone.path]);
            if (fig.isConnected) { fig.classList.remove('gone'); img.src = src; }
          });
        }
      } catch (err) { img.src = src; toast(cleanError(err), 'error'); }
      break;
    }
  }
});

// Molette : zoom sur le curseur (Maj + molette, ou vidéo : image précédente / suivante)
let vwWheel = 0;
viewerEl.addEventListener('wheel', (ev) => {
  if (vw?.mode === 'compare') {
    const box = ev.target.closest('.cmp-img');
    if (!box || !ev.deltaY) return;
    ev.preventDefault();
    cmpZoomAt(Math.exp(-ev.deltaY * (ev.deltaMode === 1 ? 33 : 1) * (ev.ctrlKey ? 0.01 : 0.0018)), ev.clientX, ev.clientY, box);
    return;
  }
  if (vw?.mode === 'slider') {
    if (!ev.deltaY) return;
    ev.preventDefault();
    sliderZoomAt(Math.exp(-ev.deltaY * (ev.deltaMode === 1 ? 33 : 1) * (ev.ctrlKey ? 0.01 : 0.0018)), ev.clientX, ev.clientY);
    return;
  }
  if (!vw || vw.mode !== 'single' || ev.target.closest('.vw-info, video')) return;
  ev.preventDefault();
  const dy = (ev.deltaY || ev.deltaX) * (ev.deltaMode === 1 ? 33 : 1);
  if (zoomImg() && !ev.shiftKey) {
    if (ev.deltaY) zoomAt(Math.exp(-dy * (ev.ctrlKey ? 0.01 : 0.0018)), ev.clientX, ev.clientY);
    return;
  }
  const now = performance.now();
  if (now - vwWheel < 90 || Math.abs(dy) < 4) return;
  vwWheel = now;
  viewerGo(dy > 0 ? 1 : -1);
}, { passive: false });

// Clavier de la visionneuse (prioritaire sur le reste de l'application)
document.addEventListener('keydown', (ev) => {
  if (viewerEl.hidden || !vw || !modal.hidden) return; // une fenêtre (agrandir…) garde son clavier
  if (!els.menu.hidden && ev.key !== 'Escape') return;
  ev.stopImmediatePropagation();
  ev.preventDefault();
  viewerIdle();
  if (ev.key === 'Escape') {
    if (!els.menu.hidden) hideMenu();
    else if (viewerEl.classList.contains('fs')) viewerFullscreen(false);
    else closeViewer();
    return;
  }
  if (ev.key === 'F11') { viewerFullscreen(); return; }
  if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key.toLowerCase() === 'z') { undoLast(); return; } // image envoyée à la Corbeille
  if (vw.mode === 'single' && (ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'c') {
    if (!ev.shiftKey && textSelectionHere()) return; // texte sélectionné (prompt affiché) : copié par le moteur web (1.25.4)
    const e = vw.list[vw.i];
    if (ev.shiftKey) copyAiField(e, 'prompt'); else copyImage(e);
    return;
  }
  if (vw.mode === 'slider' && !ev.ctrlKey && !ev.metaKey) {
    if (ev.key === '+' || ev.key === '=') zoomAt(1.5);
    else if (ev.key === '-' || ev.key === '_') zoomAt(1 / 1.5);
    else if (ev.key.toLowerCase() === 'f') zoomReset();
    else if (ev.key.toLowerCase() === 's') sliderSwap();
    return;
  }
  if (vw.mode === 'compare' && !ev.ctrlKey && !ev.metaKey) {
    if (ev.key === '+' || ev.key === '=') zoomAt(1.5);
    else if (ev.key === '-' || ev.key === '_') zoomAt(1 / 1.5);
    else if (ev.key.toLowerCase() === 'f') zoomReset();
    return;
  }
  if (vw.mode !== 'single') return;
  if (ev.altKey && /^[0-5]$/.test(ev.key)) setRating([vw.list[vw.i].path], +ev.key);
  else if (ev.key === ' ' && viewerEl.querySelector('.vw-stage video')) { const v = viewerEl.querySelector('.vw-stage video'); if (v.paused) v.play().catch(() => {}); else v.pause(); } // vidéo : pause / lecture
  else if (ev.key === 'ArrowRight' || ev.key === ' ') viewerGo(1);
  else if (ev.key === 'ArrowLeft') viewerGo(-1);
  else if (ev.key === 'ArrowDown' || ev.key === 'PageDown') viewerGo(1);
  else if (ev.key === 'ArrowUp' || ev.key === 'PageUp' || ev.key === 'Backspace') viewerGo(-1);
  else if (ev.key === 'Enter') viewerEl.querySelector('[data-v="open"]')?.click();
  else if (ev.ctrlKey || ev.metaKey) { /* pas de lettre seule avec Ctrl */ }
  else if (ev.key === '+' || ev.key === '=') zoomAt(1.5);
  else if (ev.key === '-' || ev.key === '_') zoomAt(1 / 1.5);
  else if (ev.key.toLowerCase() === 'f') zoomReset();
  else if (ev.key.toLowerCase() === 'z') zoomToggleReal();
  else if (ev.key === 'Home') viewerGo(-1e9);
  else if (ev.key === 'End') viewerGo(1e9);
  else if (ev.key === 'Delete') viewerTrash();
  else if (ev.key.toLowerCase() === 'g') viewerTag('vert', true);
  else if (ev.key.toLowerCase() === 'u') { if (UPSCALE_EXT.has(vw.list[vw.i].ext)) openUpscale([vw.list[vw.i]], viewerInsert); }
  else if (ev.key.toLowerCase() === 'b') cycleViewerBg();
  else if (ev.key.toLowerCase() === 't') viewerEl.querySelector('[data-v="strip"]').click();
  else if (ev.key.toLowerCase() === 'p') toggleSlideshow();
  else if (ev.key.toLowerCase() === 'o') openWith(vw.list[vw.i].path);
  else if (ev.key.toLowerCase() === 's') viewerCaptureFrame();
  else if (ev.key.toLowerCase() === 'a') viewerEl.querySelector('[data-v="beforeafter"]:not([hidden])')?.click();
  else if (ev.key.toLowerCase() === 'i') { vw.info = !vw.info; store.set('viewerInfo', vw.info); showViewerItem(); }
  else if (/^[1-6]$/.test(ev.key)) viewerTag(TAG_NAMES[+ev.key - 1], false);
  else if (ev.key === '0') viewerTag(null, false);
}, true);

/* ---------------- Fenêtres larges (analyse, doublons, renommage) ---------------- */

function openWideModal(html, onClose) {
  openModal(html, (r) => { modalBox.classList.remove('wide'); onClose?.(r); });
  modalBox.classList.add('wide');
}

const SPINNER = '<span class="spinner"></span>';

/* ----- Analyse de l'espace disque ----- */

function openDiskUsage(startPath) {
  let current = startPath;
  let token = 0;
  let cancelled = false;
  openWideModal(`
    <h2>Analyse de l’espace</h2>
    <div class="du-path"></div>
    <div class="du-body"></div>
    <div class="foot">
      <button class="btn" data-du="rescan">Réanalyser</button>
      <div style="display:flex;gap:8px"><button class="btn" data-du="open">Ouvrir ce dossier</button><button class="btn primary" data-du="close">Fermer</button></div>
    </div>`, () => invoke('cancel_scan').catch(() => {}));
  const pathEl = modalBox.querySelector('.du-path');
  const body = modalBox.querySelector('.du-body');

  const load = async (p) => {
    current = p;
    cancelled = false;
    const my = ++token;
    const par = parentOf(p);
    pathEl.innerHTML = `<button class="btn" data-du="up" ${par && par !== HOME ? '' : 'disabled'}>↑ Dossier parent</button><span>${esc(p)}</span>`;
    body.innerHTML = `<div class="du-loading">${SPINNER} Analyse en cours… <button class="btn" data-du="cancel">Annuler</button></div>`;
    const t0 = performance.now();
    let rows;
    try { rows = await invoke('dir_sizes', { path: p }); }
    catch (err) { body.textContent = cleanError(err); return; }
    if (my !== token || modal.hidden) return;
    const total = rows.reduce((s, r) => s + r.size, 0);
    const files = rows.reduce((s, r) => s + r.files, 0);
    const max = rows[0]?.size || 1;
    body.innerHTML =
      `<div class="du-sum">${cancelled ? '<b>Analyse annulée : résultats partiels.</b> ' : ''}<b>${fmtSize(total)}</b> · ${plural(files, 'fichier')} · ${((performance.now() - t0) / 1000).toFixed(1)} s</div>` +
      '<div class="du-list">' + rows.slice(0, 400).map((r) =>
        `<div class="du-row${r.is_dir ? ' dir' : ''}" data-p="${esc(r.path)}" data-dir="${r.is_dir}" title="${esc(r.path)}">
          <span class="du-name">${r.is_dir ? ICON_FOLDER : fileIcon(prepare([{ name: r.name, is_dir: false }])[0])}<span>${esc(r.name)}</span></span>
          <span class="du-bar"><i style="width:${(r.size / max * 100).toFixed(1)}%"></i></span>
          <span class="du-size">${fmtSize(r.size)}</span>
          <span class="du-pct">${total ? (r.size / total * 100).toFixed(1) : '0'} %</span>
        </div>`).join('') + '</div>';
  };

  modalBox.onclick = async (ev) => {
    const act = ev.target.closest('[data-du]')?.dataset.du;
    const row = ev.target.closest('.du-row');
    if (act === 'close') closeModal();
    else if (act === 'cancel') { cancelled = true; invoke('cancel_scan'); }
    else if (act === 'up') load(parentOf(current));
    else if (act === 'open') { closeModal(); navigate(current); }
    else if (act === 'rescan') { await invoke('clear_size_cache'); load(current); }
    else if (row) {
      if (row.dataset.dir === 'true') load(row.dataset.p);
      else { const p = row.dataset.p; closeModal(); await navigate(parentOf(p)); selectPath(p); }
    }
  };
  load(startPath);
}

/* ----- Doublons ----- */

async function openDuplicates(path) {
  openWideModal(`
    <h2>Doublons</h2>
    <p class="lead">${esc(path)} <span style="opacity:.7">(sous-dossiers compris, fichiers de plus de 1 Ko)</span></p>
    <div class="dup-body"><div class="du-loading">${SPINNER} Recherche des fichiers identiques… <button class="btn" data-dup="cancel">Annuler</button></div></div>
    <div class="foot"><span class="dup-sum"></span>
      <div style="display:flex;gap:8px"><button class="btn danger" data-dup="trash" disabled>Envoyer la sélection à la Corbeille</button><button class="btn primary" data-dup="close">Fermer</button></div></div>`,
  () => invoke('cancel_scan').catch(() => {}));
  const body = modalBox.querySelector('.dup-body');
  const sum = modalBox.querySelector('.dup-sum');
  const trashBtn = modalBox.querySelector('[data-dup="trash"]');
  let armed = false;

  modalBox.onclick = async (ev) => {
    const act = ev.target.closest('[data-dup]')?.dataset.dup;
    const link = ev.target.closest('[data-reveal]');
    if (act === 'close') closeModal();
    else if (act === 'cancel') invoke('cancel_scan');
    else if (link) { const p = link.dataset.reveal; closeModal(); await navigate(parentOf(p)); selectPath(p); }
    else if (act === 'trash') {
      const paths = [...modalBox.querySelectorAll('.dup-file input:checked')].map((c) => c.value);
      if (!paths.length) return;
      if (!armed) { armed = true; trashBtn.textContent = `Confirmer : ${plural(paths.length, 'fichier')} à la Corbeille`; return; }
      try {
        await releaseHandles();
        if (await invoke('trash_paths', { paths })) { toast('Opération annulée'); return; }
        toast(`${plural(paths.length, 'doublon')} envoyé${paths.length > 1 ? 's' : ''} à la Corbeille (Ctrl+Z pour annuler)`);
        pushUndo(`Corbeille : ${plural(paths.length, 'doublon')}`, () => undoTrash(paths));
        closeModal();
        refresh();
      } catch (err) { toast(cleanError(err), 'error'); }
    }
  };
  modalBox.onchange = () => {
    armed = false;
    const checked = [...modalBox.querySelectorAll('.dup-file input:checked')];
    const bytes = checked.reduce((s, c) => s + +c.dataset.size, 0);
    sum.textContent = `${plural(checked.length, 'fichier')} sélectionné${checked.length > 1 ? 's' : ''} · ${fmtSize(bytes)} récupérables`;
    trashBtn.disabled = !checked.length;
    trashBtn.textContent = 'Envoyer la sélection à la Corbeille';
  };

  let groups;
  try { groups = await invoke('find_duplicates', { path }); }
  catch (err) { body.textContent = cleanError(err); return; }
  if (modal.hidden) return;
  if (!groups.length) { body.innerHTML = '<p class="lead">Aucun doublon trouvé. 🎉</p>'; return; }
  body.innerHTML = `<p class="lead">${plural(groups.length, 'groupe')} de fichiers identiques. Le plus ancien de chaque groupe est conservé par défaut.</p>` +
    groups.slice(0, 300).map((g) =>
      `<div class="dup-group"><div class="dup-head">${fmtSize(g[0].size)} × ${g.length}</div>` +
      g.map((f, k) => `<label class="dup-file"><input type="checkbox" value="${esc(f.path)}" data-size="${f.size}" ${k ? 'checked' : ''}>
        <span class="dup-path" data-reveal="${esc(f.path)}" title="Afficher dans Kane">${esc(f.path)}</span><span class="dup-date">${f.modified ? dateFmt.format(f.modified) : ''}</span></label>`).join('') +
      '</div>').join('');
  modalBox.onchange();
}

/* ----- Renommage en lot ----- */

function openBatchRename() {
  if (blockedVirtual()) return;
  const sel = selectedEntries();
  if (sel.length < 2) { renameSelection(); return; }
  const st = { mode: 'num', base: 'Image', start: 1, pad: 3, sep: '_', find: '', repl: '', caseMode: 'lower', keepExt: true };
  openWideModal(`
    <h2>Renommer ${sel.length} éléments</h2>
    <fieldset><legend>Méthode</legend>
      <label class="opt"><input type="radio" name="mode" value="num" checked> Numéroter (Image_001, Image_002…)</label>
      <label class="opt"><input type="radio" name="mode" value="replace"> Rechercher et remplacer</label>
      <label class="opt"><input type="radio" name="mode" value="case"> Changer la casse</label>
    </fieldset>
    <fieldset class="br-opts"></fieldset>
    <label class="opt"><input type="checkbox" name="keepExt" checked> Conserver les extensions</label>
    <div class="br-preview"></div>
    <div class="foot"><span class="br-msg"></span>
      <div style="display:flex;gap:8px"><button class="btn" data-br="cancel">Annuler</button><button class="btn primary" data-br="apply">Renommer</button></div></div>`);
  const opts = modalBox.querySelector('.br-opts');
  const preview = modalBox.querySelector('.br-preview');
  const msg = modalBox.querySelector('.br-msg');

  const optHtml = {
    num: () => `<legend>Numérotation</legend><div class="br-grid">
      <label>Nom<input type="text" name="base" value="${esc(st.base)}"></label>
      <label>Séparateur<input type="text" name="sep" value="${esc(st.sep)}"></label>
      <label>Début<input type="number" name="start" value="${st.start}" min="0"></label>
      <label>Chiffres<input type="number" name="pad" value="${st.pad}" min="1" max="8"></label></div>`,
    replace: () => `<legend>Rechercher / remplacer</legend><div class="br-grid">
      <label>Rechercher<input type="text" name="find" value="${esc(st.find)}"></label>
      <label>Remplacer par<input type="text" name="repl" value="${esc(st.repl)}"></label></div>`,
    case: () => `<legend>Casse</legend>
      <label class="opt"><input type="radio" name="caseMode" value="lower" ${st.caseMode === 'lower' ? 'checked' : ''}> minuscules</label>
      <label class="opt"><input type="radio" name="caseMode" value="upper" ${st.caseMode === 'upper' ? 'checked' : ''}> MAJUSCULES</label>
      <label class="opt"><input type="radio" name="caseMode" value="title" ${st.caseMode === 'title' ? 'checked' : ''}> Première Lettre En Majuscule</label>`,
  };

  const newName = (e, k) => {
    const hasExt = st.keepExt && !e.is_dir && e.ext;
    const ext = hasExt ? e.name.slice(-(e.ext.length + 1)) : '';
    const stem = hasExt ? e.name.slice(0, -ext.length) : e.name;
    let s = stem;
    if (st.mode === 'num') s = `${st.base}${st.sep}${String(+st.start + k).padStart(+st.pad || 1, '0')}`;
    else if (st.mode === 'replace' && st.find) s = stem.replace(new RegExp(st.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), st.repl);
    else if (st.mode === 'case') s = st.caseMode === 'lower' ? stem.toLowerCase() : st.caseMode === 'upper' ? stem.toUpperCase()
      : stem.toLowerCase().replace(/(^|[\s_\-.])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
    return s + ext;
  };

  const update = () => {
    const names = sel.map(newName);
    const dupes = new Set(names.filter((n, k) => names.findIndex((x) => x.toLowerCase() === n.toLowerCase()) !== k));
    // Nom vide (« .png »), caractère interdit par Windows ou point / espace final : refusé avant d'essayer
    const invalid = (n) => !n.replace(/\.[^.]*$/, '').trim() || /[\\/:*?"<>|]/.test(n) || /[. ]$/.test(n);
    const bad = new Set(names.filter((n, k) => n !== sel[k].name && invalid(n)));
    preview.innerHTML = sel.slice(0, 200).map((e, k) =>
      `<div class="br-row${names[k] === e.name ? ' same' : ''}${dupes.has(names[k]) || bad.has(names[k]) ? ' bad' : ''}"><span>${esc(e.name)}</span><span>→</span><span>${esc(names[k])}</span></div>`).join('');
    const changed = names.filter((n, k) => n !== sel[k].name).length;
    msg.textContent = dupes.size ? 'Plusieurs éléments auraient le même nom'
      : bad.size ? 'Nom vide ou caractère interdit (\\ / : * ? " < > |)' : `${plural(changed, 'élément')} à renommer`;
    modalBox.querySelector('[data-br="apply"]').disabled = !!dupes.size || !!bad.size || !changed;
    return names;
  };

  const showOpts = () => { opts.innerHTML = optHtml[st.mode](); update(); };
  modalBox.oninput = (ev) => {
    const el = ev.target;
    if (el.name === 'mode') { st.mode = el.value; showOpts(); return; }
    if (el.name === 'keepExt') st.keepExt = el.checked;
    else if (el.name in st) st[el.name] = el.value;
    update();
  };
  modalBox.onclick = async (ev) => {
    const act = ev.target.closest('[data-br]')?.dataset.br;
    if (act === 'cancel') closeModal();
    if (act !== 'apply') return;
    const names = update();
    const shown = sel.map((e, k) => [e.path, names[k]]).filter(([p, n]) => basename(p) !== n);
    const pairs = [...shown, ...companionPairs(shown)]; // fichiers voisins des modèles d'IA (kaneos.js)
    try {
      const out = await invoke('rename_batch', { pairs });
      pairs.forEach(([from], k) => moveTag(from, out[k]));
      // Un fichier ouvert ailleurs ne se renomme pas : il garde son nom, les autres sont faits
      const stuck = pairs.filter(([from], k) => samePath(out[k], from)).map(([from]) => basename(from));
      if (stuck.length) toast(`${plural(stuck.length, 'élément')} non renommé${stuck.length > 1 ? 's' : ''} (utilisé${stuck.length > 1 ? 's' : ''} par un autre programme ?) : ${stuck.slice(0, 3).join(', ')}`, 'error');
      pushUndo(`Renommage en lot (${shown.length})`, async () => {
        await invoke('rename_batch', { pairs: out.map((np, k) => [np, basename(pairs[k][0])]) });
        out.forEach((np, k) => moveTag(np, pairs[k][0]));
      });
      tab.selected = new Set(out.slice(0, shown.length));
      closeModal();
      toast(`${plural(shown.length, 'élément')} renommé${shown.length > 1 ? 's' : ''}`);
      refresh();
    } catch (err) { msg.textContent = cleanError(err); }
  };
  showOpts();
}

/* ---------------- Réseau : bascule Ethernet / Wi-Fi ---------------- */

const NET_ICONS = {
  ethernet: '<svg viewBox="0 0 24 24"><rect x="3" y="14" width="18" height="6" rx="1.5"/><path d="M7 14v-3h10v3M12 11V4M7 17h.01M11 17h.01M15 17h.01"/></svg>',
  wifi: '<svg viewBox="0 0 24 24"><path d="M2 8.5a15 15 0 0 1 20 0M5 12a10 10 0 0 1 14 0M8.5 15.5a5 5 0 0 1 7 0M12 19h.01"/></svg>',
  off: '<svg viewBox="0 0 24 24"><path d="M2 8.5a15 15 0 0 1 20 0M5 12a10 10 0 0 1 14 0M12 19h.01M3 3l18 18"/></svg>',
};

function netState() {
  const up = (a) => a.status === 'Up';
  const eth = netAdapters.filter((a) => a.kind === 'ethernet');
  const wifi = netAdapters.filter((a) => a.kind === 'wifi');
  const active = eth.find(up) ? 'ethernet' : wifi.find(up) ? 'wifi' : null;
  return { eth, wifi, active, current: (active === 'ethernet' ? eth.find(up) : wifi.find(up)) || null };
}

/** Nature de la carte, lisible : « Wi-Fi », « Ethernet USB », « Ethernet ». */
function adapterKind(a) {
  if (a.kind === 'wifi') return 'Wi-Fi';
  return /usb/i.test(a.description) ? 'Ethernet USB' : 'Ethernet';
}
const ADAPTER_STATUS = { Up: 'connectée', Disconnected: 'non connectée', Disabled: 'désactivée', 'Not Present': 'absente (débranchée)' };

function renderNetwork() {
  const btn = $('net-btn');
  if (!btn) return; // le bouton du bas a été retiré : le choix de la carte est dans le menu du logo « Kane Explorer »
  const { active } = netState();
  const up = netAdapters.filter((a) => a.status === 'Up');
  btn.hidden = false; // toujours visible, même si aucune carte n'est détectée
  btn.innerHTML = `${NET_ICONS[active || 'off']}<span class="net-text"><span>${up.length ? esc(up.map(adapterKind).filter((k, i, l) => l.indexOf(k) === i).join(' + ')) : 'Hors ligne'}</span>` +
    `<small>${esc(up.map((a) => a.name).join(', ') || (netAdapters.length ? 'Cliquer pour basculer' : 'Lecture des cartes…'))}</small></span><svg class="net-swap" viewBox="0 0 24 24"><path d="M7 7h12l-3-3M17 17H5l3 3"/></svg>`;
  btn.title = netAdapters.map((a) => `${a.name} — ${a.description} (${adapterKind(a)}) : ${ADAPTER_STATUS[a.status] || a.status}`).join('\n');
}

// Get-NetAdapter passe par PowerShell (~0,7 s, ~60 Mo) : lu seulement quand le menu du logo va servir, gardé 30 s.
let netLoadedAt = 0, netLoading = null;
function loadNetwork(force = false) {
  if (netLoading) return netLoading;
  if (!force && Date.now() - netLoadedAt < 30000) return Promise.resolve();
  netLoading = invoke('network_adapters').then((list) => {
    if (list && (list.length || !netAdapters.length)) netAdapters = list;
    netLoadedAt = Date.now();
  }).catch(() => {}).finally(() => { netLoading = null; renderNetwork(); });
  return netLoading;
}

async function switchNetwork(target) {
  const [action, name] = target.includes(':') ? target.split(/:(.*)/s) : [target, ''];
  const others = netAdapters.filter((a) => a.name !== name).map((a) => `« ${a.name} »`).join(', ');
  const text = {
    only: `Utiliser uniquement « ${name} » ? ${others ? `${others} ${netAdapters.length > 2 ? 'seront désactivées' : 'sera désactivée'}.` : ''}`,
    enable: `Activer la carte « ${name} » ?`,
    disable: `Désactiver la carte « ${name} » ?`,
    all: 'Activer toutes les cartes réseau ?',
  }[action] || 'Basculer le réseau ?';
  if (!(await confirmDialog(`${text} Windows va demander l’autorisation administrateur.`, 'Confirmer', false))) return;
  try {
    await invoke('network_switch', { target });
    toast('Bascule en cours… (quelques secondes)');
  } catch (err) { toast(cleanError(err), 'error'); }
}

function networkMenuItems() {
  // Une entrée par carte disponible (Wi-Fi, Ethernet, adaptateur USB branché...)
  const ico = (a) => (a.kind === 'wifi' ? '📶' : '🔌');
  const items = netAdapters.map((a) => {
    const alone = a.status === 'Up' && netAdapters.every((b) => b === a || b.status === 'Disabled');
    return {
      label: `${ico(a)} Utiliser uniquement « ${esc(a.name)} » <small style="color:var(--muted)">${adapterKind(a)} · ${ADAPTER_STATUS[a.status] || a.status}</small>`,
      disabled: alone,
      run: () => switchNetwork(`only:${a.name}`),
    };
  });
  const toggles = netAdapters.map((a) => a.status === 'Disabled'
    ? { label: `Activer « ${esc(a.name)} »`, run: () => switchNetwork(`enable:${a.name}`) }
    : { label: `Désactiver « ${esc(a.name)} »`, run: () => switchNetwork(`disable:${a.name}`) });
  return [
    ...items,
    { label: 'Activer toutes les cartes', disabled: netAdapters.every((a) => a.status !== 'Disabled'), run: () => switchNetwork('all') },
    '-',
    ...toggles,
    '-',
    { label: 'Paramètres réseau de Windows', run: () => winCall('open_path', { path: 'ms-settings:network' }) },
  ];
}

/* ---------------- Dépannage : reprendre la main ---------------- */

/** Recharge cette fenêtre (onglets conservés) : remet l'interface à zéro si quelque chose est resté coincé. */
function unstick() {
  try { if (isMainWindow) saveTabs(); } catch { /* ignoré */ }
  location.reload();
}

/** Relance complètement Kane (nouveau processus) : utile si le moteur lui-même ne répond plus. */
function restartKane() {
  try { if (isMainWindow) saveTabs(); } catch { /* ignoré */ }
  invoke('restart_app').catch(() => toast('Utilisez Ctrl+Maj+F12 pour redémarrer Kane', 'error'));
}

// Un dossier qui met plus de 6 s à s'ouvrir (lecteur réseau, disque qui se réveille, OneDrive…) : proposer de reprendre la main
let stuckToast = null;
setInterval(() => {
  const slow = [...pendingCalls.values()].find((c) => Date.now() - c.at > 6000);
  if (!slow) { stuckToast?.remove(); stuckToast = null; return; }
  if (stuckToast?.isConnected) return;
  stuckToast = document.createElement('div');
  stuckToast.className = 'toast update';
  stuckToast.innerHTML = `<b>Kane attend une réponse de Windows</b><small>${esc(slow.path ? basename(slow.path) || slow.path : slow.cmd)} met du temps à répondre (lecteur lent, réseau, OneDrive…).</small>` +
    '<div class="row-btns"><button class="btn primary" data-s="unstick">Débloquer</button><button class="btn" data-s="restart">Redémarrer Kane</button><button class="btn" data-s="wait">Attendre</button></div>';
  stuckToast.onclick = (ev) => {
    const b = ev.target.closest('[data-s]');
    if (!b) return;
    if (b.dataset.s === 'unstick') unstick();
    else if (b.dataset.s === 'restart') restartKane();
    else { stuckToast.remove(); for (const c of pendingCalls.values()) c.at = Infinity; } // ne plus avertir pour ces appels
  };
  els.toasts.append(stuckToast);
}, 2000);

/* L'astuce : un clic sur « Kane Explorer » (logo, en haut de la barre latérale) ouvre un menu caché :
   le choix de la carte réseau, sans quitter le dossier ouvert, et quelques outils peu conventionnels. */
document.querySelector('.sidebar .brand').addEventListener('mouseenter', () => loadNetwork()); // lecture anticipée au survol
document.querySelector('.sidebar .brand').addEventListener('click', async () => {
  const r = document.querySelector('.sidebar .brand').getBoundingClientRect();
  if (!netLoadedAt) await loadNetwork(); // premier menu : attendre la liste des cartes
  else loadNetwork(); // état à jour pour la prochaine ouverture
  showMenu(r.left + 10, r.bottom + 2, [
    { label: '<b>Dépannage</b>', disabled: true },
    { label: 'Débloquer l’affichage', kbd: 'Ctrl+Maj+F5', run: unstick },
    { label: 'Redémarrer Kane', kbd: 'Ctrl+Maj+F12', run: restartKane },
    { label: 'Quitter complètement Kane', run: () => { try { if (isMainWindow) saveTabs(); } catch {} invoke('quit_app').catch(() => {}); } },
    { label: 'Journal de démarrage', run: () => invoke('startup_log').then((path) => invoke('open_path', { path })).catch((err) => toast(cleanError(err), 'error')) },
    '-',
    { label: '<b>Carte réseau</b>', disabled: true },
    ...networkMenuItems(),
    '-',
    { label: '<b>Disques &amp; Outils Windows</b>', disabled: true },
    { label: 'Gestion des disques (diskmgmt.msc)', run: () => invoke('open_system_tool', { tool: 'diskmgmt', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
    { label: 'Retirer un périphérique en toute sécurité…', run: () => invoke('open_system_tool', { tool: 'hotplug', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
    { label: 'Nettoyage de disque', run: () => invoke('open_system_tool', { tool: 'cleanmgr', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
    { label: 'Gestionnaire de périphériques', run: () => invoke('open_system_tool', { tool: 'devmgmt', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
    { label: 'Gestionnaire des tâches', run: () => invoke('open_system_tool', { tool: 'taskmgr', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
    { label: 'Panneau de configuration', run: () => invoke('open_system_tool', { tool: 'control', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
    '-',
    { label: '<b>Outils</b>', disabled: true },
    { label: 'Palette de commandes', kbd: 'Ctrl+K', run: () => paletteOpen() },
    { label: 'Sessions d’onglets…', run: openSessionsManager },
    { label: 'Nouvelle fenêtre', kbd: 'Ctrl+N', run: () => winCall('new_window', { path: tab.path }) },
    { label: 'Options des dossiers…', kbd: 'Ctrl+,', run: openOptions },
  ]);
});

// Carte branchée / débranchée / activée : mise à jour automatique (signal envoyé par Kane)
window.__TAURI__.event.listen('network-changed', () => { if (netLoadedAt) setTimeout(() => loadNetwork(true), 800); });
// Lecteur branché ou retiré : barre latérale et accueil se mettent à jour tout seuls
window.__TAURI__.event.listen('drives-changed', async () => {
  await loadSidebar();
  if (tab?.path === HOME) render();
  else if (/^[A-Za-z]:/.test(tab?.path || '') && !(await invoke('path_states', { paths: [tab.path.slice(0, 3)] }))[0]) navigate(HOME);
});

/* ---------------- Glisser-déposer entre fenêtres : voir où l'on dépose ---------------- */

const myLabel = window.__TAURI__.window.getCurrentWindow().label;
const WIN_KEY = 'kane.win.';

let lastWinPub = { path: '', title: '', t: 0 };
/** Chaque fenêtre publie son dossier courant (stockage partagé entre fenêtres Kane). */
function publishWindow() {
  const path = tab.path, title = tabTitle(tab), now = Date.now();
  if (path === lastWinPub.path && title === lastWinPub.title && now - lastWinPub.t < 12000) return;
  lastWinPub = { path, title, t: now };
  try { localStorage.setItem(WIN_KEY + myLabel, JSON.stringify(lastWinPub)); }
  catch { /* stockage indisponible */ }
}
window.addEventListener('beforeunload', () => { try { localStorage.removeItem(WIN_KEY + myLabel); } catch { /* ignoré */ } });

function otherWindows() {
  const out = [];
  try {
    for (let k = 0; k < localStorage.length; k++) {
      const key = localStorage.key(k);
      if (!key.startsWith(WIN_KEY) || key === WIN_KEY + myLabel) continue;
      const w = JSON.parse(localStorage.getItem(key));
      if (w && Date.now() - w.t < 20000 && w.path !== HOME) out.push({ label: key.slice(WIN_KEY.length), ...w });
    }
  } catch { /* ignoré */ }
  return out;
}

const dragBar = Object.assign(document.createElement('div'), { className: 'drag-bar', hidden: true });
const dropHint = Object.assign(document.createElement('div'), { className: 'drop-hint', hidden: true });
document.body.append(dragBar, dropHint);

/** Pendant un glisser depuis Kane : pastilles vers les autres fenêtres Kane ouvertes. */
function showDragBar() {
  const wins = otherWindows();
  // Le Bureau est souvent caché sous les fenêtres : on peut y déposer directement
  const desktop = shared.places.find((p) => p.kind === 'desktop');
  const chips = wins.map((w) => `<div class="drag-chip" data-label="${esc(w.label)}" data-path="${esc(w.path)}">${ICON_FOLDER}<span>${esc(w.title)}</span></div>`);
  if (desktop && !samePath(desktop.path, tab.path)) {
    chips.push(`<div class="drag-chip" data-label="" data-path="${esc(desktop.path)}"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg><span>Bureau</span></div>`);
  }
  if (!chips.length) return;
  dragBar.innerHTML = '<span class="drag-bar-title">Déposer dans :</span>' + chips.join('');
  dragBar.hidden = false;
}
function hideDragBar() { dragBar.hidden = true; dropHint.hidden = true; }

let dragPaths = [];
let raiseTimer = 0;
let springTab = null;
let springTimer = 0;
let chipOver = null;

const raiseWindow = (label, activate = false) => invoke('raise_window', { label, activate }).catch(() => {});

/** Dossier temporaire de Windows (drop_guard) : 7-Zip, WinRAR… y extraient ce qu'on glisse depuis eux. */
let winTemp = '';
const fromWindowsTemp = (paths) => !!winTemp && paths.length > 0 && paths.every((p) => p.toLowerCase().startsWith(winTemp));

/** Étiquette près du curseur : « Déplacer vers … » / « Copier vers … ». */
function showDropHint(x, y, dest, name) {
  if (!dest || !dragPaths.length) { dropHint.hidden = true; return; }
  if (dest === TRASH) { // Corbeille (trash.js)
    dropHint.innerHTML = '<b>Envoyer à la Corbeille</b><small>Ctrl+Z pour annuler</small>';
    dropHint.classList.remove('muted');
    dropHint.style.left = Math.min(x + 18, innerWidth - 260) + 'px';
    dropHint.style.top = Math.min(y + 20, innerHeight - 50) + 'px';
    dropHint.hidden = false;
    return;
  }
  const drive = (p) => p.slice(0, 2).toLowerCase();
  const move = !fromWindowsTemp(dragPaths) && dragPaths.every((p) => drive(p) === drive(dest));
  const same = move && dragPaths.every((p) => samePath(parentOf(p) || '', dest));
  dropHint.innerHTML = same
    ? '<span>Déjà dans ce dossier</span>'
    : `<b>${move ? 'Déplacer' : 'Copier'}</b> vers « ${esc(name || basename(dest) || dest)} »<small>${move ? 'Ctrl = copier' : 'Maj = déplacer'}</small>`;
  dropHint.classList.toggle('muted', same);
  dropHint.style.left = Math.min(x + 18, innerWidth - 260) + 'px';
  dropHint.style.top = Math.min(y + 20, innerHeight - 50) + 'px';
  dropHint.hidden = false;
}

window.__TAURI__.webview.getCurrentWebview().onDragDropEvent((ev) => {
  const p = ev.payload;
  if (p.type === 'enter') {
    dragPaths = p.paths || [];
    // Le glisser arrive sur cette fenêtre : elle passe devant après un court instant
    clearTimeout(raiseTimer);
    raiseTimer = setTimeout(() => raiseWindow(myLabel), 350);
  }
  if (p.type === 'leave') {
    clearTimeout(raiseTimer);
    dropHint.hidden = true;
    chipOver?.classList.remove('hover');
    chipOver = null;
    return;
  }
  const x = p.position.x / devicePixelRatio;
  const y = p.position.y / devicePixelRatio;
  const chip = document.elementFromPoint(x, y)?.closest('.drag-chip');
  if (chip !== chipOver) {
    chipOver?.classList.remove('hover');
    chipOver = chip;
    chip?.classList.add('hover');
    // Survol d'une pastille : la fenêtre correspondante s'affiche
    if (chip?.dataset.label) { clearTimeout(raiseTimer); raiseTimer = setTimeout(() => raiseWindow(chip.dataset.label), 500); }
  }
  if (p.type === 'drop') {
    clearTimeout(raiseTimer);
    dropHint.hidden = true;
    if (chip) {
      dropInto(p.paths, chip.dataset.path);
      if (chip.dataset.label) raiseWindow(chip.dataset.label, true);
    } else raiseWindow(myLabel, true);
    hideDragBar();
    return;
  }
  if (chip) { showDropHint(x, y, chip.dataset.path, chip.textContent); return; }
  // Survol prolongé d'un onglet : il s'ouvre, pour déposer précisément dans un de ses dossiers
  const tabEl = document.elementFromPoint(x, y)?.closest('.tab');
  if (tabEl !== springTab) {
    clearTimeout(springTimer);
    springTab = tabEl;
    if (tabEl) springTimer = setTimeout(() => { const t = tabs.find((v) => v.id === +tabEl.dataset.id); if (t && t !== tab) switchTab(t); }, 700);
  }
  const target = dropTargetAt(x, y);
  showDropHint(x, y, target?.path, target ? (target.path === tab.path ? tabTitle(tab) : basename(target.path)) : '');
});

/* ---------------- Mises à jour ---------------- */

let updateInfo = null;

/** Vérifie s'il existe une nouvelle version (silencieux si `quiet`). */
async function checkForUpdate(quiet = false) {
  try {
    updateInfo = await invoke('check_update');
  } catch (err) {
    if (!quiet) toast(`Vérification impossible : ${cleanError(err)}`, 'error');
    return null;
  }
  renderUpdateButton();
  if (!quiet && !updateInfo.version) toast(`Kane Explorer ${updateInfo.current} est à jour`);
  if (quiet && updateInfo.version) announceUpdate();
  return updateInfo;
}

/** Prévient (une seule fois par version) qu'une mise à jour est disponible : notification avec « Nouveautés » et « Mettre à jour ». */
function announceUpdate() {
  if (store.get('updateNotified', '') === updateInfo.version) return;
  store.set('updateNotified', updateInfo.version);
  const t = document.createElement('div');
  t.className = 'toast update';
  t.innerHTML = `<b>Kane Explorer ${esc(updateInfo.version)} est disponible</b><small>Vous avez la version ${esc(updateInfo.current)}.</small>` +
    `<div class="row-btns"><button class="btn primary" data-u="go">Mettre à jour</button>${updateInfo.notes ? '<button class="btn" data-u="notes">Nouveautés</button>' : ''}<button class="btn" data-u="later">Plus tard</button></div>`;
  t.onclick = (ev) => {
    const b = ev.target.closest('[data-u]');
    if (!b) return;
    if (b.dataset.u === 'notes') showReleaseNotes(updateInfo.version, updateInfo.notes);
    else { t.remove(); if (b.dataset.u === 'go') installUpdate(); }
  };
  els.toasts.append(t);
  setTimeout(() => t.remove(), 60000);
}

function showReleaseNotes(version, notes) {
  openModal(`<h2>Kane Explorer ${esc(version)}</h2><p class="lead" style="white-space:pre-wrap">${esc(notes || 'Pas de détails pour cette version.')}</p><div class="foot"><span></span><button class="btn primary" data-r="1">Fermer</button></div>`);
  modalBox.onclick = (ev) => { if (ev.target.closest('[data-r]')) closeModal(); };
}

/** Après une mise à jour : annonce la nouvelle version et ce qu'elle apporte (une seule fois). */
async function announceInstalledUpdate() {
  const done = store.get('justUpdated', null);
  if (!done) return;
  const now = await window.__TAURI__.app.getVersion().catch(() => null);
  if (now !== done.to) return; // pas encore installée : on garde l'information
  store.set('justUpdated', null);
  showReleaseNotes(`${done.to} installée`, `Kane Explorer a été mis à jour (${done.from} → ${done.to}).${done.notes ? '\n\nNouveautés :\n' + done.notes : ''}`);
}

function renderUpdateButton() {
  const btn = $('update-btn');
  if (!btn) return;
  btn.hidden = !updateInfo?.version;
  if (updateInfo?.version) {
    btn.innerHTML = `<svg viewBox="0 0 24 24"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg><span>Mise à jour ${esc(updateInfo.version)}</span>`;
  }
}

async function installUpdate(silent = false) {
  if (!updateInfo?.version) { await checkForUpdate(); if (!updateInfo?.version) return; }
  const notes = updateInfo.notes ? `

Nouveautés :
${updateInfo.notes}` : '';
  if (!silent && !(await confirmDialog(`Installer Kane Explorer ${updateInfo.version} (version actuelle : ${updateInfo.current}) ? Kane redémarrera automatiquement.${notes}`, 'Mettre à jour', false))) return;
  store.set('justUpdated', { from: updateInfo.current, to: updateInfo.version, notes: updateInfo.notes || '' });
  toast('Téléchargement de la mise à jour…');
  const off = await window.__TAURI__.event.listen('update-progress', (ev) => {
    const btn = $('update-btn');
    if (btn) btn.querySelector('span').textContent = `Téléchargement ${ev.payload} %`;
  });
  try { await invoke('install_update'); }
  catch (err) { store.set('justUpdated', null); toast(cleanError(err), 'error'); off(); renderUpdateButton(); }
}

/* ---------------- Accueil : sélection des cartes ---------------- */

/** Un clic sélectionne une carte (dossier, lecteur), le double-clic l'ouvre, comme partout ailleurs. */
function selectCard(card) {
  els.content.querySelectorAll('.card.sel').forEach((c) => c.classList.remove('sel'));
  card?.classList.add('sel');
}

document.addEventListener('keydown', (ev) => {
  if (tab?.path !== HOME || ev.target.closest('input') || !modal.hidden || !viewerEl.hidden) return;
  const cards = [...els.content.querySelectorAll('.card')];
  if (!cards.length) return;
  const cur = cards.findIndex((c) => c.classList.contains('sel'));
  if (ev.key === 'Enter' && cur >= 0) { ev.preventDefault(); openCard(cards[cur]); }
  else if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(ev.key)) {
    ev.preventDefault();
    const d = ev.key === 'ArrowRight' || ev.key === 'ArrowDown' ? 1 : -1;
    const next = cards[Math.max(0, Math.min(cards.length - 1, cur < 0 ? 0 : cur + d))];
    selectCard(next);
    next.scrollIntoView({ block: 'nearest' });
  }
});

/* ---------------- Démarrage ---------------- */

async function handleExternalOpen(path, select, allowNewWindowPref = true) {
  if (!path) return;
  if (allowNewWindowPref && prefs.openFolders === 'window' && !select && tabs.length && !(tabs.length === 1 && tab?.path === HOME)) {
    winCall('new_window', { path });
    return;
  }
  const same = tabs.find((t) => (path === HOME ? t.path === HOME : t.path !== HOME && samePath(t.path, path)));
  if (same) {
    if (same === tab) { if (path !== HOME) await refresh(); }
    else await switchTab(same);
  } else if (tabs.length === 1 && tab?.path === HOME && path !== HOME) {
    await navigate(path);
  } else {
    await newTab(path);
  }
  if (select) {
    selectPath(select);
    requestAnimationFrame(() => selectPath(select));
  }
  els.content.focus({ preventScroll: true });
}

/* Un autre programme a ouvert un dossier ou une fenêtre de l'Explorateur Windows : repris aussitôt dans Kane */
window.__TAURI__.event.listen('open-here', async (ev) => {
  const { path, select } = ev.payload || {};
  await handleExternalOpen(path, select, true);
});

/* Fenêtre principale garée en arrière-plan (fermeture en mode arrière-plan) : libère aperçus et fichiers verrouillés */
window.__TAURI__.event.listen('window-parked', () => {
  try {
    hideMenu();
    if (!modal.hidden) closeModal(false);
    if (typeof closeViewer === 'function' && !viewerEl.hidden) closeViewer();
    releaseHandles();
    if (isMainWindow) saveTabs();
    localStorage.removeItem(WIN_KEY + myLabel);
  } catch { /* ignoré */ }
});

/* Réveil instantané (< 10 ms) de la fenêtre principale depuis l'arrière-plan (Windows + E, ouverture de dossier…) */
window.__TAURI__.event.listen('window-reopen', async (ev) => {
  const { path, select } = ev.payload || {};
  loadSidebar({ wait: false }).catch(() => {});
  watchCurrent();
  if (typeof watchOther === 'function') watchOther();
  publishWindow();
  const isWinE = (!path || path === HOME) && !select;
  if (isWinE) {
    if (prefs.startup === 'home') {
      await handleExternalOpen(HOME, null, false);
    } else if (prefs.startup === 'custom' && prefs.startPath) {
      await handleExternalOpen(prefs.startPath, null, false);
    } else {
      await refresh();
      els.content.focus({ preventScroll: true });
    }
    return;
  }
  await handleExternalOpen(path, select, false);
});

/* ----- Progression des copies et déplacements (moteur de Kane, plus la fenêtre de Windows) ----- */

let copyCard = null;
const fmtDur = (s) => (s < 60 ? `${Math.max(1, Math.round(s))} s` : s < 3600 ? `${Math.floor(s / 60)} min ${String(Math.round(s % 60)).padStart(2, '0')} s` : `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`);

window.__TAURI__.event.listen('copy-progress', (ev) => {
  const p = ev.payload || {};
  if (p.phase === 'done') { copyCard?.remove(); copyCard = null; return; }
  if (!copyCard?.isConnected) {
    copyCard = document.createElement('div');
    copyCard.className = 'copy-card';
    copyCard.innerHTML = '<div class="cc-top"><b class="cc-title"></b><button class="btn cc-cancel" title="Arrêter (ce qui est déjà copié est conservé)">Annuler</button></div><div class="cc-bar"><i></i></div><div class="cc-info"></div><div class="cc-file"></div>';
    copyCard.querySelector('.cc-cancel').onclick = (e) => { e.currentTarget.disabled = true; e.currentTarget.textContent = 'Arrêt…'; invoke('copy_cancel').catch(() => {}); };
    document.body.append(copyCard);
  }
  const pct = p.total ? Math.min(100, (p.done / p.total) * 100) : 0;
  copyCard.querySelector('.cc-title').textContent = `${p.move ? 'Déplacement' : 'Copie'} de ${plural(p.filesTotal || 1, 'fichier')}`;
  copyCard.querySelector('.cc-bar i').style.width = pct.toFixed(1) + '%';
  const left = p.bps > 0 ? (p.total - p.done) / p.bps : 0;
  copyCard.querySelector('.cc-info').textContent = `${pct.toFixed(0)} % · ${fmtSize(p.done)} sur ${fmtSize(p.total)}${p.bps > 0 ? ` · ${fmtSize(p.bps)}/s${left > 1 ? ` · il reste ${fmtDur(left)}` : ''}` : ''}`;
  copyCard.querySelector('.cc-file').textContent = p.file || '';
});

window.__TAURI__.event.listen('copy-issues', (ev) => {
  const { failed = [], count = 0, cancelled, move } = ev.payload || {};
  if (cancelled) toast(`${move ? 'Déplacement' : 'Copie'} annulé${move ? '' : 'e'} : ce qui était déjà fait est conservé (Ctrl+Z pour l'annuler)`);
  if (count) toast(`${plural(count, 'élément')} non ${move ? 'déplacé' : 'copié'}${count > 1 ? 's' : ''} : ${failed.map((f) => f.split(' : ').slice(-1)[0]).slice(0, 1).join('')} (${failed.map((f) => basename(f.split(' : ')[0])).join(', ')}${count > failed.length ? '…' : ''})`, 'error');
});

const COPY_HISTORY = 'kane.copy-history';
function copyHistory() {
  try { return JSON.parse(localStorage.getItem(COPY_HISTORY)) || []; }
  catch { return []; }
}

window.__TAURI__.event.listen('copy-history', ({ payload }) => {
  if (!isMainWindow) return;
  try {
    const history = [{ ...payload, time: Date.now() }, ...copyHistory()].slice(0, 15);
    while (history.length > 1 && JSON.stringify(history).length > 900000) history.pop();
    localStorage.setItem(COPY_HISTORY, JSON.stringify(history));
  } catch { /* une copie doit rester indépendante de l'historique */ }
});

function openCopyHistory() {
  const history = copyHistory();
  const section = (name, items = []) => items.length ? `<details><summary>${name}</summary><ul>${items.map(item => `<li>${esc(item)}</li>`).join('')}</ul></details>` : '';
  openModal(`<h2>Historique des transferts</h2><div style="max-height:62vh;overflow:auto">${history.length ? history.map((entry, i) => `
    <article style="padding:8px 0">
      <b>${entry.move ? 'Déplacement' : 'Copie'} · ${esc(new Date(entry.time).toLocaleString('fr-FR'))}</b>
      <div>${esc(entry.dest)} · ${entry.copied || 0} terminé(s)${entry.cancelled ? ' · arrêté' : ''}</div>
      ${section('Transférés', entry.files)}${section('Ignorés', entry.skipped)}${section('Échecs', entry.failed)}
      ${!entry.move && entry.pending?.length ? `<button class="btn" data-retry="${i}">Relancer ${entry.pending.length} copie(s) restante(s)</button>` : ''}
    </article>`).join('') : '<p>Aucun transfert enregistré.</p>'}</div>
    <div class="foot"><span></span><button class="btn primary" data-r="1">Fermer</button></div>`);
  modalBox.onclick = (ev) => {
    if (ev.target.closest('[data-r]')) { closeModal(true); return; }
  };
  for (const button of modalBox.querySelectorAll('[data-retry]')) button.onclick = async () => {
    const entry = history[Number(button.dataset.retry)];
    button.disabled = true;
    try { await invoke('copy_retry', { pairs: entry.pending, dest: entry.dest }); if (modalBox.contains(button)) openCopyHistory(); }
    catch (error) { button.disabled = false; toast(cleanError(error), 'error'); }
  };
}

function featuresInit() {
  invoke('explorer_guard', { on: prefs.guardExplorer }).catch(() => {});
  // Dépôts depuis 7-Zip, WinRAR… : leurs fichiers temporaires sont gardés pendant le dépôt (dropstage.rs)
  invoke('drop_guard').then((r) => { winTemp = String(r?.temp || '').toLowerCase(); }).catch(() => {});
  els.search.placeholder = 'Rechercher… (type:image note:4 p:prompt)';
  $('btn-options').insertAdjacentHTML('beforebegin', '<button class="nav-item update-btn" id="update-btn" hidden></button>');
  $('btn-options').insertAdjacentHTML('beforebegin',
    '<button class="nav-item" id="copy-history-btn" type="button" title="Historique des transferts">' +
    '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>' +
    '<span>Historique des transferts</span></button>');
  $('copy-history-btn').onclick = openCopyHistory;
  $('update-btn').onclick = () => installUpdate(); // (sans l'évènement en argument : il passait pour « sans confirmation »)
  // Vérification discrète des mises à jour (fenêtre principale, puis toutes les 6 h)
  if (isMainWindow) {
    setTimeout(announceInstalledUpdate, 1500);
    if (prefs.updateMode !== 'manual') {
      setTimeout(async () => {
        const info = await checkForUpdate(prefs.updateMode !== 'auto');
        if (prefs.updateMode === 'auto' && info?.version) { toast(`Mise à jour ${info.version} : installation…`); installUpdate(true); }
      }, 5000);
      setInterval(() => { if (prefs.updateMode !== 'manual') checkForUpdate(true); }, 6 * 3600 * 1000);
    }
  }
  renderSidebar();
  invoke('tools').then((t) => { kTools = t; if (tab.path !== HOME) afterLoad(tab, true); }).catch(() => {});
  invoke('extra_places').then((p) => { shared.extra = p; renderSidebar(); renderChrome(); }).catch(() => {});
  publishWindow();
  setInterval(publishWindow, 5000);
}
