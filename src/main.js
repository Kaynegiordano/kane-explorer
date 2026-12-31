'use strict';

const { invoke: rawInvoke, convertFileSrc } = window.__TAURI__.core;

/* Appels au moteur suivis : si l'ouverture d'un dossier traîne, Kane propose de se débloquer (voir watchStuck dans features.js). */
const pendingCalls = new Map();
const WATCHED_CALLS = new Set(['list_dir', 'drives', 'places', 'path_states', 'dir_count', 'archive_list']);
let callSeq = 0;
function invoke(cmd, args) {
  // kaneRetry (boot.js) : appel retenté s'il arrive pendant la naissance de la fenêtre
  if (!WATCHED_CALLS.has(cmd)) return kaneRetry(() => rawInvoke(cmd, args));
  const id = ++callSeq;
  pendingCalls.set(id, { cmd, at: Date.now(), path: args?.path || args?.archive || '' });
  return kaneRetry(() => rawInvoke(cmd, args)).finally(() => pendingCalls.delete(id));
}
const { listen: rawListen } = window.__TAURI__.event;
const listen = (event, handler) => kaneRetry(() => rawListen(event, handler));
const HOME = '::home';
const TRASH = '::trash'; // la Corbeille, affichée par Kane (trash.js, 1.23.0)
const NETWORK = '::network'; // Réseau : ordinateurs du réseau, puis leurs dossiers partagés (network.js, 1.27.0)
/** « \\NAS » : racine d'un ordinateur du réseau (ses dossiers partagés, lus par network.js). */
const isServerRoot = (p) => /^\\\\[^\\]+\\?$/.test(p || '');
const isNetPlace = (p) => p === NETWORK || isServerRoot(p);

// Dimensions de l'affichage virtualisé (doivent correspondre au CSS)
let ROW_H = 34; // 28 en densité compacte (voir applyLook)
let TILE_W = 112;   // tuiles : suivent la taille d'icône (voir applyIconSize)
let TILE_H = 128;
let TILE_ICON = 64;
const GAP = 6;
const OVERSCAN = 8;

const $ = (id) => document.getElementById(id);
/** Élément de la zone des fichiers active (#vbody, #vwin) : avec le double panneau, chaque panneau a les siens (dual.js). */
const paneEl = (id) => els.content.querySelector('#' + id);
const els = {
  content: $('content'), crumbs: $('crumbs'), address: $('address'), addressInput: $('address-input'),
  search: $('search'), places: $('nav-places'), drives: $('nav-drives'), menu: $('menu'), toasts: $('toasts'),
  count: $('status-count'), sel: $('status-sel'), tabs: $('tabs'), preview: $('preview'), splitter: $('splitter'),
  back: $('btn-back'), forward: $('btn-forward'), up: $('btn-up'), refresh: $('btn-refresh'), newTab: $('btn-newtab'),
  newFolder: $('act-newfolder'), cut: $('act-cut'), copy: $('act-copy'), paste: $('act-paste'),
  rename: $('act-rename'), del: $('act-delete'), props: $('act-props'), terminal: $('act-terminal'), more: $('act-more'),
  hidden: $('act-hidden'), previewBtn: $('act-preview'), viewList: $('view-list'), viewGrid: $('view-grid'),
};

// Préférences locales — tolérant si le stockage est indisponible
const store = {
  get(k, d) { try { const v = localStorage.getItem('kane.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('kane.' + k, JSON.stringify(v)); } catch { /* ignoré */ } },
};

const prefs = {
  sortKey: 'name',   // tri du dossier affiché (voir syncSort : mémorisé dossier par dossier, kane.sortByFolder)
  sortDir: 1,
  view: store.get('view', 'list'),
  showHidden: store.get('showHidden', false),
  showProtected: store.get('showProtected', false),
  preview: store.get('preview', true),
  previewWidth: store.get('previewWidth', 340),
  // Options des dossiers (équivalents de l'Explorateur)
  openFolders: store.get('openFolders', 'same'),     // same | tab | window
  clickMode: store.get('clickMode', 'folders'),      // folders | single | double
  startup: store.get('startup', 'restore'),          // restore | home | custom
  startPath: store.get('startPath', ''),
  showExt: store.get('showExt', true),
  foldersFirst: store.get('foldersFirst', true),
  confirmDelete: store.get('confirmDelete', false),
  animations: store.get('animations', true),
  viewerOnOpen: store.get('viewerOnOpen', true),
  updateMode: store.get('updateMode', 'notify'),      // notify | auto | manual
  iconSize: store.get('iconSize', 64),               // taille des icônes en affichage grille (Ctrl + molette)
  guardExplorer: store.get('guardExplorer', true),   // les fenêtres de l'Explorateur Windows ouvertes par d'autres programmes s'ouvrent dans Kane
  peek: store.get('peek', true),                      // grand aperçu au survol des images / vidéos
  radial: store.get('radial', true),                  // menu circulaire à l’appui long (radial.js)
  archiver: store.get('archiver', ''),                 // logiciel d'archives (archive.js, 1.26.0) : '' = le premier installé (7-Zip d'abord)
  theme: store.get('theme', 'auto'),                 // auto | light | dark | schedule (selon l'heure)
  dayFrom: store.get('dayFrom', '07:00'),            // thème « selon l'heure » : clair à partir de…
  dayTo: store.get('dayTo', '20:00'),                // …jusqu'à (sombre le reste du temps)
  accent: store.get('accent', ''),                   // '' = couleur d'origine, sinon #rrggbb
  glass: store.get('glassMode', 'glass'),            // glass (verre dépoli par défaut) | clear (cristal) | subtle (discret) | off (opaque)
  density: store.get('density', 'comfortable'),      // comfortable | compact     // images / vidéos : visionneuse de Kane (navigation image par image)
  showHomeRecent: store.get('showHomeRecent', false), // afficher « Activité & fichiers récents » sur l'accueil
};
const DEFAULT_OPTIONS = {
  openFolders: 'same', clickMode: 'folders', updateMode: 'notify', startup: 'restore', startPath: '',
  showExt: true, foldersFirst: true, confirmDelete: false, showHidden: false, showProtected: false, animations: true, viewerOnOpen: true, peek: true, radial: true, guardExplorer: true, archiver: '', theme: 'auto', dayFrom: '07:00', dayTo: '20:00', accent: '', glass: 'glass', density: 'comfortable', showHomeRecent: false,
};

/** Apparence : thème, effet verre (style KaneBar), couleur d'accent, densité des lignes. */
const ACCENTS = [['Bleu Kane', '#3b88ff'], ['Violet Kane', '#6a5cff'], ['Rose', '#e0457b'], ['Rouge', '#e5484d'], ['Orange', '#f97316'], ['Vert', '#1f9d64'], ['Turquoise', '#0ea5a4']];
/** Thème réellement appliqué : « selon l'heure » = clair entre dayFrom et dayTo, sombre sinon (la plage peut passer minuit). */
function resolvedTheme() {
  if (prefs.theme !== 'schedule') return prefs.theme;
  const mins = (s) => { const [h, m] = String(s).split(':').map(Number); return (h || 0) * 60 + (m || 0); };
  const now = new Date();
  const n = now.getHours() * 60 + now.getMinutes();
  const a = mins(prefs.dayFrom), b = mins(prefs.dayTo);
  return (a <= b ? n >= a && n < b : n >= a || n < b) ? 'light' : 'dark';
}

function applyLook() {
  const root = document.documentElement;
  const theme = resolvedTheme();
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme; else delete root.dataset.theme;
  const glass = ['glass', 'clear', 'subtle', 'off'].includes(prefs.glass) ? prefs.glass : 'glass';
  root.dataset.glass = glass;
  const sysDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  const isDark = theme === 'dark' ? true : theme === 'light' ? false : sysDark;
  rawInvoke('sync_window_glass', { enabled: glass !== 'off', dark: isDark }).catch(() => {});
  if (/^#[0-9a-f]{6}$/i.test(prefs.accent)) {
    root.style.setProperty('--accent', prefs.accent);
    root.style.setProperty('--accent-soft', `color-mix(in srgb, ${prefs.accent} 17%, transparent)`);
  } else {
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-soft');
  }
  ROW_H = prefs.density === 'compact' ? 28 : 34;
  root.style.setProperty('--row-h', ROW_H + 'px');
  els.content.style.setProperty('--row-h', ROW_H + 'px'); // double panneau : chaque panneau garde sa densité (dual.js)
  applyIconSize();
}

function applyIconSize() {
  TILE_ICON = prefs.iconSize;
  TILE_W = TILE_ICON + 48;
  TILE_H = TILE_ICON + 64;
  document.documentElement.style.setProperty('--tile-icon', TILE_ICON + 'px');
  document.documentElement.style.setProperty('--tile-h', TILE_H + 'px');
  els.content.style.setProperty('--tile-icon', TILE_ICON + 'px'); // (et sa taille d'icônes)
  els.content.style.setProperty('--tile-h', TILE_H + 'px');
}
applyLook();
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if (prefs.theme === 'auto') applyLook(); });
setInterval(() => { if (prefs.theme === 'schedule') applyLook(); }, 30000); // bascule clair / sombre à l'heure dite

// Fenêtre secondaire (ouverte via « nouvelle fenêtre ») : ne touche pas aux onglets mémorisés
const START_PATH = window.__KANE_START__ || null;
const isMainWindow = !START_PATH;
const savePref = (k, v) => { prefs[k] = v; store.set(k === 'glass' ? 'glassMode' : k, v); };

const shared = { places: [], drives: [], cut: new Set() };

/* ---------------- Onglets ---------------- */

let nextTabId = 1;
const tabs = [];
let tab = null; // onglet actif

function makeTab(path) {
  return {
    id: nextTabId++, path, entries: [], items: [], loaded: path === HOME,
    history: [path], hState: [null], hIndex: 0, selected: new Set(), anchor: -1, focus: -1,
    filter: '', scroll: 0, loadId: 0,
  };
}

/* ----- Cache mémoire LRU des dossiers locaux & préchargement au survol (navigation 0 ms) ----- */

const DIR_CACHE_MAX = 45;
const dirCache = new Map(); // clé normalisée -> { entries, sig, sub, info, git, prompts, promptsRaw, aiFacets, at }
const isLocalCacheable = (p) => typeof p === 'string' && /^[A-Za-z]:\\/.test(p) && !p.includes('::');
function dirCacheKey(p) {
  const norm = String(p || '').replace(/\//g, '\\');
  const trimmed = norm.replace(/\\+$/, '');
  return (/^[A-Za-z]:$/.test(trimmed) ? trimmed + '\\' : trimmed).toLowerCase();
}
function getDirCache(p) {
  if (!isLocalCacheable(p)) return null;
  const k = dirCacheKey(p);
  const hit = dirCache.get(k);
  if (!hit) return null;
  dirCache.delete(k);
  dirCache.set(k, hit);
  return hit;
}
function putDirCache(p, patch) {
  if (!isLocalCacheable(p)) return;
  const k = dirCacheKey(p);
  const prev = dirCache.get(k) || {};
  dirCache.delete(k);
  dirCache.set(k, { ...prev, ...patch, at: Date.now() });
  if (dirCache.size > DIR_CACHE_MAX) dirCache.delete(dirCache.keys().next().value);
}
function updateDirCacheField(p, patch) {
  if (!isLocalCacheable(p)) return;
  const k = dirCacheKey(p);
  const prev = dirCache.get(k);
  if (prev) Object.assign(prev, patch);
}

let prefetchTimer = 0;
let prefetchInFlight = false;
function prefetchDir(path) {
  if (!isLocalCacheable(path) || prefetchInFlight || (tab && samePath(path, tab.path))) return;
  const hit = dirCache.get(dirCacheKey(path));
  if (hit && Date.now() - hit.at < 8000) return;
  prefetchInFlight = true;
  rawInvoke('list_dir', { path })
    .then((raw) => {
      if (!Array.isArray(raw)) return;
      const entries = prepare(raw);
      putDirCache(path, { entries, sig: entrySignature(entries) });
    })
    .catch(() => {})
    .finally(() => { prefetchInFlight = false; });
}

document.addEventListener('mouseover', (ev) => {
  clearTimeout(prefetchTimer);
  const node = ev.target.closest?.('.nav-item[data-path], .crumb[data-path], .card[data-path], .item.dir[data-i]');
  if (!node || node.dataset.file) return;
  let targetPath = node.dataset.path || '';
  if (!targetPath && node.classList.contains('item') && tab?.items) {
    const entry = tab.items[+node.dataset.i];
    if (entry?.is_dir && !entry.virtual) targetPath = entry.path;
  }
  if (!isLocalCacheable(targetPath)) return;
  prefetchTimer = setTimeout(() => prefetchDir(targetPath), 65);
}, { passive: true });
document.addEventListener('pointerdown', () => clearTimeout(prefetchTimer), { passive: true });

/* ---------------- Utilitaires ---------------- */

const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });
const dateFmt = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
const longDateFmt = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short' });

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const extOf = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i + 1).toLowerCase() : ''; };
const basename = (p) => p.replace(/\\+$/, '').split('\\').pop();
const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();
const cleanError = (e) => String(e).replace(/\s*\(os error \d+\)/, '');
const plural = (n, word) => `${n.toLocaleString('fr-FR')} ${word}${n > 1 ? 's' : ''}`;

function fmtSize(b) {
  if (b < 1024) return b + ' o';
  const units = ['Ko', 'Mo', 'Go', 'To'];
  let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < units.length - 1);
  return b.toLocaleString('fr-FR', { maximumFractionDigits: b < 10 ? 1 : 0 }) + ' ' + units[i];
}

const KINDS = {
  image: 'jpg jpeg png gif webp bmp svg ico heic heif hif tif tiff avif raw',
  video: 'mp4 mkv avi mov wmv webm flv m4v',
  audio: 'mp3 wav flac ogg m4a aac wma opus',
  pdf: 'pdf',
  doc: 'doc docx odt rtf txt md',
  sheet: 'xls xlsx ods csv',
  slide: 'ppt pptx odp',
  archive: 'zip rar 7z tar gz bz2 xz iso',
  code: 'js mjs ts jsx tsx html htm css scss json py rs c cpp h hpp cs java kt php rb xml yml yaml toml sh ps1 bat cmd ini log sql go lua vue svelte',
  app: 'exe msi lnk dll appx msix',
};
const KIND_OF = {};
for (const [k, list] of Object.entries(KINDS)) for (const x of list.split(' ')) KIND_OF[x] = k;

const set = (s) => new Set(s.split(' '));
const IMG_VIEW = set('jpg jpeg png gif webp bmp svg ico avif');            // affichables par le moteur web
const VIDEO_VIEW = set('mp4 webm m4v mov mkv');
const AUDIO_VIEW = set('mp3 wav flac ogg m4a aac opus');
const TEXT_VIEW = set('txt md markdown csv tsv log ini cfg conf nfo srt vtt env gitignore editorconfig properties reg');
const APP_ICON = set('exe lnk msi url ico appref-ms');                        // vraie icône Windows
const THUMB_EXT = set('psd psb ai eps indd blend ttf otf');                   // miniature Windows en plus
const THUMB_KINDS = set('image video pdf doc sheet slide');

/** Miniature / icône servie par le moteur de Windows (voir thumb_response côté Rust). */
const CLOUD_ONLY = 0x1000 | 0x40000 | 0x400000; // attributs OneDrive « en ligne uniquement »
const isCloudOnly = (e) => !!e && !e.is_dir && !!(e.attrs & CLOUD_ONLY);
const thumbUrl = (e, size, mode = 't') => {
  const path = typeof e === 'string' ? e : e?.path;
  if (!path) return '';
  const m = typeof e === 'string' ? mode : (isCloudOnly(e) ? 'c' : mode);
  const v = typeof e === 'string' ? 0 : (e?.modified || 0);
  return `http://thumb.localhost/${encodeURIComponent(path)}?s=${Math.round(size * devicePixelRatio)}&m=${m}${v ? `&v=${v}` : ''}`;
};
const isApp = (e) => !e.is_dir && !e.virtual && APP_ICON.has(e.ext);
const isTextual = (e) => TEXT_VIEW.has(e.ext) || e.kind === 'code' || (!e.ext && e.size < 1e6);
const wantsThumb = (e) => !e.is_dir && !e.virtual && ((THUMB_KINDS.has(e.kind) && !TEXT_VIEW.has(e.ext)) || THUMB_EXT.has(e.ext));
const wantsListThumb = (e) => !e.is_dir && !e.virtual && (e.kind === 'image' || e.kind === 'video' || e.kind === 'pdf');

const COLORS = {
  image: '#22a06b', video: '#8b5cf6', audio: '#e0457b', pdf: '#e5484d', doc: '#3b82f6', sheet: '#16a34a',
  slide: '#f97316', archive: '#d97706', code: '#0ea5a4', app: '#64748b', other: '#94a3b8',
};
const LABELS = {
  image: 'Image', video: 'Vidéo', audio: 'Audio', doc: 'Document', sheet: 'Feuille de calcul',
  slide: 'Présentation', archive: 'Archive', code: 'Code source', app: 'Application',
};

function typeLabel(e) {
  if (e.is_dir) return 'Dossier';
  const x = e.ext;
  if (!x) return 'Fichier';
  if (x === 'pdf') return 'Document PDF';
  if (x === 'lnk') return 'Raccourci';
  const k = KIND_OF[x];
  return k ? `${LABELS[k]} ${x.toUpperCase()}` : `Fichier ${x.toUpperCase()}`;
}

// Pré-calcule une fois les clés utilisées par le tri et l'affichage
function prepare(entries) {
  for (const e of entries) {
    e.lname = (e.display || e.name).toLowerCase();
    e.ext = e.is_dir ? '' : extOf(e.name);
    e.kind = e.is_dir ? 'dir' : (KIND_OF[e.ext] || 'other');
    e.type = typeLabel(e);
  }
  return entries;
}

/* ---------------- Icônes ---------------- */

document.body.insertAdjacentHTML('afterbegin', `
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
  <symbol id="i-folder" viewBox="0 0 48 48">
    <path d="M4 12a4 4 0 0 1 4-4h11l4 4h17a4 4 0 0 1 4 4v20a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill="#F0A92E"/>
    <path d="M4 18a4 4 0 0 1 4-4h32a4 4 0 0 1 4 4v18a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill="#FFC94D"/>
  </symbol>
  <symbol id="i-page" viewBox="0 0 48 48">
    <path d="M12 4h17l10 10v28a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" fill="var(--page)" stroke="var(--page-line)" stroke-width="1.5"/>
    <path d="M29 4v8a2 2 0 0 0 2 2h8" fill="var(--page-fold)" stroke="var(--page-line)" stroke-width="1.5" stroke-linejoin="round"/>
  </symbol>
  <symbol id="i-drive" viewBox="0 0 48 48">
    <rect x="5" y="13" width="38" height="22" rx="5" fill="#7d879a"/>
    <rect x="5" y="13" width="38" height="13" rx="5" fill="#a9b2c4"/>
    <circle cx="36" cy="30" r="2.2" fill="#4ade80"/>
  </symbol>
  <symbol id="i-home" viewBox="0 0 48 48">
    <path d="M6 22 24 7l18 15v18a3 3 0 0 1-3 3H9a3 3 0 0 1-3-3z" fill="#6d8bff"/>
    <path d="M19 43V30h10v13" fill="#c9d5ff"/>
  </symbol>
</defs></svg>`);

const ICON_FOLDER = '<svg class="ficon" viewBox="0 0 48 48"><use href="#i-folder"/></svg>';
const ICON_DRIVE = '<svg class="ficon" viewBox="0 0 48 48"><use href="#i-drive"/></svg>';
const ICON_HOME = '<svg class="ficon" viewBox="0 0 48 48"><use href="#i-home"/></svg>';
// Réseau (1.27.0) : ordinateur, lecteur réseau (disque + câble)
const ICON_NETWORK = '<svg class="ficon" viewBox="0 0 48 48"><rect x="6" y="8" width="36" height="24" rx="3" fill="#3B82F6"/><rect x="9" y="11" width="30" height="18" rx="1.5" fill="#BFDBFE"/><path d="M24 32v6M14 40h20" stroke="#64748B" stroke-width="3" stroke-linecap="round"/></svg>';
const ICON_NETDRIVE = '<svg class="ficon" viewBox="0 0 48 48"><use href="#i-drive"/><path d="M24 36v6M16 44h16" stroke="#3B82F6" stroke-width="3" stroke-linecap="round"/></svg>';

function fileIcon(e) {
  if (e.is_dir) return ICON_FOLDER;
  const label = e.ext.slice(0, 4).toUpperCase();
  if (!label) return '<svg class="ficon" viewBox="0 0 48 48"><use href="#i-page"/></svg>';
  const w = Math.max(18, label.length * 6 + 8);
  return `<svg class="ficon" viewBox="0 0 48 48"><use href="#i-page"/>`
    + `<rect x="5" y="25" width="${w}" height="12" rx="2.5" fill="${COLORS[e.kind] || COLORS.other}"/>`
    + `<text x="${5 + w / 2}" y="33.6" font-size="8" font-weight="700" fill="#fff" text-anchor="middle" font-family="Segoe UI, sans-serif">${esc(label)}</text></svg>`;
}

const CHEVRON = '<svg class="crumb-sep" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>';
const CLOSE = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>';

/* ---------------- Navigation ---------------- */

function saveHistorySpot(t) {
  if (!t || !t.loaded) return;
  if (!t.hState) t.hState = [];
  t.hState[t.hIndex] = {
    path: t.path,
    scroll: t === tab ? els.content.scrollTop : (t.scroll || 0),
    selected: [...t.selected],
    focusPath: t.items[t.focus]?.path || null,
  };
}

function applyRestoredSpot(t, spot, select) {
  if (select) {
    els.content.scrollTop = 0;
    renderWindow(true);
    selectPath(select);
    return;
  }
  if (spot && samePath(spot.path || '', t.path)) {
    const exists = new Set(t.items.map((e) => e.path));
    t.selected = new Set((spot.selected || []).filter((p) => exists.has(p)));
    t.focus = spot.focusPath ? t.items.findIndex((e) => e.path === spot.focusPath) : -1;
    t.anchor = t.focus;
    els.content.scrollTop = spot.scroll || 0;
    renderWindow(true);
    paintSelection();
    return;
  }
  els.content.scrollTop = 0;
  renderWindow(true);
}

async function navigate(path, { push = true, t = tab, select = null, restoreSpot = null } = {}) {
  if (push && path !== HOME && t.path !== HOME && samePath(path, t.path)) {
    const ok = await refresh();
    if (select && t === tab) selectPath(select);
    return ok;
  }
  if (push) saveHistorySpot(t);
  const id = ++t.loadId;
  // Pendant le chargement (archive de 18 Go : plusieurs secondes), un rafraîchissement automatique du dossier
  // affiché (fichier modifié…) ne doit plus annuler la navigation en silence : refresh() attend la suivante.
  t.navPending = id;
  try { return await navigateLoad(path, id, { push, t, select, restoreSpot }); }
  finally { if (t.navPending === id) t.navPending = 0; }
}

async function navigateLoad(path, id, { push, t, select, restoreSpot }) {
  const cached = !t.virtual && isLocalCacheable(path) ? getDirCache(path) : null;
  if (cached) {
    // Affichage instantané en 0 ms depuis le cache mémoire, suivi d'une vérification silencieuse en arrière-plan
    if (push) {
      t.history = t.history.slice(0, t.hIndex + 1);
      t.hState = (t.hState || []).slice(0, t.hIndex + 1);
      t.history.push(path);
      t.hState.push(null);
      t.hIndex = t.history.length - 1;
    }
    noteVisit(path);
    if (t.deep?.running) invoke('search_cancel', { job: t.deep.job }).catch(() => {});
    Object.assign(t, {
      path,
      entries: cached.entries,
      virtual: null,
      trash: false,
      net: false,
      deep: null,
      loaded: true,
      selected: new Set(),
      anchor: -1,
      focus: -1,
      filter: '',
      scroll: 0,
      sub: cached.sub || null,
      info: cached.info || null,
      git: cached.git || null,
      prompts: cached.prompts || null,
      promptsRaw: cached.promptsRaw || null,
      aiFacets: cached.aiFacets || null,
    });
    if (t === tab) {
      els.search.value = '';
      watchCurrent();
      render(true, false);
      applyRestoredSpot(t, restoreSpot, select);
      saveTabs();
    } else {
      renderTabs();
    }
    // Revalidation silencieuse : si le dossier n'a pas bougé sur le disque, le DOM et les miniatures restent intacts
    invoke('list_dir', { path }).then((raw) => {
      if (id !== t.loadId || !samePath(t.path, path)) return;
      const fresh = prepare(raw);
      const newSig = entrySignature(fresh);
      putDirCache(path, { entries: fresh, sig: newSig });
      if (newSig !== cached.sig) {
        t.entries = fresh;
        afterLoad(t, true);
        if (t === tab) {
          const exists = new Set(fresh.map((e) => e.path));
          t.selected = new Set([...t.selected].filter((p) => exists.has(p)));
          const focusPath = t.items[t.focus]?.path;
          const top = els.content.scrollTop;
          render(true, false);
          t.focus = focusPath ? t.items.findIndex((e) => e.path === focusPath) : -1;
          els.content.scrollTop = top;
          renderWindow(true);
          if (select && !t.selected.size) selectPath(select);
        }
      } else if (!cached.info && !cached.sub) {
        afterLoad(t, true);
      }
    }).catch((e) => {
      if (id !== t.loadId) return;
      dirCache.delete(dirCacheKey(path));
      if (t === tab) toast(cleanError(e), 'error');
    });
    return true;
  }

  let entries = [];
  let virtual = null; // { archive, inner } quand le chemin est dans une archive
  if (path === TRASH) {
    try { entries = prepare(await invoke('trash_list')); }
    catch (e) { if (t === tab) toast(cleanError(e), 'error'); return false; }
  } else if (isNetPlace(path)) {
    // Réseau / ordinateur du réseau (network.js) : identifiants demandés au besoin, puis nouvel essai
    try { entries = prepare(await netList(path, t === tab)); }
    catch (e) { if (t === tab) netError(e, path); return false; }
  } else if (path !== HOME) {
    try { entries = prepare(await invoke('list_dir', { path })); }
    catch (e) {
      // Pas un dossier : chemin d'une archive (ancien onglet, historique, dossier récent…). Depuis 1.26.0, Kane ne
      // parcourt plus les archives : on montre l'archive dans son dossier (le double-clic l'ouvre dans 7-Zip…).
      const arch = splitArchivePath(path);
      if (arch && parentOf(arch.archive)) return navigateLoad(parentOf(arch.archive), id, { push, t, select: arch.archive, restoreSpot: null });
      // Dossier partagé qui demande des identifiants (1.27.0) : fenêtre de Windows, puis nouvel essai
      if (t === tab && path.startsWith('\\\\') && !t.netRetry && (await netMaybeLogin(path, e))) {
        t.netRetry = true;
        try { return await navigateLoad(path, id, { push, t, select, restoreSpot }); } finally { t.netRetry = false; }
      }
      if (t === tab) toast(cleanError(e), 'error');
      return false;
    }
  }
  if (id !== t.loadId) return false; // une navigation plus récente a eu lieu
  if (isLocalCacheable(path) && !virtual) {
    putDirCache(path, { entries, sig: entrySignature(entries) });
  }
  if (push) {
    t.history = t.history.slice(0, t.hIndex + 1);
    t.hState = (t.hState || []).slice(0, t.hIndex + 1);
    t.history.push(path);
    t.hState.push(null);
    t.hIndex = t.history.length - 1;
  }
  noteVisit(path); // dossiers récents de la palette (palette.js)
  if (t.deep?.running) invoke('search_cancel', { job: t.deep.job }).catch(() => {}); // recherche dans les sous-dossiers (search.js)
  Object.assign(t, { path, entries, virtual, trash: path === TRASH, net: isNetPlace(path), deep: null, loaded: true, selected: new Set(), anchor: -1, focus: -1, filter: '', scroll: 0 });
  if (t === tab) {
    els.search.value = '';
    watchCurrent();
    render(true, push && !restoreSpot);
    applyRestoredSpot(t, restoreSpot, select);
    saveTabs();
  } else {
    renderTabs();
  }
  afterLoad(t);
  return true;
}

/** Empreinte rapide d'un dossier : noms, tailles, dates et attributs. */
function entrySignature(entries) {
  let s = entries.length + '|';
  for (const e of entries) s += e.path + ':' + e.size + ':' + e.modified + ':' + e.attrs + ';';
  return s;
}

/** Recharge le dossier de l'onglet actif en conservant sélection et défilement. */
async function refresh(force = false) {
  const t = tab;
  if (t.deep) return deepRefresh(t, force); // résultats d'une recherche (y compris depuis l'Accueil)
  if (t.path === HOME) { await loadSidebar(); render(); return true; }
  if (t.navPending) return true; // une navigation est en cours : elle chargera un contenu à jour
  const id = ++t.loadId;
  let entries;
  try { entries = prepare(t.trash ? await invoke('trash_list') : t.net ? await netList(t.path, false) : t.virtual ? await loadArchive(t.virtual, true) : await invoke('list_dir', { path: t.path })); }
  catch (e) {
    // Onglet restauré dans une archive : le chemin n'est pas un dossier, on le lit comme archive
    const arch = t.virtual ? null : splitArchivePath(t.path);
    try {
      if (!arch) throw e;
      entries = prepare(await loadArchive(arch, true));
      t.virtual = arch;
    } catch (e2) { if (t === tab) toast(cleanError(arch ? e2 : e), 'error'); return false; }
  }
  if (id !== t.loadId) return false;
  // Rien n'a changé (évènement du système sans effet visible) : on évite tout le rendu et les analyses
  const newSig = entrySignature(entries);
  if (!t.virtual && isLocalCacheable(t.path)) putDirCache(t.path, { entries, sig: newSig });
  if (force !== true && t.loaded && newSig === entrySignature(t.entries)) return true;
  t.entries = entries;
  t.loaded = true;
  afterLoad(t, true);
  if (t !== tab) return true;
  const exists = new Set(entries.map((e) => e.path));
  t.selected = new Set([...t.selected].filter((p) => exists.has(p)));
  const focusPath = t.items[t.focus]?.path;
  const top = els.content.scrollTop;
  render(true, false);
  t.focus = focusPath ? t.items.findIndex((e) => e.path === focusPath) : -1;
  els.content.scrollTop = top;
  renderWindow(true);
  return true;
}

function parentOf(p) {
  if (p === HOME) return null;
  if (isServerRoot(p)) return NETWORK; // \\NAS → Réseau (1.27.0)
  const t = p.replace(/\\+$/, '');
  if (/^[A-Za-z]:$/.test(t)) return HOME;
  const i = t.lastIndexOf('\\');
  if (i < 0) return HOME;
  const par = t.slice(0, i);
  return /^[A-Za-z]:$/.test(par) ? par + '\\' : par;
}

async function goHistory(dir) {
  const t = tab;
  const previous = t.hIndex, next = previous + dir;
  if (t.historyBusy || next < 0 || next >= t.history.length) return;
  saveHistorySpot(t);
  t.historyBusy = true;
  t.hIndex = next;
  const loadId = t.loadId + 1;
  try {
    const spot = t.hState?.[next] || null;
    const ok = await navigate(t.history[next], { push: false, t, restoreSpot: spot });
    // Ne pas perdre l'historique si le dossier a été supprimé ou le lecteur débranché.
    if (!ok && t.hIndex === next && t.loadId === loadId) { t.hIndex = previous; if (t === tab) renderChrome(); }
  } finally { t.historyBusy = false; }
}
function goBack() { return goHistory(-1); }
function goForward() { return goHistory(1); }
function goUp() {
  const par = parentOf(tab.path);
  if (par !== null) navigate(par, { select: tab.path });
}

function selectPath(p) {
  const i = tab.items.findIndex((e) => samePath(e.path, p));
  if (i < 0) return;
  selectOnly(i);
  tab.focus = i;
  scrollToItem(i);
  paintSelection();
}

/* ---------------- Gestion des onglets ---------------- */

function tabTitle(t) {
  if (t.path === HOME) return 'Accueil';
  if (t.path === TRASH) return 'Corbeille';
  if (t.path === NETWORK) return 'Réseau';
  if (isServerRoot(t.path)) return t.path.replace(/^\\\\|\\$/g, '');
  if (/^[A-Za-z]:\\?$/.test(t.path)) {
    const d = shared.drives.find((d) => samePath(d.path, t.path));
    return d ? driveName(d) : t.path;
  }
  return basename(t.path);
}

function renderTabs() {
  els.tabs.innerHTML = tabs.map((t) =>
    `<div class="tab${t === tab ? ' active' : ''}" data-id="${t.id}" title="${esc(t.path === HOME ? 'Accueil' : t.path)}">` +
    `${t.path === HOME ? ICON_HOME : t.path === NETWORK ? ICON_NETWORK : ICON_FOLDER}<span class="title">${esc(tabTitle(t))}</span>` +
    `<button class="close" data-close="${t.id}" title="Fermer (Ctrl+W)">${CLOSE}</button></div>`
  ).join('');
  document.title = `${tabTitle(tab)} – Kane Explorer`;
}

function saveTabs() {
  if (isMainWindow) store.set('tabs', { paths: tabs.map((t) => t.path), active: tabs.indexOf(tab) });
  renderTabs();
}

async function switchTab(t) {
  if (tab === t) return;
  if (tab) tab.scroll = els.content.scrollTop;
  tab = t;
  els.search.value = t.filter;
  watchCurrent();
  render(true);
  els.content.scrollTop = t.scroll;
  renderWindow(true);
  saveTabs();
  // Toujours à jour : recharge le dossier à l'affichage de l'onglet
  if (t.path !== HOME && !(await refresh()) && tab === t && !t.loaded) navigate(HOME);
}

async function newTab(path = HOME, { activate = true } = {}) {
  const t = makeTab(path);
  tabs.splice(tabs.indexOf(tab) + 1, 0, t);
  if (activate) await switchTab(t);
  else { saveTabs(); if (path !== HOME) navigate(path, { push: false, t }); }
}

const closedTabs = []; // historique pour Ctrl+Maj+T

function closeTab(t) {
  if (t?.path && t.path !== HOME) {
    closedTabs.push(t.path);
    if (closedTabs.length > 20) closedTabs.shift();
  }
  if (tabs.length === 1) { navigate(HOME); return; }
  const i = tabs.indexOf(t);
  tabs.splice(i, 1);
  if (t === tab) { tab = null; switchTab(tabs[Math.min(i, tabs.length - 1)]); }
  else saveTabs();
}

function reopenClosedTab() {
  const path = closedTabs.pop();
  if (path) newTab(path, { activate: true });
}

function cycleTab(dir) {
  const i = (tabs.indexOf(tab) + dir + tabs.length) % tabs.length;
  switchTab(tabs[i]);
}

els.tabs.addEventListener('mousedown', (ev) => {
  const el = ev.target.closest('.tab');
  if (!el) return;
  const t = tabs.find((x) => x.id === +el.dataset.id);
  if (ev.button === 1) { ev.preventDefault(); closeTab(t); return; }
  if (ev.button === 0 && !ev.target.closest('.close')) {
    switchTab(t);
    tabDrag = { t, x: ev.clientX, y: ev.clientY, on: false };
  }
});

/* Glisser un onglet : le déplacer dans la barre, ou le tirer vers le bas / le haut pour l'ouvrir dans une nouvelle fenêtre. */
let tabDrag = null;
const TAB_DETACH = 55; // distance verticale à partir de laquelle l'onglet devient une fenêtre

function tabDragMove(ev) {
  if (!tabDrag) return;
  if (!(ev.buttons & 1)) { tabDragEnd(false); return; }
  const dx = ev.clientX - tabDrag.x, dy = ev.clientY - tabDrag.y;
  const nodes = [...els.tabs.querySelectorAll('.tab')];
  if (!tabDrag.on) {
    if (Math.hypot(dx, dy) < 6 || nodes.length !== tabs.length) return;
    tabDrag.on = true;
    tabDrag.from = tabs.indexOf(tabDrag.t);
    tabDrag.rects = nodes.map((n) => n.getBoundingClientRect());
    document.body.classList.add('tab-dragging');
    nodes[tabDrag.from].classList.add('dragging');
  }
  const { from, rects } = tabDrag;
  const detach = Math.abs(dy) > TAB_DETACH && tabs.length > 1;
  nodes[from].style.transform = `translate(${dx}px, ${detach ? dy : 0}px)`;
  nodes[from].classList.toggle('detach', detach);
  const centre = rects[from].left + rects[from].width / 2 + dx;
  let target = 0;
  rects.forEach((r, i) => { if (i !== from && r.left + r.width / 2 < centre) target++; });
  tabDrag.target = target;
  const step = rects[from].width + (rects[1] ? Math.max(0, rects[1].left - rects[0].right) : 2);
  nodes.forEach((n, i) => {
    if (i === from) return;
    const shift = from < target && i > from && i <= target ? -step : from > target && i >= target && i < from ? step : 0;
    n.style.transform = shift ? `translateX(${shift}px)` : '';
  });
}

function tabDragEnd(commit) {
  const d = tabDrag;
  tabDrag = null;
  if (!d?.on) return;
  document.body.classList.remove('tab-dragging');
  const detached = commit && els.tabs.querySelector('.tab.detach');
  if (detached) {
    winCall('new_window', { path: d.t.path });
    closeTab(d.t);
  } else if (commit && d.target !== d.from) {
    tabs.splice(d.from, 1);
    tabs.splice(d.target, 0, d.t);
    saveTabs();
  } else renderTabs();
}
document.addEventListener('mousemove', tabDragMove);
document.addEventListener('mouseup', () => tabDragEnd(true));
window.addEventListener('blur', () => tabDragEnd(false));
els.tabs.addEventListener('click', (ev) => {
  const c = ev.target.closest('[data-close]');
  if (c) closeTab(tabs.find((x) => x.id === +c.dataset.close));
});
els.tabs.addEventListener('dblclick', (ev) => { if (!ev.target.closest('.tab')) newTab(); });
els.tabs.addEventListener('contextmenu', (ev) => {
  const el = ev.target.closest('.tab');
  if (!el) return;
  ev.preventDefault();
  ev.stopPropagation();
  const t = tabs.find((x) => x.id === +el.dataset.id);
  if (!t) return;
  const idx = tabs.indexOf(t);
  showMenu(ev.clientX, ev.clientY, [
    { label: 'Dupliquer l’onglet', run: () => newTab(t.path, { activate: true }) },
    { label: 'Ouvrir dans une nouvelle fenêtre', run: () => winCall('new_window', { path: t.path === HOME ? '::home' : t.path }) },
    '-',
    { label: 'Fermer l’onglet', kbd: 'Ctrl+W', run: () => closeTab(t) },
    {
      label: 'Fermer les autres onglets',
      disabled: tabs.length <= 1,
      run: () => {
        const others = tabs.filter((x) => x !== t);
        others.forEach((x) => {
          if (x.path && x.path !== HOME) { closedTabs.push(x.path); if (closedTabs.length > 20) closedTabs.shift(); }
        });
        tabs.splice(0, tabs.length, t);
        if (tab !== t) { tab = null; switchTab(t); }
        else { renderTabs(); saveTabs(); }
      },
    },
    {
      label: 'Fermer les onglets à droite',
      disabled: idx >= tabs.length - 1,
      run: () => {
        const right = tabs.splice(idx + 1);
        right.forEach((x) => {
          if (x.path && x.path !== HOME) { closedTabs.push(x.path); if (closedTabs.length > 20) closedTabs.shift(); }
        });
        if (!tabs.includes(tab)) { tab = null; switchTab(t); }
        else { renderTabs(); saveTabs(); }
      },
    },
    '-',
    { label: 'Rouvrir l’onglet fermé', kbd: 'Ctrl+Maj+T', disabled: !closedTabs.length, run: reopenClosedTab },
  ]);
});
els.newTab.onclick = () => newTab();

/* ---------------- Barre de titre maison ---------------- */
// La fenêtre n'a plus de cadre Windows : le vide de la bande des onglets la déplace (double-clic = agrandir /
// restaurer), le logo aussi dès qu'on le tire de quelques pixels (un simple clic ouvre toujours son menu).
const appWin = window.__TAURI__.window.getCurrentWindow();
const winMax = document.querySelector('#winctl [data-win="max"]');
$('winctl').addEventListener('click', (ev) => {
  const a = ev.target.closest('[data-win]')?.dataset.win;
  if (a === 'min') appWin.minimize();
  else if (a === 'max') appWin.toggleMaximize();
  else if (a === 'close') appWin.close();
});
async function syncMaximized() {
  const max = await appWin.isMaximized().catch(() => false);
  winMax.textContent = max ? '' : '';
  winMax.title = max ? 'Niveau inférieur' : 'Agrandir';
}
appWin.onResized(syncMaximized);
syncMaximized();

$('tabbar').addEventListener('mousedown', (ev) => {
  if (ev.button !== 0 || ev.target.closest('.tab, button, input')) return;
  ev.preventDefault();
  if (ev.detail === 2) appWin.toggleMaximize();
  else appWin.startDragging();
});

const brandEl = document.querySelector('.sidebar .brand');
let brandPress = null, brandDragged = false;
brandEl.addEventListener('mousedown', (ev) => {
  brandDragged = false;
  if (ev.button === 0) brandPress = { x: ev.clientX, y: ev.clientY };
});
document.addEventListener('mousemove', (ev) => {
  if (!brandPress) return;
  if (!(ev.buttons & 1)) { brandPress = null; return; }
  if (Math.hypot(ev.clientX - brandPress.x, ev.clientY - brandPress.y) < 4) return;
  brandPress = null;
  brandDragged = true;
  appWin.startDragging();
});
document.addEventListener('mouseup', () => { brandPress = null; });
// Pas de menu du logo après un déplacement (écouteur de capture : passe avant celui de features.js)
brandEl.addEventListener('click', (ev) => {
  if (brandDragged) { brandDragged = false; ev.stopImmediatePropagation(); }
}, true);

/* ---------------- Surveillance du dossier ---------------- */

let renaming = false;
let autoTimer = 0;

function watchCurrent() {
  invoke('watch_dir', { path: tab.path === HOME || tab.virtual || tab.trash || tab.net ? null : tab.path }).catch(() => { /* lecteur non surveillable */ });
}

listen('dir-changed', (ev) => {
  if (tab.path === HOME || !samePath(ev.payload, tab.path)) return;
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => { if (!renaming) refresh(); }, 250);
});

/* ---------------- Rendu ---------------- */

/* Tri mémorisé par dossier : changer le tri d'un dossier ne touche pas les autres (nom croissant par défaut). */
let kSortBy = store.get('sortByFolder', {});
try { localStorage.removeItem('kane.sortKey'); localStorage.removeItem('kane.sortDir'); } catch { /* ignoré */ }

/** Applique à `prefs.sortKey / sortDir` le tri mémorisé pour le dossier de l'onglet actif. */
function syncSort() {
  const s = kSortBy[(tab?.path || '').toLowerCase()];
  prefs.sortKey = s?.key || (tab?.trash ? 'deleted' : 'name'); // Corbeille : les dernières suppressions d'abord
  prefs.sortDir = s?.dir || (tab?.trash ? -1 : 1);
}

/** Change le tri du dossier affiché (et de lui seul). */
function setSort(key, dir) {
  const id = tab.path.toLowerCase();
  prefs.sortKey = key; prefs.sortDir = dir;
  if (key === 'name' && dir === 1) delete kSortBy[id]; else kSortBy[id] = { key, dir };
  const ids = Object.keys(kSortBy);
  if (ids.length > 800) delete kSortBy[ids[0]]; // les plus anciens s'effacent
  store.set('sortByFolder', kSortBy);
  render();
}

function computeItems() {
  syncSort();
  const { sortKey: k, sortDir: d } = prefs;
  const canMemo = !tab.filter && !tab.deep && !COLS[k]?.meta && k !== 'rating';
  const groupMod = typeof kGroupModels !== 'undefined' ? kGroupModels : true;
  const memoKey = canMemo ? `${k}|${d}|${prefs.foldersFirst ? 1 : 0}|${prefs.showHidden ? 1 : 0}|${prefs.showProtected ? 1 : 0}|${groupMod ? 1 : 0}` : '';
  if (canMemo && tab._memoEntries === tab.entries && tab._memoKey === memoKey && tab._memoItems) {
    return tab._memoItems.slice();
  }
  const flt = parseFilter(tab.filter);
  // isCompanionHidden (kaneos.js) : fichiers voisins d'un modèle d'IA regroupés sous lui
  const list = tab.entries.filter((e) => (prefs.showHidden || !e.hidden) && (prefs.showProtected || !e.protected) && matchFilter(e, flt) && !isCompanionHidden(e));
  // Recherche par description (vision.js) : les images qui ressemblent le plus d'abord
  if (tab.deep?.vision) return list.sort((a, b) => (b.score || 0) - (a.score || 0));
  list.sort((a, b) => {
    if (prefs.foldersFirst && a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    let r = 0;
    if (k === 'size') r = a.size - b.size;
    else if (k === 'modified') r = a.modified - b.modified;
    else if (k === 'type') r = collator.compare(a.type, b.type);
    else if (COLS[k]) r = COLS[k].cmp(a, b); // colonnes personnalisables (meta.js)
    return (r || collator.compare(a.display || a.name, b.display || b.name)) * d;
  });
  if (canMemo) {
    tab._memoEntries = tab.entries;
    tab._memoKey = memoKey;
    tab._memoItems = list.slice();
  }
  return list;
}

// Les réglages globaux restent les valeurs par défaut des dossiers sans réglage propre.
const folderViewKey = (path) => path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
let kFolderViewsCache = null;
function folderViews() {
  if (!kFolderViewsCache) {
    const saved = store.get('viewByFolder', {});
    kFolderViewsCache = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  }
  return kFolderViewsCache;
}
function syncFolderView() {
  const local = folderViews()[folderViewKey(tab.path)];
  const v = (tab?.deep?.vision && tab.entries?.length) ? 'grid' : (local?.view ?? store.get('view', 'list'));
  const d = local?.density ?? store.get('density', 'comfortable');
  const size = local?.iconSize ?? store.get('iconSize', 64);
  const nextView = v === 'grid' ? 'grid' : 'list';
  const nextDensity = d === 'compact' ? 'compact' : 'comfortable';
  const nextSize = [64, 96, 128, 192, 256].includes(size) ? size : 64;
  if (prefs.view !== nextView || prefs.density !== nextDensity || prefs.iconSize !== nextSize || !document.body.dataset.lookReady) {
    prefs.view = nextView;
    prefs.density = nextDensity;
    prefs.iconSize = nextSize;
    document.body.dataset.lookReady = '1';
    applyLook();
  }
}
function saveFolderView() {
  if (tab.path === HOME || tab?.deep?.vision) return;
  const saved = folderViews(), key = folderViewKey(tab.path);
  delete saved[key]; // le dernier dossier réglé passe à la fin
  saved[key] = { view: prefs.view, density: prefs.density, iconSize: prefs.iconSize };
  const keys = Object.keys(saved);
  if (keys.length > 800) delete saved[keys[0]];
  store.set('viewByFolder', saved);
}

const isHomeView = (t = tab) => !!t && t.path === HOME && !t.deep;

function render(deferWindow = false, animate = true) {
  syncFolderView();
  if (isHomeView()) { tab.items = []; renderHome(); }
  else { tab.items = computeItems(); applyGroups(); renderFiles(animate, deferWindow); ensureSortMeta(); } // regroupement : groups.js
  renderChrome();
  schedulePreview();
}

window.addEventListener('storage', (ev) => {
  if ((ev.key === 'kane.showHomeRecent' || ev.key === 'kane.recentHidden') && tab) {
    prefs.showHomeRecent = store.get('showHomeRecent', false);
    if (isHomeView() && typeof epRefreshHomeRecent === 'function') epRefreshHomeRecent();
    return;
  }
  if (ev.key !== 'kane.viewByFolder' || !tab) return;
  kFolderViewsCache = null;
  try {
    const key = folderViewKey(tab.path);
    if (JSON.stringify(JSON.parse(ev.oldValue || '{}')?.[key]) === JSON.stringify(JSON.parse(ev.newValue || '{}')?.[key])) return;
  } catch { /* réglage illisible : revenir aux valeurs par défaut */ }
  const top = els.content.scrollTop;
  render(true);
  els.content.scrollTop = top;
  renderWindow(true);
});

const view = { cols: 1, stride: ROW_H, first: -1, last: -1 };

function renderFiles(animate = true, deferWindow = false) {
  view.first = view.last = -1;
  if (!tab.loaded) { els.content.innerHTML = ''; return; }
  if (!tab.items.length && !tab.groups) { // (groupes tous repliés : leurs en-têtes restent affichés)
    els.content.innerHTML = tab.filter
      ? `<div class="empty"><div><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><p>${tab.deep?.running ? 'Recherche dans les sous-dossiers…' : `Aucun résultat pour « ${esc(tab.filter)} »`}</p>` +
        (!tab.deep && !tab.virtual ? '<p class="empty-hint">Entrée : chercher aussi dans tous les sous-dossiers</p>' : '') + '</div></div>'
      : `<div class="empty"><div><svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg><p>Ce dossier est vide</p></div></div>`;
    return;
  }
  if (prefs.view === 'grid') {
    els.content.innerHTML = '<div class="vbody grid" id="vbody"><div class="vwin grid" id="vwin"></div></div>';
  } else {
    const arrow = (k) => prefs.sortKey !== k ? '' : prefs.sortDir > 0
      ? '<svg viewBox="0 0 24 24"><path d="m6 15 6-6 6 6"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>';
    listCols = visibleColumns(els.content.clientWidth - 48); // colonnes choisies qui tiennent dans la largeur (meta.js)
    els.content.innerHTML =
      `<div class="list-head"><button data-sort="name">Nom ${arrow('name')}</button>${listCols.map((k) => headCell(k, arrow)).join('')}` +
      `</div><div class="vbody list" id="vbody"><div class="vwin" id="vwin"></div></div>`;
  }
  layoutWindow();
  if (!deferWindow) renderWindow(true); // sinon, le zoom rend après avoir restauré le défilement
  // Petite animation d'entrée nerveuse, seulement à l'ouverture initiale d'un dossier (pas au défilement ni au retour)
  const vw = paneEl('vwin');
  if (animate && prefs.animations) {
    vw.classList.add('enter');
    setTimeout(() => vw.classList.remove('enter'), 210);
  }
}

/** Calcule colonnes et hauteur totale de la zone virtualisée. */
function layoutWindow() {
  const vbody = paneEl('vbody');
  if (!vbody) return;
  if (prefs.view === 'grid') {
    view.cols = Math.max(1, Math.floor((vbody.clientWidth + GAP) / (TILE_W + GAP)));
    view.stride = TILE_H + GAP;
    paneEl('vwin').style.gridTemplateColumns = `repeat(${view.cols}, minmax(0, 1fr))`;
  } else {
    view.cols = 1;
    view.stride = ROW_H;
    els.content.style.setProperty('--cols', colTemplate(listCols));
  }
  if (tab.groups) { vbody.style.height = buildGroupLayout() + 'px'; return; } // lignes de hauteurs différentes (groups.js)
  const rows = Math.ceil(tab.items.length / view.cols);
  vbody.style.height = rows * view.stride + 'px';
}

function itemHtml(e, i) {
  let c = 'item';
  if (tab.selected.has(e.path)) c += ' sel';
  if (i === tab.focus) c += ' focus';
  if (shared.cut.has(e.path)) c += ' cut';
  if (e.hidden) c += ' hidden-file';
  if (e.is_dir) c += ' dir';
  if (prefs.view === 'grid') {
    const visual = weVisual(e) || (e.is_dir && folderVisual(e)) || (isApp(e)
      ? `<img class="thumb icon" src="${thumbUrl(e, Math.max(64, TILE_ICON), 'i')}" decoding="async" draggable="false" alt="">`
      : wantsThumb(e)
        ? `<img class="thumb" src="${thumbUrl(e, Math.max(128, TILE_ICON * 2))}" decoding="async" draggable="false" alt="">`
        : fileIcon(e));
    return `<div class="${c} tile" data-i="${i}" title="${esc(e.name)}">${visual}<div class="label">${tagDot(e)}${esc(itemLabel(e))}</div>${ratingBadge(e)}</div>`;
  }
  const icon = isApp(e)
    ? `<img class="ficon" src="${thumbUrl(e, 24, 'i')}" decoding="async" draggable="false" alt="">`
    : wantsListThumb(e)
      ? `<img class="ficon thumb-mini" src="${thumbUrl(e, 48)}" decoding="async" draggable="false" alt="">`
      : fileIcon(e);
  return `<div class="${c} row" data-i="${i}">` +
    `<div class="name">${icon}${tagDot(e)}<span>${esc(itemLabel(e))}</span>${itemBadges(e)}</div>` +
    `${listCols.map((k) => cellHtml(k, e)).join('')}</div>`;
}

/** N'affiche que les éléments visibles (+ une marge) : instantané même avec 100 000 fichiers. */
function renderWindow(force) {
  const vbody = paneEl('vbody');
  const vwin = paneEl('vwin');
  if (!vbody || !vwin || (renaming && !force)) return;
  if (tab.vrows) { renderGroupedWindow(force); return; }
  const top = els.content.scrollTop - vbody.offsetTop;
  const rows = Math.ceil(tab.items.length / view.cols);
  const pad = prefs.view === 'grid' ? 4 : 10;
  const r0 = Math.max(0, Math.floor(top / view.stride) - pad);
  const r1 = Math.min(rows, Math.ceil((top + els.content.clientHeight) / view.stride) + pad);
  const first = r0 * view.cols;
  const last = Math.min(tab.items.length, r1 * view.cols);
  if (!force && first === view.first && last === view.last) return;
  const prevFirst = view.first, prevLast = view.last;
  view.first = first;
  view.last = last;
  vwin.style.transform = `translateY(${r0 * view.stride}px)`;
  const html = (a, b) => {
    let h = '';
    for (let i = a; i < b; i++) h += itemHtml(tab.items[i], i);
    return h;
  };
  // Reconstruction complète (changement de données, de mise en page, grand saut de défilement)
  if (force || prevFirst < 0 || first >= prevLast || last <= prevFirst) { vwin.innerHTML = html(first, last); requestVisibleMeta(); return; }
  // Défilement normal : on ne touche qu'aux lignes qui entrent ou sortent (miniatures conservées, pas de rechargement)
  while (vwin.firstChild && +vwin.firstChild.dataset.i < first) vwin.firstChild.remove();
  while (vwin.lastChild && +vwin.lastChild.dataset.i >= last) vwin.lastChild.remove();
  if (first < prevFirst) vwin.insertAdjacentHTML('afterbegin', html(first, Math.min(prevFirst, last)));
  if (last > prevLast) vwin.insertAdjacentHTML('beforeend', html(Math.max(prevLast, first), last));
  requestVisibleMeta();
}

let scrollRaf = 0;
els.content.addEventListener('scroll', () => {
  cancelSlowRename();
  if (!scrollRaf) scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; renderWindow(false); });
}, { passive: true });

let resizeRaf = 0;
new ResizeObserver(() => {
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    if (!tab || isHomeView() || !paneEl('vbody')) return;
    // Moins (ou plus) de colonnes qui tiennent : l'en-tête doit être reconstruit
    if (prefs.view === 'list' && visibleColumns(els.content.clientWidth - 48).join() !== listCols.join()) {
      const top = els.content.scrollTop;
      render();
      els.content.scrollTop = top;
      return;
    }
    const previousCols = view.cols;
    layoutWindow();
    // Les tuiles s'adaptent en CSS : garder les images tant que les colonnes ne changent pas.
    renderWindow(previousCols !== view.cols);
  });
}).observe(els.content);

// Miniature / icône indisponible -> repli direct sur le fichier image si affichable, sinon icône typée (sans reboucler)
els.content.addEventListener('error', (ev) => {
  const img = ev.target;
  if (img.tagName !== 'IMG') return;
  if (img.closest('.mosaic')) { img.remove(); return; }
  const it = img.closest('.item');
  const e = it && tab.items[+it.dataset.i];
  if (!e) return;
  if (!img.dataset.fb && !e.is_dir && !e.virtual && !isCloudOnly(e) && IMG_VIEW.has(e.ext)) {
    img.dataset.fb = '1';
    img.src = convertFileSrc(e.path);
    return;
  }
  if (img.classList.contains('mficon')) { img.outerHTML = ICON_FILE; return; }
  img.outerHTML = e.is_dir ? ICON_FOLDER : fileIcon(e);
}, true);

function driveName(d) {
  // Lecteur réseau (1.27.0) : « Photos (\\NAS) (Z:) », comme l'Explorateur
  if (d.remote && !d.label) {
    const [server, ...rest] = d.remote.replace(/^\\\\/, '').split('\\');
    return `${rest.join('\\') || server} (\\\\${server}) (${d.letter}:)`;
  }
  return `${d.label || 'Disque local'} (${d.letter}:)`;
}
const driveIcon = (d) => (d.remote ? ICON_NETDRIVE : ICON_DRIVE);

function renderHome() {
  const q = (tab?.filter || '').trim().toLowerCase();
  const match = (...fields) => !q || fields.some((f) => String(f || '').toLowerCase().includes(q));
  const placesList = q ? quickPlaces().filter((p) => match(p.name, p.path)) : [];
  const places = placesList.map((p) =>
    `<button class="card place-card" data-path="${esc(p.path)}"><span class="card-ico">${placeIcon(p)}</span><div class="info"><div class="title">${esc(p.name)}</div><div class="sub">${esc(p.path)}</div></div></button>`
  ).join('');
  const drivesList = shared.drives.filter((d) => match(driveName(d), d.path, d.remote));
  const drives = drivesList.map((d) => {
    const used = d.total ? Math.max(0, Math.min(1, (d.total - d.free) / d.total)) : 0;
    const pct = Math.round(used * 100);
    const circ = 2 * Math.PI * 18;
    const off = (circ * (1 - used)).toFixed(1);
    const tone = used >= 0.9 ? 'danger' : used >= 0.75 ? 'warn' : 'ok';
    const ring = d.total
      ? `<span class="drive-ring ${tone}" aria-hidden="true"><svg viewBox="0 0 44 44"><circle class="ring-bg" cx="22" cy="22" r="18"/><circle class="ring-fg" cx="22" cy="22" r="18" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${off}"/></svg><b>${pct}%</b></span>`
      : `<span class="card-ico">${driveIcon(d)}</span>`;
    const usedBytes = d.total ? Math.max(0, d.total - d.free) : 0;
    const metaExtra = [usedBytes ? `${fmtSize(usedBytes)} utilisés` : '', d.fs || ''].filter(Boolean).join(' · ');
    return `<button class="card drive-card" data-path="${esc(d.path)}"${d.remote ? ` title="${esc(d.remote)}"` : ''}>${ring}<div class="info"><div class="title">${esc(driveName(d))}</div>` +
      (d.total
        ? `<div class="sub"><b>${fmtSize(d.free)}</b> libres sur ${fmtSize(d.total)}</div><div class="drive-meta">${esc(metaExtra)}</div>`
        : (d.fs ? `<div class="drive-meta">${esc(d.fs)}</div>` : '')) +
      `</div></button>`;
  }).join('') + (match('réseau', 'reseau', 'nas', 'pc', 'partage') ? `<button class="card place-card" data-path="${NETWORK}"><span class="card-ico">${ICON_NETWORK}</span><div class="info"><div class="title">Réseau</div><div class="sub">PC et NAS du réseau, lecteurs partagés</div></div></button>` : '');
  const localDrives = shared.drives.filter((d) => d.total && !d.remote);
  const totBytes = localDrives.reduce((s, d) => s + (d.total || 0), 0);
  const freeBytes = localDrives.reduce((s, d) => s + (d.free || 0), 0);
  const usedPct = totBytes ? Math.round(((totBytes - freeBytes) / totBytes) * 100) : 0;
  const hero = !q ? `<section class="home-hero"><div class="home-hero-copy"><span class="home-eyebrow">KANE EXPLORER</span><h1>Espace de travail</h1><p>${localDrives.length} lecteur${localDrives.length > 1 ? 's' : ''} local${localDrives.length > 1 ? 'aux' : ''}${totBytes ? ` · <b>${fmtSize(freeBytes)}</b> libres sur ${fmtSize(totBytes)} (${usedPct}% utilisés)` : ''}</p></div><div class="home-hero-actions"><button type="button" class="home-pill" data-home-act="diskmgmt" title="Ouvrir Gestion des disques Windows (diskmgmt.msc)">Gestion des disques</button><button type="button" class="home-pill" data-home-act="systools" title="Outils Windows classiques (Nettoyage, Périphériques, Réseau, Stockage…)">Outils Windows ▾</button><button type="button" class="home-pill" data-home-act="dual" title="Basculer le double panneau (Ctrl+Maj+D)">◫ Double panneau</button><button type="button" class="home-pill" data-home-act="tab" title="Nouvel onglet (Ctrl+T)">＋ Nouvel onglet</button></div></section>` : '';
  const emptyHint = q && !places && !drives ? `<p class="empty">Aucun raccourci correspondant — appuyez sur <b>Entrée</b> pour rechercher « ${esc(tab.filter.trim())} » sur tout le PC.</p>` : '';
  els.content.innerHTML = `<div class="home">${hero}${drives ? `<h2>Lecteurs &amp; Stockage</h2><div class="cards drive-cards">${drives}</div>` : ''}${places ? `<h2>Dossiers correspondants</h2><div class="cards">${places}</div>` : ''}${emptyHint}</div>`;
  const bDisk = els.content.querySelector('[data-home-act="diskmgmt"]');
  if (bDisk) bDisk.onclick = () => invoke('open_system_tool', { tool: 'diskmgmt', arg: null }).catch((err) => toast(cleanError(err), 'error'));
  const bSys = els.content.querySelector('[data-home-act="systools"]');
  if (bSys) bSys.onclick = () => {
    const r = bSys.getBoundingClientRect();
    if (typeof epSystemToolsMenu === 'function') showMenu(r.left, r.bottom + 6, epSystemToolsMenu());
  };
  const bDual = els.content.querySelector('[data-home-act="dual"]');
  if (bDual) bDual.onclick = () => { if (typeof toggleDual === 'function') toggleDual(); else document.getElementById('dual-btn')?.click(); };
  const bTab = els.content.querySelector('[data-home-act="tab"]');
  if (bTab) bTab.onclick = () => newTab(HOME);
  if (typeof epAppendRecentToHome === 'function') epAppendRecentToHome(els.content);
}

function segments(path) {
  const segs = [{ name: 'Accueil', path: HOME }];
  if (path === HOME) return segs;
  if (path === TRASH) return [...segs, { name: 'Corbeille', path: TRASH }];
  // Réseau (1.27.0) : Accueil › Réseau › NAS › Photos › …
  if (path === NETWORK || path.startsWith('\\\\')) {
    segs.push({ name: 'Réseau', path: NETWORK });
    const parts = path === NETWORK ? [] : path.slice(2).split('\\').filter(Boolean);
    let acc = '\\\\';
    parts.forEach((part, i) => { acc += (i ? '\\' : '') + part; segs.push({ name: part, path: acc }); });
    return segs;
  }
  const m = path.match(/^([A-Za-z]:)\\?(.*)$/);
  if (!m) { segs.push({ name: path, path }); return segs; }
  const root = m[1].toUpperCase() + '\\';
  const drive = shared.drives.find((d) => samePath(d.path, root));
  segs.push({ name: drive ? driveName(drive) : m[1].toUpperCase(), path: root });
  let acc = root;
  for (const part of m[2].split('\\').filter(Boolean)) {
    acc = acc.endsWith('\\') ? acc + part : acc + '\\' + part;
    segs.push({ name: part, path: acc });
  }
  return segs;
}

function renderChrome() {
  els.crumbs.innerHTML = segments(tab.path)
    .map((s) => `<button class="crumb" data-path="${esc(s.path)}">${esc(s.name)}</button>`)
    .join(CHEVRON);
  els.crumbs.scrollLeft = els.crumbs.scrollWidth;

  markActive();
  if (typeof renderAiBar === 'function') renderAiBar(); // filtres IA (studio.js)
  if (typeof syncSaveBtn === 'function') syncSaveBtn(); // bouton « Enregistrer la recherche » (search.js)
  if (typeof renderDeepBar === 'function') renderDeepBar(); // bandeau « Chercher dans les sous-dossiers » (search.js)
  if (typeof renderTrashBar === 'function') renderTrashBar(); // bandeau de la Corbeille (trash.js)
  if (typeof renderNetBar === 'function') renderNetBar(); // bandeau du Réseau (network.js)
  if (typeof renderRulesBadge === 'function') renderRulesBadge(); // « ⚡ 2 règles » (rules.js)
  if (typeof paintPaneHeads === 'function') paintPaneHeads(); // en-têtes du double panneau (dual.js)

  els.back.disabled = tab.hIndex <= 0;
  els.forward.disabled = tab.hIndex >= tab.history.length - 1;
  els.up.disabled = tab.path === HOME;
  // Accueil : recherche toujours active (index instantané si activé, sinon recherche sur les disques du PC)
  const pcSearch = tab.path === HOME && typeof indexReady === 'function' && indexReady();
  els.search.disabled = false;
  els.search.placeholder = tab.path === HOME
    ? (pcSearch ? 'Rechercher sur tout le PC…' : 'Rechercher sur le PC… (Entrée pour lancer)')
    : 'Rechercher… (type:image note:4 p:prompt)';
  if (typeof syncClearSearch === 'function') syncClearSearch();
  els.hidden.classList.toggle('on', prefs.showHidden);
  els.previewBtn.classList.toggle('on', prefs.preview);
  els.viewList.classList.toggle('on', prefs.view === 'list');
  els.viewGrid.classList.toggle('on', prefs.view === 'grid');
  els.preview.hidden = els.splitter.hidden = !prefs.preview;
  els.preview.style.width = prefs.previewWidth + 'px';
  renderTabs();
  updateActions();
  updateStatus();
}

/** Met en évidence l'élément de la barre latérale qui correspond au dossier affiché. */
function markActive() {
  document.querySelectorAll('.nav-item[data-path]').forEach((b) => {
    const p = b.dataset.path;
    b.classList.toggle('active', !b.dataset.file && (p === HOME ? tab.path === HOME : tab.path !== HOME && samePath(p, tab.path)));
  });
}

function updateActions() {
  const home = tab.path === HOME;
  const ro = home || !!tab.trash || (!!tab.net && !tab.deep);
  const n = tab.selected.size;
  els.newFolder.disabled = els.paste.disabled = els.terminal.disabled = ro;
  els.cut.disabled = els.copy.disabled = n === 0 || !!tab.trash || (!!tab.net && !tab.deep);
  els.del.disabled = n === 0 || (!!tab.net && !tab.deep);
  els.del.title = tab.trash ? 'Supprimer définitivement (Suppr)' : 'Envoyer à la Corbeille (Suppr)';
  els.rename.disabled = n !== 1 || !!tab.trash || (!!tab.net && !tab.deep);
  els.props.disabled = els.more.disabled = (home && n === 0) || (!!tab.net && !tab.deep);
}

function updateStatus() {
  if (isHomeView()) {
    els.count.textContent = `${plural(shared.places.length, 'dossier')} · ${plural(shared.drives.length, 'lecteur')}`;
    els.sel.textContent = '';
    return;
  }
  els.count.textContent = plural(tab.items.length, 'élément');
  renderStatusExtra();
  const sel = selectedEntries();
  if (!sel.length) { els.sel.textContent = ''; return; }
  const size = sel.reduce((s, e) => s + (e.is_dir ? 0 : e.size), 0);
  els.sel.textContent = `${sel.length} sélectionné${sel.length > 1 ? 's' : ''}` + (size ? ` · ${fmtSize(size)}` : '');
}

function renderSidebar() {
  renderPinned();
  els.places.innerHTML = quickPlaces().map(quickItemHtml).join('');
  els.drives.innerHTML = shared.drives.map((d) => {
    const used = d.total ? (d.total - d.free) / d.total : 0;
    const tip = [d.remote, d.total ? `${fmtSize(d.free)} libres sur ${fmtSize(d.total)}` : ''].filter(Boolean).join(' · ');
    return `<button class="nav-item" data-path="${esc(d.path)}" title="${esc(tip)}">${driveIcon(d)}<span>${esc(driveName(d))}</span>` +
      (d.total ? `<span class="mini-bar"><i style="width:${(used * 100).toFixed(1)}%"></i></span>` : '') + '</button>';
  }).join('');
  if (tab) markActive();
}

/** Dossiers personnels tout de suite ; lecteurs (espace libre : un disque en veille peut tarder) dès qu'ils répondent.
 *  `wait: false` : rend la main après les dossiers, `drivesReady` signale la fin des lecteurs. */
let drivesReady = Promise.resolve();
async function loadSidebar({ wait = true } = {}) {
  const d = invoke('drives');
  shared.places = await invoke('places');
  renderSidebar();
  drivesReady = d.then((list) => { shared.drives = list; renderSidebar(); }).catch(() => {});
  if (wait) await drivesReady;
}

/* ---------------- Sélection ---------------- */

function selectOnly(i) { tab.selected = new Set([tab.items[i].path]); tab.anchor = i; }
function toggleSel(i) {
  const p = tab.items[i].path;
  if (tab.selected.has(p)) tab.selected.delete(p); else tab.selected.add(p);
  tab.anchor = i;
}
function selectRange(a, b, add) {
  if (!add) tab.selected.clear();
  const [lo, hi] = a < b ? [a, b] : [b, a];
  for (let j = lo; j <= hi; j++) tab.selected.add(tab.items[j].path);
}
function clearSelection() { tab.selected.clear(); tab.anchor = tab.focus = -1; paintSelection(); }

/** Met à jour l'état visuel des éléments affichés sans tout reconstruire. */
function paintSelection() {
  const vwin = paneEl('vwin');
  if (vwin) {
    for (const el of vwin.children) {
      const i = +el.dataset.i;
      const e = tab.items[i];
      if (!e) continue; // en-tête de groupe
      el.classList.toggle('sel', tab.selected.has(e.path));
      el.classList.toggle('focus', i === tab.focus);
      el.classList.toggle('cut', shared.cut.has(e.path));
    }
  }
  updateActions();
  updateStatus();
  schedulePreview();
  if (tab.trash) renderTrashBar(); // « Restaurer la sélection (N) »
}

const itemEl = (i) => els.content.querySelector(`.item[data-i="${i}"]`);

function scrollToItem(i) {
  const vbody = paneEl('vbody');
  if (!vbody || i < 0) return;
  if (tab.vrows) { scrollToItemGrouped(i); return; }
  const c = els.content;
  const head = prefs.view === 'list' ? ROW_H : 0;
  const y = vbody.offsetTop + Math.floor(i / view.cols) * view.stride;
  if (y - head < c.scrollTop) c.scrollTop = y - head - 4;
  else if (y + view.stride > c.scrollTop + c.clientHeight) c.scrollTop = y + view.stride - c.clientHeight + 4;
  renderWindow(false);
}

function moveFocus(target, shift) {
  const n = tab.items.length;
  if (!n) return;
  const i = Math.max(0, Math.min(n - 1, target));
  if (shift && tab.anchor >= 0) selectRange(tab.anchor, i, false);
  else selectOnly(i);
  tab.focus = i;
  scrollToItem(i);
  paintSelection();
}

const selectedEntries = () => tab.items.filter((e) => tab.selected.has(e.path));
const selectedPaths = () => [...tab.selected];

/* ---------------- Actions ---------------- */

/** Nom affiché : extension masquée si l'option est désactivée (comme l'Explorateur). */
function displayName(e) {
  if (e.display) return e.display; // nom traduit par Windows
  return !prefs.showExt && !e.is_dir && e.ext ? e.name.slice(0, -(e.ext.length + 1)) : e.name;
}

/** Ouvre un élément. Les dossiers suivent l'option « Ouvrir les dossiers ». */
async function openEntry(e) {
  if (e.virtual) return e.is_dir ? navigate(e.path) : openVirtual(e); // élément d'une archive (archive.js)
  // Archives : confiées à 7-Zip, WinRAR… (1.26.0, Kane ne les ouvre plus lui-même) ; un .iso reste monté par Windows
  if (isBrowsableArchive(e)) return openArchiveExternal(e.path);
  if (e.is_dir) {
    if (prefs.openFolders === 'tab') return newTab(e.path);
    if (prefs.openFolders === 'window') return winCall('new_window', { path: e.path });
    return navigate(e.path);
  }
  // Images et vidéos : visionneuse de Kane, avec ← → pour passer à la suivante dans le dossier
  if (prefs.viewerOnOpen && isViewable(e)) {
    const list = tab.items.filter(isViewable);
    const i = list.findIndex((x) => x.path === e.path);
    return i >= 0 ? openViewer(list, i) : openViewer([e], 0);
  }
  try { await invoke('open_path', { path: e.path }); }
  catch (err) { toast(cleanError(err), 'error'); }
}

/** Carte de l'accueil : un dossier s'ouvre dans Kane, un fichier épinglé avec son application. */
const EXEC_EXT = set('exe msi bat cmd com scr ps1 vbs jar');
/** Cet élément s'ouvre-t-il d'un seul clic ? Dossiers et lecteurs : oui (sauf mode « double-clic ») ; fichiers : seulement en mode « tout en un clic », hors exécutables. */
function clicksOpen(e) {
  const m = prefs.clickMode;
  if (m === 'double' || !e) return false;
  if (e.is_dir) return true;
  return m === 'single' && !EXEC_EXT.has(e.ext || '');
}
const cardEntry = (card) => ({ is_dir: !card.dataset.file, ext: extOf(card.dataset.path || '') });

function openCard(card) {
  if (card.dataset.file) invoke('open_path', { path: card.dataset.path }).catch((e) => toast(cleanError(e), 'error'));
  else navigate(card.dataset.path);
}

function openSelection() {
  const sel = selectedEntries();
  if (sel.length === 1) return openEntry(sel[0]);
  const files = sel.filter((e) => !e.is_dir);
  if (prefs.viewerOnOpen && files.length && files.every(isViewable)) openViewer(files, 0); // sélection d'images : visionneuse
  else files.forEach(openEntry);
  sel.filter((e) => e.is_dir).forEach((e) => newTab(e.path, { activate: false }));
}

async function doTrash() {
  if (tab.trash) return trashDeleteForever(); // dans la Corbeille : suppression définitive, après confirmation (trash.js)
  if (blockedVirtual()) return;
  const shown = selectedPaths();
  if (!shown.length) return;
  const paths = withCompanions(shown); // un modèle d'IA part avec ses fichiers voisins (kaneos.js)
  const extra = paths.length - shown.length;
  const withExtra = extra ? ` (avec ${extra} fichier${extra > 1 ? 's' : ''} associé${extra > 1 ? 's' : ''})` : '';
  if (prefs.confirmDelete) {
    const what = shown.length > 1 ? `ces ${shown.length} éléments` : `« ${basename(shown[0])} »`;
    if (!(await confirmDialog(`Envoyer ${what}${withExtra} à la Corbeille ?`, 'Envoyer à la Corbeille', true))) return;
  }
  try {
    await releaseHandles();
    if (await invoke('trash_paths', { paths })) { toast('Opération annulée'); await refresh(); return; }
    toast((shown.length > 1 ? `${shown.length} éléments envoyés à la Corbeille` : `« ${basename(shown[0])} » envoyé à la Corbeille`) + withExtra);
    pushUndo(shown.length > 1 ? `Corbeille : ${shown.length} éléments` : `Corbeille : ${basename(shown[0])}`, () => undoTrash(paths));
  } catch (e) { toast(cleanError(e), 'error'); }
  await refresh();
}

/** Copier / couper : passe par le presse-papiers Windows (compatible avec l'Explorateur). */
async function doCopy(cut) {
  if (tab.virtual) return archCopy(cut); // depuis une archive : extraction temporaire (archive.js)
  if (blockedVirtual()) return; // Corbeille : restaurer d'abord
  const shown = selectedPaths();
  if (!shown.length) return;
  const paths = withCompanions(shown);
  try {
    await invoke('clipboard_set', { paths, cut });
    shared.cut = cut ? new Set(paths) : new Set();
    paintSelection();
    toast(`${plural(shown.length, 'élément')} ${cut ? 'coupé' : 'copié'}${shown.length > 1 ? 's' : ''}`);
  } catch (e) { toast(cleanError(e), 'error'); }
}

async function doPaste() {
  if (tab.path === HOME || blockedVirtual()) return;
  let clip;
  try { clip = await invoke('clipboard_get'); }
  catch (e) { toast(cleanError(e), 'error'); return; }
  if (!clip.paths.length) {
    // Aucun fichier : tenter de coller une image du presse-papiers (ex. capture d'écran Win+Maj+S)
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    try {
      const pastedImg = await invoke('clipboard_paste_image', { dir: tab.path, name: `Capture ${stamp}.png` });
      if (pastedImg) {
        tab.selected = new Set([pastedImg]);
        toast(`Image collée : ${basename(pastedImg)}`);
        pushUndo('Collage d’image', () => undoCreate([pastedImg]));
        await refresh();
        const i = tab.items.findIndex((e) => e.path === pastedImg);
        if (i >= 0) { tab.focus = tab.anchor = i; scrollToItem(i); paintSelection(); }
        return;
      }
    } catch (e) { toast(cleanError(e), 'error'); return; }
    toast('Le presse-papiers ne contient aucun fichier ni image');
    return;
  }
  let created = [];
  try {
    created = await pasteWithPrompt(clip.paths, tab.path, clip.cut);
    if (clip.cut) { shared.cut = new Set(); invoke('clipboard_clear').catch(() => {}); }
    tab.selected = new Set(created);
    toast(pastedText(created, clip.cut ? 'déplacé' : 'collé'));
    recordPaste(clip.paths, created, clip.cut, clip.cut ? 'Déplacement' : 'Collage');
  } catch (e) { toast(cleanError(e), 'error'); }
  await refresh();
  if (created.length) { const i = tab.items.findIndex((e) => e.path === created[0]); if (i >= 0) { tab.focus = i; scrollToItem(i); paintSelection(); } }
}

/* ----- Éléments déjà présents à la destination : le choix se fait dans Kane (plus la boîte de dialogue de Windows) ----- */

/** Demande quoi faire pour chaque élément qui existe déjà. Renvoie { nom en minuscules: 'replace' | 'skip' | 'both' } ou null si annulé. */
function askConflicts(conflicts, move) {
  return new Promise((resolve) => {
    const choice = conflicts.map(() => 'both');
    const info = (size, mod, dir) => (dir ? 'Dossier' : fmtSize(size)) + ' · ' + (mod ? fmtDate(mod) : '—');
    const radio = (i, v, label, dir) => `<label class="cf-opt"><input type="radio" name="cf${i}" value="${v}" ${choice[i] === v ? 'checked' : ''}><span>${label}</span></label>`;
    const rows = conflicts.map((c, i) => {
      const newer = c.is_dir ? '' : c.src_modified > c.dst_modified ? 'src' : c.src_modified < c.dst_modified ? 'dst' : '';
      const dir = c.is_dir && c.dst_is_dir;
      return `<div class="cf-row" data-i="${i}">
        <div class="cf-name">${c.is_dir ? ICON_FOLDER : fileIcon({ name: c.name, ext: extOf(c.name), is_dir: false })}<b title="${esc(c.name)}">${esc(c.name)}</b></div>
        <div class="cf-info"><span>${move ? 'Déplacé' : 'Copié'} : ${info(c.src_size, c.src_modified, c.is_dir)}${newer === 'src' ? ' <em>plus récent</em>' : ''}</span>
          <span>Sur place : ${info(c.dst_size, c.dst_modified, c.dst_is_dir)}${newer === 'dst' ? ' <em>plus récent</em>' : ''}</span></div>
        <div class="cf-opts">${radio(i, 'replace', dir ? 'Fusionner, remplacer' : 'Remplacer')}${radio(i, 'skip', dir ? 'Fusionner, garder l’existant' : 'Ignorer')}${radio(i, 'both', 'Garder les deux')}</div></div>`;
    }).join('');
    openWideModal(
      `<h2>${conflicts.length > 1 ? conflicts.length + ' éléments existent' : 'Un élément existe'} déjà à la destination</h2>
       <p class="lead">Choisissez ce qu'il faut faire pour ${conflicts.length > 1 ? 'chacun' : 'cet élément'}.</p>
       ${conflicts.length > 1 ? `<div class="cf-all"><span>Pour tous :</span>
         <button class="btn" data-all="replace">Tout remplacer</button><button class="btn" data-all="skip">Tout ignorer</button>
         <button class="btn" data-all="both">Garder les deux</button><button class="btn" data-all="newer">Remplacer si plus récent</button></div>` : ''}
       <div class="cf-list">${rows}</div>
       <div class="foot"><span></span><div style="display:flex;gap:8px"><button class="btn" data-r="0">Annuler</button><button class="btn primary" data-r="1">Continuer</button></div></div>`,
      resolve,
    );
    const setAll = (fn) => {
      conflicts.forEach((c, i) => {
        choice[i] = fn(c);
        const el = modalBox.querySelector(`input[name="cf${i}"][value="${choice[i]}"]`);
        if (el) el.checked = true;
      });
    };
    modalBox.onchange = (ev) => { const m = ev.target.name?.match(/^cf(\d+)$/); if (m) choice[+m[1]] = ev.target.value; };
    modalBox.onclick = (ev) => {
      const all = ev.target.closest('[data-all]')?.dataset.all;
      if (all) { setAll((c) => (all === 'newer' ? (c.src_modified > c.dst_modified ? 'replace' : 'skip') : all)); return; }
      const r = ev.target.closest('[data-r]')?.dataset.r;
      if (r === undefined) return;
      if (r === '0') { closeModal(null); return; }
      closeModal(Object.fromEntries(conflicts.map((c, i) => [c.name.toLowerCase(), choice[i]])));
    };
  });
}

/** Message après un collage : « 3 éléments copiés vers… », ou rien de fait si tout a été ignoré. */
function pastedText(created, verb, where = '') {
  const n = created.length;
  return n ? `${plural(n, 'élément')} ${verb}${n > 1 ? 's' : ''}${where}` : `Aucun élément ${verb} : tout a été ignoré`;
}

/** Colle / copie / déplace en réglant d'abord, dans Kane, les éléments déjà présents à la destination. */
async function pasteWithPrompt(paths, dest, cut) {
  let decisions = {};
  const conflicts = await invoke('paste_conflicts', { paths, dest, cut }).catch(() => []);
  if (conflicts.length) {
    decisions = await askConflicts(conflicts, cut);
    if (!decisions) throw new Error('Opération annulée');
  }
  // Résultat : les éléments créés ou modifiés (tableau habituel), plus de quoi annuler exactement (undo.js)
  const res = await invoke('paste', { paths, dest, cut, decisions });
  if (isLocalCacheable(dest)) dirCache.delete(dirCacheKey(dest));
  if (cut) {
    for (const src of paths) {
      const par = parentOf(src);
      if (par && isLocalCacheable(par)) dirCache.delete(dirCacheKey(par));
    }
  }
  return Object.assign(res.items, { ops: res.ops, replaced: res.replaced });
}

async function doNewFolder() {
  if (tab.path === HOME || blockedVirtual()) return;
  try {
    const p = await invoke('create_folder', { parent: tab.path });
    pushUndo('Nouveau dossier', () => undoCreate([p]), () => undoTrash([p]));
    tab.filter = ''; els.search.value = '';
    tab.selected = new Set([p]);
    await refresh();
    const i = tab.items.findIndex((e) => e.path === p);
    if (i >= 0) { tab.focus = tab.anchor = i; startRename(i); }
  } catch (e) { toast(cleanError(e), 'error'); }
}

function startRename(i) {
  const e = tab.items[i];
  if (!e) return;
  cancelSlowRename();
  scrollToItem(i);
  const el = itemEl(i);
  if (!el) return;
  renaming = true;
  const label = el.querySelector('.name span, .label');
  if (!label) { renaming = false; return; }
  const input = document.createElement('input');
  input.className = 'rename-input';
  // Extension masquée : on ne renomme que le nom, l'extension est conservée
  const keepExt = !prefs.showExt && !e.is_dir && e.ext ? '.' + e.name.slice(-e.ext.length) : '';
  input.value = keepExt ? e.name.slice(0, -keepExt.length) : e.name;
  input.spellcheck = false;
  label.replaceWith(input);
  input.focus();
  const dot = e.is_dir || keepExt ? -1 : e.name.lastIndexOf('.');
  input.setSelectionRange(0, dot > 0 ? dot : input.value.length);

  let done = false;
  const finish = async (commit, tabStep = 0) => {
    if (done) return;
    done = true;
    const v = input.value.trim() && input.value.trim() + keepExt;
    renaming = false;
    let curIdx = i;
    if (commit && v && v !== e.name) {
      try {
        const np = await invoke('rename_entry', { path: e.path, newName: v });
        const comp = await renameCompanions(e, np); // les fichiers voisins d'un modèle d'IA suivent (kaneos.js)
        moveTag(e.path, np); // étiquette et note suivent le fichier
        pushUndo(
          `Renommage de « ${e.name} »`,
          async () => { await invoke('rename_entry', { path: np, newName: e.name }); moveTag(np, e.path); await undoCompanions(comp); },
          async () => { await invoke('rename_entry', { path: e.path, newName: v }); moveTag(e.path, np); await renameCompanions(e, np); },
        );
        tab.selected = new Set([np]);
        await refresh();
        curIdx = tab.items.findIndex((x) => x.path === np);
        tab.focus = tab.anchor = curIdx;
        scrollToItem(tab.focus);
        paintSelection();
      } catch (err) {
        toast(cleanError(err), 'error');
        renderWindow(true);
      }
    } else {
      renderWindow(true);
    }
    if (tabStep && tab.items.length > 1 && curIdx >= 0) {
      const nextIdx = (curIdx + tabStep + tab.items.length) % tab.items.length;
      selectOnly(nextIdx);
      tab.focus = nextIdx;
      paintSelection();
      requestAnimationFrame(() => startRename(nextIdx));
      return;
    }
    els.content.focus();
  };
  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    else if (ev.key === 'Tab') { ev.preventDefault(); finish(true, ev.shiftKey ? -1 : 1); }
  });
  input.addEventListener('blur', () => finish(true));
  for (const t of ['click', 'dblclick', 'mousedown']) input.addEventListener(t, (ev) => ev.stopPropagation());
}

function renameSelection() {
  if (blockedVirtual()) return;
  if (tab.selected.size !== 1) return;
  const i = tab.items.findIndex((e) => tab.selected.has(e.path));
  if (i >= 0) startRename(i);
}

function copyPaths(paths) {
  return copyText(paths.join('\r\n'), paths.length > 1 ? 'Chemins copiés' : 'Chemin copié'); // features.js
}

function toggleHidden() { savePref('showHidden', !prefs.showHidden); render(false, false); }
function togglePreview() {
  savePref('preview', !prefs.preview);
  if (!prefs.preview) { closeNative(); els.preview.innerHTML = ''; previewKey = ''; } // stoppe vidéo / son
  renderChrome();
  schedulePreview();
}
function setView(v) {
  prefs.view = v;
  saveFolderView();
  render(true, false);
  if (tab.focus >= 0) scrollToItem(tab.focus);
  renderWindow(true);
}

/* ----- Ctrl + molette : zoom du dossier ; Alt + molette : précédent / suivant ----- */

// Du plus petit au plus grand : liste compacte, liste, puis grille (taille des icônes en px)
const ZOOM_LEVELS = [
  { name: 'Liste compacte', view: 'list', density: 'compact' },
  { name: 'Liste', view: 'list', density: 'comfortable' },
  { name: 'Icônes moyennes', view: 'grid', icon: 64 },
  { name: 'Grandes icônes', view: 'grid', icon: 96 },
  { name: 'Très grandes icônes', view: 'grid', icon: 128 },
  { name: 'Immenses icônes', view: 'grid', icon: 192 },
  { name: 'Aperçus géants', view: 'grid', icon: 256 },
];

function zoomLevelIndex() {
  if (prefs.view === 'list') return prefs.density === 'compact' ? 0 : 1;
  let best = 2;
  ZOOM_LEVELS.forEach((l, i) => { if (l.icon && Math.abs(l.icon - prefs.iconSize) < Math.abs(ZOOM_LEVELS[best].icon - prefs.iconSize)) best = i; });
  return best;
}

let zoomHintTimer = 0;
function showZoomHint(text) {
  let h = $('zoom-hint');
  if (!h) { h = document.createElement('div'); h.id = 'zoom-hint'; document.body.append(h); }
  h.textContent = text;
  h.classList.add('on');
  clearTimeout(zoomHintTimer);
  zoomHintTimer = setTimeout(() => h.classList.remove('on'), 1100);
}

function setZoomLevel(i) {
  if (!tab || isHomeView()) return;
  i = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, i));
  if (i === zoomLevelIndex()) { showZoomHint(ZOOM_LEVELS[i].name); return; }
  const l = ZOOM_LEVELS[i], previousView = prefs.view;
  const body = paneEl('vbody');
  const top = Math.max(0, els.content.scrollTop - (body?.offsetTop || 0));
  const anchor = Math.floor(top / view.stride) * view.cols;
  const fraction = (top % view.stride) / view.stride;
  if (l.view === 'list') prefs.density = l.density; else prefs.iconSize = l.icon;
  prefs.view = l.view;
  saveFolderView();
  applyLook();
  // Le zoom ne change ni le tri, ni les données, ni l'aperçu : un seul rendu des éléments.
  if (previousView !== prefs.view) renderFiles(false, true); else layoutWindow();
  const newBody = paneEl('vbody');
  if (newBody) els.content.scrollTop = newBody.offsetTop + (Math.floor(anchor / view.cols) + fraction) * view.stride;
  if (tab.focus >= 0) scrollToItem(tab.focus);
  renderWindow(true);
  renderChrome();
  showZoomHint(l.name);
}

let wheelAcc = 0, wheelAt = 0, wheelMode = '', historyWheelAt = -Infinity;
document.addEventListener('wheel', (ev) => {
  if (!viewerEl.hidden || !modal.hidden || (!ev.ctrlKey && !ev.altKey)) return;
  if (ev.target.closest('#modal, .menu, #preview, .palette')) return;
  ev.preventDefault();
  const now = performance.now();
  const mode = ev.altKey && !ev.ctrlKey ? 'history' : 'zoom';
  if (now - wheelAt > 350 || wheelMode !== mode) wheelAcc = 0;
  wheelMode = mode;
  wheelAt = now;
  wheelAcc += ev.deltaY * (ev.deltaMode === 1 ? 33 : ev.deltaMode === 2 ? els.content.clientHeight : 1);
  if (Math.abs(wheelAcc) < 60) return; // une encoche de molette = un cran
  const dir = wheelAcc < 0 ? 1 : -1;
  wheelAcc = 0;
  if (mode === 'history') {
    if (now - historyWheelAt < 180) return; // limiter les rafales des pavés tactiles
    historyWheelAt = now;
    if (dir > 0) goBack(); else goForward();
    return;
  }
  if (isHomeView()) {
    showMenu(ev.clientX, ev.clientY, [
      { label: 'Gestion des disques (diskmgmt.msc)', run: () => invoke('open_system_tool', { tool: 'diskmgmt', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
      ...(typeof openNetMap === 'function' ? [{ label: 'Connecter un lecteur réseau…', run: openNetMap }] : []),
      { label: 'Retirer un périphérique en toute sécurité…', run: () => invoke('open_system_tool', { tool: 'hotplug', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
      { label: 'Nettoyage de disque', run: () => invoke('open_system_tool', { tool: 'cleanmgr', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
      { label: 'Gestionnaire de périphériques', run: () => invoke('open_system_tool', { tool: 'devmgmt', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
      { label: 'Propriétés système', run: () => invoke('open_system_tool', { tool: 'sysdm', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
      '-',
      { label: (prefs.showHomeRecent ? '✓ ' : '') + 'Afficher les fichiers récents', run: () => { if (typeof epToggleHomeRecent === 'function') epToggleHomeRecent(); else { savePref('showHomeRecent', !prefs.showHomeRecent); renderHome(); } } },
      { label: 'Actualiser', kbd: 'F5', run: () => refresh(true) },
      '-',
      { label: 'Options des dossiers…', kbd: 'Ctrl+,', run: openOptions },
    ]);
    return;
  }
  setZoomLevel(zoomLevelIndex() + dir);              // Ctrl + molette : plus grand / plus petit
}, { passive: false });

/* ----- Fonctions officielles de Windows ----- */

const winCall = (cmd, args) => invoke(cmd, args).catch((e) => toast(cleanError(e), 'error'));
const targetPaths = () => (tab.selected.size ? selectedPaths() : tab.path === HOME ? [] : [tab.path]);

function shellMenu(paths = targetPaths()) { if (!blockedVirtual() && paths.length) winCall('shell_menu', { paths }); }
function showProperties(paths = targetPaths()) { if (!blockedVirtual() && paths.length) winCall('properties', { paths }); }
function openWith(path) { winCall('open_with', { path }); }
function openTerminal(path = tab.path) { if (tab.virtual && path === tab.path) path = parentOf(tab.virtual.archive); if (path !== HOME) winCall('open_terminal', { path }); }

/* ---------------- Volet d'aperçu ---------------- */

let previewTimer = 0;
let previewToken = 0;
let previewKey = '';

function schedulePreview() {
  if (!prefs.preview) return;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(updatePreview, 70); // évite de recharger à chaque flèche
}

/* Aperçu natif : une vraie fenêtre Windows posée sur le volet, qu'il faut suivre */
let previewEntry = null;
let nativeOpen = false;
let nativeRaf = 0;
const handlerCache = new Map();

function hasPreviewHandler(ext) {
  if (!ext) return Promise.resolve(false);
  if (!handlerCache.has(ext)) handlerCache.set(ext, invoke('has_preview_handler', { ext }).catch(() => false));
  return handlerCache.get(ext);
}

/** Rectangle en pixels physiques, limité à la partie visible du volet. */
function nativeRect(el) {
  const b = el.getBoundingClientRect();
  const p = els.preview.getBoundingClientRect();
  const top = Math.max(b.top, p.top);
  const bottom = Math.min(b.bottom, p.bottom);
  const d = devicePixelRatio;
  return { x: Math.round(b.left * d), y: Math.round(top * d), w: Math.round(b.width * d), h: Math.max(0, Math.round((bottom - top) * d)) };
}

async function closeNative() {
  if (!nativeOpen) return;
  nativeOpen = false;
  await invoke('native_preview_close').catch(() => {});
}

function syncNative() {
  if (!nativeOpen || nativeRaf) return;
  nativeRaf = requestAnimationFrame(() => {
    nativeRaf = 0;
    const el = $('pv-native');
    if (el && nativeOpen) invoke('native_preview_move', nativeRect(el)).catch(() => {});
  });
}
els.preview.addEventListener('scroll', syncNative, { passive: true });
window.addEventListener('resize', syncNative);
window.__TAURI__.window.getCurrentWindow().onMoved(syncNative); // la fenêtre d'aperçu suit Kane
new ResizeObserver(syncNative).observe(els.preview);

// Miniature Windows indisponible -> icône Kane
els.preview.addEventListener('error', (ev) => {
  if (ev.target.classList?.contains('pv-thumb') && previewEntry) ev.target.outerHTML = fileIcon(previewEntry);
}, true);

const infoRow = (k, v) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : '');
const fmtDate = (ms) => (ms ? longDateFmt.format(ms) : '');

async function updatePreview() {
  if (!prefs.preview) return;
  const token = ++previewToken;
  const pv = els.preview;
  const sel = isHomeView() ? [] : selectedEntries();
  const key = tab.path + '|' + tab.items.length + '|' + sel.map((e) => e.path + e.modified).join('|');
  if (key === previewKey) return; // rien n'a changé : on garde la vidéo / le défilement
  previewKey = key;
  await closeNative();
  if (token !== previewToken) return;

  if (isHomeView()) {
    pv.innerHTML = `<div class="pv-empty"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/></svg><p>Sélectionnez un fichier pour afficher son aperçu</p></div>`;
    return;
  }

  if (sel.length !== 1) {
    const list = sel.length ? sel : tab.items;
    const files = list.filter((e) => !e.is_dir);
    const size = files.reduce((s, e) => s + e.size, 0);
    const title = sel.length ? `${sel.length} éléments sélectionnés` : tabTitle(tab);
    pv.innerHTML =
      `<div class="pv-visual">${ICON_FOLDER}</div>` +
      `<div class="pv-name">${esc(title)}</div>` +
      `<div class="pv-sub">${plural(list.length - files.length, 'dossier')} · ${plural(files.length, 'fichier')}</div>` +
      `<dl class="pv-info">${infoRow('Taille des fichiers', fmtSize(size))}${sel.length ? '' : infoRow('Emplacement', esc(tab.path))}</dl>` +
      multiPreviewExtras(sel);
    return;
  }

  const e = sel[0];
  if (e.virtual) { pv.innerHTML = virtualPreview(e); return; }
  previewEntry = e;
  const src = convertFileSrc(e.path);
  const thumb = (size, mode) => `<div class="pv-visual"><img class="pv-thumb${mode === 'i' ? ' icon' : ''}" src="${thumbUrl(e, size, mode)}" alt=""></div>`;
  let visual = `<div class="pv-visual">${fileIcon(e)}</div>`;
  let native = false;
  if (isCloudOnly(e)) visual = thumb(512, 'c');
  else if (IMG_VIEW.has(e.ext)) visual = `<div class="pv-visual"><img id="pv-img" src="${src}" alt=""></div>`;
  else if (VIDEO_VIEW.has(e.ext)) visual = `<div class="pv-visual"><video id="pv-media" src="${src}" controls preload="metadata"></video></div>`;
  else if (AUDIO_VIEW.has(e.ext)) visual = `<div class="pv-visual audio">${fileIcon(e)}<audio id="pv-media" src="${src}" controls preload="metadata"></audio></div>`;
  else if (e.ext === 'pdf') visual = `<div class="pv-visual doc"><iframe src="${src}#toolbar=0&navpanes=0" title="Aperçu PDF"></iframe></div>`;
  else if (isApp(e)) visual = thumb(128, 'i');
  else if (!e.is_dir && !isTextual(e)) {
    // Word, Excel, PowerPoint... : module d'aperçu officiel de Windows, sinon miniature Windows
    native = await hasPreviewHandler(e.ext);
    if (token !== previewToken) return;
    visual = native ? '<div class="pv-visual native" id="pv-native"></div>' : thumb(512, 't');
  }

  const actions = e.deleted
    ? `<button class="primary" data-pv="restore">Restaurer</button><button data-pv="open">Ouvrir</button><button data-pv="origin">Emplacement d’origine</button><button class="danger" data-pv="nuke">Supprimer définitivement</button>`
    : `<button class="primary" data-pv="open">Ouvrir</button>` +
    (e.is_dir ? `<button data-pv="tab">Nouvel onglet</button>` : `<button data-pv="openwith">Ouvrir avec…</button>`) +
    `<button data-pv="props">Propriétés</button>` +
    extraActions(e);

  pv.innerHTML = visual +
    `<div class="pv-name">${esc(e.name)}</div><div class="pv-sub">${esc(e.type)}</div>` +
    `<div class="pv-actions">${actions}</div>` +
    `<dl class="pv-info" id="pv-info">` +
    infoRow('Taille', e.is_dir ? '' : `${fmtSize(e.size)} <span style="color:var(--muted)">(${e.size.toLocaleString('fr-FR')} octets)</span>`) +
    infoRow('Modifié le', fmtDate(e.modified)) +
    infoRow('Créé le', fmtDate(e.created)) +
    infoRow(e.deleted ? 'Emplacement d’origine' : 'Emplacement', esc(parentOf(e.origin || e.path) || '')) +
    infoRow('Supprimé le', fmtDate(e.deleted)) +
    `</dl>`;
  const info = $('pv-info');
  const addInfo = (k, v) => { if (token === previewToken) info.insertAdjacentHTML('afterbegin', infoRow(k, v)); };

  const img = $('pv-img');
  if (img) img.onload = () => addInfo('Dimensions', `${img.naturalWidth} × ${img.naturalHeight} px`);
  const media = $('pv-media');
  if (media) {
    media.onloadedmetadata = () => {
      const d = media.duration;
      if (isFinite(d)) addInfo('Durée', `${Math.floor(d / 60)} min ${String(Math.floor(d % 60)).padStart(2, '0')} s`);
      if (media.videoWidth) addInfo('Résolution', `${media.videoWidth} × ${media.videoHeight}`);
    };
    // Format non lu par le moteur web (codec) : image extraite par Windows
    media.onerror = () => { if (token === previewToken) media.closest('.pv-visual').outerHTML = thumb(512, 't'); };
  }
  previewExtras(e, token, addInfo); // métadonnées IA, infos vidéo, projets, Wallpaper Engine...

  if (native) {
    await new Promise(requestAnimationFrame); // laisse le volet prendre sa taille
    const el = $('pv-native');
    if (token !== previewToken || !el) return;
    try {
      await invoke('native_preview_show', { path: e.path, ...nativeRect(el) });
      nativeOpen = true;
      if (token !== previewToken) await closeNative();
      // Certains modules créent leur fenêtre un peu après : on recale leur taille
      for (const ms of [150, 500]) setTimeout(syncNative, ms);
      // Module muet dans une fenêtre autre que l'Explorateur -> miniature Windows à la place
      setTimeout(async () => {
        if (token !== previewToken || !nativeOpen) return;
        if (await invoke('native_preview_alive').catch(() => false)) return;
        if (token !== previewToken) return;
        await closeNative();
        $('pv-native')?.replaceWith(Object.assign(document.createElement('div'), { innerHTML: thumb(512, 't') }).firstChild);
      }, 1500);
    } catch {
      if (token === previewToken) el.outerHTML = thumb(512, 't');
    }
  } else if (e.is_dir) {
    try { addInfo('Contenu', plural(await invoke('dir_count', { path: e.path }), 'élément')); }
    catch { addInfo('Contenu', 'Accès refusé'); return; }
    // Taille totale (récursive, interrompue si la sélection change)
    invoke('folder_size', { path: e.path }).then((r) => {
      if (r && token === previewToken) addInfo('Taille', `${fmtSize(r[0])} <span style="color:var(--muted)">(${plural(r[1], 'fichier')})</span>`);
    }).catch(() => {});
  } else if (isTextual(e) && !isCloudOnly(e)) {
    try {
      const text = await invoke('read_text', { path: e.path, max: 200000 });
      if (token !== previewToken || text === null) return;
      pv.querySelector('.pv-visual').outerHTML = `<div class="pv-visual doc"><pre></pre></div>`;
      pv.querySelector('pre').textContent = text + (e.size > 200000 ? '\n\n… (aperçu limité aux 200 premiers Ko)' : '');
    } catch { /* garde l'icône */ }
  }
}

els.preview.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-pv]');
  const e = selectedEntries()[0];
  if (!b || !e) return;
  const a = b.dataset.pv;
  if (a === 'open') openEntry(e);
  else if (a === 'tab') newTab(e.path, { activate: false });
  else if (a === 'openwith') openWith(e.path);
  else if (a === 'props') showProperties([e.path]);
  else previewAction(a, e, b);
});

// Redimensionnement du volet
els.splitter.addEventListener('pointerdown', (ev) => {
  els.splitter.setPointerCapture(ev.pointerId);
  els.splitter.classList.add('drag');
  const right = els.preview.getBoundingClientRect().right;
  const move = (e) => {
    const w = Math.max(240, Math.min(right - e.clientX, Math.min(800, innerWidth * 0.6)));
    els.preview.style.width = w + 'px';
  };
  const up = () => {
    els.splitter.classList.remove('drag');
    els.splitter.removeEventListener('pointermove', move);
    savePref('previewWidth', parseInt(els.preview.style.width, 10));
  };
  els.splitter.addEventListener('pointermove', move);
  els.splitter.addEventListener('pointerup', up, { once: true });
});

/* ---------------- Barre d'adresse ---------------- */

const SHELL_FOLDERS = {
  startup: '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup',
  'common startup': '%ProgramData%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup',
  appdata: '%APPDATA%',
  localappdata: '%LOCALAPPDATA%',
  sendto: '%APPDATA%\\Microsoft\\Windows\\SendTo',
  recent: '%APPDATA%\\Microsoft\\Windows\\Recent',
  desktop: '%USERPROFILE%\\Desktop',
  downloads: '%USERPROFILE%\\Downloads',
  documents: '%USERPROFILE%\\Documents',
  personal: '%USERPROFILE%\\Documents',
  pictures: '%USERPROFILE%\\Pictures',
  'my pictures': '%USERPROFILE%\\Pictures',
  videos: '%USERPROFILE%\\Videos',
  'my video': '%USERPROFILE%\\Videos',
  music: '%USERPROFILE%\\Music',
  'my music': '%USERPROFILE%\\Music',
  temp: '%TEMP%',
  programs: '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs',
  profile: '%USERPROFILE%',
  recyclebinfolder: TRASH,
  networkfolder: NETWORK,
  mycomputerfolder: HOME,
};

let addrSuggestEl = null;
let addrSuggestItems = [];
let addrSuggestIdx = -1;
let addrSuggestTimer = 0;
let addrSuggestSeq = 0;
const addrHistory = [];
let addrHistoryIdx = -1;
let addrHistoryDraft = '';

function pushAddrHistory(entry) {
  const v = (entry || '').trim();
  if (!v) return;
  const i = addrHistory.indexOf(v);
  if (i >= 0) addrHistory.splice(i, 1);
  addrHistory.unshift(v);
  if (addrHistory.length > 30) addrHistory.length = 30;
}

function looksLikePath(s) {
  return /^([A-Za-z]:([\\/]|$)|\\\\|%[^%\\]+%|~([\\/]|$)|\.{1,2}([\\/]|$))/.test(s) || s.includes('\\');
}

function hasShellOps(s) {
  let q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') q = !q;
    else if (!q && (ch === '&' || ch === '|' || ch === '>' || ch === '<')) return true;
  }
  return false;
}

function isExplicitLocalScript(s) {
  const head = s.startsWith('"')
    ? (s.indexOf('"', 1) > 0 ? s.slice(1, s.indexOf('"', 1)) : s)
    : s.split(/\s+/)[0];
  return /^\.[\\/]/.test(head) && /\.(exe|bat|cmd|ps1|com|vbs|msi)$/i.test(head);
}

function hideAddrSuggest() {
  clearTimeout(addrSuggestTimer);
  addrSuggestItems = [];
  addrSuggestIdx = -1;
  if (addrSuggestEl) addrSuggestEl.hidden = true;
}

function ensureAddrSuggest() {
  if (addrSuggestEl) return addrSuggestEl;
  addrSuggestEl = document.createElement('div');
  addrSuggestEl.id = 'addr-suggest';
  addrSuggestEl.className = 'addr-suggest';
  addrSuggestEl.hidden = true;
  document.body.append(addrSuggestEl);
  addrSuggestEl.addEventListener('mousedown', (ev) => {
    const btn = ev.target.closest('button[data-i]');
    if (!btn) return;
    ev.preventDefault();
    const item = addrSuggestItems[+btn.dataset.i];
    if (!item) return;
    closeAddress();
    navigate(item.path);
    els.content.focus();
  });
  return addrSuggestEl;
}

function renderAddrSuggest() {
  const box = ensureAddrSuggest();
  if (!addrSuggestItems.length || els.addressInput.hidden) { box.hidden = true; return; }
  const r = els.address.getBoundingClientRect();
  box.style.left = r.left + 'px';
  box.style.top = (r.bottom + 4) + 'px';
  box.style.width = Math.max(r.width, 260) + 'px';
  box.innerHTML = addrSuggestItems.map((it, i) =>
    `<button type="button" data-i="${i}" class="${i === addrSuggestIdx ? 'sel' : ''}"><b>${esc(it.name)}</b><span>${esc(it.path)}</span></button>`
  ).join('');
  box.hidden = false;
}

async function updateAddrSuggest() {
  const val = els.addressInput.value.trimStart();
  if (!val || /^shell:/i.test(val) || /^(https?:\/\/|www\.)/i.test(val) || hasShellOps(val)) { hideAddrSuggest(); return; }
  // Ne pas proposer des sous-dossiers pendant la saisie d'une commande (ex. « git clone https://... »)
  if (!looksLikePath(val) && /\s/.test(val)) { hideAddrSuggest(); return; }
  const raw = val.replace(/\//g, '\\');
  const slash = raw.lastIndexOf('\\');
  if (slash < 0) { hideAddrSuggest(); return; }
  const parentRaw = raw.slice(0, slash + 1);
  const prefix = raw.slice(slash + 1).toLowerCase();
  const seq = ++addrSuggestSeq;
  try {
    const resolvedParent = await resolveAddress(parentRaw);
    if (!resolvedParent || seq !== addrSuggestSeq || els.addressInput.hidden) return;
    const subs = await invoke('list_subfolders', { path: resolvedParent, showHidden: prefs.showHidden });
    if (seq !== addrSuggestSeq || els.addressInput.hidden) return;
    addrSuggestItems = (subs || [])
      .filter((s) => !prefix || s.name.toLowerCase().startsWith(prefix))
      .slice(0, 10);
    addrSuggestIdx = -1;
    renderAddrSuggest();
  } catch {
    if (seq === addrSuggestSeq) hideAddrSuggest();
  }
}

function editAddress() {
  addrHistoryIdx = -1;
  addrHistoryDraft = '';
  els.crumbs.hidden = true;
  els.addressInput.hidden = false;
  els.addressInput.value = tab.path === HOME ? '' : tab.path;
  els.addressInput.focus();
  els.addressInput.select();
}
function closeAddress() {
  hideAddrSuggest();
  els.addressInput.hidden = true;
  els.crumbs.hidden = false;
}

els.address.addEventListener('click', (ev) => {
  const c = ev.target.closest('.crumb');
  if (c) { navigate(c.dataset.path); return; }
  if (ev.target !== els.addressInput) editAddress();
});
els.address.addEventListener('auxclick', (ev) => {
  const c = ev.target.closest('.crumb');
  if (c && ev.button === 1) newTab(c.dataset.path, { activate: false });
});
els.address.addEventListener('contextmenu', (ev) => {
  if (ev.target === els.addressInput) return;
  ev.preventDefault();
  ev.stopPropagation();
  const c = ev.target.closest('.crumb');
  const p = c ? c.dataset.path : tab.path;
  const isReal = p && p !== HOME && p !== TRASH && p !== NETWORK;
  showMenu(ev.clientX, ev.clientY, [
    isReal && { label: 'Copier l’adresse', run: () => copyPaths([p]) },
    { label: 'Modifier l’adresse', kbd: 'Alt+D', run: editAddress },
    isReal && '-',
    isReal && { label: 'Ouvrir dans un nouvel onglet', run: () => newTab(p, { activate: false }) },
    isReal && { label: 'Ouvrir dans une nouvelle fenêtre', run: () => winCall('new_window', { path: p }) },
    isReal && { label: 'Ouvrir dans le Terminal', run: () => openTerminal(p) },
  ]);
});
els.addressInput.addEventListener('input', () => {
  clearTimeout(addrSuggestTimer);
  addrSuggestTimer = setTimeout(updateAddrSuggest, 90);
});
els.addressInput.addEventListener('keydown', async (ev) => {
  if (ev.key === 'Escape') {
    if (addrSuggestEl && !addrSuggestEl.hidden) { ev.preventDefault(); hideAddrSuggest(); return; }
    closeAddress();
    els.content.focus();
    return;
  }
  if (addrSuggestItems.length && !addrSuggestEl?.hidden) {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const dir = ev.key === 'ArrowDown' ? 1 : -1;
      addrSuggestIdx = addrSuggestIdx < 0
        ? (dir > 0 ? 0 : addrSuggestItems.length - 1)
        : (addrSuggestIdx + dir + addrSuggestItems.length) % addrSuggestItems.length;
      els.addressInput.value = addrSuggestItems[addrSuggestIdx].path;
      renderAddrSuggest();
      return;
    }
    if (ev.key === 'Tab') {
      ev.preventDefault();
      const pick = addrSuggestItems[addrSuggestIdx >= 0 ? addrSuggestIdx : 0];
      if (pick) {
        els.addressInput.value = pick.path.replace(/\\+$/, '') + '\\';
        updateAddrSuggest();
      }
      return;
    }
  } else if (addrHistory.length && (ev.key === 'ArrowUp' || ev.key === 'ArrowDown')) {
    ev.preventDefault();
    if (ev.key === 'ArrowUp') {
      if (addrHistoryIdx < 0) addrHistoryDraft = els.addressInput.value;
      addrHistoryIdx = Math.min(addrHistoryIdx + 1, addrHistory.length - 1);
      els.addressInput.value = addrHistory[addrHistoryIdx];
    } else if (addrHistoryIdx >= 0) {
      addrHistoryIdx--;
      els.addressInput.value = addrHistoryIdx < 0 ? addrHistoryDraft : addrHistory[addrHistoryIdx];
    }
    els.addressInput.setSelectionRange(els.addressInput.value.length, els.addressInput.value.length);
    return;
  }
  if (ev.key !== 'Enter') return;
  const rawTyped = els.addressInput.value.trim();
  closeAddress();
  if (!rawTyped) { els.content.focus(); return; }
  pushAddrHistory(rawTyped);
  // N'enlever les guillemets externes que pour un chemin unique copié entre guillemets (ex. "C:\Mes Docs\a.txt")
  const typed = /^"[^"]+"$/.test(rawTyped) ? rawTyped.slice(1, -1) : rawTyped;
  const cmdKey = typed.toLowerCase();
  const curDir = tab.path && tab.path !== HOME && !tab.virtual && !tab.trash && !tab.net ? tab.path : '';
  // Raccourcis Windows « shell:... » connus : navigation directe dans Kane Explorer
  if (cmdKey.startsWith('shell:')) {
    const alias = cmdKey.slice(6).trim();
    const mapped = SHELL_FOLDERS[alias];
    if (mapped) {
      if (mapped === TRASH || mapped === NETWORK || mapped === HOME) { await navigate(mapped); els.content.focus(); return; }
      const expanded = await resolveAddress(mapped);
      await navigate(expanded || HOME);
      els.content.focus();
      return;
    }
  }
  // Adresse web : ouverte dans le navigateur, comme dans l'Explorateur
  if (/^(https?:\/\/|www\.)/i.test(typed)) {
    winCall('open_path', { path: /^www\./i.test(typed) ? 'https://' + typed : typed });
    els.content.focus();
    return;
  }
  // Chemin existant sur disque (dossier ou fichier), sauf commande composée ou exécution explicite .\script.bat
  const shellOp = hasShellOps(rawTyped);
  const localScript = isExplicitLocalScript(rawTyped);
  let p = '';
  if (!shellOp && !localScript) {
    p = await resolveAddress(typed);
    const st = p ? (await invoke('path_states', { paths: [p] }).catch(() => [2]))[0] : 2;
    if (st === 0) {
      await navigate(p);
      els.content.focus();
      return;
    }
    if (st === 1) {
      await navigate(parentOf(p) || HOME, { select: p });
      if (isBrowsableArchive({ is_dir: false, ext: extOf(p) })) openArchiveExternal(p);
      els.content.focus();
      return;
    }
  }
  // Commande Windows / CLI / application / protocole dans le dossier courant (git clone, npm, python, code ., notepad, cmd…)
  try {
    const res = await invoke('run_address_command', { dir: curDir, command: rawTyped });
    if (res && res.handled) {
      toast(`Commande lancée : ${res.label}`);
      els.content.focus();
      return;
    }
  } catch (e) {
    toast(cleanError(e), 'error');
    els.content.focus();
    return;
  }
  // Ni chemin existant ni commande reconnue : erreur de navigation pour un chemin, ou toast clair pour une commande
  if (looksLikePath(typed)) {
    await navigate(p || (await resolveAddress(typed)) || HOME);
  } else {
    toast(`Commande ou dossier introuvable : ${typed}`, 'error');
  }
  els.content.focus();
});

/** Ce qui est tapé dans la barre d'adresse → chemin : %APPDATA% et autres variables, ~ (dossier personnel),
    chemin relatif au dossier affiché (« Images », « ..\\Autre »), barres obliques. */
async function resolveAddress(text) {
  let p = text.replace(/\//g, '\\');
  if (!p) return '';
  if (/%[^%\\]+%|^~(\\|$)/.test(p)) p = await invoke('expand_path', { path: p }).catch(() => p);
  if (/^[A-Za-z]:$/.test(p)) return p + '\\';
  if (!/^[A-Za-z]:\\|^\\\\/.test(p)) {
    if (tab.path === HOME) return p;
    p = tab.path.replace(/\\+$/, '') + '\\' + p;
  }
  // « . » et « .. »
  const m = p.match(/^([A-Za-z]:|\\\\[^\\]+\\[^\\]+)(.*)$/);
  if (!m) return p;
  const parts = [];
  for (const s of m[2].split('\\')) {
    if (!s || s === '.') continue;
    if (s === '..') parts.pop(); else parts.push(s);
  }
  return m[1] + '\\' + parts.join('\\');
}
els.addressInput.addEventListener('blur', closeAddress);

/* ---------------- Menu contextuel ---------------- */

let menuPos = { x: 0, y: 0 }; // position du dernier menu : sert à ouvrir un sous-menu au même endroit
function showMenu(x, y, entries) {
  menuPos = { x, y };
  els.menu.innerHTML = entries.filter(Boolean).map((m, i) => m === '-' ? '<hr>' :
    `<button data-i="${i}" ${m.disabled ? 'disabled' : ''} class="${m.danger ? 'danger' : ''}"><span>${m.label}</span>${m.kbd ? `<span class="kbd">${m.kbd}</span>` : ''}</button>`
  ).join('');
  const list = entries.filter(Boolean);
  // L'aperçu natif est une fenêtre Windows : on le masque pour ne pas couvrir le menu
  if (nativeOpen) invoke('native_preview_visible', { visible: false }).catch(() => {});
  els.menu.hidden = false;
  const r = { width: els.menu.offsetWidth, height: els.menu.offsetHeight }; // insensible à l'animation d'apparition
  els.menu.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 6)) + 'px';
  els.menu.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 6)) + 'px';
  els.menu.onclick = (ev) => {
    const b = ev.target.closest('button');
    if (!b || b.disabled) return;
    hideMenu();
    list[+b.dataset.i].run();
  };
}
function hideMenu() {
  if (els.menu.hidden) return;
  els.menu.hidden = true;
  if (nativeOpen) invoke('native_preview_visible', { visible: true }).catch(() => {});
}
// Navigation clavier dans le menu contextuel (Maj+F10, flèches, Entrée, Échap)
document.addEventListener('keydown', (ev) => {
  if (els.menu.hidden) return;
  const btns = [...els.menu.querySelectorAll('button:not(:disabled)')];
  if (!btns.length) return;
  const cur = btns.findIndex((b) => b.classList.contains('kbd-sel'));
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    btns.forEach((b) => b.classList.remove('kbd-sel'));
    const next = cur < 0 ? (ev.key === 'ArrowDown' ? 0 : btns.length - 1) : (cur + (ev.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length;
    btns[next].classList.add('kbd-sel');
    btns[next].scrollIntoView({ block: 'nearest' });
  } else if (ev.key === 'Enter' && cur >= 0) {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    btns[cur].click();
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    hideMenu();
  }
}, true);

function itemMenu() {
  if (tab.virtual) return virtualItemMenu(selectedEntries());
  if (tab.trash) return trashItemMenu(selectedEntries());
  if (tab.net && !tab.deep) return netItemMenu(selectedEntries()); // ordinateurs, dossiers partagés (network.js)
  const sel = selectedEntries();
  const one = sel.length === 1 ? sel[0] : null;
  return [
    { label: 'Ouvrir', kbd: 'Entrée', run: openSelection },
    one?.is_dir && { label: 'Ouvrir dans un nouvel onglet', kbd: 'Ctrl+Entrée', run: () => newTab(one.path, { activate: false }) },
    one?.is_dir && { label: 'Ouvrir dans une nouvelle fenêtre', run: () => winCall('new_window', { path: one.path }) },
    one && !one.is_dir && { label: 'Ouvrir avec…', run: () => openWith(one.path) },
    one?.is_dir && { label: 'Ouvrir dans le Terminal', run: () => openTerminal(one.path) },
    tab.deep && one && { label: 'Ouvrir l’emplacement', run: () => navigate(parentOf(one.path), { select: one.path }) }, // résultat d'une recherche (search.js)
    '-',
    { label: 'Couper', kbd: 'Ctrl+X', run: () => doCopy(true) },
    { label: 'Copier', kbd: 'Ctrl+C', run: () => doCopy(false) },
    { label: 'Copier le chemin', kbd: 'Ctrl+Maj+C', run: () => copyPaths(sel.map((e) => e.path)) },
    '-',
    { label: 'Renommer', kbd: 'F2', disabled: !one, run: renameSelection },
    { label: 'Envoyer à la Corbeille', kbd: 'Suppr', danger: true, run: doTrash },
    ...featureItemMenu(sel, one),
    '-',
    { label: 'Propriétés', kbd: 'Alt+Entrée', run: () => showProperties() },
    { label: "Plus d'options Windows", kbd: 'Maj+F10', run: () => shellMenu() },
  ];
}

/** Sous-menu « Trier par » : toutes les colonnes (y compris celles de meta.js), l'ordre et les dossiers en premier. */
function sortMenu() {
  syncSort();
  const mark = (on) => (on ? '● ' : '  ');
  const setKey = (k) => setSort(k, prefs.sortDir);
  const setDir = (d) => setSort(prefs.sortKey, d);
  return [
    { label: mark(prefs.sortKey === 'name') + 'Nom', run: () => setKey('name') },
    ...Object.entries(COLS).filter(([, c]) => !c.trash || tab.trash).map(([k, c]) => ({ label: mark(prefs.sortKey === k) + c.label, run: () => setKey(k) })),
    '-',
    { label: mark(prefs.sortDir > 0) + 'Croissant', run: () => setDir(1) },
    { label: mark(prefs.sortDir < 0) + 'Décroissant', run: () => setDir(-1) },
    '-',
    { label: (prefs.foldersFirst ? '✓ ' : '  ') + 'Dossiers en premier', run: () => { savePref('foldersFirst', !prefs.foldersFirst); render(); } },
  ];
}

function blankMenu() {
  if (tab.virtual) return virtualBlankMenu();
  if (tab.trash) return trashBlankMenu();
  if (tab.net && !tab.deep) return netBlankMenu();
  return [
    { label: 'Nouveau dossier', kbd: 'Ctrl+Maj+N', run: doNewFolder },
    { label: 'Coller', kbd: 'Ctrl+V', run: doPaste },
    '-',
    { label: 'Trier par', kbd: '›', run: () => showMenu(menuPos.x + 6, menuPos.y + 6, sortMenu()) },
    { label: 'Regrouper par', kbd: '›', run: () => showMenu(menuPos.x + 6, menuPos.y + 6, groupMenu()) },
    { label: 'Affichage : liste', kbd: 'Ctrl+1', run: () => setView('list') },
    { label: 'Affichage : grandes icônes', kbd: 'Ctrl+2', run: () => setView('grid') },
    { label: (prefs.showHidden ? '✓ ' : '') + 'Éléments masqués', kbd: 'Ctrl+H', run: toggleHidden },
    { label: 'Actualiser', kbd: 'F5', run: () => refresh(true) },
    '-',
    { label: 'Ouvrir dans le Terminal', run: () => openTerminal() },
    { label: 'Copier le chemin du dossier', run: () => copyPaths([tab.path]) },
    { label: 'Options des dossiers…', kbd: 'Ctrl+,', run: openOptions },
    ...featureBlankMenu(),
    '-',
    { label: 'Propriétés du dossier', run: () => showProperties([tab.path]) },
    { label: "Plus d'options Windows", run: () => shellMenu([tab.path]) },
  ];
}

/* ---------------- Événements ---------------- */

// Renommage au double clic lent sur le nom d'un élément déjà sélectionné (comme l'Explorateur Windows)
let slowRenameTimer = 0;
let slowRenameLast = { path: '', time: 0 };
function cancelSlowRename() { clearTimeout(slowRenameTimer); slowRenameTimer = 0; }

els.content.addEventListener('click', (ev) => {
  const sortBtn = ev.target.closest('[data-sort]');
  if (sortBtn) {
    cancelSlowRename();
    const k = sortBtn.dataset.sort;
    setSort(k, prefs.sortKey === k ? -prefs.sortDir : 1);
    return;
  }
  const card = ev.target.closest('.card');
  if (card) {
    cancelSlowRename();
    if (clicksOpen(cardEntry(card))) { if (ev.detail < 2) openCard(card); }
    else selectCard(card);
    return;
  }
  if (isHomeView()) { cancelSlowRename(); selectCard(null); return; }
  if (suppressClick) { cancelSlowRename(); return; } // fin d'un glisser-déposer
  const it = ev.target.closest('.item');
  if (!it) {
    cancelSlowRename();
    slowRenameLast = { path: '', time: 0 };
    if (!ev.target.closest('.list-head')) clearSelection();
    return;
  }
  const i = +it.dataset.i;
  const entry = tab.items[i];
  const wasSingleSelected = !!entry && !ev.ctrlKey && !ev.shiftKey && !ev.altKey
    && tab.selected.size === 1 && tab.selected.has(entry.path);
  const clickedName = !!ev.target.closest('.name span, .label');
  const elapsed = Date.now() - slowRenameLast.time;
  const canSlowRename = wasSingleSelected && clickedName && ev.detail === 1
    && !renaming && !clicksOpen(entry) && !tab.virtual && !tab.trash && !(tab.net && !tab.deep)
    && (slowRenameLast.path !== entry.path || elapsed >= 400);
  cancelSlowRename();

  if (ev.shiftKey && tab.anchor >= 0) selectRange(tab.anchor, i, ev.ctrlKey);
  else if (ev.ctrlKey) toggleSel(i);
  else selectOnly(i);
  tab.focus = i;
  paintSelection();

  if (canSlowRename) {
    const targetPath = entry.path;
    slowRenameTimer = setTimeout(() => {
      slowRenameTimer = 0;
      if (!renaming && tab && tab.selected.size === 1 && tab.selected.has(targetPath)) {
        const curIdx = tab.items.findIndex((x) => x.path === targetPath);
        if (curIdx >= 0) startRename(curIdx);
      }
    }, 420);
  } else if (entry && !ev.ctrlKey && !ev.shiftKey && !ev.altKey && ev.detail === 1) {
    slowRenameLast = { path: entry.path, time: Date.now() };
  } else {
    slowRenameLast = { path: '', time: 0 };
  }
  // Option « Ouvrir les éléments en un seul clic »
  if (ev.detail < 2 && !ev.ctrlKey && !ev.shiftKey && clicksOpen(tab.items[i])) {
    cancelSlowRename();
    openEntry(tab.items[i]);
  }
});

els.content.addEventListener('dblclick', (ev) => {
  cancelSlowRename();
  slowRenameLast = { path: '', time: 0 };
  const card = ev.target.closest('.card');
  if (card) { if (!clicksOpen(cardEntry(card))) openCard(card); return; }
  const it = ev.target.closest('.item');
  if (it && !clicksOpen(tab.items[+it.dataset.i])) openEntry(tab.items[+it.dataset.i]);
});

/* ----- Glisser-déposer ----- */

// Départ : glissement Windows officiel (Bureau, Explorateur, Discord, logiciels de montage...)
let dragStart = null;
let suppressClick = false;
let primaryDown = false; // bouton gauche enfoncé (le glisser depuis une archive attend l'extraction)
els.content.addEventListener('pointerdown', (ev) => {
  const it = ev.target.closest('.item');
  dragStart = ev.button === 0 && it && !tab.trash && !ev.target.closest('.rename-input')
    ? { x: ev.clientX, y: ev.clientY, i: +it.dataset.i } : null;
  primaryDown = ev.button === 0;
});
els.content.addEventListener('pointerup', () => { dragStart = null; });
for (const t of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(t, () => { primaryDown = false; });
els.content.addEventListener('pointermove', (ev) => {
  if (!dragStart) return;
  if (!(ev.buttons & 1)) { dragStart = null; return; }
  if (Math.abs(ev.clientX - dragStart.x) + Math.abs(ev.clientY - dragStart.y) < 8) return;
  cancelSlowRename();
  const e = tab.items[dragStart.i];
  if (!tab.selected.has(e.path)) { selectOnly(dragStart.i); tab.focus = dragStart.i; paintSelection(); }
  dragStart = null;
  suppressClick = true;
  showDragBar(); // raccourcis vers les autres fenêtres Kane
  (tab.virtual ? dragVirtual(selectedEntries()) : invoke('start_drag', { paths: withCompanions(selectedPaths()) }))
    .catch((err) => toast(cleanError(err), 'error'))
    .finally(() => { hideDragBar(); setTimeout(() => { suppressClick = false; }, 100); });
});

/* ----- Sélection par rectangle (« lasso ») ----- */

// Démarre sur le vide (sous la liste, entre les tuiles, marge d'une tuile) ; Ctrl/Maj ajoutent à la sélection.
// Calcul purement géométrique (pas de DOM) : fonctionne avec l'affichage virtualisé, même à 100 000 éléments.
let lasso = null;

function lassoStartAllowed(ev) {
  if (ev.button !== 0 || isHomeView() || renaming || !paneEl('vbody')) return false;
  const c = els.content;
  const r = c.getBoundingClientRect();
  if (ev.clientX >= r.left + c.clientWidth || ev.clientY >= r.top + c.clientHeight) return false; // ascenseur
  const t = ev.target;
  if (t.closest('.list-head, .rename-input')) return false;
  const it = t.closest('.item');
  if (!it) return true;
  // Marge d'une tuile = vide, sauf si la tuile est sélectionnée : on peut alors la saisir n'importe où pour glisser les fichiers
  return it.classList.contains('tile') && t === it && !it.classList.contains('sel');
}

/** Indices des éléments touchés par le rectangle (x1,y1)-(x2,y2), en coordonnées locales à #vbody. */
function lassoHits(x1, y1, x2, y2) {
  if (tab.vrows) return lassoHitsGrouped(x1, y1, x2, y2);
  const vbody = paneEl('vbody');
  const n = tab.items.length;
  const { cols, stride } = view;
  const hits = [];
  if (!n || x2 < 0 || x1 > vbody.clientWidth) return hits;
  const r0 = Math.max(0, Math.floor(y1 / stride));
  const r1 = Math.min(Math.ceil(n / cols) - 1, Math.floor(y2 / stride));
  if (prefs.view === 'list') {
    for (let r = r0; r <= r1; r++) if (y2 >= r * stride && y1 <= r * stride + ROW_H) hits.push(r);
    return hits;
  }
  const cellW = (vbody.clientWidth - (cols - 1) * GAP) / cols;
  const pitch = cellW + GAP;
  const c0 = Math.max(0, Math.floor((x1 - cellW) / pitch) + 1);
  const c1 = Math.min(cols - 1, Math.floor(x2 / pitch));
  for (let r = r0; r <= r1; r++) {
    if (y2 < r * stride || y1 > r * stride + TILE_H) continue;
    for (let c = c0; c <= c1; c++) {
      const i = r * cols + c;
      if (i < n && x2 >= c * pitch && x1 <= c * pitch + cellW) hits.push(i);
    }
  }
  return hits;
}

function lassoUpdate() {
  const l = lasso;
  const vbody = paneEl('vbody');
  if (!l || !vbody) return;
  const cr = els.content.getBoundingClientRect();
  const vr = vbody.getBoundingClientRect();
  const px = Math.max(cr.left, Math.min(l.px, cr.left + els.content.clientWidth));
  const py = Math.max(cr.top, Math.min(l.py, cr.bottom));
  const ex = px - vr.left, ey = py - vr.top;
  const [x1, x2] = l.sx < ex ? [l.sx, ex] : [ex, l.sx];
  const [y1, y2] = l.sy < ey ? [l.sy, ey] : [ey, l.sy];
  // Rectangle visible (clippé à la zone de contenu)
  const el = l.el;
  const left = Math.max(cr.left, vr.left + x1), right = Math.min(cr.left + els.content.clientWidth, vr.left + x2);
  const top = Math.max(cr.top, vr.top + y1), bottom = Math.min(cr.bottom, vr.top + y2);
  el.style.cssText = `left:${left}px;top:${top}px;width:${Math.max(0, right - left)}px;height:${Math.max(0, bottom - top)}px`;
  // Éléments touchés
  const idx = lassoHits(x1, y1, x2, y2);
  const key = idx.length ? `${idx[0]}-${idx[idx.length - 1]}-${idx.length}` : '';
  if (key === l.key) return;
  l.key = key;
  const sel = new Set(l.base);
  for (const i of idx) sel.add(tab.items[i].path);
  tab.selected = sel;
  tab.anchor = tab.focus = idx.length ? idx[idx.length - 1] : -1;
  paintSelection();
}

function lassoTick() {
  const l = lasso;
  if (!l) return;
  const cr = els.content.getBoundingClientRect();
  const edge = 36;
  let dy = 0;
  if (l.py < cr.top + edge) dy = -Math.ceil((cr.top + edge - l.py) / 3);
  else if (l.py > cr.bottom - edge) dy = Math.ceil((l.py - (cr.bottom - edge)) / 3);
  if (dy) { els.content.scrollTop += Math.max(-40, Math.min(40, dy)); renderWindow(false); lassoUpdate(); }
  l.raf = requestAnimationFrame(lassoTick);
}

function lassoEnd() {
  if (!lasso) return;
  cancelAnimationFrame(lasso.raf);
  lasso.el?.remove(); // absent tant que le rectangle n'a pas démarré (simple clic sur le vide)
  if (lasso.active) { suppressClick = true; setTimeout(() => { suppressClick = false; }, 100); }
  lasso = null;
}

els.content.addEventListener('pointerdown', (ev) => {
  lassoEnd(); // jamais de rectangle « fantôme » d'un appui précédent dont le relâchement a eu lieu ailleurs
  if (!lassoStartAllowed(ev)) return;
  dragStart = null; // pas de glisser-déposer de fichiers depuis le vide d'une tuile
  const vr = paneEl('vbody').getBoundingClientRect();
  lasso = {
    sx: ev.clientX - vr.left, sy: ev.clientY - vr.top, px: ev.clientX, py: ev.clientY,
    base: ev.ctrlKey || ev.shiftKey ? new Set(tab.selected) : new Set(),
    x0: ev.clientX, y0: ev.clientY, active: false, key: null, raf: 0, el: null, id: ev.pointerId,
  };
  els.content.focus({ preventScroll: true });
});
els.content.addEventListener('pointermove', (ev) => {
  const l = lasso;
  if (!l) return;
  if (!(ev.buttons & 1)) { lassoEnd(); return; }
  l.px = ev.clientX; l.py = ev.clientY;
  if (!l.active) {
    if (Math.hypot(ev.clientX - l.x0, ev.clientY - l.y0) < 6) return; // une main qui bouge un peu en cliquant n'est pas un rectangle
    l.active = true;
    l.el = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'lasso' }));
    els.content.setPointerCapture(l.id);
    l.raf = requestAnimationFrame(lassoTick);
  }
  lassoUpdate();
});
els.content.addEventListener('pointerup', lassoEnd);
els.content.addEventListener('pointercancel', lassoEnd);
els.content.addEventListener('lostpointercapture', lassoEnd);
// Relâchement n'importe où dans la fenêtre (barre latérale, hors du contenu...), perte de focus : on termine
window.addEventListener('pointerup', lassoEnd, true);
window.addEventListener('pointercancel', lassoEnd, true);
window.addEventListener('blur', lassoEnd);

// Arrivée : fichiers lâchés sur Kane (depuis Kane lui-même ou depuis l'extérieur)
let dropEl = null;

function dropTargetAt(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  const pick = (node, path) => (path && path !== HOME ? { el: node, path } : null);
  const it = el.closest('.content .item');
  if (it && tab.items[+it.dataset.i]?.is_dir) return pick(it, tab.items[+it.dataset.i].path);
  const card = el.closest('.card');
  if (card) return card.dataset.file ? null : pick(card, card.dataset.path);
  const nav = el.closest('.nav-item');
  if (nav?.dataset.file) return null; // épingle de fichier : on ne dépose rien dedans
  if (nav) return pick(nav, nav.dataset.path);
  const sz = el.closest('[data-shelf-zone]');
  if (sz) return { el: sz, path: SHELF_ZONE }; // déposer sur l'étagère = l'y ajouter
  const pz = el.closest('[data-pin-zone]');
  if (pz) return { el: pz, path: PIN_ZONE }; // déposer sur « Épinglés » = épingler
  const crumb = el.closest('.crumb');
  if (crumb) return pick(crumb, crumb.dataset.path);
  const t = el.closest('.tab');
  if (t) return pick(t, tabs.find((x) => x.id === +t.dataset.id)?.path);
  if (el.closest('.content') && tab.path !== HOME) return { el: els.content, path: tab.path };
  return null;
}

function markDrop(target) {
  const el = target?.el || null;
  if (dropEl === el) return;
  dropEl?.classList.remove('drop-target');
  dropEl = el;
  dropEl?.classList.add('drop-target');
}

/** Comme l'Explorateur : déplacer sur le même disque, copier ailleurs. Ctrl = copier, Maj = déplacer. */
async function dropInto(paths, dest) {
  if (!paths?.length) return;
  if (dest === PIN_ZONE) return pinDropped(paths);
  if (dest === SHELF_ZONE) return shelfDropped(paths);
  if (dest === TRASH) return trashDropped(paths); // déposé sur la Corbeille : envoyé à la Corbeille (trash.js)
  if (tab.virtual && dest.toLowerCase().startsWith(tab.virtual.archive.toLowerCase())) { blockedVirtual(); return; }
  // Éléments temporaires d'un autre logiciel (7-Zip, WinRAR…), effacés par lui juste après le dépôt :
  // Kane les a gardés pendant le dépôt (dropstage.rs). Ils sont déplacés depuis cette copie, et comptés comme copiés.
  const staged = await invoke('drop_staged', { paths }).catch(() => null);
  if (staged) paths = staged;
  const mods = await invoke('key_state').catch(() => ({ ctrl: false, shift: false }));
  const drive = (p) => p.slice(0, 2).toLowerCase();
  const move = staged ? true : mods.ctrl ? false : mods.shift ? true : paths.every((p) => drive(p) === drive(dest));
  const moved = move && !staged;
  const todo = paths.filter((p) => !samePath(p, dest) && !(move && samePath(parentOf(p) || '', dest)));
  if (!todo.length) return;
  try {
    const created = await pasteWithPrompt(todo, dest, move);
    toast(pastedText(created, moved ? 'déplacé' : 'copié', ` vers « ${basename(dest) || dest} »`));
    recordPaste(todo, created, moved, moved ? 'Déplacement' : 'Copie');
    if (samePath(dest, tab.path)) tab.selected = new Set(created);
  } catch (e) { toast(cleanError(e), 'error'); }
  await refresh();
}

window.__TAURI__.webview.getCurrentWebview().onDragDropEvent((ev) => {
  const p = ev.payload;
  if (p.type === 'leave') { markDrop(null); return; }
  const target = dropTargetAt(p.position.x / devicePixelRatio, p.position.y / devicePixelRatio);
  if (p.type === 'drop') { markDrop(null); if (target) dropInto(p.paths, target.path); }
  else markDrop(target);
});

// Clic molette : dossier dans un nouvel onglet
els.content.addEventListener('mousedown', (ev) => { if (ev.button === 1) ev.preventDefault(); });
els.content.addEventListener('auxclick', (ev) => {
  if (ev.button !== 1) return;
  const it = ev.target.closest('.item');
  const card = ev.target.closest('.card');
  if (card) newTab(card.dataset.path, { activate: false });
  else if (it && tab.items[+it.dataset.i].is_dir) newTab(tab.items[+it.dataset.i].path, { activate: false });
});

els.content.addEventListener('contextmenu', (ev) => {
  ev.preventDefault();
  cancelSlowRename();
  const card = ev.target.closest('.card');
  if (card) {
    const p = card.dataset.path;
    if (p === NETWORK) { showMenu(ev.clientX, ev.clientY, netBlankMenu()); return; }
    if (ev.shiftKey) { shellMenu([p]); return; }
    const remote = shared.drives.find((d) => d.remote && samePath(d.path, p));
    showMenu(ev.clientX, ev.clientY, [
      { label: 'Ouvrir', run: () => openCard(card) },
      !card.dataset.file && { label: 'Ouvrir dans un nouvel onglet', run: () => newTab(p, { activate: false }) },
      ...(remote ? [{ label: 'Déconnecter le lecteur réseau', run: () => netDisconnect(remote) }] : []),
      !card.dataset.file && { label: 'Ouvrir dans le Terminal', run: () => openTerminal(p) },
      { label: 'Copier le chemin', run: () => copyPaths([p]) },
      '-',
      { label: 'Propriétés', run: () => showProperties([p]) },
      { label: "Plus d'options Windows", run: () => shellMenu([p]) },
    ]);
    return;
  }
  if (isHomeView()) {
    showMenu(ev.clientX, ev.clientY, [
      { label: 'Gestion des disques (diskmgmt.msc)', run: () => invoke('open_system_tool', { tool: 'diskmgmt', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
      ...(typeof openNetMap === 'function' ? [{ label: 'Connecter un lecteur réseau…', run: openNetMap }] : []),
      { label: 'Retirer un périphérique en toute sécurité…', run: () => invoke('open_system_tool', { tool: 'hotplug', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
      { label: 'Nettoyage de disque', run: () => invoke('open_system_tool', { tool: 'cleanmgr', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
      { label: 'Gestionnaire de périphériques', run: () => invoke('open_system_tool', { tool: 'devmgmt', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
      { label: 'Propriétés système', run: () => invoke('open_system_tool', { tool: 'sysdm', arg: null }).catch((err) => toast(cleanError(err), 'error')) },
      '-',
      { label: (prefs.showHomeRecent ? '✓ ' : '') + 'Afficher les fichiers récents', run: () => { if (typeof epToggleHomeRecent === 'function') epToggleHomeRecent(); else { savePref('showHomeRecent', !prefs.showHomeRecent); renderHome(); } } },
      { label: 'Actualiser', kbd: 'F5', run: () => refresh(true) },
      '-',
      { label: 'Options des dossiers…', kbd: 'Ctrl+,', run: openOptions },
    ]);
    return;
  }
  const it = ev.target.closest('.item');
  if (it) {
    const i = +it.dataset.i;
    if (!tab.selected.has(tab.items[i].path)) { selectOnly(i); tab.focus = i; paintSelection(); }
    if (ev.shiftKey) shellMenu(); else showMenu(ev.clientX, ev.clientY, itemMenu());
  } else {
    clearSelection();
    if (ev.shiftKey) shellMenu([tab.path]); else showMenu(ev.clientX, ev.clientY, blankMenu());
  }
});

document.addEventListener('contextmenu', (ev) => { if (!ev.target.closest('input, pre, .pv-info')) ev.preventDefault(); });
document.addEventListener('mousedown', (ev) => { if (!els.menu.contains(ev.target)) hideMenu(); });
window.addEventListener('blur', hideMenu);

// Boutons « précédent / suivant » de la souris
document.addEventListener('mouseup', (ev) => {
  if (ev.button === 3) { ev.preventDefault(); goBack(); }
  if (ev.button === 4) { ev.preventDefault(); goForward(); }
});

const sidebar = document.querySelector('.sidebar');
sidebar.addEventListener('click', (ev) => {
  const b = ev.target.closest('.nav-item[data-path]');
  if (!b) return;
  if (ev.ctrlKey) newTab(b.dataset.path, { activate: false }); else navigate(b.dataset.path);
});
sidebar.addEventListener('auxclick', (ev) => {
  const b = ev.target.closest('.nav-item[data-path]');
  if (b && ev.button === 1) newTab(b.dataset.path, { activate: false });
});
sidebar.addEventListener('contextmenu', (ev) => {
  const b = ev.target.closest('.nav-item[data-path]');
  if (!b || b.dataset.path === HOME) return;
  const p = b.dataset.path;
  if (p === NETWORK) { showMenu(ev.clientX, ev.clientY, netBlankMenu()); return; }
  if (p === TRASH) {
    showMenu(ev.clientX, ev.clientY, [
      { label: 'Ouvrir dans un nouvel onglet', run: () => newTab(TRASH, { activate: false }) },
      '-',
      ...(typeof trashBlankMenu === 'function' ? trashBlankMenu() : []),
    ]);
    return;
  }
  if (ev.shiftKey) { shellMenu([p]); return; }
  const remote = shared.drives.find((d) => d.remote && samePath(d.path, p));
  showMenu(ev.clientX, ev.clientY, [
    ...(remote ? [{ label: 'Déconnecter le lecteur réseau', run: () => netDisconnect(remote) }, '-'] : []),
    { label: 'Ouvrir dans un nouvel onglet', run: () => newTab(p, { activate: false }) },
    { label: 'Ouvrir dans le Terminal', run: () => openTerminal(p) },
    { label: 'Propriétés', run: () => showProperties([p]) },
    { label: "Plus d'options Windows", run: () => shellMenu([p]) },
  ]);
});

els.back.onclick = goBack;
els.forward.onclick = goForward;
els.up.onclick = goUp;
els.refresh.onclick = () => refresh(true);
els.newFolder.onclick = doNewFolder;
els.cut.onclick = () => doCopy(true);
els.copy.onclick = () => doCopy(false);
els.paste.onclick = doPaste;
els.rename.onclick = renameSelection;
els.del.onclick = doTrash;
els.props.onclick = () => showProperties();
els.terminal.onclick = () => openTerminal();
els.more.onclick = () => shellMenu();
els.hidden.onclick = toggleHidden;
els.previewBtn.onclick = togglePreview;
els.viewList.onclick = () => setView('list');
els.viewGrid.onclick = () => setView('grid');

let searchDebounce = 0;
const clearSearchBtn = $('btn-clear-search');
const syncClearSearch = () => { if (clearSearchBtn) clearSearchBtn.hidden = !els.search.value; };
if (clearSearchBtn) {
  clearSearchBtn.onclick = (ev) => {
    ev.preventDefault();
    els.search.value = '';
    els.search.dispatchEvent(new Event('input', { bubbles: true }));
    els.search.focus();
  };
}
els.search.addEventListener('input', () => {
  syncClearSearch();
  tab.filter = els.search.value;
  tab.selected.clear();
  tab.anchor = tab.focus = -1;
  clearTimeout(searchDebounce);
  const run = () => {
    render(true);
    els.content.scrollTop = 0;
    if (!isHomeView()) renderWindow(true);
  };
  if (tab.entries.length > 400) searchDebounce = setTimeout(run, 75);
  else run();
});
els.search.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    els.search.value = '';
    els.search.dispatchEvent(new Event('input'));
    els.content.focus();
  } else if (ev.key === 'Enter' || ev.key === 'ArrowDown') {
    ev.preventDefault();
    els.content.focus();
    moveFocus(0, false);
  }
});

// Saisie au clavier : saute au premier élément qui commence par les lettres tapées
let typeBuffer = '';
let typeTimer = 0;
function typeAhead(ch) {
  clearTimeout(typeTimer);
  typeTimer = setTimeout(() => { typeBuffer = ''; }, 800);
  typeBuffer += ch.toLowerCase();
  const n = tab.items.length;
  const start = typeBuffer.length === 1 ? tab.focus + 1 : Math.max(0, tab.focus);
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n;
    if (tab.items[i].lname.startsWith(typeBuffer)) { moveFocus(i, false); return; }
  }
}

/* Texte copiable hors de la liste (1.25.4) : prompt, paramètres, infos du volet, visionneuse. Ctrl+C et Ctrl+A
   agissaient toujours sur les fichiers, même quand l'utilisateur venait de sélectionner un prompt à la souris. */
const TEXT_BLOCKS = 'pre, .pv-ai-text, .pv-info dd, .pv-name, .pv-model-desc, .cmd, .vw-info, [data-text-block]';
let lastTextBlock = null; // dernier bloc de texte cliqué (Ctrl+A le sélectionne en entier)
document.addEventListener('mousedown', (ev) => { lastTextBlock = ev.target.closest?.(TEXT_BLOCKS) || null; }, true);

/** Du texte est sélectionné hors de la liste des fichiers, ou le dernier clic était dans un bloc de texte. */
function textSelectionHere() {
  const s = getSelection();
  if (s && !s.isCollapsed && String(s).trim()) {
    const node = s.anchorNode?.nodeType === 1 ? s.anchorNode : s.anchorNode?.parentElement;
    return !node?.closest('#content, #content2');
  }
  return !!(lastTextBlock && lastTextBlock.isConnected);
}

/** Ctrl+A dans un bloc de texte : sélectionne ce bloc seulement (pas toute la fenêtre). */
function selectTextBlock() {
  const s = getSelection();
  const node = s?.anchorNode && (s.anchorNode.nodeType === 1 ? s.anchorNode : s.anchorNode.parentElement);
  const block = (!s?.isCollapsed && node?.closest(TEXT_BLOCKS)) || (lastTextBlock?.isConnected && lastTextBlock);
  if (!block) return;
  const r = document.createRange();
  r.selectNodeContents(block);
  s.removeAllRanges();
  s.addRange(r);
}

document.addEventListener('keydown', (ev) => {
  cancelSlowRename();
  const k = ev.key.toLowerCase();
  if (ev.key === 'Escape') hideMenu();

  // Raccourcis globaux (même dans un champ)
  if (!modal.hidden) return; // une fenêtre d'options est ouverte
  if (ev.ctrlKey && ev.key === ',') { ev.preventDefault(); openOptions(); return; }
  if (ev.ctrlKey && k === 'n' && !ev.shiftKey) { ev.preventDefault(); winCall('new_window', { path: tab.path === HOME ? '::home' : tab.path }); return; }
  if (ev.ctrlKey && ev.shiftKey && k === 't') { ev.preventDefault(); reopenClosedTab(); return; }
  if (ev.ctrlKey && k === 't') { ev.preventDefault(); newTab(); return; }
  if (ev.ctrlKey && k === 'w') { ev.preventDefault(); closeTab(tab); return; }
  if (ev.ctrlKey && ev.key === 'Tab') { ev.preventDefault(); cycleTab(ev.shiftKey ? -1 : 1); return; }
  if (ev.ctrlKey && ev.key === 'PageUp') { ev.preventDefault(); cycleTab(-1); return; }
  if (ev.ctrlKey && ev.key === 'PageDown') { ev.preventDefault(); cycleTab(1); return; }
  if ((ev.ctrlKey && (k === 'f' || k === 'e')) || ev.key === 'F3') { ev.preventDefault(); els.search.focus(); els.search.select(); return; }
  if ((ev.ctrlKey && k === 'l') || (ev.altKey && k === 'd') || ev.key === 'F4') { ev.preventDefault(); editAddress(); return; }
  if (ev.altKey && k === 'p') { ev.preventDefault(); togglePreview(); return; }
  if (ev.key === 'F11' && (typeof viewerEl === 'undefined' || !viewerEl || viewerEl.hidden)) {
    ev.preventDefault();
    appWin.isFullscreen().then((fs) => appWin.setFullscreen(!fs)).catch(() => {});
    return;
  }
  if (ev.key === 'F5') { ev.preventDefault(); refresh(true); return; }
  if (ev.altKey && ev.key === 'ArrowLeft') { ev.preventDefault(); goBack(); return; }
  if (ev.altKey && ev.key === 'ArrowRight') { ev.preventDefault(); goForward(); return; }
  if (ev.altKey && ev.key === 'ArrowUp') { ev.preventDefault(); goUp(); return; }

  if (ev.target.closest('input, textarea, select')) return;

  if (ev.altKey && ev.key === 'Enter') { ev.preventDefault(); showProperties(); return; }
  if ((ev.shiftKey && ev.key === 'F10') || ev.key === 'ContextMenu') {
    ev.preventDefault();
    if (isHomeView()) {
      const r = els.content.getBoundingClientRect();
      showMenu(r.left + 40, r.top + 40, [
        { label: (prefs.showHomeRecent ? '✓ ' : '') + 'Afficher les fichiers récents', run: () => { if (typeof epToggleHomeRecent === 'function') epToggleHomeRecent(); else { savePref('showHomeRecent', !prefs.showHomeRecent); renderHome(); } } },
        { label: 'Actualiser', kbd: 'F5', run: () => refresh(true) },
        '-',
        { label: 'Options des dossiers…', kbd: 'Ctrl+,', run: openOptions },
      ]);
      return;
    }
    const el = itemEl(tab.focus);
    const r = el ? el.getBoundingClientRect() : els.content.getBoundingClientRect();
    showMenu(r.left + 40, r.top + (el ? r.height : 40), tab.selected.size ? itemMenu() : blankMenu());
    return;
  }
  if (ev.ctrlKey && ev.shiftKey && k === 'n') { ev.preventDefault(); doNewFolder(); return; }
  if (ev.ctrlKey && ev.shiftKey && k === 'c') { ev.preventDefault(); if (tab.selected.size) copyPaths(selectedPaths()); return; }
  // Texte sélectionné à la souris hors de la liste (prompt du volet, infos…) : Ctrl+C copie ce texte, Ctrl+A
  // sélectionne tout le bloc de texte, au lieu d'agir sur les fichiers (1.25.4)
  if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && (k === 'c' || k === 'a') && textSelectionHere()) {
    if (k === 'a') { ev.preventDefault(); selectTextBlock(); }
    return;
  }
  if (ev.ctrlKey) {
    const actions = {
      a: () => { tab.items.forEach((e) => tab.selected.add(e.path)); paintSelection(); },
      c: () => doCopy(false), x: () => doCopy(true), v: doPaste, h: toggleHidden,
      d: () => { if (!ev.shiftKey && !ev.altKey && !isHomeView() && tab.selected.size) doTrash(); },
      r: () => { if (!ev.shiftKey && !ev.altKey && !tab.trash) refresh(true); },
      1: () => setView('list'), 2: () => setView('grid'),
      enter: () => selectedEntries().filter((e) => e.is_dir).forEach((e) => newTab(e.path, { activate: false })),
    };
    if (actions[k]) { ev.preventDefault(); actions[k](); }
    return;
  }

  const page = Math.max(1, Math.floor(els.content.clientHeight / view.stride) - 1) * view.cols;
  const f = tab.focus;
  switch (ev.key) {
    case 'Backspace': ev.preventDefault(); goUp(); return;
    case 'Enter': openSelection(); return;
    case 'Delete': doTrash(); return;
    case 'F2': ev.preventDefault(); if (tab.selected.size > 1) openBatchRename(); else renameSelection(); return;
    case ' ': if (tab.selected.size) { ev.preventDefault(); openViewerFromSelection(); } return;
    case 'ArrowDown': ev.preventDefault(); moveFocus(f < 0 ? 0 : f + view.cols, ev.shiftKey); return;
    case 'ArrowUp': ev.preventDefault(); moveFocus(f < 0 ? 0 : f - view.cols, ev.shiftKey); return;
    case 'ArrowRight': if (prefs.view === 'grid') { ev.preventDefault(); moveFocus(f + 1, ev.shiftKey); } return;
    case 'ArrowLeft': if (prefs.view === 'grid') { ev.preventDefault(); moveFocus(f - 1, ev.shiftKey); } return;
    case 'PageDown': ev.preventDefault(); moveFocus(f + page, ev.shiftKey); return;
    case 'PageUp': ev.preventDefault(); moveFocus(f - page, ev.shiftKey); return;
    case 'Home': ev.preventDefault(); moveFocus(0, ev.shiftKey); return;
    case 'End': ev.preventDefault(); moveFocus(tab.items.length - 1, ev.shiftKey); return;
  }
  if (ev.key.length === 1 && !ev.altKey && ev.key !== ' ' && tab.path !== HOME) typeAhead(ev.key);
});

/* ---------------- Notifications ---------------- */

function toast(msg, type) {
  const t = document.createElement('div');
  t.className = 'toast' + (type ? ' ' + type : '');
  t.textContent = msg;
  els.toasts.append(t);
  while (els.toasts.children.length > 4) els.toasts.firstChild.remove();
  setTimeout(() => t.remove(), type === 'error' ? 5000 : 2600);
}

/* ---------------- Fenêtres modales ---------------- */

const modal = $('modal');
const modalBox = $('modal-box');
let modalClose = null;

function openModal(html, onClose) {
  if (nativeOpen) invoke('native_preview_visible', { visible: false }).catch(() => {});
  modalBox.onclick = modalBox.onchange = modalBox.oninput = null;
  modalBox.innerHTML = html;
  modal.hidden = false;
  modalClose = onClose;
}
function closeModal(result) {
  if (modal.hidden) return;
  modal.hidden = true;
  modalBox.onclick = modalBox.onchange = modalBox.oninput = null;
  modalBox.innerHTML = '';
  if (nativeOpen) invoke('native_preview_visible', { visible: true }).catch(() => {});
  const cb = modalClose;
  modalClose = null;
  cb?.(result);
  els.content.focus();
}
modal.addEventListener('mousedown', (ev) => { if (ev.target === modal) closeModal(false); });
modal.addEventListener('keydown', (ev) => { ev.stopPropagation(); });
document.addEventListener('keydown', (ev) => {
  if (modal.hidden) return;
  if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeModal(false); }
}, true);

/** Petite boîte de confirmation (renvoie true / false). */
function confirmDialog(message, okLabel, danger) {
  return new Promise((resolve) => {
    openModal(
      `<h2>Confirmation</h2><p class="lead">${esc(message)}</p>` +
      `<div class="foot"><span></span><div style="display:flex;gap:8px">` +
      `<button class="btn" data-r="0">Annuler</button>` +
      `<button class="btn ${danger ? 'danger' : 'primary'}" data-r="1">${esc(okLabel)}</button></div></div>`,
      resolve,
    );
    modalBox.querySelector('[data-r="1"]').focus();
    modalBox.onclick = (ev) => { const b = ev.target.closest('[data-r]'); if (b) closeModal(b.dataset.r === '1'); };
  });
}

/** Options des dossiers — mêmes réglages que l'Explorateur, appliqués immédiatement. */
function openOptions() {
  const radio = (name, value, label) =>
    `<label class="opt"><input type="radio" name="${name}" value="${value}" ${prefs[name] === value ? 'checked' : ''}> ${label}</label>`;
  const check = (name, label) =>
    `<label class="opt"><input type="checkbox" name="${name}" ${prefs[name] ? 'checked' : ''}> ${label}</label>`;
  openModal(`
    <h2>Options des dossiers</h2>
    <p class="lead">Les réglages s'appliquent immédiatement.</p>
    <fieldset><legend>Ouvrir les dossiers</legend>
      ${radio('openFolders', 'same', 'Dans le même onglet')}
      ${radio('openFolders', 'tab', 'Dans un nouvel onglet')}
      ${radio('openFolders', 'window', 'Dans une nouvelle fenêtre')}
    </fieldset>
    <fieldset><legend>Cliquer sur les éléments</legend>
      ${radio('clickMode', 'folders', 'Dossiers et lecteurs en un clic, fichiers en double-clic')}
      ${radio('clickMode', 'single', 'Tout en un seul clic, sauf les exécutables (souligné au survol)')}
      ${radio('clickMode', 'double', 'Ouvrir en double-cliquant (simple clic pour sélectionner)')}
    </fieldset>
    <fieldset><legend>Au démarrage, ouvrir</legend>
      ${radio('startup', 'restore', 'Les onglets de la dernière session')}
      ${radio('startup', 'home', "L'accueil")}
      ${radio('startup', 'custom', 'Ce dossier :')}
      <div class="row-inline"><input type="text" name="startPath" value="${esc(prefs.startPath)}" placeholder="C:\\Users\\…" spellcheck="false">
        <button class="btn" data-act="current">Dossier actuel</button></div>
    </fieldset>
    <fieldset><legend>Apparence</legend>
      ${radio('theme', 'auto', 'Thème de Windows')}
      ${radio('theme', 'light', 'Clair')}
      ${radio('theme', 'dark', 'Sombre')}
      <label class="opt"><input type="radio" name="theme" value="schedule" ${prefs.theme === 'schedule' ? 'checked' : ''}> Automatique selon l’heure</label>
      <div class="row-inline" style="padding-left:24px"><span>Clair de</span><input type="time" name="dayFrom" value="${esc(prefs.dayFrom)}"><span>à</span><input type="time" name="dayTo" value="${esc(prefs.dayTo)}"><span style="color:var(--muted)">(sombre le reste du temps)</span></div>
      <div class="row-inline accent-row" style="padding-left:0"><span>Couleur d'accent</span>
        ${ACCENTS.map(([n, c]) => `<button class="swatch${prefs.accent.toLowerCase() === c ? ' on' : ''}" data-accent="${c}" title="${n}" style="background:${c}"></button>`).join('')}
        <input type="color" name="accentColor" value="${/^#[0-9a-f]{6}$/i.test(prefs.accent) ? prefs.accent : '#3b88ff'}" title="Couleur personnalisée">
        <button class="btn" data-accent="">Par défaut</button></div>
      <div style="margin-top:6px;font-weight:600;font-size:12.5px;color:var(--muted)">Effet verre &amp; flou d’arrière-plan (style KaneBar)</div>
      ${radio('glass', 'glass', 'Verre dépoli translucide (par défaut)')}
      ${radio('glass', 'clear', 'Cristal (très transparent)')}
      ${radio('glass', 'subtle', 'Verre discret (plus dense)')}
      ${radio('glass', 'off', 'Opaque (désactiver la transparence)')}
      <div style="margin-top:6px;font-weight:600;font-size:12.5px;color:var(--muted)">Densité de la liste</div>
      ${radio('density', 'comfortable', 'Lignes aérées')}
      ${radio('density', 'compact', 'Lignes compactes (plus d’éléments à l’écran)')}
    </fieldset>
    <fieldset><legend>Accès rapide</legend>
      <p class="lead">Choisissez les raccourcis de la barre latérale et de l'accueil.</p>
      <button class="btn" data-act="quick">Personnaliser l'accès rapide…</button>
    </fieldset>
    <fieldset><legend>Mises à jour</legend>
      <p class="lead" id="update-status">Kane Explorer vérifie les nouvelles versions publiées sur GitHub (au démarrage, puis toutes les 6 h).</p>
      ${radio('updateMode', 'notify', 'Me prévenir quand une version sort (recommandé)')}
      ${radio('updateMode', 'auto', 'Installer automatiquement au démarrage de Kane')}
      ${radio('updateMode', 'manual', 'Ne jamais vérifier tout seul')}
      <button class="btn" data-act="update">Rechercher des mises à jour</button>
    </fieldset>
    <fieldset><legend>Sauvegarde des réglages</legend>
      <p class="lead">Enregistre vos épinglés, accès rapide, recherches, sessions, colonnes, notes et options dans un fichier (pour changer de PC ou tout retrouver).</p>
      <div style="display:flex;gap:8px"><button class="btn" data-act="export">Exporter dans Documents</button><button class="btn" data-act="import">Restaurer…</button></div>
    </fieldset>
    <fieldset><legend>Explorateur par défaut</legend>
      <p class="lead" id="default-status">Vérification…</p>
      <button class="btn" data-act="default" disabled>…</button>
    </fieldset>
    <fieldset><legend>Affichage</legend>
      ${check('showExt', 'Afficher les extensions des fichiers')}
      ${check('showHomeRecent', 'Afficher « Activité & fichiers récents » sur l’accueil')}
      ${check('showHidden', 'Afficher les fichiers et dossiers masqués')}
      ${check('showProtected', 'Afficher les fichiers protégés du système d\u2019exploitation')}
      ${check('foldersFirst', 'Afficher les dossiers avant les fichiers')}
      ${check('viewerOnOpen', 'Ouvrir les images et vidéos dans la visionneuse de Kane (← → pour naviguer)')}
      ${check('peek', 'Grand aperçu quand la souris reste sur une image ou une vidéo')}
      ${check('radial', 'Menu circulaire de conversion : appui long sur une image, une vidéo, un son ou un PDF')}
      ${check('guardExplorer', 'Remplacer aussi l’Explorateur Windows : si un programme en ouvre une fenêtre (« Afficher dans le dossier »…), elle s’ouvre dans Kane')}
      <label class="opt"><input type="checkbox" id="opt-background"> Garder Kane prêt en arrière-plan, lancé avec Windows (sans fenêtre, très léger) : l’Explorateur Windows est remplacé même quand Kane est fermé</label>
      ${check('confirmDelete', 'Demander confirmation avant d\u2019envoyer à la Corbeille')}
      ${check('animations', 'Animations de l’interface')}
    </fieldset>
    <div class="foot">
      <button class="link" data-act="windows">Options des dossiers de Windows…</button>
      <div style="display:flex;gap:8px">
        <button class="btn" data-act="reset">Rétablir les valeurs par défaut</button>
        <button class="btn primary" data-act="close">Fermer</button>
      </div>
    </div>`);

  const apply = () => {
    document.body.classList.toggle('single-click', prefs.clickMode === 'single');
    document.body.classList.toggle('single-folders', prefs.clickMode === 'folders');
    document.body.classList.toggle('no-anim', !prefs.animations);
    applyLook();
    previewKey = '';
    render(false, false);
    invoke('explorer_guard', { on: prefs.guardExplorer }).catch(() => {});
  };
  invoke('background_status').then((on) => { const c = $('opt-background'); if (c) c.checked = on; }).catch(() => {});
  modalBox.onchange = (ev) => {
    const el = ev.target;
    if (el.id === 'opt-background') {
      invoke('set_background', { on: el.checked }).then(() => toast(el.checked ? 'Kane se lancera avec Windows, sans fenêtre' : 'Kane ne se lancera plus avec Windows')).catch((e) => { el.checked = !el.checked; toast(cleanError(e), 'error'); });
      return;
    }
    if (el.type === 'radio') savePref(el.name, el.value);
    else if (el.type === 'checkbox') savePref(el.name, el.checked);
    else if (el.type === 'time') { savePref(el.name, el.value || DEFAULT_OPTIONS[el.name]); savePref('theme', 'schedule'); modalBox.querySelector('input[name=theme][value=schedule]').checked = true; }
    else if (el.name === 'accentColor') { savePref('accent', el.value); modalBox.querySelectorAll('.swatch').forEach((b) => b.classList.remove('on')); }
    else if (el.name === 'startPath') { savePref('startPath', el.value.trim()); savePref('startup', 'custom'); modalBox.querySelector('[value=custom]').checked = true; }
    apply();
  };
  modalBox.onclick = async (ev) => {
    const act = ev.target.closest('[data-act]')?.dataset.act;
    if (act === 'close') closeModal();
    else if (act === 'windows') winCall('windows_folder_options');
    else if (ev.target.closest('[data-accent]')) {
      const b = ev.target.closest('[data-accent]');
      savePref('accent', b.dataset.accent);
      modalBox.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('on', x === b));
      apply();
    }
    else if (act === 'quick') { closeModal(); openQuickEditor(); }
    else if (act === 'export') exportSettings();
    else if (act === 'import') { closeModal(); importSettings(); }
    else if (act === 'default') toggleDefaultExplorer();
    else if (act === 'update') {
      const info = await checkForUpdate();
      const st = $('update-status');
      if (info && st) st.textContent = info.version ? `Version ${info.version} disponible (actuelle : ${info.current}).` : `Version actuelle : ${info.current} — à jour.`;
      if (info?.version) { closeModal(); installUpdate(); }
    }
    else if (act === 'current' && tab.path !== HOME) {
      const input = modalBox.querySelector('[name=startPath]');
      input.value = tab.path;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (act === 'reset') {
      for (const [k, v] of Object.entries(DEFAULT_OPTIONS)) savePref(k, v);
      closeModal();
      apply();
      openOptions();
    }
  };
  modalBox.querySelector('.btn.primary').focus({ preventScroll: true });
  refreshDefaultStatus();
}

/* Explorateur par défaut : Windows + E et ouverture des dossiers */
let isDefaultExplorer = false;

async function refreshDefaultStatus() {
  isDefaultExplorer = await invoke('default_explorer_status').catch(() => false);
  const status = $('default-status');
  const btn = modalBox.querySelector('[data-act="default"]');
  if (!status || !btn) return;
  status.textContent = isDefaultExplorer
    ? '✓ Kane Explorer remplace l’Explorateur Windows : Windows + E, double-clic sur un dossier ou un disque, raccourcis…'
    : 'L’Explorateur Windows est utilisé pour Windows + E et l’ouverture des dossiers.';
  btn.textContent = isDefaultExplorer ? 'Rétablir l’Explorateur Windows' : 'Faire de Kane l’explorateur par défaut';
  btn.classList.toggle('primary', !isDefaultExplorer);
  btn.disabled = false;
}

async function toggleDefaultExplorer() {
  try {
    await invoke('set_default_explorer', { enable: !isDefaultExplorer });
    toast(isDefaultExplorer ? 'Explorateur Windows rétabli' : 'Kane Explorer est maintenant l’explorateur par défaut (essayez Windows + E)');
  } catch (e) { toast(cleanError(e), 'error'); }
  refreshDefaultStatus();
}

$('btn-options').onclick = openOptions;

/* ---------------- Démarrage ---------------- */

window.addEventListener('DOMContentLoaded', async () => {
  document.body.classList.toggle('single-click', prefs.clickMode === 'single');
    document.body.classList.toggle('single-folders', prefs.clickMode === 'folders');
  document.body.classList.toggle('no-anim', !prefs.animations);
  // La barre latérale (lecteurs, espace libre) se charge en parallèle : un disque en veille ne retarde plus l'affichage
  await loadSidebar({ wait: false });
  drivesReady.then(() => { if (!tab) return; if (tab.path === HOME) render(); renderTabs(); });
  // Dossier de départ selon l'option « Au démarrage » (ou celui demandé par une nouvelle fenêtre)
  const saved = isMainWindow && prefs.startup === 'restore' ? store.get('tabs', null) : null;
  let paths = [HOME];
  if (START_PATH) paths = [START_PATH];
  else if (prefs.startup === 'custom' && prefs.startPath) paths = [prefs.startPath];
  else if (saved && Array.isArray(saved.paths) && saved.paths.length) paths = saved.paths;
  for (const p of paths) tabs.push(makeTab(p));
  let active = tabs[Math.min(Math.max(saved?.active ?? 0, 0), tabs.length - 1)];
  // Dossier ouvert depuis Windows (double-clic sur un dossier, raccourci...) : nouvel onglet actif
  const launch = isMainWindow ? await invoke('launch_path').catch(() => null) : null;
  if (launch) { active = makeTab(launch); tabs.push(active); }
  await switchTab(active);
  els.content.focus();
  reportStartup(); // temps de démarrage -> demarrage.log (boot.js)
  featuresInit();
  // Ouvert par « Afficher dans le dossier » d'un autre programme : l'élément visé est sélectionné aussitôt
  if (window.__KANE_SELECT__) {
    selectPath(window.__KANE_SELECT__);
    requestAnimationFrame(() => selectPath(window.__KANE_SELECT__));
  }
});
