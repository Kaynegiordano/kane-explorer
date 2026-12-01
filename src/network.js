'use strict';
/* Réseau (1.27.0, netplaces.rs) : l'utilisateur ne voyait « pas les lecteurs réseau » dans Kane.
   - Barre latérale et accueil : « Réseau » (::network) = ordinateurs et NAS du réseau (découverte de Windows), plus
     ceux déjà ouverts une fois (gardés dans kane.netServers : un NAS tapé par son adresse IP reste dans la liste).
   - \\NOM : ses dossiers partagés ; identifiants demandés par la fenêtre de Windows si l'ordinateur l'exige.
   - \\NOM\partage : dossier ordinaire (list_dir lit les chemins réseau).
   - Lecteurs réseau (Z:) : chemin affiché, « Déconnecter le lecteur réseau » ; « Connecter un lecteur réseau… »
     ouvre la fenêtre officielle de Windows (préremplie depuis un dossier partagé).
   Chargé après archive.js (enveloppe blockedVirtual). */

const netBar = $('net-bar');
let netLast = { path: '', count: 0, discovery: null }; // dernier contenu affiché (pour le bandeau)

const netServers = () => store.get('netServers', []);
function netRemember(server) {
  const list = netServers().filter((s) => s.toLowerCase() !== server.toLowerCase());
  store.set('netServers', [server, ...list].slice(0, 30));
}
function netForget(server) {
  store.set('netServers', netServers().filter((s) => s.toLowerCase() !== server.toLowerCase()));
}
const serverName = (p) => p.replace(/^\\\\/, '').split('\\')[0];
const netEntry = (name, path) => ({ name, path, is_dir: true, size: 0, modified: 0, created: 0, hidden: false, protected: false, attrs: 0x10, display: null });

/* Découverte du réseau en fond : la première peut durer 15 à 30 s (mesuré chez l'utilisateur : rien au bout de 15 s,
   puis son NAS « DiskStation » trouvé). « Réseau » s'affiche donc tout de suite avec ce qui est déjà connu, et se
   complète dès que Windows répond. Relancée au survol de « Réseau » et à chaque ouverture (au plus toutes les 30 s). */
const netScan = { running: false, list: null, at: 0, error: null, promise: null };
function netDiscover() {
  if (netScan.running) return netScan.promise;
  netScan.running = true;
  netScan.promise = invoke('net_computers')
    .then((l) => { netScan.list = l; netScan.error = null; })
    .catch((e) => { netScan.error = cleanError(e); })
    .finally(() => {
      netScan.running = false;
      netScan.at = Date.now();
      if (tab?.path === NETWORK && !tab.deep) refresh(true); else if (tab?.net) renderNetBar();
    });
  return netScan.promise;
}
$('nav-network')?.addEventListener('mouseenter', () => { if (!netScan.running && Date.now() - netScan.at > 30000) netDiscover(); });

/** Contenu d'un emplacement réseau : ordinateurs (::network) ou dossiers partagés (\\NOM). */
async function netList(path, interactive) {
  if (path === NETWORK) {
    if (interactive && !netScan.running && Date.now() - netScan.at > 30000) netDiscover();
    const found = (netScan.list || []).map((e) => ({ ...e }));
    // Ordinateurs déjà ouverts une fois (adresse IP, découverte désactivée…) : toujours proposés
    const known = new Set(found.map((e) => e.path.toLowerCase()));
    for (const s of netServers()) if (!known.has(('\\\\' + s).toLowerCase())) found.push(netEntry(s, '\\\\' + s));
    netLast = { path, count: found.length, discovery: netScan.error };
    return found;
  }
  const server = serverName(path);
  try {
    const shares = await invoke('net_shares', { path });
    netRemember(server);
    netLast = { path, count: shares.length, discovery: null };
    return shares;
  } catch (e) {
    // Identifiants demandés : fenêtre de Windows, puis nouvel essai
    if (String(e) === 'IDENTIFIANTS' && interactive && (await invoke('net_login', { path }).catch((err) => { toast(cleanError(err), 'error'); return false; }))) {
      const shares = await invoke('net_shares', { path });
      netRemember(server);
      netLast = { path, count: shares.length, discovery: null };
      return shares;
    }
    throw e;
  }
}

function netError(e, path) {
  if (String(e) === 'IDENTIFIANTS') toastAction(`« ${serverName(path)} » demande un nom d’utilisateur et un mot de passe`, 'Se connecter', () => netLogin(path));
  else toast(cleanError(e), 'error');
}

/** Dossier partagé refusé (« Accès refusé », identifiants) : propose la fenêtre de Windows puis rouvre. */
async function netMaybeLogin(path, err) {
  if (!path.startsWith('\\\\') || !/refus|denied|identifiant|mot de passe|password|logon|1326|\(os error 5\)/i.test(String(err))) return false;
  return invoke('net_login', { path }).catch(() => false);
}

async function netLogin(path) {
  const ok = await invoke('net_login', { path }).catch((err) => { toast(cleanError(err), 'error'); return false; });
  if (ok) navigate(path);
}

async function netMap(remote = null) {
  try {
    const letter = await invoke('net_map', { remote });
    if (letter === null || letter === undefined) return; // annulé
    await loadSidebar();
    toast(letter ? `Lecteur réseau connecté : ${letter.slice(0, 2)}` : 'Lecteur réseau connecté');
    if (letter) navigate(letter);
  } catch (err) { toast(cleanError(err), 'error'); }
}

async function netDisconnect(d) {
  if (!(await confirmDialog(`Déconnecter le lecteur réseau ${d.letter}: (${d.remote}) ? Les fichiers restent sur l’autre ordinateur.`, 'Déconnecter', false))) return;
  try {
    await invoke('net_disconnect', { letter: d.letter });
    toast(`Lecteur ${d.letter}: déconnecté`);
    if (tab.path.toUpperCase().startsWith(d.letter.toUpperCase() + ':')) navigate(NETWORK);
    loadSidebar();
  } catch (err) { toast(cleanError(err), 'error'); }
}

/** « Aller à un ordinateur » : \\nom ou adresse IP (le NAS est ensuite gardé dans la liste). */
function netAskServer() {
  openModal(
    `<h2>Aller à un ordinateur du réseau</h2>` +
    `<p class="lead">Nom de l’ordinateur ou du NAS, ou son adresse IP. Vous pouvez aussi coller un chemin complet (\\\\NAS\\Photos).</p>` +
    `<div class="row-inline" style="padding-left:0"><input type="text" id="net-server" placeholder="\\\\NAS  ou  192.168.1.20" spellcheck="false" style="flex:1"></div>` +
    `<div class="foot"><span></span><div style="display:flex;gap:8px"><button class="btn" data-r="0">Annuler</button><button class="btn primary" data-r="1">Ouvrir</button></div></div>`,
    (r) => {
      if (typeof r !== 'string' || !r.trim()) return;
      const p = '\\\\' + r.trim().replace(/^[\\/]+/, '').replace(/\//g, '\\').replace(/\\+$/, '');
      navigate(p);
    },
  );
  const input = $('net-server');
  input.focus();
  input.onkeydown = (ev) => { if (ev.key === 'Enter') closeModal(input.value); };
  modalBox.onclick = (ev) => {
    const r = ev.target.closest('[data-r]')?.dataset.r;
    if (r === '0') closeModal(null);
    else if (r === '1') closeModal(input.value);
  };
}

function netBlankMenu() {
  return [
    { label: 'Aller à un ordinateur (nom ou adresse IP)…', run: netAskServer },
    { label: 'Connecter un lecteur réseau…', run: () => netMap() },
    '-',
    { label: 'Actualiser', kbd: 'F5', run: () => refresh(true) },
    { label: 'Paramètres de partage de Windows', run: () => winCall('open_path', { path: 'ms-settings:network-advancedsharing' }) },
  ];
}

function netItemMenu(sel) {
  const one = sel.length === 1 ? sel[0] : null;
  if (!one) return [{ label: 'Ouvrir dans de nouveaux onglets', run: () => sel.forEach((e) => newTab(e.path, { activate: false })) }];
  const items = [
    { label: 'Ouvrir', kbd: 'Entrée', run: () => navigate(one.path) },
    { label: 'Ouvrir dans un nouvel onglet', run: () => newTab(one.path, { activate: false }) },
    '-',
  ];
  if (isServerRoot(one.path)) {
    items.push({ label: 'Se connecter avec un autre compte…', run: () => netLogin(one.path) });
    if (netServers().some((s) => samePath(s, serverName(one.path)))) items.push({ label: 'Retirer de la liste', run: () => { netForget(serverName(one.path)); refresh(true); } });
  } else {
    items.push({ label: 'Connecter comme lecteur réseau (lettre)…', run: () => netMap(one.path) });
    items.push({ label: 'Épingler dans la barre latérale', run: () => togglePins([one]) });
  }
  items.push({ label: 'Copier le chemin', run: () => copyText(one.path, 'Chemin copié') });
  return items;
}

/* Icône d'ordinateur pour \\NOM */
{
  const base = fileIcon;
  fileIcon = function (e) { return e?.is_dir && isServerRoot(e.path) ? ICON_NETWORK : base(e); };
}

/* Opérations sur fichiers impossibles ici (liste d'ordinateurs ou de partages) */
{
  const base = blockedVirtual;
  blockedVirtual = function () {
    if (tab?.net && !tab.deep) { toast('Ouvrez d’abord un dossier partagé (double-clic)', 'error'); return true; }
    return base();
  };
}

/** Dossiers où chercher depuis un emplacement réseau : les partages affichés (\\NOM), ou ceux de chaque ordinateur
    du Réseau (lus sans fenêtre d'identifiants : un ordinateur qui en demande est ignoré). */
async function netSearchRoots(t) {
  const list = t.deep ? [] : t.entries;
  if (isServerRoot(t.path)) return (list.length ? list : await invoke('net_shares', { path: t.path }).catch(() => [])).map((e) => e.path);
  const computers = list.length ? list : await netList(NETWORK, false);
  const all = await Promise.all(computers.map((c) => invoke('net_shares', { path: c.path }).catch(() => [])));
  return all.flat().map((e) => e.path);
}

/** Bandeau du Réseau : ce qui est affiché, et les deux actions utiles. */
function renderNetBar() {
  netBar.hidden = !tab?.net || !!tab.deep; // résultats d'une recherche : bandeau de la recherche à la place
  if (netBar.hidden) return;
  const icon = '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v4M8 20h8"/></svg>';
  const n = tab.entries.length;
  let text, extra = '';
  if (tab.path === NETWORK) {
    text = n ? `<b>${plural(n, 'ordinateur')} sur le réseau</b>` : netScan.running ? '<b>Recherche des ordinateurs du réseau…</b>' : '<b>Aucun ordinateur trouvé</b>';
    if (netScan.running && n) extra = '<small> · recherche en cours…</small>';
    else if (!n && netScan.running) extra = '<small> · Windows peut mettre une vingtaine de secondes à répondre la première fois</small>';
    else if (!n) extra = `<small> · la découverte du réseau de Windows est peut-être désactivée, ou rien n’est partagé. Tapez \\\\nom ou \\\\adresse IP.</small>`;
    else if (netLast.discovery) extra = `<small> · ${esc(netLast.discovery)}</small>`;
  } else {
    text = `<b>${n ? plural(n, 'dossier partagé') : 'Aucun dossier partagé'}</b><small> · ${esc(serverName(tab.path))}</small>`;
  }
  netBar.innerHTML = icon + `<span class="deep-text">${text}${extra}</span><span class="grow"></span>` +
    '<button class="btn" data-net="go">Aller à un ordinateur…</button>' +
    '<button class="btn primary" data-net="map">Connecter un lecteur réseau…</button>' +
    (tab.path === NETWORK && !n ? '<button class="btn" data-net="settings">Paramètres de partage</button>' : '');
}

netBar.addEventListener('click', (ev) => {
  const a = ev.target.closest('[data-net]')?.dataset.net;
  if (a === 'go') netAskServer();
  else if (a === 'map') netMap();
  else if (a === 'settings') winCall('open_path', { path: 'ms-settings:network-advancedsharing' });
});

// Lecteur ajouté ou retiré (lecteur réseau connecté ailleurs…) : la liste des lecteurs se met à jour (drives-changed)
