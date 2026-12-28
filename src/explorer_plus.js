'use strict';
/* Parité complète Explorateur Windows pour Kane Explorer :
   - Menu « Nouveau › » structuré (dossier, .txt, .zip, raccourci .lnk avec assistant, .bmp, .md, .json, .html)
   - Exécuter en tant qu'administrateur, Imprimer, Monter ISO/VHD, Éjecter lecteur, Formater, Nettoyage de disque
   - Envoyer vers › (Bureau, Documents, Dossier compressé, clés USB), Coller le raccourci, Terminaux (WT/PS/CMD/Admin)
   - Suppression définitive (Maj+Suppr), Inverser sélection, Sélection par motif, Cases à cocher des éléments
   - Propriétés rapides (Lecture seule, Caché, Système, Archive, Débloquer Zone.Identifier, Hash)
   - Arborescence dépliable dans la barre latérale, chevrons du fil d'Ariane, historique Précédent/Suivant
   - Modes d'affichage supplémentaires (Liste compacte, Mosaïques, Contenu) + bascule rapide Extensions
   - Fichiers récents Windows sur l'Accueil + Puces de filtres de recherche & Recherche dans le contenu */

const EP_ADMIN_EXT = new Set(['exe', 'msi', 'bat', 'cmd', 'ps1', 'msc', 'com']);
const EP_PRINT_EXT = new Set([
  'jpg', 'jpeg', 'png', 'bmp', 'gif', 'webp', 'tif', 'tiff', 'pdf',
  'txt', 'md', 'rtf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'html', 'htm',
]);
const EP_MOUNT_EXT = new Set(['iso', 'img', 'vhd', 'vhdx']);

/* ---------------- Menu Nouveau structuré ---------------- */

function epNewMenu(dir) {
  const createAndRename = async (fn, label) => {
    try {
      const created = await fn();
      if (created) {
        tab.filter = '';
        if (els?.search) els.search.value = '';
        tab.selected = new Set([created]);
      }
      if (typeof refresh === 'function') await refresh(true);
      if (created && tab?.items) {
        const idx = tab.items.findIndex((x) => x.path.toLowerCase() === created.toLowerCase());
        if (idx >= 0) {
          tab.focus = tab.anchor = idx;
          if (typeof paintSelection === 'function') paintSelection();
          if (typeof startRename === 'function') setTimeout(() => startRename(idx), 40);
        }
      }
      if (created && typeof pushUndo === 'function' && typeof undoCreate === 'function') {
        pushUndo(label, () => undoCreate([created]));
      }
    } catch (e) { toast(cleanError(e), 'error'); }
  };

  const makeTemplate = async (base, ext) => {
    let name = `${base}.${ext}`;
    const existing = new Set((tab?.items || []).map((x) => x.name.toLowerCase()));
    let n = 2;
    while (existing.has(name.toLowerCase())) { name = `${base} (${n++}).${ext}`; }
    return invoke('create_file', { dir, name });
  };

  return [
    { label: 'Dossier', kbd: 'Ctrl+Maj+N', run: () => doNewFolder() },
    '-',
    { label: 'Document texte (.txt)', run: () => createAndRename(() => makeTemplate('Nouveau document texte', 'txt'), 'Nouveau .txt') },
    { label: 'Dossier compressé (.zip)', run: () => createAndRename(() => invoke('create_empty_zip', { dir }), 'Nouveau .zip') },
    { label: 'Raccourci (.lnk)…', run: () => epOpenShortcutWizard(dir) },
    { label: 'Image Bitmap (.bmp)', run: () => createAndRename(() => invoke('create_empty_bmp', { dir }), 'Nouvelle image .bmp') },
    '-',
    { label: 'Document Markdown (.md)', run: () => createAndRename(() => makeTemplate('Nouveau document', 'md'), 'Nouveau .md') },
    { label: 'Fichier JSON (.json)', run: () => createAndRename(() => makeTemplate('nouveau', 'json'), 'Nouveau .json') },
    { label: 'Page HTML (.html)', run: () => createAndRename(() => makeTemplate('index', 'html'), 'Nouveau .html') },
    { label: 'Autre fichier…', run: () => (typeof newFile === 'function' ? newFile() : null) },
  ];
}

function epOpenShortcutWizard(dir) {
  openModal(`
    <h3>Nouveau raccourci (.lnk)</h3>
    <div class="ep-form">
      <label>Emplacement de l’élément cible<input id="ep-lnk-target" placeholder="C:\\Chemin\\vers\\programme.exe ou dossier"></label>
      <label>Nom du raccourci<input id="ep-lnk-name" placeholder="Mon raccourci"></label>
      <label>Arguments (optionnel)<input id="ep-lnk-args" placeholder="--flag valeur"></label>
      <label>Dossier de démarrage (optionnel)<input id="ep-lnk-wd" placeholder="Automatique si vide"></label>
      <label>Commentaire (optionnel)<input id="ep-lnk-desc" placeholder=""></label>
    </div>
    <div class="modal-actions">
      <button id="ep-lnk-cancel">Annuler</button>
      <button class="primary" id="ep-lnk-ok">Créer le raccourci</button>
    </div>
  `);
  const tEl = document.getElementById('ep-lnk-target');
  const nEl = document.getElementById('ep-lnk-name');
  tEl.focus();
  tEl.addEventListener('input', () => {
    if (!nEl.dataset.touched) {
      const base = tEl.value.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
      nEl.value = base.replace(/\.[^.]+$/, '');
    }
  });
  nEl.addEventListener('input', () => { nEl.dataset.touched = '1'; });
  document.getElementById('ep-lnk-cancel').onclick = closeModal;
  document.getElementById('ep-lnk-ok').onclick = async () => {
    const target = tEl.value.trim();
    const name = nEl.value.trim() || 'Raccourci';
    if (!target) { toast('Indiquez la cible du raccourci', 'error'); return; }
    const sep = dir.endsWith('\\') ? '' : '\\';
    const linkPath = `${dir}${sep}${name}.lnk`;
    try {
      await invoke('create_shortcut_custom', {
        target,
        linkPath,
        args: document.getElementById('ep-lnk-args').value.trim() || null,
        workingDir: document.getElementById('ep-lnk-wd').value.trim() || null,
        description: document.getElementById('ep-lnk-desc').value.trim() || null,
      });
      closeModal();
      toast(`Raccourci créé : ${name}.lnk`);
      await refresh(true);
    } catch (e) { toast(cleanError(e), 'error'); }
  };
}

/* ---------------- Propriétés rapides & Attributs ---------------- */

async function epOpenQuickProps(entries) {
  if (!entries || !entries.length) return;
  const one = entries.length === 1 ? entries[0] : null;
  let attrs = null;
  if (one) {
    try { attrs = await invoke('get_file_attributes', { path: one.path }); } catch (_) {}
  }
  const totalSize = entries.reduce((acc, e) => acc + (e.size || 0), 0);
  openModal(`
    <h3>Propriétés rapides${one ? ` — ${esc(one.name)}` : ` (${entries.length} éléments)`}</h3>
    <div class="ep-props-meta">
      ${one ? `<div><span>Chemin</span><code class="ep-mono">${esc(one.path)}</code></div>` : ''}
      <div><span>Type</span><strong>${one ? (one.is_dir ? 'Dossier' : (one.ext ? `Fichier ${one.ext.toUpperCase()}` : 'Fichier')) : `${entries.length} éléments`}</strong></div>
      <div><span>Taille</span><strong>${typeof fmtSize === 'function' ? fmtSize(totalSize) : `${totalSize} o`}</strong></div>
      ${one && one.modified ? `<div><span>Modifié</span><strong>${new Date(one.modified).toLocaleString('fr-FR')}</strong></div>` : ''}
      ${one && one.created ? `<div><span>Créé</span><strong>${new Date(one.created).toLocaleString('fr-FR')}</strong></div>` : ''}
    </div>
    <div class="ep-attrs-box">
      <h4>Attributs Windows</h4>
      <div class="ep-attrs-grid">
        <label><input type="checkbox" id="ep-a-ro" ${attrs?.readonly ? 'checked' : ''}> Lecture seule</label>
        <label><input type="checkbox" id="ep-a-hid" ${attrs?.hidden ? 'checked' : ''}> Caché</label>
        <label><input type="checkbox" id="ep-a-sys" ${attrs?.system ? 'checked' : ''}> Système</label>
        <label><input type="checkbox" id="ep-a-arc" ${attrs?.archive ? 'checked' : ''}> Archive</label>
      </div>
      ${attrs?.blocked ? `
        <div class="ep-blocked-banner">
          <span>⚠ Fichier bloqué par Windows (téléchargé depuis Internet)</span>
          <button id="ep-unblock-btn">Débloquer</button>
        </div>` : ''}
    </div>
    <div class="modal-actions">
      <button id="ep-win-props" title="Ouvrir la fenêtre Propriétés complète de Windows (Sécurité, Détails…)">Propriétés Windows…</button>
      ${one && !one.is_dir && typeof openHashes === 'function' ? '<button id="ep-hash-btn">Empreintes (SHA/MD5)</button>' : ''}
      <span class="grow"></span>
      <button id="ep-props-cancel">Fermer</button>
      <button class="primary" id="ep-props-apply">Appliquer les attributs</button>
    </div>
  `);

  document.getElementById('ep-props-cancel').onclick = closeModal;
  document.getElementById('ep-win-props').onclick = () => {
    closeModal();
    invoke('properties', { paths: entries.map((e) => e.path) }).catch((err) => toast(cleanError(err), 'error'));
  };
  document.getElementById('ep-hash-btn')?.addEventListener('click', () => {
    closeModal();
    openHashes(one);
  });
  document.getElementById('ep-unblock-btn')?.addEventListener('click', async (ev) => {
    try {
      await invoke('unblock_files', { paths: entries.map((e) => e.path) });
      ev.target.closest('.ep-blocked-banner')?.remove();
      toast('Fichier débloqué');
    } catch (err) { toast(cleanError(err), 'error'); }
  });
  document.getElementById('ep-props-apply').onclick = async () => {
    try {
      await invoke('set_file_attributes', {
        paths: entries.map((e) => e.path),
        readonly: document.getElementById('ep-a-ro').checked,
        hidden: document.getElementById('ep-a-hid').checked,
        system: document.getElementById('ep-a-sys').checked,
        archive: document.getElementById('ep-a-arc').checked,
      });
      closeModal();
      toast('Attributs mis à jour');
      await refresh(true);
    } catch (err) { toast(cleanError(err), 'error'); }
  };
}

/* ---------------- Suppression définitive (Maj+Suppr) ---------------- */

function epPermanentDelete(entries) {
  if (!entries || !entries.length) return;
  const names = entries.slice(0, 5).map((e) => `<li>${esc(e.name)}</li>`).join('');
  const extra = entries.length > 5 ? `<li>… et ${entries.length - 5} autre(s)</li>` : '';
  openModal(`
    <h3 style="color:var(--danger)">Supprimer définitivement ?</h3>
    <p>Ces ${entries.length > 1 ? `${entries.length} éléments seront supprimés` : 'élément sera supprimé'} <strong>sans passer par la Corbeille</strong>. Cette action est irréversible.</p>
    <ul class="ep-del-list">${names}${extra}</ul>
    <div class="modal-actions">
      <button id="ep-del-cancel">Annuler</button>
      <button class="danger" id="ep-del-ok">Supprimer définitivement</button>
    </div>
  `);
  document.getElementById('ep-del-cancel').onclick = closeModal;
  const okBtn = document.getElementById('ep-del-ok');
  okBtn.focus();
  okBtn.onclick = async () => {
    okBtn.disabled = true;
    try {
      const n = await invoke('delete_permanent', { paths: entries.map((e) => e.path) });
      closeModal();
      toast(`${n} élément(s) supprimé(s) définitivement`);
      await refresh(true);
    } catch (err) {
      toast(cleanError(err), 'error');
      okBtn.disabled = false;
    }
  };
}

/* ---------------- Sélection avancée & Cases à cocher ---------------- */

function epInvertSelection() {
  if (!tab || !tab.items) return;
  const cur = new Set(tab.selected);
  tab.selected.clear();
  for (const e of tab.items) {
    if (!cur.has(e.path)) tab.selected.add(e.path);
  }
  if (typeof paintSelection === 'function') paintSelection();
  else if (typeof render === 'function') render();
}

function epSelectNone() {
  if (!tab) return;
  if (typeof clearSelection === 'function') clearSelection();
  else { tab.selected.clear(); if (typeof render === 'function') render(); }
}

function epSelectByPattern() {
  if (!tab || !tab.items) return;
  openModal(`
    <h3>Sélectionner par motif</h3>
    <div class="ep-form">
      <label>Motif de nom de fichier (utilisez * et ?)
        <input id="ep-pat-in" value="*" placeholder="ex : *.png, IMG_*, *2026*">
      </label>
    </div>
    <div class="modal-actions">
      <button id="ep-pat-cancel">Annuler</button>
      <button class="primary" id="ep-pat-ok">Sélectionner</button>
    </div>
  `);
  const inp = document.getElementById('ep-pat-in');
  inp.focus();
  inp.select();
  const apply = () => {
    const pat = inp.value.trim();
    closeModal();
    if (!pat) return;
    const rx = new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
    tab.selected.clear();
    let count = 0;
    for (const e of tab.items) {
      if (rx.test(e.name)) { tab.selected.add(e.path); count++; }
    }
    if (typeof paintSelection === 'function') paintSelection();
    else if (typeof render === 'function') render();
    toast(`${count} élément(s) sélectionné(s)`);
  };
  document.getElementById('ep-pat-cancel').onclick = closeModal;
  document.getElementById('ep-pat-ok').onclick = apply;
  inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); apply(); } });
}

function epToggleCheckboxes() {
  prefs.itemCheckboxes = !prefs.itemCheckboxes;
  store.set('itemCheckboxes', prefs.itemCheckboxes);
  document.body.classList.toggle('ep-checkboxes', !!prefs.itemCheckboxes);
  toast(prefs.itemCheckboxes ? 'Cases à cocher activées' : 'Cases à cocher désactivées');
}

function epToggleExtensions() {
  prefs.showExt = !prefs.showExt;
  store.set('showExt', prefs.showExt);
  if (typeof render === 'function') render();
  toast(prefs.showExt ? 'Extensions de fichiers affichées' : 'Extensions de fichiers masquées');
}

/* ---------------- Modes d'affichage Explorer supplémentaires ---------------- */

const EP_VIEW_MODES = [
  { id: 'details', label: 'Détails', view: 'list', layout: '' },
  { id: 'compact', label: 'Liste compacte', view: 'list', layout: 'ep-view-compact' },
  { id: 'tiles', label: 'Mosaïques (Tiles)', view: 'grid', layout: 'ep-view-tiles' },
  { id: 'content', label: 'Contenu', view: 'list', layout: 'ep-view-content' },
  { id: 'icons-m', label: 'Icônes moyennes', view: 'grid', size: 96, layout: '' },
  { id: 'icons-l', label: 'Grandes icônes', view: 'grid', size: 128, layout: '' },
  { id: 'icons-xl', label: 'Très grandes icônes', view: 'grid', size: 192, layout: '' },
];

function epSetViewMode(modeId) {
  const m = EP_VIEW_MODES.find((x) => x.id === modeId) || EP_VIEW_MODES[0];
  prefs.epLayout = m.layout || '';
  prefs.view = m.view;
  store.set('epLayout', prefs.epLayout);
  if (m.size) { prefs.iconSize = m.size; store.set('iconSize', m.size); }
  epApplyLayoutClass();
  if (typeof setView === 'function') setView(m.view);
  else if (typeof render === 'function') render();
}

function epApplyLayoutClass() {
  if (prefs.epLayout === undefined) prefs.epLayout = store.get('epLayout', '');
  if (prefs.itemCheckboxes === undefined) prefs.itemCheckboxes = store.get('itemCheckboxes', false);
  document.body.classList.remove('ep-view-compact', 'ep-view-tiles', 'ep-view-content');
  if (prefs.epLayout) document.body.classList.add(prefs.epLayout);
  document.body.classList.toggle('ep-checkboxes', !!prefs.itemCheckboxes);
}

/* ---------------- Envoyer vers › ---------------- */

function epSendToMenu(sel) {
  const items = [
    {
      label: 'Bureau (créer un raccourci)',
      run: async () => {
        try {
          const desk = await invoke('desktop_path');
          for (const e of sel) {
            const stem = e.name.replace(/\.[^.]+$/, '') || e.name;
            await invoke('create_shortcut', { target: e.path, linkPath: `${desk}\\${stem} - Raccourci.lnk` });
          }
          toast('Raccourci(s) créé(s) sur le Bureau');
        } catch (err) { toast(cleanError(err), 'error'); }
      },
    },
    {
      label: 'Dossier compressé (.zip)',
      run: () => {
        if (typeof compressSelection === 'function') compressSelection(sel, 'zip');
        else toast('Compression indisponible', 'error');
      },
    },
  ];
  // Ajouter Documents et lecteurs amovibles détectés
  const placesArr = typeof quickPlaces === 'function' ? quickPlaces() : [];
  const docs = placesArr.find((p) => /documents/i.test(p.name));
  if (docs) {
    items.push({
      label: 'Mes documents (copier)',
      run: () => {
        if (typeof pasteWithPrompt === 'function') pasteWithPrompt(sel.map((e) => e.path), docs.path, false);
      },
    });
  }
  const removables = (typeof shared !== 'undefined' && Array.isArray(shared.drives) ? shared.drives : []).filter((d) => d.drive_type === 'removable');
  if (removables.length) {
    items.push('-');
    for (const d of removables) {
      items.push({
        label: `Clé / Disque ${d.label || 'Amovible'} (${d.letter}:)`,
        run: () => {
          if (typeof pasteWithPrompt === 'function') pasteWithPrompt(sel.map((e) => e.path), d.path, false);
        },
      });
    }
  }
  return items;
}

/* ---------------- Terminaux avancés ---------------- */

function epTerminalMenu(dir) {
  const go = (kind) => invoke('open_terminal_kind', { path: dir, kind }).catch((err) => toast(cleanError(err), 'error'));
  return [
    { label: 'Windows Terminal', run: () => go('wt') },
    { label: 'Windows Terminal (Admin)', run: () => go('wt-admin') },
    '-',
    { label: 'PowerShell', run: () => go('powershell') },
    { label: 'PowerShell (Admin)', run: () => go('powershell-admin') },
    '-',
    { label: 'Invite de commandes (CMD)', run: () => go('cmd') },
    { label: 'Invite de commandes (Admin)', run: () => go('cmd-admin') },
  ];
}

/* ---------------- Outils disques & système Windows (Gestion des disques, Formater, Éjecter…) ---------------- */

function epOpenSystemTool(tool, arg) {
  return invoke('open_system_tool', { tool, arg: arg || null })
    .catch((err) => toast(cleanError(err), 'error'));
}

/** Ferme les onglets / surveillances pointant sur le lecteur avant un formatage ou une éjection. */
async function epPrepareDriveRelease(drivePath) {
  const prefix = String(drivePath || '').slice(0, 2).toLowerCase();
  if (!prefix) return;
  try {
    if (typeof dirCache !== 'undefined') {
      for (const k of [...dirCache.keys()]) if (k.startsWith(prefix)) dirCache.delete(k);
    }
    if (tab && String(tab.path || '').toLowerCase().startsWith(prefix)) {
      await navigate(HOME);
    }
    if (typeof tabs !== 'undefined' && Array.isArray(tabs)) {
      for (const t of tabs) {
        if (String(t.path || '').toLowerCase().startsWith(prefix)) {
          t.path = HOME;
          t.entries = [];
          t.items = [];
        }
      }
      if (typeof renderTabs === 'function') renderTabs();
    }
  } catch {}
  await invoke('release_drive_handles').catch(() => {});
}

/** Menu complet des outils Windows classiques (Gestion des disques, périphériques, stockage, réseau…). */
function epSystemToolsMenu() {
  return [
    { label: '<b>Disques &amp; Stockage</b>', disabled: true },
    { label: 'Gestion des disques (partitionner, lettres, RAW…)', run: () => epOpenSystemTool('diskmgmt') },
    { label: 'Retirer un périphérique en toute sécurité…', run: () => epOpenSystemTool('hotplug') },
    { label: 'Nettoyage de disque', run: () => epOpenSystemTool('cleanmgr') },
    { label: 'Optimiser et défragmenter les lecteurs', run: () => epOpenSystemTool('dfrgui') },
    ...(typeof openNetMap === 'function' ? [{ label: 'Connecter un lecteur réseau…', run: openNetMap }] : []),
    { label: 'Paramètres de stockage Windows', run: () => epOpenSystemTool('storage') },
    '-',
    { label: '<b>Système &amp; Administration Windows</b>', disabled: true },
    { label: 'Gestionnaire de périphériques', run: () => epOpenSystemTool('devmgmt') },
    { label: 'Gestion de l’ordinateur', run: () => epOpenSystemTool('compmgmt') },
    { label: 'Gestionnaire des tâches', run: () => epOpenSystemTool('taskmgr') },
    { label: 'Moniteur de ressources', run: () => epOpenSystemTool('resmon') },
    { label: 'Services Windows', run: () => epOpenSystemTool('services') },
    { label: 'Connexions réseau (cartes)', run: () => epOpenSystemTool('network') },
    { label: 'Panneau de configuration', run: () => epOpenSystemTool('control') },
    { label: 'Propriétés système', run: () => epOpenSystemTool('sysdm') },
    { label: 'Variables d’environnement', run: () => epOpenSystemTool('env') },
    { label: 'Applications installées', run: () => epOpenSystemTool('apps') },
    { label: 'À propos du PC', run: () => epOpenSystemTool('about') },
    { label: 'Observateur d’événements', run: () => epOpenSystemTool('eventvwr') },
  ];
}

/** Boîte de formatage fiable (démontage forcé UAC + Format-Volume + accès Gestion des disques / assistant Windows). */
function epOpenFormatModal(drive) {
  const letter = (drive.letter || drive.path.slice(0, 1)).toUpperCase();
  const isRemovable = drive.drive_type === 'removable';
  const curFs = (drive.fs || '').toUpperCase();
  const totalGb = drive.total ? drive.total / (1024 * 1024 * 1024) : 0;
  const defaultFs = curFs === 'NTFS' || curFs === 'EXFAT' || curFs === 'FAT32'
    ? (curFs === 'EXFAT' ? 'exFAT' : curFs)
    : (isRemovable ? (totalGb > 32 ? 'exFAT' : 'FAT32') : 'NTFS');
  const title = drive.label ? `${drive.label} (${letter}:)` : `Lecteur (${letter}:)`;

  openModal(`
    <h2>Formater ${esc(title)}</h2>
    <p class="lead">
      ${drive.total ? `${fmtSize(drive.total)}` : 'Lecteur'}${drive.fs ? ` · Actuel : <b>${esc(drive.fs)}</b>` : ''}${isRemovable ? ' · Amovible' : ''}
    </p>
    <p style="margin:0 0 12px;padding:9px 12px;border-radius:10px;background:color-mix(in srgb,var(--danger) 12%,transparent);border:1px solid color-mix(in srgb,var(--danger) 35%,transparent);font-size:12.5px">
      ⚠️ <b>Attention :</b> le formatage effacera définitivement toutes les données présentes sur <b>${esc(letter)}:</b>.
    </p>
    <fieldset>
      <legend>Paramètres du formatage</legend>
      <label class="opt" style="justify-content:space-between">
        <span>Système de fichiers</span>
        <select id="ep-fmt-fs" style="height:31px;padding:0 10px;border-radius:8px;border:1px solid var(--border);background:var(--well);color:var(--text);font:inherit;min-width:190px">
          <option value="exFAT" ${defaultFs === 'exFAT' ? 'selected' : ''}>exFAT (idéal clés USB &gt; 4 Go)</option>
          <option value="NTFS" ${defaultFs === 'NTFS' ? 'selected' : ''}>NTFS (Windows)</option>
          <option value="FAT32" ${defaultFs === 'FAT32' ? 'selected' : ''}>FAT32 (universel, ≤ 32 Go)</option>
        </select>
      </label>
      <label class="opt" style="justify-content:space-between;gap:12px">
        <span>Nom de volume</span>
        <input type="text" id="ep-fmt-label" value="${esc(drive.label || '')}" maxlength="32" placeholder="Nom du lecteur" spellcheck="false" style="max-width:240px">
      </label>
      <label class="opt"><input type="checkbox" id="ep-fmt-quick" checked> Formatage rapide (recommandé)</label>
    </fieldset>
    <p id="ep-fmt-status" style="margin:8px 0 0;font-size:12.5px;color:var(--muted)" hidden></p>
    <div class="foot">
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn" id="ep-fmt-diskmgmt" title="Ouvrir diskmgmt.msc pour partitionner ou réparer un disque RAW">Gestion des disques…</button>
        <button class="btn" id="ep-fmt-win" title="Ouvrir la boîte Windows classique">Assistant Windows…</button>
      </div>
      <div style="display:flex;gap:8px">
        <button class="btn" id="ep-fmt-cancel">Annuler</button>
        <button class="btn danger" id="ep-fmt-go">Démarrer le formatage</button>
      </div>
    </div>
  `);

  const fsEl = modalBox.querySelector('#ep-fmt-fs');
  const lblEl = modalBox.querySelector('#ep-fmt-label');
  const quickEl = modalBox.querySelector('#ep-fmt-quick');
  const stEl = modalBox.querySelector('#ep-fmt-status');
  const goBtn = modalBox.querySelector('#ep-fmt-go');
  const cancelBtn = modalBox.querySelector('#ep-fmt-cancel');

  modalBox.querySelector('#ep-fmt-diskmgmt').onclick = () => {
    epOpenSystemTool('diskmgmt');
  };
  modalBox.querySelector('#ep-fmt-win').onclick = async () => {
    closeModal();
    await epPrepareDriveRelease(drive.path);
    try {
      await invoke('format_drive', { drive: drive.path });
      if (typeof loadSidebar === 'function') await loadSidebar();
      if (isHomeView()) renderHome();
    } catch (err) { toast(cleanError(err), 'error'); }
  };
  cancelBtn.onclick = () => closeModal();

  goBtn.onclick = async () => {
    const fs = fsEl.value;
    const label = lblEl.value.trim();
    const quick = quickEl.checked;
    goBtn.disabled = true;
    cancelBtn.disabled = true;
    stEl.hidden = false;
    stEl.innerHTML = `<span class="spinner"></span> Libération du lecteur ${esc(letter)}: et formatage en ${esc(fs)}… (validez la demande Administrateur si Windows la demande)`;
    try {
      await epPrepareDriveRelease(drive.path);
      await invoke('format_drive_direct', { drive: drive.path, fs, label, quick });
      closeModal();
      toast(`Lecteur ${letter}: formaté en ${fs} avec succès`);
      if (typeof loadSidebar === 'function') await loadSidebar();
      if (isHomeView()) renderHome();
    } catch (err) {
      stEl.innerHTML = `<span style="color:var(--danger)">${esc(cleanError(err))}</span>`;
      goBtn.disabled = false;
      cancelBtn.disabled = false;
    }
  };
}

async function epRenameVolume(drive) {
  const letter = (drive.letter || drive.path.slice(0, 1)).toUpperCase();
  const next = await promptDialog(`Renommer le volume (${letter}:)`, drive.label || '');
  if (next === null) return;
  try {
    await invoke('rename_volume', { drive: drive.path, label: next });
    toast(`Volume ${letter}: renommé`);
    if (typeof loadSidebar === 'function') await loadSidebar();
    if (isHomeView()) renderHome();
  } catch (err) { toast(cleanError(err), 'error'); }
}

/* ---------------- Menu contextuel complet d'un lecteur (parité Explorateur Windows) ---------------- */

function epDriveMenu(drive, x, y) {
  const letter = (drive.letter || drive.path.slice(0, 1)).toUpperCase();
  const isRemovable = drive.drive_type === 'removable' || drive.drive_type === 'cdrom';
  const isSystem = letter === 'C';
  const pinned = typeof isPinned === 'function' && isPinned(drive.path);
  const items = [
    { label: 'Ouvrir', run: () => navigate(drive.path) },
    { label: 'Ouvrir dans un nouvel onglet', run: () => newTab(drive.path, { activate: false }) },
    { label: 'Ouvrir dans une nouvelle fenêtre', run: () => winCall('new_window', { path: drive.path }) },
    '-',
  ];
  if (isRemovable) {
    items.push({
      label: 'Éjecter en toute sécurité',
      run: async () => {
        try {
          await epPrepareDriveRelease(drive.path);
          await invoke('eject_drive', { drive: drive.path });
          toast(`${letter}: éjecté en toute sécurité`);
          if (typeof loadSidebar === 'function') await loadSidebar();
          if (isHomeView()) renderHome();
        } catch (err) {
          toast(cleanError(err), 'error');
          epOpenSystemTool('hotplug');
        }
      },
    });
    if (drive.drive_type === 'removable') {
      items.push({ label: 'Retirer un périphérique (assistant Windows)…', run: () => epOpenSystemTool('hotplug') });
    }
  }
  if (drive.remote && typeof netDisconnect === 'function') {
    items.push({ label: 'Déconnecter le lecteur réseau', run: () => netDisconnect(drive) });
  }
  if (!drive.remote && drive.drive_type !== 'cdrom') {
    items.push({ label: 'Renommer le volume…', run: () => epRenameVolume(drive) });
  }
  if (!isSystem && !drive.remote && drive.drive_type !== 'cdrom') {
    items.push({ label: 'Formater…', run: () => epOpenFormatModal(drive) });
  }
  items.push(
    '-',
    ...(typeof openDiskUsage === 'function' ? [{ label: 'Analyser l’espace disque', run: () => openDiskUsage(drive.path) }] : []),
    { label: 'Nettoyage de disque', run: () => invoke('disk_cleanup', { drive: drive.path }).catch((err) => toast(cleanError(err), 'error')) },
    ...(!drive.remote && drive.drive_type !== 'cdrom'
      ? [
          { label: 'Vérifier les erreurs (chkdsk)', run: () => epOpenSystemTool('chkdsk', drive.path) },
          { label: 'Optimiser et défragmenter…', run: () => epOpenSystemTool('dfrgui') },
        ]
      : []),
    { label: 'Gestion des disques (diskmgmt.msc)', run: () => epOpenSystemTool('diskmgmt') },
    '-',
    { label: 'Ouvrir dans le Terminal', run: () => openTerminal(drive.path) },
    { label: 'Ouvrir dans le Terminal (Admin)', run: () => invoke('open_terminal_kind', { path: drive.path, kind: 'wt-admin' }).catch((err) => toast(cleanError(err), 'error')) },
    ...(typeof pinFolder === 'function' ? [{ label: pinned ? 'Désépingler de la barre latérale' : 'Épingler dans la barre latérale', run: () => (pinned ? unpinFolder(drive.path) : pinFolder(drive.path)) }] : []),
    { label: 'Copier le chemin', run: () => copyPaths([drive.path]) },
    '-',
    { label: 'Propriétés', kbd: 'Alt+Entrée', run: () => showProperties([drive.path]) },
    { label: 'Plus d’options Windows', run: () => shellMenu([drive.path]) }
  );
  showMenu(x, y, items);
}

/* ---------------- Arborescence dépliable dans la barre latérale ---------------- */

function epEnhanceSidebarTree() {
  const containers = [document.getElementById('nav-drives'), document.getElementById('nav-places')].filter(Boolean);
  for (const box of containers) {
    box.querySelectorAll('.nav-item[data-path]').forEach((btn) => {
      const p = btn.dataset.path;
      if (!p || p.startsWith('::') || btn.dataset.epTree) return;
      btn.dataset.epTree = '1';
      const chev = document.createElement('span');
      chev.className = 'ep-tree-chev';
      chev.textContent = '▸';
      chev.title = 'Déplier les sous-dossiers';
      btn.prepend(chev);
      chev.addEventListener('click', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        epToggleTreeNode(btn, p, 1);
      });
    });
  }
}

async function epToggleTreeNode(btn, path, depth) {
  const chev = btn.querySelector('.ep-tree-chev');
  let sub = btn.nextElementSibling;
  if (sub && sub.classList.contains('ep-tree-children') && sub.dataset.parent === path) {
    const open = !sub.hidden;
    sub.hidden = open;
    if (chev) chev.textContent = open ? '▸' : '▾';
    return;
  }
  if (chev) chev.textContent = '▾';
  sub = document.createElement('div');
  sub.className = 'ep-tree-children';
  sub.dataset.parent = path;
  sub.innerHTML = '<div class="ep-tree-loading">Chargement…</div>';
  btn.insertAdjacentElement('afterend', sub);
  try {
    const dirs = await invoke('list_subfolders', { path, showHidden: !!prefs.showHidden });
    if (!dirs.length) {
      sub.innerHTML = '<div class="ep-tree-empty">Aucun sous-dossier</div>';
      return;
    }
    sub.innerHTML = '';
    for (const d of dirs.slice(0, 120)) {
      const row = document.createElement('button');
      row.className = 'nav-item ep-tree-node';
      row.dataset.path = d.path;
      row.style.paddingLeft = `${10 + depth * 14}px`;
      row.innerHTML = `${d.has_children ? '<span class="ep-tree-chev" title="Déplier">▸</span>' : '<span class="ep-tree-spacer"></span>'}<span class="ep-tree-lbl">${esc(d.name)}</span>`;
      row.addEventListener('click', () => navigate(d.path));
      const c = row.querySelector('.ep-tree-chev');
      if (c) {
        c.addEventListener('click', (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          epToggleTreeNode(row, d.path, depth + 1);
        });
      }
      sub.append(row);
    }
  } catch (_) {
    sub.innerHTML = '<div class="ep-tree-empty">Accès refusé</div>';
  }
}

/* ---------------- Chevrons du fil d'Ariane (sous-dossiers frères) ---------------- */

function epEnhanceCrumbs() {
  const crumbs = document.getElementById('crumbs');
  if (!crumbs) return;
  const parts = [...crumbs.querySelectorAll('button[data-path]')];
  crumbs.querySelectorAll('.sep, .crumb-sep').forEach((sep, idx) => {
    if (sep.dataset.epBound) return;
    sep.dataset.epBound = '1';
    const parentBtn = parts[idx];
    const parentPath = parentBtn?.dataset.path;
    if (!parentPath || parentPath.startsWith('::')) return;
    sep.classList.add('ep-crumb-chev');
    sep.title = 'Afficher les sous-dossiers';
    sep.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const rect = sep.getBoundingClientRect();
      try {
        const dirs = await invoke('list_subfolders', { path: parentPath, showHidden: !!prefs.showHidden });
        if (!dirs.length) { toast('Aucun sous-dossier'); return; }
        showMenu(rect.left, rect.bottom + 4, dirs.slice(0, 45).map((d) => ({
          label: d.name,
          run: () => navigate(d.path),
        })));
      } catch (err) { toast(cleanError(err), 'error'); }
    });
  });
}

/* ---------------- Puces de filtres de recherche & Recherche dans le contenu ---------------- */

function epInitSearchChips() {
  const toolbar = document.querySelector('header.toolbar');
  const searchInput = document.getElementById('search');
  if (!toolbar || !searchInput || document.getElementById('ep-search-chips')) return;

  const bar = document.createElement('div');
  bar.id = 'ep-search-chips';
  bar.className = 'ep-search-chips';
  bar.hidden = true;
  const chips = [
    ['type:image', 'Images'],
    ['type:video', 'Vidéos'],
    ['type:audio', 'Audio'],
    ['type:doc', 'Documents'],
    ['type:archive', 'Archives'],
    ['date:<1j', 'Aujourd’hui'],
    ['date:<7j', '7 jours'],
    ['date:<30j', '30 jours'],
    ['size:>10mo', '> 10 Mo'],
    ['size:>100mo', '> 100 Mo'],
    ['size:>1go', '> 1 Go'],
  ];
  bar.innerHTML = `
    <span class="ep-chip-lbl">Filtres :</span>
    ${chips.map(([q, lbl]) => `<button type="button" class="ep-chip" data-q="${q}">${lbl}</button>`).join('')}
    <span class="grow"></span>
    <button type="button" class="ep-chip ep-chip-accent" id="ep-content-search" title="Rechercher le texte saisi à l’intérieur des fichiers texte/code du dossier">Dans le contenu</button>
  `;
  toolbar.insertAdjacentElement('afterend', bar);

  const toggleBar = () => {
    bar.hidden = !(document.activeElement === searchInput || searchInput.value.trim().length > 0);
  };
  searchInput.addEventListener('focus', toggleBar);
  searchInput.addEventListener('input', toggleBar);
  searchInput.addEventListener('blur', () => setTimeout(() => {
    if (!bar.contains(document.activeElement) && !searchInput.value.trim()) bar.hidden = true;
  }, 180));

  bar.addEventListener('click', (ev) => {
    const chip = ev.target.closest('.ep-chip[data-q]');
    if (chip) {
      const token = chip.dataset.q;
      const cur = searchInput.value.trim();
      if (cur.includes(token)) {
        searchInput.value = cur.replace(token, '').replace(/\s+/g, ' ').trim();
      } else {
        searchInput.value = cur ? `${cur} ${token}` : token;
      }
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      searchInput.focus();
      return;
    }
    if (ev.target.id === 'ep-content-search') {
      epRunContentSearch(searchInput.value.trim());
    }
  });
}

async function epRunContentSearch(query) {
  if (!query) { toast('Saisissez un texte à rechercher dans les fichiers'); return; }
  if (!tab || tab.path === HOME || tab.virtual) { toast('Ouvrez un dossier pour rechercher dans son contenu'); return; }
  toast(`Recherche dans le contenu pour « ${query} »…`);
  try {
    const hits = await invoke('search_content', { root: tab.path, query, maxResults: 100 });
    if (!hits.length) { toast('Aucune correspondance trouvée dans le contenu des fichiers'); return; }
    openModal(`
      <h3>Résultats dans le contenu (${hits.length}) — « ${esc(query)} »</h3>
      <div class="ep-content-hits">
        ${hits.map((h, i) => `
          <button class="ep-hit-row" data-hi="${i}">
            <div class="ep-hit-top"><strong>${esc(h.name)}</strong><span>ligne ${h.line}</span></div>
            <div class="ep-hit-snip">${esc(h.snippet)}</div>
            <div class="ep-hit-path">${esc(h.path)}</div>
          </button>
        `).join('')}
      </div>
      <div class="modal-actions"><button id="ep-hits-close">Fermer</button></div>
    `);
    document.getElementById('ep-hits-close').onclick = closeModal;
    document.querySelectorAll('.ep-hit-row').forEach((b) => {
      b.onclick = () => {
        const h = hits[+b.dataset.hi];
        closeModal();
        invoke('open_path', { path: h.path }).catch((err) => toast(cleanError(err), 'error'));
      };
    });
  } catch (err) { toast(cleanError(err), 'error'); }
}

/* ---------------- Fichiers récents sur l'Accueil ---------------- */

const EP_RECENT_INITIAL = 6;
let epRecentSeq = 0;

function epGetHiddenRecent() {
  const list = store.get('recentHidden', []);
  return Array.isArray(list) ? list : [];
}

function epHideRecentPath(path) {
  const key = String(path || '').toLowerCase();
  if (!key) return;
  const list = epGetHiddenRecent().filter((x) => x !== key);
  list.unshift(key);
  store.set('recentHidden', list.slice(0, 200));
  epRefreshHomeRecent();
}

function epResetHiddenRecent() {
  store.set('recentHidden', []);
  epRefreshHomeRecent();
}

function epToggleHomeRecent(forceState) {
  const next = typeof forceState === 'boolean' ? forceState : !prefs.showHomeRecent;
  savePref('showHomeRecent', next);
  epRefreshHomeRecent();
}

function epRefreshHomeRecent() {
  document.querySelectorAll('.home #ep-recent-sec').forEach((el) => el.remove());
  document.querySelectorAll('.content').forEach((c) => {
    if (c.querySelector('.home')) epAppendRecentToHome(c);
  });
}

async function epAppendRecentToHome(containerEl) {
  const content = containerEl || els?.content || document.getElementById('content');
  const homeEl = content?.querySelector('.home');
  if (!homeEl || homeEl.querySelector('#ep-recent-sec')) return;
  const q = (tab?.path === HOME ? (tab.filter || '') : '').trim().toLowerCase();

  if (!prefs.showHomeRecent) {
    if (q) return;
    const sec = document.createElement('div');
    sec.id = 'ep-recent-sec';
    sec.className = 'ep-recent-sec is-collapsed';
    sec.innerHTML = `
      <div class="ep-recent-collapsed">
        <button type="button" class="ep-recent-toggle" aria-expanded="false" title="Afficher les fichiers récents">
          <span class="ep-recent-chev" aria-hidden="true">▸</span>
          <span>Activité &amp; fichiers récents</span>
        </button>
        <button type="button" class="ep-rf-pill ep-recent-btn-toggle">Afficher</button>
      </div>
    `;
    sec.querySelectorAll('.ep-recent-toggle, .ep-recent-btn-toggle').forEach((btn) => {
      btn.onclick = () => epToggleHomeRecent(true);
    });
    homeEl.append(sec);
    return;
  }

  const seq = String(++epRecentSeq);
  homeEl.dataset.epRecentSeq = seq;
  try {
    const allRecent = await invoke('list_recent_files', { limit: 24 });
    if (homeEl.dataset.epRecentSeq !== seq || !prefs.showHomeRecent || !homeEl.isConnected) return;
    if (homeEl.querySelector('#ep-recent-sec')) return;

    const hiddenList = epGetHiddenRecent();
    const hiddenSet = new Set(hiddenList);
    const visibleAll = (allRecent || []).filter((r) => !hiddenSet.has(String(r.path || '').toLowerCase()));
    const recent = q
      ? visibleAll.filter((r) => r.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q))
      : visibleAll;
    if (!recent.length && !hiddenList.length) return;
    if (!recent.length && q) return;

    const imgExts = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic']);
    const vidExts = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi']);
    const thumbExts = new Set([...imgExts, ...vidExts]);
    const kindOf = (r) => {
      if (r.is_dir) return 'dir';
      const ext = r.name.includes('.') ? r.name.split('.').pop().toLowerCase() : '';
      if (imgExts.has(ext)) return 'img';
      if (vidExts.has(ext)) return 'vid';
      return 'doc';
    };
    const iconHtml = (r) => {
      const ext = r.is_dir ? '' : (r.name.includes('.') ? r.name.split('.').pop().toLowerCase() : '');
      const fallback = typeof fileIcon === 'function'
        ? fileIcon({ name: r.name, path: r.path, is_dir: r.is_dir, ext })
        : '';
      if (!r.is_dir && thumbExts.has(ext) && typeof thumbUrl === 'function') {
        return `<img class="ep-recent-thumb" src="${esc(thumbUrl({ path: r.path, modified: r.modified || 0, attrs: 0, is_dir: false }, 96))}" alt="" loading="lazy" decoding="async">`;
      }
      return fallback;
    };

    const sec = document.createElement('div');
    sec.id = 'ep-recent-sec';
    sec.className = 'ep-recent-sec';
    sec.innerHTML = `
      <div class="ep-recent-head">
        <button type="button" class="ep-recent-toggle" aria-expanded="true" title="Masquer les fichiers récents">
          <span class="ep-recent-chev" aria-hidden="true">▾</span>
          <h2>Activité &amp; fichiers récents</h2>
        </button>
        <div class="ep-recent-filters" role="tablist" aria-label="Filtrer les fichiers récents">
          <button type="button" class="ep-rf-pill active" data-kind="all">Tous</button>
          <button type="button" class="ep-rf-pill" data-kind="dir">Dossiers</button>
          <button type="button" class="ep-rf-pill" data-kind="img">Images</button>
          <button type="button" class="ep-rf-pill" data-kind="vid">Vidéos</button>
          <button type="button" class="ep-rf-pill" data-kind="doc">Autres</button>
          <button type="button" class="ep-rf-pill ep-rf-hide" title="Masquer les fichiers récents">Masquer</button>
        </div>
      </div>
      <div class="cards ep-recent-cards">
        ${recent.map((r, i) => {
          const parent = r.path.split(/[\\/]/).slice(0, -1).join('\\') || r.path;
          return `
            <button class="card ep-recent-card" data-ri="${i}" data-kind="${kindOf(r)}" title="${esc(r.path)}">
              ${iconHtml(r)}
              <div class="info">
                <div class="title ep-recent-name">${esc(r.name)}</div>
                <div class="sub ep-recent-dir">${esc(parent)}</div>
              </div>
            </button>
          `;
        }).join('')}
      </div>
      <p class="ep-recent-empty" hidden>Aucun élément dans cette catégorie.</p>
      <div class="ep-recent-foot">
        <button type="button" class="ep-rf-pill ep-recent-more" hidden></button>
        ${hiddenList.length ? `<button type="button" class="ep-recent-reset">Réafficher ${hiddenList.length} élément${hiddenList.length > 1 ? 's' : ''} masqué${hiddenList.length > 1 ? 's' : ''}</button>` : ''}
      </div>
    `;
    homeEl.append(sec);
    const emptyEl = homeEl.querySelector('.empty');
    if (emptyEl && recent.length) emptyEl.remove();

    let activeKind = 'all';
    let expanded = !!q;
    const cards = [...sec.querySelectorAll('.ep-recent-card')];
    const moreBtn = sec.querySelector('.ep-recent-more');
    const emptyMsg = sec.querySelector('.ep-recent-empty');

    const applyView = () => {
      const matching = cards.filter((c) => activeKind === 'all' || c.dataset.kind === activeKind);
      const limit = expanded ? matching.length : EP_RECENT_INITIAL;
      let shown = 0;
      cards.forEach((c) => {
        const ok = activeKind === 'all' || c.dataset.kind === activeKind;
        if (ok && shown < limit) {
          c.hidden = false;
          shown++;
        } else {
          c.hidden = true;
        }
      });
      if (emptyMsg) emptyMsg.hidden = matching.length > 0;
      if (moreBtn) {
        if (matching.length > EP_RECENT_INITIAL) {
          moreBtn.hidden = false;
          moreBtn.textContent = expanded
            ? 'Réduire'
            : `Voir plus (+${matching.length - EP_RECENT_INITIAL})`;
        } else {
          moreBtn.hidden = true;
        }
      }
    };
    applyView();

    sec.querySelector('.ep-recent-toggle').onclick = () => epToggleHomeRecent(false);
    sec.querySelector('.ep-rf-hide').onclick = () => epToggleHomeRecent(false);
    if (moreBtn) {
      moreBtn.onclick = () => {
        expanded = !expanded;
        applyView();
      };
    }
    const resetBtn = sec.querySelector('.ep-recent-reset');
    if (resetBtn) resetBtn.onclick = () => epResetHiddenRecent();

    sec.querySelectorAll('.ep-rf-pill[data-kind]').forEach((btn) => {
      btn.onclick = () => {
        activeKind = btn.dataset.kind;
        expanded = !!q;
        sec.querySelectorAll('.ep-rf-pill[data-kind]').forEach((b) => b.classList.toggle('active', b === btn));
        applyView();
      };
    });
    sec.querySelectorAll('.ep-recent-thumb').forEach((img) => {
      img.addEventListener('error', () => {
        const card = img.closest('.ep-recent-card');
        const r = card ? recent[+card.dataset.ri] : null;
        if (!r || typeof fileIcon !== 'function') return;
        const ext = r.name.includes('.') ? r.name.split('.').pop().toLowerCase() : '';
        const wrap = document.createElement('span');
        wrap.innerHTML = fileIcon({ name: r.name, path: r.path, is_dir: r.is_dir, ext });
        if (wrap.firstElementChild) img.replaceWith(wrap.firstElementChild);
      }, { once: true });
    });
    sec.querySelectorAll('.ep-recent-card').forEach((b) => {
      const r = recent[+b.dataset.ri];
      b.onclick = () => {
        if (r.is_dir) navigate(r.path);
        else invoke('open_path', { path: r.path }).catch((err) => toast(cleanError(err), 'error'));
      };
      b.oncontextmenu = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const dir = r.path.split(/[\\/]/).slice(0, -1).join('\\');
        const hiddenCount = epGetHiddenRecent().length;
        const items = [
          { label: 'Ouvrir', run: () => (r.is_dir ? navigate(r.path) : invoke('open_path', { path: r.path })) },
          { label: 'Ouvrir l’emplacement du fichier', run: () => navigate(dir) },
          '-',
          { label: 'Masquer des fichiers récents', run: () => epHideRecentPath(r.path) },
          ...(hiddenCount ? [{ label: `Réafficher les éléments masqués (${hiddenCount})`, run: epResetHiddenRecent }] : []),
          { label: 'Masquer toute la section', run: () => epToggleHomeRecent(false) },
          '-',
          { label: 'Propriétés Windows', run: () => invoke('properties', { paths: [r.path] }) },
        ];
        showMenu(ev.clientX, ev.clientY, items);
      };
    });
  } catch (_) {}
}

/* ---------------- Branches & Hooks sur Kane Explorer ---------------- */

(function initExplorerPlus() {
  epApplyLayoutClass();
  epInitSearchChips();

  const epDrives = () => (typeof shared !== 'undefined' && Array.isArray(shared.drives) ? shared.drives : []);

  // Clic droit sur les lecteurs (sidebar & Accueil)
  document.addEventListener('contextmenu', (ev) => {
    const driveEl = ev.target.closest('#nav-drives .nav-item[data-path], .drive-card[data-path]');
    if (!driveEl) return;
    const p = driveEl.dataset.path;
    if (ev.shiftKey && p) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (typeof shellMenu === 'function') shellMenu([p]);
      return;
    }
    const d = epDrives().find((x) => x.path.toLowerCase() === p?.toLowerCase());
    if (d) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      epDriveMenu(d, ev.clientX, ev.clientY);
    }
  }, true);

  // Flèche « ▾ » intuitive à côté du bouton « Nouveau » -> menu Nouveau structuré (clic gauche)
  const btnNew = document.getElementById('act-newfolder');
  if (btnNew && !document.getElementById('ep-new-caret')) {
    btnNew.title = 'Nouveau dossier (Ctrl+Maj+N)';
    const caret = document.createElement('button');
    caret.id = 'ep-new-caret';
    caret.className = 'act ep-tb-caret';
    caret.title = 'Nouveau (dossier, texte, ZIP, raccourci, image…)';
    caret.textContent = '▾';
    btnNew.insertAdjacentElement('afterend', caret);
    const openNewDrop = (ev) => {
      if (!tab || tab.path === HOME || tab.virtual) return;
      ev.preventDefault();
      const r = btnNew.getBoundingClientRect();
      showMenu(r.left, r.bottom + 4, epNewMenu(tab.path));
    };
    caret.addEventListener('click', openNewDrop);
    btnNew.addEventListener('contextmenu', openNewDrop);
  }

  // Boutons « Trier ▾ » et « Affichage ▾ » façon barre de commandes Windows 11
  const seg = document.querySelector('.actionbar .segmented');
  if (seg && !document.getElementById('ep-sort-menu')) {
    const sbtn = document.createElement('button');
    sbtn.id = 'ep-sort-menu';
    sbtn.className = 'act ep-tb-view';
    sbtn.title = 'Trier et regrouper les éléments';
    sbtn.textContent = 'Trier ▾';
    seg.insertAdjacentElement('beforebegin', sbtn);
    sbtn.addEventListener('click', () => {
      if (!tab || tab.path === HOME) return;
      const r = sbtn.getBoundingClientRect();
      const items = [
        ...(typeof sortMenu === 'function' ? sortMenu() : []),
        ...(typeof groupMenu === 'function'
          ? ['-', { label: 'Regrouper par', kbd: '›', run: () => showMenu(r.right - 220, r.bottom + 4, groupMenu()) }]
          : []),
      ];
      if (items.length) showMenu(r.right - 220, r.bottom + 4, items);
    });
  }
  if (seg && !document.getElementById('ep-view-menu')) {
    const vbtn = document.createElement('button');
    vbtn.id = 'ep-view-menu';
    vbtn.className = 'act ep-tb-view';
    vbtn.title = 'Modes d’affichage, extensions et cases à cocher';
    vbtn.textContent = 'Affichage ▾';
    seg.insertAdjacentElement('beforebegin', vbtn);
    vbtn.addEventListener('click', () => {
      const r = vbtn.getBoundingClientRect();
      showMenu(r.right - 220, r.bottom + 4, [
        ...EP_VIEW_MODES.map((m) => ({
          label: `${(prefs.epLayout === m.layout && prefs.view === m.view) ? '✓ ' : ''}${m.label}`,
          run: () => epSetViewMode(m.id),
        })),
        '-',
        { label: `${prefs.showExt ? '✓ ' : ''}Extensions de fichiers`, run: epToggleExtensions },
        { label: `${prefs.itemCheckboxes ? '✓ ' : ''}Cases à cocher des éléments`, run: epToggleCheckboxes },
        { label: `${prefs.showHidden ? '✓ ' : ''}Éléments masqués`, kbd: 'Ctrl+H', run: () => document.getElementById('act-hidden')?.click() },
        '-',
        { label: `${prefs.showHomeRecent ? '✓ ' : ''}Fichiers récents sur l’accueil`, run: () => epToggleHomeRecent() },
      ]);
    });
  }

  // Clic droit sur le bouton Terminal -> menu Terminaux (WT, PowerShell, CMD, Admin)
  const btnTerm = document.getElementById('act-terminal');
  if (btnTerm) {
    btnTerm.title = 'Ouvrir dans le Terminal · Clic droit : choisir (PowerShell, CMD, Admin)';
    btnTerm.addEventListener('contextmenu', (ev) => {
      const dir = tab && tab.path !== HOME && !tab.virtual ? tab.path : 'C:\\';
      ev.preventDefault();
      const r = btnTerm.getBoundingClientRect();
      showMenu(r.left, r.bottom + 4, epTerminalMenu(dir));
    });
  }

  // Clic droit sur Précédent / Suivant -> historique de l'onglet
  const bindHistMenu = (id, forward) => {
    const b = document.getElementById(id);
    if (!b) return;
    b.addEventListener('contextmenu', (ev) => {
      if (!tab || !tab.history) return;
      ev.preventDefault();
      const list = forward ? tab.history.slice(tab.hIndex + 1) : tab.history.slice(0, tab.hIndex).reverse();
      if (!list.length) return;
      const r = b.getBoundingClientRect();
      showMenu(r.left, r.bottom + 4, list.slice(0, 20).map((p, idx) => ({
        label: p === HOME ? 'Accueil' : p,
        run: () => {
          tab.hIndex = forward ? tab.hIndex + 1 + idx : tab.hIndex - 1 - idx;
          navigate(p, { push: false });
        },
      })));
    });
  };
  bindHistMenu('btn-back', false);
  bindHistMenu('btn-forward', true);

  // Clic sur la case à cocher d'un élément (mode « Cases à cocher des éléments »)
  document.addEventListener('mousedown', (ev) => {
    if (!prefs.itemCheckboxes || ev.button !== 0 || ev.ctrlKey || ev.shiftKey) return;
    const itemNode = ev.target.closest('#content .row[data-i], #content .tile[data-i]');
    if (!itemNode || !tab?.items) return;
    const r = itemNode.getBoundingClientRect();
    if (ev.clientX - r.left > 28) return;
    const entry = tab.items[+itemNode.dataset.i];
    if (!entry) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (tab.selected.has(entry.path)) tab.selected.delete(entry.path);
    else tab.selected.add(entry.path);
    if (typeof paintSelection === 'function') paintSelection();
  }, true);

  // Synchroniser l'état désactivé de la flèche Nouveau ▾ et de Trier ▾
  const newCaret = document.getElementById('ep-new-caret');
  const sortBtn = document.getElementById('ep-sort-menu');
  const syncToolbar = () => {
    if (newCaret && btnNew) newCaret.disabled = !!btnNew.disabled;
    if (sortBtn) sortBtn.disabled = !tab || tab.path === HOME;
  };
  if (btnNew && (newCaret || sortBtn)) {
    new MutationObserver(syncToolbar).observe(btnNew, { attributes: true, attributeFilter: ['disabled'] });
  }
  const crumbsForSync = document.getElementById('crumbs');
  if (crumbsForSync && sortBtn) {
    new MutationObserver(syncToolbar).observe(crumbsForSync, { childList: true });
  }
  syncToolbar();

  // Enrichir le menu contextuel d'élément
  if (typeof featureItemMenu === 'function') {
    const baseItem = featureItemMenu;
    featureItemMenu = function (sel, one) {
      const out = baseItem(sel, one) || [];
      const extra = [];
      if (one && !one.is_dir) {
        const ext = (one.ext || '').toLowerCase();
        if (typeof PE_EDITABLE_EXT !== 'undefined' && PE_EDITABLE_EXT.has(ext) && typeof openPhotoEditor === 'function') {
          extra.push({ label: 'Modifier / Retoucher la photo', run: () => openPhotoEditor(one) });
        }
        if (ext === 'pdf' && typeof openPdfEditor === 'function') {
          extra.push({ label: 'Ouvrir dans l’Éditeur PDF', run: () => openPdfEditor(one) });
        }
        if (EP_ADMIN_EXT.has(ext)) {
          extra.push({
            label: 'Exécuter en tant qu’administrateur',
            run: () => invoke('run_as_admin', { path: one.path }).catch((err) => toast(cleanError(err), 'error')),
          });
        }
        if (EP_MOUNT_EXT.has(ext)) {
          extra.push({
            label: 'Monter l’image disque',
            run: async () => {
                  try {
                    const drv = await invoke('mount_disk_image', { path: one.path });
                    toast(drv ? `Montée sur ${drv}` : 'Image disque montée');
                    if (typeof loadSidebar === 'function') await loadSidebar();
                    if (drv) navigate(drv);
                  } catch (err) { toast(cleanError(err), 'error'); }
            },
          });
        }
        if (EP_PRINT_EXT.has(ext)) {
          extra.push({
            label: 'Imprimer',
            run: () => invoke('print_file', { path: one.path }).catch((err) => toast(cleanError(err), 'error')),
          });
        }
      }
      const EP_ROT_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp']);
      const rotateBatch = async (list, op, label) => {
        if (typeof releaseHandles === 'function') releaseHandles();
        let ok = 0;
        let lastErr = '';
        for (const item of list) {
          try {
            await invoke('quick_transform_image', { path: item.path, op, overwrite: true });
            ok++;
          } catch (err) { lastErr = cleanError(err); }
        }
        if (ok) {
          if (typeof previewKey !== 'undefined') previewKey = '';
          toast(ok > 1 ? `${ok} images pivotées (${label})` : `Image pivotée (${label})`);
          await refresh(true);
        } else if (lastErr) {
          toast(lastErr, 'error');
        }
      };
      if (sel.length && sel.every((x) => !x.is_dir && EP_ROT_EXT.has((x.ext || '').toLowerCase()))) {
        extra.push({ label: 'Pivoter à droite (90°)', run: () => rotateBatch(sel, 'rot90', '90° droite') });
        extra.push({ label: 'Pivoter à gauche (90°)', run: () => rotateBatch(sel, 'rot270', '90° gauche') });
      }
      if (sel.length > 1 && sel.every((x) => !x.is_dir && (x.ext || '').toLowerCase() === 'pdf')) {
        extra.push({
          label: `Fusionner les ${sel.length} PDF en un seul`,
          run: async () => {
            try {
              toast('Fusion des PDF en cours…');
              const out = await invoke('pdf_merge', { paths: sel.map((x) => x.path) });
              toast(`PDF fusionné : ${out.split(/[\\/]/).pop()}`);
              await refresh(true);
            } catch (err) { toast(cleanError(err), 'error'); }
          },
        });
      }
      extra.push({
        label: 'Envoyer vers',
        kbd: '›',
        run: () => showMenu(menuPos.x + 6, menuPos.y + 6, epSendToMenu(sel)),
      });
      extra.push({
        label: 'Propriétés rapides & Attributs…',
        run: () => epOpenQuickProps(sel),
      });
      extra.push({
        label: 'Supprimer définitivement',
        kbd: 'Maj+Suppr',
        danger: true,
        run: () => epPermanentDelete(sel),
      });
      return [...extra, '-', ...out];
    };
  }

  // Enrichir le menu contextuel dans le vide
  if (typeof featureBlankMenu === 'function') {
    const baseBlank = featureBlankMenu;
    featureBlankMenu = function () {
      const out = baseBlank() || [];
      const dir = tab?.path;
      const canWrite = dir && dir !== HOME && !tab.virtual;
      const extra = [];
      if (canWrite) {
        extra.push({
          label: 'Nouveau',
          kbd: '›',
          run: () => showMenu(menuPos.x + 6, menuPos.y + 6, epNewMenu(dir)),
        });
        extra.push({
          label: 'Coller le raccourci',
          run: async () => {
            try {
              const res = await invoke('paste_shortcut', { dir });
              toast(`${res.length} raccourci(s) collé(s)`);
              await refresh(true);
            } catch (err) { toast(cleanError(err), 'error'); }
          },
        });
        extra.push({
          label: 'Ouvrir dans le terminal',
          kbd: '›',
          run: () => showMenu(menuPos.x + 6, menuPos.y + 6, epTerminalMenu(dir)),
        });
      }
      extra.push({
        label: 'Affichage Explorer',
        kbd: '›',
        run: () => showMenu(menuPos.x + 6, menuPos.y + 6, [
          ...EP_VIEW_MODES.map((m) => ({
            label: `${(prefs.epLayout === m.layout && prefs.view === m.view) ? '✓ ' : ''}${m.label}`,
            run: () => epSetViewMode(m.id),
          })),
          '-',
          { label: `${prefs.showExt ? '✓ ' : ''}Extensions de fichiers`, run: epToggleExtensions },
          { label: `${prefs.itemCheckboxes ? '✓ ' : ''}Cases à cocher des éléments`, run: epToggleCheckboxes },
          { label: `${prefs.showHidden ? '✓ ' : ''}Éléments masqués`, kbd: 'Ctrl+H', run: () => document.getElementById('act-hidden')?.click() },
          '-',
          { label: `${prefs.showHomeRecent ? '✓ ' : ''}Fichiers récents sur l’accueil`, run: () => epToggleHomeRecent() },
        ]),
      });
      extra.push({
        label: 'Sélection',
        kbd: '›',
        run: () => showMenu(menuPos.x + 6, menuPos.y + 6, [
          { label: 'Tout sélectionner', kbd: 'Ctrl+A', run: () => { tab?.items?.forEach((e) => tab.selected.add(e.path)); if (typeof paintSelection === 'function') paintSelection(); } },
          { label: 'Ne rien sélectionner', run: epSelectNone },
          { label: 'Inverser la sélection', run: epInvertSelection },
          { label: 'Sélectionner par motif…', run: epSelectByPattern },
        ]),
      });
      if (typeof redoLabel === 'function' && redoLabel()) {
        extra.push({ label: `Rétablir : ${redoLabel()}`, kbd: 'Ctrl+Y', run: () => redoLast() });
      }
      return [...extra, '-', ...out];
    };
  }

  // Raccourci Maj+Suppr (suppression définitive) & Espace sur PDF -> Éditeur PDF
  document.addEventListener('keydown', (ev) => {
    if (ev.target.closest('input, textarea') || !modal.hidden || !viewerEl.hidden) return;
    if (ev.key === ' ' && !ev.ctrlKey && !ev.shiftKey && !ev.altKey) {
      const sel = typeof selectedEntries === 'function' ? selectedEntries() : [];
      if (sel.length === 1 && !sel[0].is_dir && (sel[0].ext || '').toLowerCase() === 'pdf' && typeof openPdfEditor === 'function') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        openPdfEditor(sel[0]);
        return;
      }
    }
    if (!ev.shiftKey || ev.ctrlKey || ev.altKey || ev.key !== 'Delete') return;
    if (!tab || tab.path === HOME || tab.virtual) return;
    const sel = typeof selectedEntries === 'function' ? selectedEntries() : [];
    if (!sel.length) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    epPermanentDelete(sel);
  }, true);

  // Observer les mises à jour de la sidebar et du fil d'Ariane (renderHome appelle déjà epAppendRecentToHome)
  const navDrives = document.getElementById('nav-drives');
  const navPlaces = document.getElementById('nav-places');
  const crumbsEl = document.getElementById('crumbs');

  if (navDrives) new MutationObserver(() => epEnhanceSidebarTree()).observe(navDrives, { childList: true });
  if (navPlaces) new MutationObserver(() => epEnhanceSidebarTree()).observe(navPlaces, { childList: true });
  if (crumbsEl) new MutationObserver(() => epEnhanceCrumbs()).observe(crumbsEl, { childList: true });

  // Premier passage après chargement initial
  setTimeout(() => {
    epEnhanceSidebarTree();
    epEnhanceCrumbs();
    if (tab && tab.path === HOME) epAppendRecentToHome();
  }, 180);
})();
