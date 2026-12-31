use notify::{RecursiveMode, Watcher};
use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager, State, WebviewWindow};

#[cfg(windows)]
mod win;
#[cfg(windows)]
mod copyeng;
mod columns;
mod extras;
mod fsx;
mod archive;
mod pulse;
mod upscale;
mod imgtools;
mod heif;
mod video;
mod fileops;
mod models;
mod pdf;
mod search;
mod trash;
mod games;
mod rules;
mod index;
mod vision;
mod archivers;
#[cfg(windows)]
mod netplaces;
#[cfg(windows)]
mod dropstage;
mod explorer_plus;

#[derive(Serialize)]
struct Entry {
    name: String,
    path: String,
    is_dir: bool,
    size: u64,
    modified: u64,
    created: u64,
    hidden: bool,
    /// Fichier protégé du système (caché + système), masqué même avec « éléments masqués »
    protected: bool,
    attrs: u32,
    /// Nom affiché par l'Explorateur s'il diffère du nom réel (dossiers traduits)
    display: Option<String>,
}

#[derive(Serialize)]
struct Place {
    name: String,
    path: String,
    kind: String,
}

#[derive(Serialize)]
struct Drive {
    letter: String,
    label: String,
    path: String,
    total: u64,
    free: u64,
    /// Lecteur réseau : son chemin (\\NAS\Photos), sinon absent (1.27.0)
    #[serde(skip_serializing_if = "Option::is_none")]
    remote: Option<String>,
    /// Type de lecteur : fixed, removable, cdrom, network, ramdisk, unknown
    drive_type: String,
    /// Système de fichiers (NTFS, FAT32, exFAT…)
    #[serde(skip_serializing_if = "String::is_empty")]
    fs: String,
}

#[derive(Serialize)]
struct Clip {
    paths: Vec<String>,
    cut: bool,
}

/// Surveillance du dossier affiché (actualisation automatique).
#[derive(Default)]
struct WatchState(Mutex<std::collections::HashMap<String, notify::RecommendedWatcher>>);

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn millis(t: std::io::Result<SystemTime>) -> u64 {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

const ATTR_READONLY: u32 = 0x1;
const ATTR_HIDDEN: u32 = 0x2;
const ATTR_SYSTEM: u32 = 0x4;

/// Comme l'Explorateur : seul l'attribut « caché » masque un élément
/// (un élément simplement « système » reste visible).
#[cfg(windows)]
fn is_hidden(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & ATTR_HIDDEN != 0
}

#[cfg(not(windows))]
fn is_hidden(_: &fs::Metadata) -> bool {
    false
}

/// Attributs Windows bruts (masqué, OneDrive « en ligne uniquement », épinglé...).
#[cfg(windows)]
fn attributes(meta: &fs::Metadata) -> u32 {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes()
}

#[cfg(not(windows))]
fn attributes(_: &fs::Metadata) -> u32 {
    0
}

/// Contenu d'un dossier (sans tri : l'interface s'en charge).
#[tauri::command]
async fn list_dir(app: tauri::AppHandle, path: String) -> Result<Vec<Entry>, String> {
    // Partages réseau UNC ou lecteurs récents : garantit que l'aperçu `asset://` (images, vidéos, PDF) n'est jamais bloqué en 403
    if path.starts_with("\\\\") || (path.len() >= 2 && path.as_bytes()[1] == b':') {
        let scope = app.asset_protocol_scope();
        if !scope.is_allowed(&path) {
            let allow_root = if path.starts_with("\\\\") {
                path.clone()
            } else {
                format!("{}:\\", path.as_bytes()[0] as char)
            };
            let _ = scope.allow_directory(&allow_root, true);
        }
    }
    // Hors du fil asynchrone : un disque réseau ou OneDrive lent ne bloque plus les autres commandes
    tauri::async_runtime::spawn_blocking(move || list_dir_sync(&path)).await.map_err(err)?
}

/// Cache mémoire des noms traduits `desktop.ini` (ex. « Screenshots » -> « Captures d'écran ») :
/// évite `desktop.ini.exists()` + `SHGetFileInfoW` à chaque navigation ou actualisation.
#[cfg(windows)]
fn cached_display_name(full_path: &str, name: &str, modified: u64) -> Option<String> {
    use std::collections::HashMap;
    use std::sync::OnceLock;
    static CACHE: OnceLock<Mutex<HashMap<String, (u64, Option<String>)>>> = OnceLock::new();
    let key = full_path.to_lowercase();
    if let Ok(c) = CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock() {
        if let Some((mt, val)) = c.get(&key) {
            if *mt == modified {
                return val.clone();
            }
        }
    }
    let val = if Path::new(full_path).join("desktop.ini").exists() {
        win::display_name(full_path).filter(|d| !d.eq_ignore_ascii_case(name) || d != name)
    } else {
        None
    };
    if let Ok(mut c) = CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock() {
        if c.len() > 4096 {
            c.clear();
        }
        c.insert(key, (modified, val.clone()));
    }
    val
}

/// Lecture native haute vitesse sous Windows : `FindFirstFileExW` + `FindExInfoBasic` + `FIND_FIRST_EX_LARGE_FETCH`
/// (tampon noyau 64 Ko, zéro `metadata()` supplémentaire par fichier, attributs et dates directement dans `WIN32_FIND_DATAW`).
#[cfg(windows)]
fn list_dir_sync(path: &str) -> Result<Vec<Entry>, String> {
    use windows_sys::Win32::Storage::FileSystem::{
        FindClose, FindExInfoBasic, FindExSearchNameMatch, FindFirstFileExW, FindNextFileW,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FIND_FIRST_EX_LARGE_FETCH,
        WIN32_FIND_DATAW,
    };

    const IO_REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;
    let trimmed = path.trim_end_matches(['\\', '/']);
    let base = if trimmed.len() == 2 && trimmed.as_bytes()[1] == b':' {
        format!("{trimmed}\\")
    } else if trimmed.is_empty() {
        path.to_string()
    } else {
        format!("{trimmed}\\")
    };
    let search_pattern = if base.len() > 240 && !base.starts_with("\\\\") {
        format!("\\\\?\\{base}*")
    } else {
        format!("{base}*")
    };
    let wide: Vec<u16> = search_pattern.encode_utf16().chain(std::iter::once(0)).collect();
    let mut data: WIN32_FIND_DATAW = unsafe { std::mem::zeroed() };
    let handle = unsafe {
        FindFirstFileExW(
            wide.as_ptr(),
            FindExInfoBasic,
            &mut data as *mut _ as *mut _,
            FindExSearchNameMatch,
            std::ptr::null(),
            FIND_FIRST_EX_LARGE_FETCH,
        )
    };
    if handle.is_null() || handle == (-1isize) as *mut _ {
        let os_err = std::io::Error::last_os_error();
        if os_err.raw_os_error() == Some(2) && Path::new(path).is_dir() {
            return Ok(Vec::new());
        }
        return Err(os_err.to_string());
    }

    let ft_ms = |lo: u32, hi: u32| -> u64 {
        let ticks = ((hi as u64) << 32) | (lo as u64);
        ticks.saturating_sub(116_444_736_000_000_000) / 10_000
    };

    let mut out = Vec::with_capacity(256);
    loop {
        let c = &data.cFileName;
        let is_dot = c[0] == b'.' as u16 && (c[1] == 0 || (c[1] == b'.' as u16 && c[2] == 0));
        if !is_dot {
            let len = c.iter().position(|&ch| ch == 0).unwrap_or(c.len());
            let name = String::from_utf16_lossy(&c[..len]);
            let mut full_path = String::with_capacity(base.len() + name.len());
            full_path.push_str(&base);
            full_path.push_str(&name);

            let attrs = data.dwFileAttributes;
            let hidden = attrs & ATTR_HIDDEN != 0;
            let protected = attrs & (ATTR_HIDDEN | ATTR_SYSTEM) == (ATTR_HIDDEN | ATTR_SYSTEM);
            let mut is_dir = attrs & FILE_ATTRIBUTE_DIRECTORY != 0;
            let mut size = if is_dir {
                0
            } else {
                ((data.nFileSizeHigh as u64) << 32) | (data.nFileSizeLow as u64)
            };
            let mut modified = ft_ms(data.ftLastWriteTime.dwLowDateTime, data.ftLastWriteTime.dwHighDateTime);
            let mut created = ft_ms(data.ftCreationTime.dwLowDateTime, data.ftCreationTime.dwHighDateTime);

            // Seul un lien symbolique de fichier (`IO_REPARSE_TAG_SYMLINK` sans attribut dossier) peut pointer vers un dossier :
            // les jonctions ont déjà `FILE_ATTRIBUTE_DIRECTORY`, et les fichiers OneDrive en ligne ne sont jamais touchés.
            if !is_dir && (attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0) && data.dwReserved0 == IO_REPARSE_TAG_SYMLINK {
                if let Ok(m) = fs::metadata(&full_path) {
                    is_dir = m.is_dir();
                    size = if is_dir { 0 } else { m.len() };
                    modified = millis(m.modified());
                    created = millis(m.created());
                }
            }

            let display = if is_dir && attrs & (ATTR_READONLY | ATTR_SYSTEM) != 0 {
                cached_display_name(&full_path, &name, modified)
            } else {
                None
            };

            out.push(Entry {
                name,
                path: full_path,
                is_dir,
                size,
                modified,
                created,
                hidden,
                protected,
                attrs,
                display,
            });
        }
        if unsafe { FindNextFileW(handle, &mut data) } == 0 {
            break;
        }
    }
    unsafe {
        let _ = FindClose(handle);
    }
    Ok(out)
}

#[cfg(not(windows))]
fn list_dir_sync(path: &str) -> Result<Vec<Entry>, String> {
    let rd = fs::read_dir(path).map_err(err)?;
    let mut out = Vec::with_capacity(256);
    for e in rd.flatten() {
        let Ok(mut meta) = e.metadata() else { continue };
        let hidden = is_hidden(&meta);
        let attrs = attributes(&meta);
        if meta.file_type().is_symlink() {
            if let Ok(m) = fs::metadata(e.path()) {
                meta = m;
            }
        }
        let is_dir = meta.is_dir();
        out.push(Entry {
            name: e.file_name().to_string_lossy().into_owned(),
            path: e.path().to_string_lossy().into_owned(),
            is_dir,
            size: if is_dir { 0 } else { meta.len() },
            modified: millis(meta.modified()),
            created: millis(meta.created()),
            hidden,
            protected: attrs & (ATTR_HIDDEN | ATTR_SYSTEM) == (ATTR_HIDDEN | ATTR_SYSTEM),
            attrs,
            display: None,
        });
    }
    Ok(out)
}

/// Nombre d'éléments d'un dossier (pour l'aperçu).
#[tauri::command]
async fn dir_count(path: String) -> Result<usize, String> {
    blocking(move || -> Result<usize, String> {
        Ok(fs::read_dir(&path).map_err(err)?.count())
    })
    .await?
}

/// État de chemins : 0 = introuvable, 1 = fichier, 2 = dossier (épinglés : éléments disparus, fichier ou dossier).
#[tauri::command]
async fn path_states(paths: Vec<String>) -> Result<Vec<u8>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .iter()
            .map(|p| match fs::metadata(p) {
                Ok(m) if m.is_dir() => 2,
                Ok(_) => 1,
                Err(_) => 0,
            })
            .collect()
    })
    .await
    .map_err(err)
}

/// Début d'un fichier texte pour l'aperçu. `None` si le fichier est binaire.
#[tauri::command]
async fn read_text(path: String, max: u64) -> Result<Option<String>, String> {
    blocking(move || -> Result<Option<String>, String> {
        let mut buf = Vec::new();
        fs::File::open(&path)
            .map_err(err)?
            .take(max)
            .read_to_end(&mut buf)
            .map_err(err)?;
        // UTF-16 (fichiers .txt / .reg de Windows)
        if buf.starts_with(&[0xFF, 0xFE]) {
            let wide: Vec<u16> = buf[2..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            return Ok(Some(String::from_utf16_lossy(&wide)));
        }
        if buf.iter().take(8192).any(|&b| b == 0) {
            return Ok(None);
        }
        Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
    })
    .await?
}

/// Dossiers personnels (Bureau, Documents, ...).
#[tauri::command]
async fn places() -> Vec<Place> {
    blocking(move || -> Vec<Place> {
        // OneDrive (personnel et professionnel), en tête comme dans l'Explorateur
        let mut out: Vec<Place> = Vec::new();
        for var in ["OneDriveConsumer", "OneDriveCommercial", "OneDrive"] {
            let Some(p) = std::env::var_os(var).map(PathBuf::from) else { continue };
            if !p.is_dir() || out.iter().any(|x| x.path.eq_ignore_ascii_case(&p.to_string_lossy())) {
                continue;
            }
            let folder = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            out.push(Place { name: folder.replace("OneDrive -", "OneDrive ·"), path: p.to_string_lossy().into_owned(), kind: "onedrive".into() });
        }
        let list = [
            ("Bureau", dirs::desktop_dir(), "desktop"),
            ("Téléchargements", dirs::download_dir(), "downloads"),
            ("Documents", dirs::document_dir(), "documents"),
            ("Images", dirs::picture_dir(), "pictures"),
            ("Captures d'écran", screenshots_dir(), "screenshots"),
            ("Musique", dirs::audio_dir(), "music"),
            ("Vidéos", dirs::video_dir(), "videos"),
            ("Dossier personnel", dirs::home_dir(), "home"),
        ];
        out.extend(list.into_iter().filter_map(|(name, p, kind)| {
            let p = p?;
            p.exists().then(|| Place {
                name: name.into(),
                path: p.to_string_lossy().into_owned(),
                kind: kind.into(),
            })
        }));
        out
    })
    .await
    .unwrap_or_default()
}

/// Dossier des captures d'écran de Windows (Win + Impr. écran, Outil Capture).
fn screenshots_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    return win::known_folder_screenshots();
    #[cfg(not(windows))]
    None
}

/// OneDrive : « Toujours conserver sur cet appareil » (keep) ou « Libérer de l'espace ».
#[tauri::command]
async fn onedrive_set(paths: Vec<String>, keep: bool) -> Result<(), String> {
    blocking(move || {
        let flags: [&str; 2] = if keep { ["+P", "-U"] } else { ["-P", "+U"] };
        for p in &paths {
            let run = |target: &str, recursive: bool| {
                let mut c = extras::quiet("attrib");
                c.args(flags).arg(target);
                if recursive {
                    c.args(["/S", "/D"]);
                }
                c.status()
            };
            run(p, false).map_err(err)?;
            if Path::new(p).is_dir() {
                run(&format!("{}\\*", p.trim_end_matches('\\')), true).map_err(err)?;
            }
        }
        Ok(())
    })
    .await?
}

#[cfg(windows)]
fn drive_info(root: &str) -> (String, String, u64, u64) {
    use windows_sys::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetVolumeInformationW};
    let wide: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
    let mut label = [0u16; 261];
    let mut fs_buf = [0u16; 64];
    let (mut free, mut total) = (0u64, 0u64);
    unsafe {
        GetVolumeInformationW(
            wide.as_ptr(),
            label.as_mut_ptr(),
            label.len() as u32,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            fs_buf.as_mut_ptr(),
            fs_buf.len() as u32,
        );
        GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, &mut total, std::ptr::null_mut());
    }
    let len = label.iter().position(|&c| c == 0).unwrap_or(0);
    let fs_len = fs_buf.iter().position(|&c| c == 0).unwrap_or(0);
    (
        String::from_utf16_lossy(&label[..len]),
        String::from_utf16_lossy(&fs_buf[..fs_len]),
        total,
        free,
    )
}

#[cfg(not(windows))]
fn drive_info(_: &str) -> (String, String, u64, u64) {
    (String::new(), String::new(), 0, 0)
}

/// Lettres de lecteurs présentes, vues par Windows (aucun accès disque : instantané).
#[cfg(windows)]
fn drive_letters() -> Vec<String> {
    use windows_sys::Win32::Storage::FileSystem::GetLogicalDrives;
    let mask = unsafe { GetLogicalDrives() };
    (0..26u8).filter(|i| mask & (1 << i) != 0).map(|i| format!("{}:\\", (b'A' + i) as char)).collect()
}
#[cfg(not(windows))]
fn drive_letters() -> Vec<String> {
    Vec::new()
}

/// Lecteurs utilisables. Chaque lecteur est testé sur son propre fil et on n'attend que 1,5 s au total :
/// un disque en veille, une carte vide ou un lecteur réseau déconnecté ne bloquent plus l'ouverture de Kane.
/// Un lecteur qui n'a pas répondu à temps est gardé (il existe pour Windows) ; une carte vide (réponse « absent ») est écartée.
fn drive_roots() -> Vec<String> {
    let letters = drive_letters();
    let (tx, rx) = std::sync::mpsc::channel();
    for l in &letters {
        let (tx, l) = (tx.clone(), l.clone());
        std::thread::spawn(move || {
            let _ = tx.send((l.clone(), Path::new(&l).exists()));
        });
    }
    drop(tx);
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1500);
    let mut absent = std::collections::HashSet::new();
    let mut answered = 0;
    while answered < letters.len() {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        match rx.recv_timeout(left) {
            Ok((l, ok)) => {
                answered += 1;
                if !ok {
                    absent.insert(l);
                }
            }
            Err(_) => break,
        }
    }
    letters.into_iter().filter(|l| !absent.contains(l)).collect()
}

/// Lecteurs disponibles avec leur espace libre.
#[tauri::command]
async fn drives() -> Vec<Drive> {
    // Hors du fil asynchrone, tous les lecteurs en parallèle, 2 s maximum : un lecteur lent apparaît sans barre d'espace libre
    tauri::async_runtime::spawn_blocking(|| {
        let roots = drive_roots();
        let (tx, rx) = std::sync::mpsc::channel();
        for (i, path) in roots.iter().enumerate() {
            let (tx, path) = (tx.clone(), path.clone());
            std::thread::spawn(move || {
                let _ = tx.send((i, drive_info(&path)));
            });
        }
        drop(tx);
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(2000);
        let mut infos: Vec<Option<(String, String, u64, u64)>> = vec![None; roots.len()];
        let mut n = 0;
        while n < roots.len() {
            match rx.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) {
                Ok((i, info)) => {
                    infos[i] = Some(info);
                    n += 1;
                }
                Err(_) => break,
            }
        }
        roots
            .into_iter()
            .zip(infos)
            .map(|(path, info)| {
                let (label, fs, total, free) = info.unwrap_or_default();
                #[cfg(windows)]
                let remote = netplaces::remote_of(&path);
                #[cfg(not(windows))]
                let remote = None;
                #[cfg(windows)]
                let drive_type = explorer_plus::drive_type_str(&path).to_string();
                #[cfg(not(windows))]
                let drive_type = "fixed".to_string();
                Drive { letter: path[..1].to_string(), label, path, total, free, remote, drive_type, fs }
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

/* ---------- Réseau (netplaces.rs, 1.27.0) ---------- */

/// Dossier vu comme un élément de la liste (ordinateur du réseau, dossier partagé).
fn net_folder(name: String, path: String) -> Entry {
    Entry { name, path, is_dir: true, size: 0, modified: 0, created: 0, hidden: false, protected: false, attrs: 0x10, display: None }
}

/// Ordinateurs du réseau (\\NOM), pour l'emplacement « Réseau ».
#[cfg(windows)]
#[tauri::command]
async fn net_computers() -> Result<Vec<Entry>, String> {
    let list = blocking(netplaces::computers).await??;
    Ok(list.into_iter().map(|c| net_folder(c.name, c.path)).collect())
}

/// Dossiers partagés d'un ordinateur (`\\NOM`). Erreur « IDENTIFIANTS » : la page propose de se connecter.
#[cfg(windows)]
#[tauri::command]
async fn net_shares(path: String) -> Result<Vec<Entry>, String> {
    let server = netplaces::server_of(&path).ok_or("Chemin réseau invalide")?;
    let names = blocking(move || netplaces::shares(&server).map(|n| (server, n))).await??;
    let (server, names) = names;
    Ok(names.into_iter().map(|n| net_folder(n.clone(), format!("\\\\{server}\\{n}"))).collect())
}

/// Fenêtre d'identifiants de Windows pour un ordinateur du réseau ; false = annulé.
#[cfg(windows)]
#[tauri::command]
async fn net_login(window: WebviewWindow, path: String) -> Result<bool, String> {
    let server = netplaces::server_of(&path).or_else(|| path.strip_prefix("\\\\").and_then(|r| r.split('\\').next()).map(String::from)).ok_or("Chemin réseau invalide")?;
    on_main(&window, move |hwnd| netplaces::login(hwnd, &server)).await?
}

/// « Connecter un lecteur réseau » (fenêtre de Windows), préremplie avec `remote` ; renvoie la lettre choisie (vide : annulé).
#[cfg(windows)]
#[tauri::command]
async fn net_map(window: WebviewWindow, remote: Option<String>) -> Result<Option<String>, String> {
    on_main(&window, move |hwnd| netplaces::map_dialog(hwnd, remote.as_deref())).await?
}

/// Déconnecte un lecteur réseau (Z:).
#[cfg(windows)]
#[tauri::command]
async fn net_disconnect(letter: String) -> Result<(), String> {
    blocking(move || netplaces::disconnect(&letter)).await?
}

/// Logiciels d'archives installés (7-Zip, WinRAR, NanaZip, PeaZip, Bandizip), 7-Zip d'abord (1.26.0).
#[tauri::command]
async fn archivers_list() -> Result<Vec<archivers::Archiver>, String> {
    blocking(archivers::list).await
}

/// Ouvre une archive dans le logiciel d'archives choisi (`id`) ou le premier trouvé ; renvoie son nom.
#[tauri::command]
async fn open_in_archiver(path: String, id: Option<String>) -> Result<String, String> {
    blocking(move || archivers::open(&path, id.as_deref())).await?
}

/// Ouvre un fichier avec son application par défaut.
#[tauri::command]
async fn open_path(path: String) -> Result<(), String> {
    blocking(move || -> Result<(), String> {
        opener::open(&path).map_err(err)
    })
    .await?
}

/// Ouvre l'explorateur Windows en sélectionnant l'élément.
#[tauri::command]
async fn reveal_path(path: String) -> Result<(), String> {
    BYPASS_GUARD_UNTIL.store(now_ms() + 3000, std::sync::atomic::Ordering::Relaxed);
    blocking(move || -> Result<(), String> {
        opener::reveal(&path).map_err(err)
    })
    .await?
}

/// Ouvre Windows Terminal (ou PowerShell) dans le dossier.
#[tauri::command]
async fn open_terminal(path: String) -> Result<(), String> {
    blocking(move || -> Result<(), String> {
        #[cfg(windows)]
        {
            explorer_plus::open_terminal_kind(&path, "wt")
        }
        #[cfg(not(windows))]
        {
            use std::process::Command;
            Command::new("powershell").arg("-NoExit").current_dir(&path).spawn().map(|_| ()).map_err(err)
        }
    })
    .await?
}

#[tauri::command]
async fn rename_entry(path: String, new_name: String) -> Result<String, String> {
    blocking(move || -> Result<String, String> {
        let new_name = new_name.trim();
        if new_name.is_empty() || new_name.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
            return Err("Nom invalide. Ces caractères sont interdits : \\ / : * ? \" < > |".into());
        }
        let src = PathBuf::from(&path);
        let parent = src.parent().ok_or("Impossible de renommer cet élément")?;
        let target = parent.join(new_name);
        // Autorise un simple changement de casse (fichier.txt -> Fichier.txt)
        let same = target.to_string_lossy().to_lowercase() == path.to_lowercase();
        if target.exists() && !same {
            return Err(format!("« {new_name} » existe déjà dans ce dossier"));
        }
        fs::rename(&src, &target).map_err(err)?;
        Ok(target.to_string_lossy().into_owned())
    })
    .await?
}

/// Exécute une opération de fichiers officielle de Windows sur un fil dédié.
/// Renvoie `true` si l'utilisateur l'a annulée (ou une partie).
#[cfg(windows)]
async fn shell_file_op(window: &WebviewWindow, op: win::Op, paths: Vec<String>, dest: Option<String>, rename: bool) -> Result<bool, String> {
    let owner = window.hwnd().map_err(err)?.0 as isize;
    blocking(move || {
        // Fil STA dédié : Windows y affiche sa progression et ses questions (fichier utilisé, conflit...)
        std::thread::spawn(move || win::file_op(owner, op, &paths, dest.as_deref(), rename))
            .join()
            .map_err(|_| "Opération interrompue".to_string())?
            .map_err(|e| e.message().to_string())
    })
    .await?
}

/// Envoie les éléments à la Corbeille (moteur de l'Explorateur : messages et confirmations officiels).
#[cfg(windows)]
#[tauri::command]
async fn trash_paths(window: WebviewWindow, paths: Vec<String>) -> Result<bool, String> {
    shell_file_op(&window, win::Op::Recycle, paths, None, false).await
}

/// Trouve un nom libre : "fichier.txt" -> "fichier (2).txt"
fn unique_path(dir: &Path, name: &str, is_dir: bool) -> PathBuf {
    let p = dir.join(name);
    if !p.exists() {
        return p;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 && !is_dir => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (2..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|c| !c.exists())
        .unwrap()
}

#[tauri::command]
async fn create_folder(parent: String) -> Result<String, String> {
    blocking(move || -> Result<String, String> {
        let target = unique_path(Path::new(&parent), "Nouveau dossier", true);
        fs::create_dir(&target).map_err(err)?;
        Ok(target.to_string_lossy().into_owned())
    })
    .await?
}

/// Bouton « Annuler » de la progression de copie : le fichier en cours s'arrête aussitôt, ce qui est déjà copié est conservé.
#[tauri::command]
fn copy_cancel() {
    #[cfg(windows)]
    copyeng::CANCEL.store(true, std::sync::atomic::Ordering::Relaxed);
}

/// Un élément à coller qui existe déjà dans le dossier de destination.
#[derive(Serialize)]
struct Conflict {
    name: String,
    src: String,
    is_dir: bool,
    dst_is_dir: bool,
    src_size: u64,
    src_modified: u64,
    dst_size: u64,
    dst_modified: u64,
}

fn mtime_ms(m: &fs::Metadata) -> u64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Éléments de `paths` dont le nom existe déjà dans `dest` : l'interface de Kane demande quoi faire (remplacer, ignorer, garder les deux)
/// avant la copie, à la place de la boîte de dialogue de Windows. Copier dans le dossier d'origine n'est pas un conflit (« - Copie »).
#[tauri::command]
async fn paste_conflicts(paths: Vec<String>, dest: String, cut: bool) -> Result<Vec<Conflict>, String> {
    blocking(move || {
        let dest_path = PathBuf::from(&dest);
        let mut out = Vec::new();
        for p in paths {
            let src = PathBuf::from(&p);
            let Some(name) = src.file_name().map(|n| n.to_string_lossy().into_owned()) else { continue };
            let same_dir = src.parent().map(|x| x.to_string_lossy().eq_ignore_ascii_case(&dest_path.to_string_lossy())).unwrap_or(false);
            if same_dir {
                continue; // copie : « Copie de… » automatique ; déplacement : rien à faire
            }
            let target = dest_path.join(&name);
            let (Ok(sm), Ok(tm)) = (fs::metadata(&src), fs::metadata(&target)) else { continue };
            let _ = cut;
            out.push(Conflict {
                name,
                src: p,
                is_dir: sm.is_dir(),
                dst_is_dir: tm.is_dir(),
                src_size: if sm.is_dir() { 0 } else { sm.len() },
                src_modified: mtime_ms(&sm),
                dst_size: if tm.is_dir() { 0 } else { tm.len() },
                dst_modified: mtime_ms(&tm),
            });
        }
        out
    })
    .await
}

#[derive(Clone, Copy, PartialEq)]
enum Act {
    Replace,
    Skip,
    Both,
}

type PasteOp = (String, String, Option<String>);

/// Prépare les opérations de copie / déplacement d'un élément selon la décision prise pour lui.
/// Dossier déjà présent : « Remplacer » / « Ignorer » fusionnent (la décision vaut pour chaque fichier de même nom
/// à l'intérieur) ; « Garder les deux » crée « nom (2) ».
fn plan_paste(src: &Path, dest_dir: &Path, act: Act, reserved: &mut std::collections::HashSet<String>, out: &mut Vec<PasteOp>, merged: &mut Vec<PathBuf>, replaced: &mut Vec<PathBuf>) {
    let Some(name) = src.file_name().map(|n| n.to_string_lossy().into_owned()) else { return };
    let target = dest_dir.join(&name);
    let key = target.to_string_lossy().to_lowercase();
    if !target.exists() && !reserved.contains(&key) {
        reserved.insert(key);
        out.push((src.to_string_lossy().into_owned(), dest_dir.to_string_lossy().into_owned(), None));
        return;
    }
    // Deux dossiers du même nom : « Fusionner » (remplacer / garder l'existant) ; « Garder les deux » = « nom (2) »
    // (avant 1.21.0, il fusionnait aussi et dupliquait chaque fichier en « fichier (2) » à l'intérieur)
    if src.is_dir() && target.is_dir() && act != Act::Both {
        merged.push(src.to_path_buf());
        if let Ok(rd) = fs::read_dir(src) {
            for child in rd.flatten() {
                plan_paste(&child.path(), &target, act, reserved, out, merged, replaced);
            }
        }
        return;
    }
    // Un fichier face à un dossier (ou l'inverse) ne se remplace jamais : on garde les deux
    let act = if src.is_dir() != target.is_dir() && act == Act::Replace { Act::Both } else { act };
    match act {
        Act::Skip => {}
        Act::Replace => {
            reserved.insert(key);
            if target.exists() {
                replaced.push(target.clone()); // le fichier remplacé passe d'abord à la Corbeille : on peut le récupérer
            }
            out.push((src.to_string_lossy().into_owned(), dest_dir.to_string_lossy().into_owned(), None));
        }
        Act::Both => {
            let (stem, ext) = match name.rfind('.') {
                Some(i) if i > 0 && !src.is_dir() => (name[..i].to_string(), name[i..].to_string()),
                _ => (name.clone(), String::new()),
            };
            let free = (2..)
                .map(|n| format!("{stem} ({n}){ext}"))
                .find(|c| {
                    let k = dest_dir.join(c).to_string_lossy().to_lowercase();
                    !dest_dir.join(c).exists() && !reserved.contains(&k)
                })
                .unwrap_or_else(|| name.clone());
            reserved.insert(dest_dir.join(&free).to_string_lossy().to_lowercase());
            out.push((src.to_string_lossy().into_owned(), dest_dir.to_string_lossy().into_owned(), Some(free)));
        }
    }
}

/// Copie dans le dossier d'origine : « fichier - Copie.txt », « fichier - Copie (2).txt »… comme l'Explorateur.
fn copy_name(dest: &Path, src: &Path, reserved: &mut std::collections::HashSet<String>) -> String {
    let name = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 && !src.is_dir() => (name[..i].to_string(), name[i..].to_string()),
        _ => (name.clone(), String::new()),
    };
    for n in 1.. {
        let cand = if n == 1 { format!("{stem} - Copie{ext}") } else { format!("{stem} - Copie ({n}){ext}") };
        let key = dest.join(&cand).to_string_lossy().to_lowercase();
        if !dest.join(&cand).exists() && !reserved.contains(&key) {
            reserved.insert(key);
            return cand;
        }
    }
    name
}

/// Dossiers sources devenus vides après un déplacement fusionné : supprimés (du plus profond au plus haut), sans jamais toucher à un dossier non vide.
fn remove_empty_sources(dirs: &[PathBuf]) {
    fn rec(d: &Path) {
        if let Ok(rd) = fs::read_dir(d) {
            for e in rd.flatten() {
                if e.path().is_dir() {
                    rec(&e.path());
                }
            }
        }
        let _ = fs::remove_dir(d);
    }
    for d in dirs {
        rec(d);
    }
}

/// `inner` est-il `outer` lui-même ou un de ses sous-dossiers ? (sans tenir compte de la casse, comme Windows)
fn is_inside(inner: &Path, outer: &Path) -> bool {
    let norm = |p: &Path| p.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_lowercase();
    let (i, o) = (norm(inner), norm(outer));
    i == o || i.starts_with(&format!("{o}\\"))
}

/// Résultat d'un collage : de quoi sélectionner, et de quoi l'annuler exactement (Ctrl+Z).
#[derive(Serialize, Default)]
struct PasteOut {
    /// Éléments du dossier de destination créés ou modifiés (nouveaux, remplacés, dossiers fusionnés) ; jamais les ignorés.
    items: Vec<String>,
    /// Chaque copie / déplacement fait : (source, chemin final). Pour un dossier fusionné : ses éléments, un par un.
    ops: Vec<(String, String)>,
    /// Chemins finals dont l'ancienne version est partie à la Corbeille (« Remplacer »).
    replaced: Vec<String>,
}

/// Colle (copie ou déplace) des éléments dans `dest` avec le moteur de copie de Kane (progression, annulation, Corbeille pour les remplacés).
/// `decisions` : pour chaque nom déjà présent dans `dest`, « replace », « skip » ou « both » (choix faits dans Kane, voir `paste_conflicts`).
/// Jusqu'en 1.21.0, le résultat comptait aussi les éléments ignorés et le contenu d'origine des dossiers fusionnés :
/// Ctrl+Z envoyait alors à la Corbeille des fichiers qui étaient là avant le collage.
#[cfg(windows)]
#[tauri::command]
async fn paste(window: WebviewWindow, paths: Vec<String>, dest: String, cut: bool, decisions: Option<std::collections::HashMap<String, String>>) -> Result<PasteOut, String> {
    let dest_for_plan = dest.clone();
    let decisions = decisions.unwrap_or_default();
    let (ops, merged, replaced, tops, skipped) = blocking(move || -> Result<_, String> {
        let dest_path = PathBuf::from(&dest_for_plan);
        let same = |p: &Path| p.parent().map(|x| x.to_string_lossy().trim_end_matches('\\').eq_ignore_ascii_case(dest_path.to_string_lossy().trim_end_matches('\\'))).unwrap_or(false);
        let mut todo = Vec::new();
        for p in paths {
            let src = PathBuf::from(&p);
            let name = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if !src.exists() {
                return Err(format!("« {name} » n'existe plus"));
            }
            if cut && same(&src) {
                continue; // déjà au bon endroit
            }
            if src.is_dir() && is_inside(&dest_path, &src) {
                return Err(format!("Impossible de placer « {name} » dans lui-même"));
            }
            todo.push(p);
        }
        if todo.is_empty() {
            return Ok((Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()));
        }
        if !dest_path.is_dir() {
            return Err(format!("Le dossier « {dest_for_plan} » n'existe plus"));
        }
        // Plan : chaque élément avec la décision prise pour lui (nom libre, remplacement, ignoré, fusion de dossiers)
        let (mut ops, mut merged, mut reserved, mut replaced, mut tops) = (Vec::new(), Vec::new(), std::collections::HashSet::new(), Vec::new(), Vec::new());
        let mut skipped = Vec::new();
        for p in &todo {
            let src = PathBuf::from(p);
            if !cut && same(&src) {
                ops.push((p.clone(), dest_for_plan.clone(), Some(copy_name(&dest_path, &src, &mut reserved))));
                continue;
            }
            let name = src.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
            let act = match decisions.get(&name).map(String::as_str) {
                Some("replace") => Act::Replace,
                Some("both") => Act::Both,
                _ => Act::Skip, // sans décision : on ne touche à rien
            };
            let (m0, o0) = (merged.len(), ops.len());
            plan_paste(&src, &dest_path, act, &mut reserved, &mut ops, &mut merged, &mut replaced);
            if ops.len() == o0 && skipped.len() < 100 {
                skipped.push(p.clone());
            }
            if merged.get(m0) == Some(&src) {
                tops.push(dest_path.join(src.file_name().unwrap_or_default())); // dossier fusionné : il reçoit des éléments
            }
        }
        Ok((ops, merged, replaced, tops, skipped))
    })
    .await??;
    let dest_path = PathBuf::from(&dest);
    if ops.is_empty() {
        if !skipped.is_empty() {
            let _ = window.emit("copy-history", serde_json::json!({ "move": cut, "dest": dest, "skipped": skipped, "copied": 0 }));
        }
        return Ok(PasteOut::default());
    }
    let finals: Vec<(String, PathBuf, bool)> = ops
        .iter()
        .map(|(src, dir, name)| {
            let n = name.clone().unwrap_or_else(|| Path::new(src).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
            (src.clone(), Path::new(dir).join(n), Path::new(dir) == dest_path.as_path())
        })
        .collect();
    // Fichiers remplacés : envoyés d'abord à la Corbeille (récupérables), jamais écrasés définitivement
    if !replaced.is_empty() {
        let list: Vec<String> = replaced.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        if shell_file_op(&window, win::Op::Recycle, list, None, false).await? {
            return Err("Opération annulée".into());
        }
    }
    let (app, label) = (window.app_handle().clone(), window.label().to_string());
    let outcome = blocking(move || {
        let emit_app = app.clone();
        let emit_label = label.clone();
        let out = copyeng::run(&ops, cut, &mut |p: &copyeng::Progress| {
            let _ = emit_app.emit_to(
                emit_label.as_str(),
                "copy-progress",
                serde_json::json!({ "phase": "run", "move": cut, "total": p.total, "done": p.done, "file": p.file, "filesDone": p.files_done, "filesTotal": p.files_total, "bps": p.bps }),
            );
        });
        if cut && !out.cancelled {
            remove_empty_sources(&merged);
        }
        if out.shown {
            let _ = app.emit_to(label.as_str(), "copy-progress", serde_json::json!({ "phase": "done" }));
        }
        if !out.failed.is_empty() || out.cancelled {
            let first: Vec<&String> = out.failed.iter().take(4).collect();
            let _ = app.emit_to(label.as_str(), "copy-issues", serde_json::json!({ "failed": first, "count": out.failed.len(), "cancelled": out.cancelled, "move": cut }));
        }
        emit_copy_history(&app, &label, &dest, cut, &skipped, &out);
        out
    })
    .await?;
    // Ce qui existe vraiment à l'arrivée (une copie en échec ou interrompue n'y est pas)
    let mut out = PasteOut::default();
    let replaced_set: std::collections::HashSet<String> = replaced.iter().map(|p| p.to_string_lossy().to_lowercase()).collect();
    for (src, fin, top) in &finals {
        if !fin.exists() {
            continue;
        }
        let f = fin.to_string_lossy().into_owned();
        if replaced_set.contains(&f.to_lowercase()) {
            out.replaced.push(f.clone());
        }
        if *top {
            out.items.push(f.clone());
        }
        out.ops.push((src.clone(), f));
    }
    for t in tops {
        let t = t.to_string_lossy().into_owned();
        if !out.items.iter().any(|i| i.eq_ignore_ascii_case(&t)) {
            out.items.push(t);
        }
    }
    if outcome.cancelled && out.ops.is_empty() {
        return Err("Opération annulée".into());
    }
    Ok(out)
}

#[cfg(windows)]
fn emit_copy_history(app: &tauri::AppHandle, label: &str, dest: &str, cut: bool, skipped: &[String], out: &copyeng::Outcome) {
    let _ = app.emit_to(label, "copy-history", serde_json::json!({
        "move": cut, "dest": dest, "copied": out.copied, "files": out.files,
        "failed": out.failed.iter().take(100).collect::<Vec<_>>(), "failedCount": out.failed.len(),
        "pending": out.pending, "pendingCount": out.pending_count, "cancelled": out.cancelled, "skipped": skipped,
    }));
}

#[cfg(windows)]
#[tauri::command]
async fn copy_retry(window: WebviewWindow, pairs: Vec<(String, String)>, dest: String) -> Result<(), String> {
    if pairs.len() > 500 || !Path::new(&dest).is_absolute() {
        return Err("Liste de reprise invalide.".into());
    }
    let (app, label) = (window.app_handle().clone(), window.label().to_string());
    blocking(move || {
        let mut ops = Vec::new();
        let mut skipped = Vec::new();
        for (src, target) in pairs {
            let f = Path::new(&src);
            let t = Path::new(&target);
            let (Some(parent), Some(name)) = (t.parent(), t.file_name()) else { continue };
            if !f.is_absolute() || !is_inside(t, Path::new(&dest)) || t.exists() || f.is_dir() {
                skipped.push(src);
                continue;
            }
            ops.push((src, parent.to_string_lossy().into_owned(), Some(name.to_string_lossy().into_owned())));
        }
        let result = copyeng::run(&ops, false, &mut |p| {
            let _ = app.emit_to(label.as_str(), "copy-progress", serde_json::json!({
                "phase": "run", "move": false, "total": p.total, "done": p.done, "file": p.file,
                "filesDone": p.files_done, "filesTotal": p.files_total, "bps": p.bps,
            }));
        });
        if result.shown {
            let _ = app.emit_to(label.as_str(), "copy-progress", serde_json::json!({ "phase": "done" }));
        }
        emit_copy_history(&app, &label, &dest, false, &skipped, &result);
    }).await
}

/// Annule un déplacement : chaque élément (chemin actuel, chemin d'origine) retourne exactement à sa place et sous son nom,
/// même s'il avait été renommé « (2) » ou si son dossier d'origine a disparu (dossier fusionné vidé). Autre disque : copie puis suppression.
#[cfg(windows)]
#[tauri::command]
async fn undo_moves(window: WebviewWindow, pairs: Vec<(String, String)>) -> Result<Vec<String>, String> {
    let (app, label) = (window.app_handle().clone(), window.label().to_string());
    blocking(move || {
        let mut ops = Vec::new();
        let mut failed = Vec::new();
        for (cur, orig) in &pairs {
            let (o, c) = (Path::new(orig), Path::new(cur));
            let (Some(parent), Some(name)) = (o.parent(), o.file_name()) else { continue };
            if !c.exists() {
                continue;
            }
            if o.exists() && !orig.eq_ignore_ascii_case(cur) {
                failed.push(name.to_string_lossy().into_owned()); // la place d'origine est reprise : on ne l'écrase pas
                continue;
            }
            if fs::create_dir_all(parent).is_err() {
                failed.push(name.to_string_lossy().into_owned());
                continue;
            }
            ops.push((cur.clone(), parent.to_string_lossy().into_owned(), Some(name.to_string_lossy().into_owned())));
        }
        let res = copyeng::run(&ops, true, &mut |p: &copyeng::Progress| {
            let _ = app.emit_to(
                label.as_str(),
                "copy-progress",
                serde_json::json!({ "phase": "run", "move": true, "total": p.total, "done": p.done, "file": p.file, "filesDone": p.files_done, "filesTotal": p.files_total, "bps": p.bps }),
            );
        });
        if res.shown {
            let _ = app.emit_to(label.as_str(), "copy-progress", serde_json::json!({ "phase": "done" }));
        }
        // (les dossiers fusionnés à l'arrivée existaient avant le déplacement : ils restent)
        failed.extend(res.failed);
        failed
    })
    .await
}

/// Surveille le dossier affiché par une fenêtre : lui envoie « dir-changed » quand il change.
/// Hors du fil principal (un lecteur réseau lent ne fige rien), et au plus un signal toutes les 400 ms :
/// une copie de milliers de fichiers ne noie plus l'interface sous les messages.
#[tauri::command]
async fn watch_dir(app: tauri::AppHandle, window: WebviewWindow, path: Option<String>, slot: Option<u32>) -> Result<(), String> {
    let label = window.label().to_string();
    blocking(move || watch_dir_sync(app, label, path, slot.unwrap_or(0))).await?
}

/// `slot` : 0 = dossier du panneau actif, 1 = celui de l'autre panneau (double panneau, 1.23.0).
fn watch_dir_sync(app: tauri::AppHandle, label: String, path: Option<String>, slot: u32) -> Result<(), String> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    let state = app.state::<WatchState>();
    let key = if slot == 0 { label.clone() } else { format!("{label}#{slot}") };
    let old = state.0.lock().map_err(err)?.remove(&key); // arrête l'ancienne surveillance de cette fenêtre
    drop(old); // (hors du verrou : l'arrêt d'un observateur peut prendre un instant)
    let Some(path) = path else { return Ok(()) };
    let target = path.clone();
    let dest = label.clone();
    let emitter = app.clone();
    let pending = Arc::new(AtomicBool::new(false));
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        if matches!(ev.kind, notify::EventKind::Access(_)) || pending.swap(true, Ordering::AcqRel) {
            return; // un signal est déjà prévu : il couvrira aussi ce changement
        }
        let (app, dest, target, pending) = (emitter.clone(), dest.clone(), target.clone(), pending.clone());
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(400));
            pending.store(false, Ordering::Release);
            let _ = app.emit_to(dest.as_str(), "dir-changed", &target);
        });
    })
    .map_err(err)?;
    watcher.watch(Path::new(&path), RecursiveMode::NonRecursive).map_err(err)?;
    state.0.lock().map_err(err)?.insert(key, watcher);
    Ok(())
}

fn open_window(app: &tauri::AppHandle, path: &str) -> Result<(), String> {
    open_window_select(app, path, None)
}

/* ---------- Naissance des fenêtres : pleine vitesse et journal de démarrage ---------- */

/// Fenêtres en cours de création : tant qu'il y en a, Kane ne repasse pas en mode économe
/// (la liste des fenêtres de Tauri est encore vide pendant la création, `schedule_idle` s'y trompait).
static CREATING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
/// Début du processus et, par fenêtre, début / fin de sa création (ms depuis 1970) : lus par `startup_report`.
static PROCESS_START: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
static WINDOW_BUILDS: Mutex<Vec<(String, u64, u64)>> = Mutex::new(Vec::new());
/// Première fenêtre du processus : son temps compte depuis le lancement.
static FIRST_WINDOW: std::sync::OnceLock<String> = std::sync::OnceLock::new();
const STARTUP_LOG_LINES: usize = 60;

fn now_ms() -> u64 {
    millis(Ok(SystemTime::now()))
}

/// Crée une fenêtre à pleine vitesse : le mode économe (arrière-plan) est coupé AVANT la création,
/// sinon WebView2 démarrait sur les cœurs lents à priorité réduite.
fn build_window(label: &str, build: impl FnOnce() -> tauri::Result<WebviewWindow>) -> Result<WebviewWindow, String> {
    use std::sync::atomic::Ordering;
    CREATING.fetch_add(1, Ordering::SeqCst);
    let _ = FIRST_WINDOW.set(label.to_string());
    #[cfg(windows)]
    win::eco_mode(false);
    let begin = now_ms();
    let w = build();
    CREATING.fetch_sub(1, Ordering::SeqCst);
    #[cfg(windows)]
    if let Ok(ref win) = w {
        if let Ok(h) = win.hwnd() {
            win::apply_window_glass(h, true, None);
        }
    }
    if let Ok(mut b) = WINDOW_BUILDS.lock() {
        b.retain(|(l, _, _)| l != label);
        b.push((label.to_string(), begin, now_ms()));
        let len = b.len();
        if len > 20 {
            b.drain(..len - 20);
        }
    }
    w.map_err(err)
}

fn startup_log_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path().app_local_data_dir().ok().map(|d| d.join("demarrage.log"))
}

/// La page a affiché son premier contenu : une ligne dans demarrage.log (60 dernières gardées).
/// Première fenêtre : temps compté depuis le lancement du processus ; les suivantes : depuis leur création.
#[tauri::command]
fn startup_report(app: tauri::AppHandle, window: WebviewWindow, page_start: u64, dom_ready: u64, content: u64, retries: u32, when: String) {
    let label = window.label().to_string();
    let build = WINDOW_BUILDS.lock().ok().and_then(|b| b.iter().find(|(l, _, _)| *l == label).cloned());
    let process = PROCESS_START.get().copied();
    let first = FIRST_WINDOW.get().is_some_and(|l| *l == label);
    let d = |a: u64, b: u64| b.saturating_sub(a);
    let mut parts = Vec::new();
    let origin = match (first, process, &build) {
        // (une page rechargée bien plus tard n'est plus un « démarrage »)
        (true, Some(p), Some((_, begin, _))) if begin.saturating_sub(p) < 60_000 && page_start.saturating_sub(p) < 60_000 => {
            parts.push(format!("lancement → création {} ms", d(p, *begin)));
            p
        }
        (_, _, Some((_, begin, _))) => *begin,
        _ => page_start,
    };
    if let Some((_, begin, end)) = &build {
        parts.push(format!("création fenêtre {} ms", d(*begin, *end)));
        // Page lancée avant la fin de la création : ses premiers appels peuvent arriver avant l'enregistrement de la fenêtre
        parts.push(if page_start < *end {
            format!("page lancée {} ms avant la fin de la création", end - page_start)
        } else {
            format!("WebView2 → page {} ms", page_start - end)
        });
    }
    parts.push(format!("page → prête {} ms", d(page_start, dom_ready)));
    parts.push(format!("→ contenu {} ms", d(dom_ready, content)));
    if retries > 0 {
        parts.push(format!("appels retentés {retries}"));
    }
    let line = format!("{when}  {:<6} TOTAL {:>6} ms  |  {}", if first { "1re" } else { "autre" }, d(origin, content), parts.join("  |  "));
    append_startup_log(&app, line);
}

/// Ajoute une ligne à demarrage.log (60 dernières gardées), sur un fil à part.
fn append_startup_log(app: &tauri::AppHandle, line: String) {
    let Some(path) = startup_log_path(app) else { return };
    std::thread::spawn(move || {
        static WRITE: Mutex<()> = Mutex::new(());
        let _w = WRITE.lock();
        let mut lines: Vec<String> = fs::read_to_string(&path).map(|t| t.lines().map(String::from).collect()).unwrap_or_default();
        lines.push(line);
        let start = lines.len().saturating_sub(STARTUP_LOG_LINES);
        if let Some(dir) = path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(&path, lines[start..].join("\r\n") + "\r\n");
    });
}

fn log_time() -> String {
    chrono_like_now()
}

/// Date et heure locales « jj/mm/aaaa hh:mm:ss » (sans dépendance) : via l'heure locale de Windows.
#[cfg(windows)]
fn chrono_like_now() -> String {
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!("{:02}/{:02}/{} {:02}:{:02}:{:02}", t.wDay, t.wMonth, t.wYear, t.wHour, t.wMinute, t.wSecond)
}
#[cfg(not(windows))]
fn chrono_like_now() -> String {
    format!("{}", now_ms() / 1000)
}

/// Incident noté par la page (blocage, affichage qui tarde, appel refusé…) : une ligne dans demarrage.log.
#[tauri::command]
async fn diag_note(app: tauri::AppHandle, window: WebviewWindow, text: String) {
    let text: String = text.chars().filter(|c| !c.is_control()).take(400).collect();
    append_startup_log(&app, format!("{}  !      {}  [{}]", log_time(), text, window.label()));
}

/// Tests seulement (version de développement) : bloque le fil principal pendant `ms` millisecondes.
#[cfg(debug_assertions)]
#[tauri::command]
fn debug_block_main(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}
#[cfg(not(debug_assertions))]
#[tauri::command]
fn debug_block_main(_ms: u64) {}

/// Ce que fait le fil principal en ce moment (commande de la page ou évènement de fenêtre) : nommé par la surveillance
/// en cas de blocage (1.25.0). Une pile (1.25.3) : pendant un glisser ou un menu Windows, la boucle de messages de
/// Windows traite d'autres commandes, qui ne doivent pas effacer la tâche en cours.
static MAIN_TASK: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn main_task<T>(name: impl Into<String>, f: impl FnOnce() -> T) -> T {
    let depth = MAIN_TASK.lock().map(|mut t| {
        t.push(name.into());
        t.len()
    });
    let out = f();
    if let (Ok(mut t), Ok(d)) = (MAIN_TASK.lock(), depth) {
        t.truncate(d - 1);
    }
    out
}

/// Nom lisible d'une fonction Windows exécutée sur le fil principal (`on_main`), d'après le type de la fermeture.
fn main_fn_name(type_name: &str) -> String {
    let f = type_name.split("::").filter(|s| !s.starts_with('{') && !s.is_empty()).last().unwrap_or("?");
    match f {
        "start_drag" | "start_drag_inner" => "glisser des fichiers vers une autre fenêtre".into(),
        "shell_menu" | "context_menu" => "menu Windows (Plus d'options)".into(),
        "open_with" => "boîte « Ouvrir avec »".into(),
        "net_login" => "boîte « Identifiants réseau »".into(),
        "net_map" => "boîte « Connecter un lecteur réseau »".into(),
        "properties" => "Propriétés de Windows".into(),
        "native_preview_show" => "aperçu Windows d'un document (module d'aperçu)".into(),
        f if f.starts_with("clipboard") => format!("presse-papiers ({f})"),
        f => f.to_string(),
    }
}

/// Fenêtres modales de Windows : elles font tourner leur propre boucle de messages (Kane reste réactif),
/// mais retardent les signaux de la surveillance tant qu'elles sont ouvertes. Ce n'est pas un blocage.
fn is_modal_task(name: &str) -> bool {
    name.starts_with("glisser") || name.starts_with("menu Windows") || name.starts_with("boîte") || name.starts_with("Propriétés")
}

/// Au moins une fenêtre Kane est-elle visible à l'écran ? (en mode arrière-plan, `main` reste garée invisible).
fn any_visible_window(app: &tauri::AppHandle) -> bool {
    app.webview_windows().values().any(|w| w.is_visible().unwrap_or(false))
}

/// Toutes les commandes de la page passent ici (sur le fil principal ; les commandes « async » repartent aussitôt).
fn tracked<R: tauri::Runtime>(h: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let name = format!("commande {}", invoke.message.command());
        main_task(name, || h(invoke))
    }
}

/// Surveillance du fil principal (fenêtres, appels synchrones) : s'il ne répond plus pendant plus de 2 s,
/// la durée du blocage est notée dans demarrage.log quand il reprend (ou toutes les 30 s s'il reste bloqué).
fn start_main_thread_watchdog(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        if !any_visible_window(&app) {
            std::thread::sleep(Duration::from_secs(4));
            continue;
        }
        std::thread::sleep(Duration::from_millis(1000));
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let sent = Instant::now();
        if app.run_on_main_thread(move || { let _ = tx.send(()); }).is_err() {
            return;
        }
        if rx.recv_timeout(Duration::from_millis(2000)).is_ok() {
            continue;
        }
        let windows = app.webview_windows().len();
        // Ce que faisait le fil principal à ce moment-là (sinon : WebView2 ou Windows lui-même)
        let stack = MAIN_TASK.lock().map(|t| t.clone()).unwrap_or_default();
        if stack.iter().any(|n| is_modal_task(n)) {
            // Glisser ou menu Windows ouvert : Kane reste réactif, la surveillance attend sa fin sans rien noter
            let _ = rx.recv();
            continue;
        }
        let doing = stack.first().map(|n| format!(" pendant « {n} »")).unwrap_or_else(|| " (hors des commandes de Kane : WebView2 ou Windows)".into());
        loop {
            match rx.recv_timeout(Duration::from_secs(30)) {
                Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                Err(_) => append_startup_log(&app, format!("{}  !      fil principal de Kane toujours bloqué ({} s, {windows} fenêtre(s)){doing}", log_time(), sent.elapsed().as_secs())),
            }
        }
        append_startup_log(&app, format!("{}  !      fil principal de Kane bloqué {:.1} s ({windows} fenêtre(s)){doing}", log_time(), sent.elapsed().as_secs_f32()));
    });
}

/// Chemin du journal de démarrage (créé vide s'il n'existe pas encore) : ouvert depuis le menu du logo.
#[tauri::command]
fn startup_log(app: tauri::AppHandle) -> Result<String, String> {
    let path = startup_log_path(&app).ok_or("Dossier de Kane introuvable")?;
    if !path.exists() {
        if let Some(dir) = path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(&path, "Journal de démarrage de Kane Explorer (une ligne par fenêtre ouverte)\r\n");
    }
    Ok(path.to_string_lossy().into_owned())
}

fn open_window_select(app: &tauri::AppHandle, path: &str, select: Option<&str>) -> Result<(), String> {
    start_ui_threads(app);
    let label = format!("w{}", SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    let start = serde_json::to_string(path).map_err(err)?;
    let sel = serde_json::to_string(&select).map_err(err)?;
    let w = build_window(&label.clone(), || {
        tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::App("index.html".into()))
            .title("Kane Explorer")
            .inner_size(1200.0, 760.0)
            .min_inner_size(720.0, 480.0)
            .decorations(false)
            .transparent(true)
            .initialization_script(format!("window.__KANE_START__ = {start}; window.__KANE_SELECT__ = {sel};"))
            .build()
    })?;
    let _ = w.set_focus();
    Ok(())
}

/// Fenêtre principale (celle qui mémorise les onglets) : créée à la demande, au démarrage normal ou au premier appel en mode arrière-plan.
/// Si elle existe déjà (visible ou garée en arrière-plan), elle passe devant instantanément (< 10 ms). `launch` : dossier à ouvrir.
fn ensure_main_window(app: &tauri::AppHandle, launch: Option<String>, select: Option<String>) -> Result<(), String> {
    start_ui_threads(app);
    #[cfg(windows)]
    win::eco_mode(false);
    if let Some(w) = app.get_webview_window("main") {
        let was_visible = w.is_visible().unwrap_or(false);
        let _ = w.show();
        let _ = w.unminimize();
        #[cfg(windows)]
        if let Ok(h) = w.hwnd() {
            win::raise(h, true);
        }
        let _ = w.set_focus();
        if !was_visible {
            let p = launch.unwrap_or_else(|| HOME_ARG.to_string());
            let _ = app.emit_to("main", "window-reopen", serde_json::json!({ "path": p, "select": select }));
        } else if let Some(p) = launch {
            let _ = app.emit_to("main", "open-here", serde_json::json!({ "path": p, "select": select }));
        }
        return Ok(());
    }
    // Une seule création à la fois (1.26.1).
    let Some(_claim) = MainClaim::take() else { return Ok(()) };
    if app.get_webview_window("main").is_some() {
        return Ok(());
    }
    if let Some(p) = launch.filter(|p| p != HOME_ARG) {
        if let Ok(mut l) = app.state::<LaunchPath>().0.lock() {
            *l = Some(p);
        }
    }
    let cfg = app.config().app.windows.first().cloned().ok_or("Fenêtre principale introuvable")?;
    let sel = serde_json::to_string(&select).map_err(err)?;
    let builder = tauri::WebviewWindowBuilder::from_config(app, &cfg).map_err(err)?;
    let w = build_window(&cfg.label, || builder.initialization_script(format!("window.__KANE_SELECT__ = {sel};")).build())?;
    fit_window(&w);
    let _ = w.set_focus();
    Ok(())
}

/// Fenêtre principale en cours de création (1.26.1) : réservée par `ensure_main_window`, libérée à la fin (même en cas d'échec).
static MAIN_CREATING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
struct MainClaim;
impl MainClaim {
    fn take() -> Option<MainClaim> {
        use std::sync::atomic::Ordering;
        MAIN_CREATING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).ok().map(|_| MainClaim)
    }
}
impl Drop for MainClaim {
    fn drop(&mut self) {
        MAIN_CREATING.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Remet une demande d'ouverture externe (Windows + E, double-clic Bureau, « Afficher dans le dossier », gardien) :
/// - Si aucune fenêtre Kane n'est visible : réveille la fenêtre principale garée (< 10 ms) ou la crée.
/// - Si une fenêtre est déjà visible : ouvre un nouvel onglet dedans (instantané, sauf si `force_new_window` = Windows + E / `--new-window`).
fn deliver_open_request(app: &tauri::AppHandle, path: &str, select: Option<&str>, force_new_window: bool) {
    static GATE: Mutex<()> = Mutex::new(());
    let _gate = GATE.lock().unwrap_or_else(|e| e.into_inner());
    let t0 = Instant::now();
    while (MAIN_CREATING.load(std::sync::atomic::Ordering::SeqCst) || CREATING.load(std::sync::atomic::Ordering::SeqCst) > 0) && t0.elapsed() < Duration::from_secs(20) {
        std::thread::sleep(Duration::from_millis(20));
    }
    #[cfg(windows)]
    win::eco_mode(false);

    let visible_target = app
        .webview_windows()
        .into_iter()
        .filter(|(_, w)| w.is_visible().unwrap_or(false))
        .find(|(_, w)| w.is_focused().unwrap_or(false))
        .map(|(l, _)| l)
        .or_else(|| {
            app.get_webview_window("main")
                .filter(|w| w.is_visible().unwrap_or(false))
                .map(|_| "main".to_string())
        })
        .or_else(|| {
            app.webview_windows()
                .into_iter()
                .find(|(_, w)| w.is_visible().unwrap_or(false))
                .map(|(l, _)| l)
        });

    if let Some(label) = visible_target {
        if force_new_window {
            // Si la fenêtre principale était garée pendant qu'une fenêtre secondaire restait ouverte, on la réveille d'abord
            if label != "main" {
                if let Some(main_w) = app.get_webview_window("main") {
                    if !main_w.is_visible().unwrap_or(false) {
                        let _ = ensure_main_window(app, Some(path.to_string()), select.map(String::from));
                        return;
                    }
                }
            }
            let _ = open_window_select(app, path, select);
        } else {
            if let Some(w) = app.get_webview_window(&label) {
                let _ = w.show();
                let _ = w.unminimize();
                #[cfg(windows)]
                if let Ok(hwnd) = w.hwnd() {
                    win::raise(hwnd, true);
                }
                let _ = w.set_focus();
            }
            let _ = app.emit_to(label.as_str(), "open-here", serde_json::json!({ "path": path, "select": select }));
        }
    } else {
        let _ = ensure_main_window(app, Some(path.to_string()), select.map(String::from));
    }
}

#[allow(dead_code)]
fn show_path(app: &tauri::AppHandle, path: &str, select: Option<&str>) {
    deliver_open_request(app, path, select, path == HOME_ARG && select.is_none());
}

/// Fenêtre par défaut haute (1200×1190) : réduite si l'écran est plus petit, puis recentrée.
fn fit_window(w: &WebviewWindow) {
    if let (Ok(Some(m)), Ok(size)) = (w.current_monitor(), w.inner_size()) {
        let s = m.scale_factor();
        let (mw, mh) = (m.size().width as f64 / s, m.size().height as f64 / s);
        let (ww, wh) = (size.width as f64 / s, size.height as f64 / s);
        let (nw, nh) = (ww.min(mw - 40.0), wh.min(mh - 110.0));
        if nw < ww || nh < wh {
            let _ = w.set_size(tauri::LogicalSize::new(nw, nh));
            let _ = w.center();
        }
    }
}

/// Tout ce qui ne sert que lorsqu'une fenêtre est ouverte (droits d'aperçu des lecteurs, surveillance du réseau et des lecteurs, touches de secours),
/// démarré une seule fois : le processus en arrière-plan sans fenêtre n'en lance rien.
fn start_ui_threads(app: &tauri::AppHandle) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // Autorise l'aperçu (images, vidéos, PDF) sur tous les lecteurs (en parallèle : un lecteur réseau lent ne retarde pas C:\ ou D:\)
        let letters = drive_letters();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        for root in letters {
            let handle = app.clone();
            let tx = done_tx.clone();
            std::thread::spawn(move || {
                let _ = handle.asset_protocol_scope().allow_directory(&root, true);
                let _ = tx.send(());
            });
        }
        drop(done_tx);
        let deadline = Instant::now() + std::time::Duration::from_millis(250);
        while let Some(rem) = deadline.checked_duration_since(Instant::now()) {
            if done_rx.recv_timeout(rem).is_err() {
                break;
            }
        }
        #[cfg(windows)]
        {
            // Réseau : prévient les fenêtres quand une carte est branchée, débranchée, activée...
            let handle = app.clone();
            std::thread::spawn(move || {
                let mut last = win::network_signature();
                loop {
                    if !any_visible_window(&handle) {
                        std::thread::sleep(std::time::Duration::from_secs(4));
                        continue;
                    }
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    let now = win::network_signature();
                    if now != last {
                        last = now;
                        let _ = handle.emit("network-changed", ());
                    }
                }
            });
            // Secours (même si l'affichage est figé) : Ctrl+Maj+F5 recharge la fenêtre, Ctrl+Maj+F12 redémarre Kane.
            // RegisterHotKey, actif seulement quand une fenêtre de Kane a le focus (on_window_event → Focused).
            let handle = app.clone();
            win::start_hotkeys(move |which, hwnd| {
                if which == 2 {
                    restart_now(&handle);
                }
                for w in handle.webview_windows().values() {
                    if w.hwnd().map(|h| h.0 as isize == hwnd).unwrap_or(false) {
                        let _ = w.reload();
                    }
                }
            });
            // Lecteurs : prévient les fenêtres quand une clé USB, un disque... est branché ou retiré
            let handle = app.clone();
            std::thread::spawn(move || {
                use windows::Win32::Storage::FileSystem::GetLogicalDrives;
                let mut last = unsafe { GetLogicalDrives() };
                loop {
                    if !any_visible_window(&handle) {
                        std::thread::sleep(std::time::Duration::from_secs(4));
                        continue;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(500));
                    let now = unsafe { GetLogicalDrives() };
                    if now != last {
                        last = now;
                        let scope = handle.asset_protocol_scope();
                        for root in drive_roots() {
                            let _ = scope.allow_directory(&root, true);
                        }
                        let _ = handle.emit("drives-changed", ());
                    }
                }
            });
        }
    });
}

/* ---------- Kane en arrière-plan (lancé avec Windows, sans fenêtre) ---------- */

static BACKGROUND_ON: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static FORCE_EXIT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const SETTINGS_KEY: &str = r"Software\Kane Explorer";

#[cfg(windows)]
fn background_registered() -> bool {
    win::reg_get(RUN_KEY, Some("KaneExplorer")).is_some()
}
#[cfg(not(windows))]
fn background_registered() -> bool {
    false
}

/// Kane est-il lancé avec Windows et gardé en mémoire (sans fenêtre) pour remplacer l'Explorateur à tout moment ?
#[tauri::command]
fn background_status() -> bool {
    background_registered()
}

/// Active / désactive le lancement avec Windows en arrière-plan (clé « Run » de l'utilisateur, aucun droit administrateur).
#[tauri::command]
fn set_background(on: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        if on {
            let exe = std::env::current_exe().map_err(err)?;
            win::reg_set(RUN_KEY, Some("KaneExplorer"), &format!("\"{}\" --background", exe.to_string_lossy())).map_err(err)?;
        } else {
            win::reg_delete_value(RUN_KEY, Some("KaneExplorer"));
        }
    }
    BACKGROUND_ON.store(on, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

/// Quitte complètement Kane Explorer (même lorsque le mode arrière-plan est activé).
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    FORCE_EXIT.store(true, std::sync::atomic::Ordering::SeqCst);
    app.exit(0);
}

/// Plus aucune fenêtre visible : après un court délai, le processus passe en mode économe (EcoQoS).
fn schedule_idle(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(2500));
        // (une fenêtre en cours de création n'est pas encore visible dans Tauri)
        if !any_visible_window(&app) && CREATING.load(std::sync::atomic::Ordering::SeqCst) == 0 {
            #[cfg(windows)]
            win::eco_mode(true);
        }
    });
}

/// Ouvre un dossier dans une nouvelle fenêtre Kane.
#[tauri::command]
async fn new_window(app: tauri::AppHandle, path: String) -> Result<(), String> {
    std::thread::spawn(move || open_window(&app, &path)).join().map_err(|_| "Fenêtre impossible à ouvrir".to_string())?
}

/* ---------- Mises à jour (GitHub Releases, paquets signés) ---------- */

#[derive(Serialize)]
struct UpdateInfo {
    current: String,
    version: Option<String>,
    notes: Option<String>,
}

/// Cherche une nouvelle version publiée sur GitHub.
#[tauri::command]
async fn check_update(app: tauri::AppHandle) -> Result<UpdateInfo, String> {
    use tauri_plugin_updater::UpdaterExt;
    let current = app.package_info().version.to_string();
    let update = app.updater().map_err(err)?.check().await.map_err(err)?;
    Ok(UpdateInfo {
        current,
        version: update.as_ref().map(|u| u.version.clone()),
        notes: update.and_then(|u| u.body),
    })
}

/// Télécharge, vérifie la signature et installe la mise à jour, puis relance Kane.
#[tauri::command]
async fn install_update(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    let Some(update) = app.updater().map_err(err)?.check().await.map_err(err)? else {
        return Err("Kane Explorer est déjà à jour".into());
    };
    let progress = app.clone();
    let mut done: u64 = 0;
    update
        .download_and_install(
            move |chunk, total| {
                done += chunk as u64;
                if let Some(t) = total {
                    let _ = progress.emit("update-progress", (done * 100 / t.max(1)) as u32);
                }
            },
            || {},
        )
        .await
        .map_err(err)?;
    app.restart();
}

/* ---------- Remplacer l'Explorateur Windows (fenêtres ouvertes par d'autres programmes) ---------- */

static GUARD_ON: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);
/// Laisse passer une ouverture explicite de l'Explorateur Windows demandée par Kane (`open_in_windows_explorer`, `reveal_path`).
static BYPASS_GUARD_UNTIL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Active / désactive le remplacement des fenêtres de l'Explorateur Windows (Options). Mémorisé dans le registre :
/// le processus en arrière-plan (sans page web) le relit au démarrage.
#[tauri::command]
fn explorer_guard(on: bool) {
    GUARD_ON.store(on, std::sync::atomic::Ordering::Relaxed);
    #[cfg(windows)]
    {
        win::CLOAK_EXPLORER.store(on, std::sync::atomic::Ordering::Relaxed);
        let _ = win::reg_set(SETTINGS_KEY, Some("GuardExplorer"), if on { "1" } else { "0" });
    }
}

/// Emplacements système réservés à Windows (Panneau de configuration, Périphériques, Connexions réseau, Outils d'administration).
#[cfg(windows)]
fn is_windows_only_virtual(id: &str) -> bool {
    let guid = id.trim_start_matches("::").trim_matches(|c| c == '{' || c == '}').to_ascii_uppercase();
    let head = guid.split('\\').next().unwrap_or(&guid).trim_matches(|c| c == '{' || c == '}');
    matches!(
        head,
        "26EE0668-A00A-44D7-9371-BEB064C98683" // Panneau de configuration (catégories)
        | "21EC2020-3AEA-1069-A2DD-08002B30309D" // Panneau de configuration (tous les éléments)
        | "5399E694-6CE5-4D6C-8FCE-1D8870FDCBA0" // Panneau de configuration
        | "ED7BA470-8E54-465E-825C-99712043E01C" // Mode Dieu (toutes les tâches)
        | "A8A91A66-3A7D-4424-8D24-04E180695C7A" // Périphériques et imprimantes
        | "7007ACC7-3202-11D1-AAD2-00805FC1270E" // Connexions réseau
        | "D20EA4E1-3957-11D2-A40B-0C5020524153" // Outils d'administration
        | "7BE9D83C-A729-4D97-B5A7-1B7313C39E0A" // Programmes et fonctionnalités
    )
}

/// Une nouvelle fenêtre de l'Explorateur Windows (« Afficher dans le dossier » d'un navigateur ou d'un jeu, recherche Windows, Corbeille du Bureau…)
/// est masquée dès `EVENT_OBJECT_SHOW` (zéro flash visuel), lue en ~20-60 ms, fermée aussitôt et reprise dans Kane, élément sélectionné compris.
/// Le Panneau de configuration et les applets système restent à Windows et réapparaissent immédiatement.
#[cfg(windows)]
fn start_explorer_guard(app: tauri::AppHandle) {
    use std::collections::HashMap;
    use std::sync::atomic::Ordering;
    let (tx, rx) = std::sync::mpsc::channel::<(isize, bool)>();
    // Reprend aussi les fenêtres de dossiers de l'Explorateur déjà ouvertes si le gardien est actif au lancement
    let initial: Vec<isize> = if GUARD_ON.load(Ordering::Relaxed) {
        win::explorer_hwnds()
    } else {
        Vec::new()
    };
    win::watch_explorer_windows(tx.clone());
    for h in initial {
        let _ = tx.send((h, false));
    }
    std::thread::spawn(move || {
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        }
        // hwnd -> (tentatives, WS_EX_LAYERED ajouté par Kane)
        let mut pending: HashMap<isize, (u32, bool)> = HashMap::new();
        loop {
            // Au repos : le fil dort jusqu'à l'évènement suivant (aucun réveil, aucun CPU)
            let incoming = if pending.is_empty() {
                rx.recv().ok()
            } else {
                rx.recv_timeout(std::time::Duration::from_millis(20)).ok()
            };
            if let Some((h, added_layered)) = incoming {
                let bypassed = now_ms() < BYPASS_GUARD_UNTIL.load(Ordering::Relaxed);
                if !GUARD_ON.load(Ordering::Relaxed) || bypassed {
                    if added_layered {
                        win::uncloak_explorer_window(h, true);
                    }
                } else {
                    pending.entry(h).or_insert((0, added_layered));
                }
            }
            if !GUARD_ON.load(Ordering::Relaxed) {
                for (h, (_, added)) in pending.drain() {
                    if added {
                        win::uncloak_explorer_window(h, true);
                    }
                }
                continue;
            }
            let hwnds: Vec<isize> = pending.keys().copied().collect();
            for h in hwnds {
                let (attempt, added_layered) = {
                    let entry = pending.entry(h).or_insert((0, false));
                    entry.0 += 1;
                    *entry
                };
                let vid = win::explorer_virtual_id(h);
                if let Some(ref id) = vid {
                    if is_windows_only_virtual(id) {
                        pending.remove(&h);
                        if added_layered {
                            win::uncloak_explorer_window(h, true);
                        }
                        continue;
                    }
                }
                let location = win::explorer_location(h)
                    .or_else(|| (attempt >= 2).then(|| vid.as_deref().and_then(virtual_place)).flatten());
                match location {
                    // Laisse 2 cycles (40 ms, fenêtre invisible) à `SHOpenFolderAndSelectItems` pour renseigner `SelectedItems()`
                    Some((_, None)) if attempt < 3 => {}
                    Some((path, select)) => {
                        pending.remove(&h);
                        win::close_window(h);
                        deliver_open_request(&app, &path, select.as_deref(), false);
                    }
                    None if attempt > 45 => {
                        pending.remove(&h);
                        if added_layered {
                            win::uncloak_explorer_window(h, true);
                        }
                    }
                    None => {}
                }
            }
        }
    });
}

fn first_onedrive_dir() -> Option<PathBuf> {
    for var in ["OneDriveConsumer", "OneDriveCommercial", "OneDrive"] {
        if let Some(p) = std::env::var_os(var).map(PathBuf::from) {
            if p.is_dir() {
                return Some(p);
            }
        }
    }
    None
}

/// Emplacement virtuel de l'Explorateur (« ::{GUID} ») pris en charge par Kane.
fn virtual_place(id: &str) -> Option<(String, Option<String>)> {
    let raw = id.trim_start_matches("shell:").trim_start_matches("::");
    let head = raw.split('\\').next().unwrap_or(raw).trim_matches(|c| c == '{' || c == '}').to_ascii_uppercase();
    let dir_str = |opt: Option<PathBuf>| opt.map(|p| p.to_string_lossy().into_owned());
    let path = match head.as_str() {
        "F874310E-B6B7-47DC-BC84-B9E6B38F5903" // Accueil Windows 11
        | "679F85CB-0220-4080-B29B-5540CC05AAB6" // Accès rapide
        | "20D04FE0-3AEA-1069-A2D8-08002B30309D" // Ce PC
        | "031E4825-7B94-4DC3-B131-E946B44C8DD5" // Bibliothèques
        | "323CA680-C24D-4099-B94D-446DD2D7249E" => HOME_ARG.to_string(), // Favoris
        "645FF040-5081-101B-9F08-00AA002F954E" => "::trash".to_string(), // Corbeille
        "F02C1A0D-BE21-4350-88B0-7367FC96EF3C"
        | "208D2C60-3AEA-1069-A2D7-08002B30309D" => "::network".to_string(), // Réseau
        "E88865EA-0E1C-4E20-9AA6-EDCD0212C87C" // Galerie
        | "24AD3AD4-A569-4530-98E1-AB02F9417AA8"
        | "3ADD1653-EB32-4CB0-BBD7-DFA0ABB5ACCA"
        | "A990AE9F-A03B-4E80-94BC-9912D7504104" => dir_str(dirs::picture_dir())?, // Images
        "B4BFCC3A-DB2C-424C-B029-7FE99A87C641"
        | "754AC886-DF64-4CBA-86B5-F7FBF4FBCEF5" => dir_str(dirs::desktop_dir())?, // Bureau
        "088E3905-0323-4B02-9826-5D99428E115F"
        | "374DE290-123F-4565-9164-39C4925E467B"
        | "7D83EE9B-2244-4E70-B1F5-5393042AF1E4" => dir_str(dirs::download_dir())?, // Téléchargements
        "D3162B92-9365-467A-956B-92703ACA08AF"
        | "A8CDFF1C-4878-43BE-B5FD-F8091C1C60D0"
        | "F42EE2D3-909F-4907-8871-6122FC0BF756"
        | "F42EE2D3-909F-4907-8871-4C22FC0BF756"
        | "7B0DB17D-9CD2-4A93-9733-46CC89022E7C" => dir_str(dirs::document_dir())?, // Documents
        "3DFDF296-DBEC-4FB4-81D1-6A3438BCF4DE"
        | "1CF1260C-4DD0-4EBB-811F-33C572699FDE"
        | "A0C69A99-21C8-4671-8703-7934162FCF1D"
        | "2112AB0A-C86A-4FFE-A368-0DE96E47012E" => dir_str(dirs::audio_dir())?, // Musique
        "F86FA3AB-70D2-4FC7-9C99-FCBF05467F3A"
        | "A0953C92-50DC-43BF-BE83-3742FED03C9C"
        | "35286A68-3C57-41A1-BBB1-0EAE73D76C95"
        | "491E922F-5643-4AF4-A7EB-4E7A138D8174" => dir_str(dirs::video_dir())?, // Vidéos
        "59031A47-3F72-44A7-89C5-5595FE6B30EE" => dir_str(dirs::home_dir())?, // Dossier personnel
        "018D5C66-4533-4307-9B53-224DE2ED1FE6"
        | "04271989-C4D2-69E8-C57E-50B57234821A" => dir_str(first_onedrive_dir().or_else(dirs::home_dir))?, // OneDrive
        _ => return None,
    };
    Some((path, None))
}

/// Relance Kane depuis zéro : nouveau processus puis arrêt immédiat de celui-ci (marche même si le fil principal est bloqué).
fn restart_now(app: &tauri::AppHandle) {
    // Le nouveau Kane attend la fin de celui-ci (« --apres=<pid> », lu au tout début de run()) avant de prendre
    // l'« instance unique ». Jusqu'en 1.20.0 : un PowerShell caché « Start-Sleep ; Start-Process » (signal antivirus).
    if let Ok(exe) = std::env::current_exe() {
        let _ = std::process::Command::new(exe).arg(format!("{RELAUNCH_ARG}{}", std::process::id())).spawn();
    }
    let _ = app;
    std::process::exit(0);
}

/// Argument de relance : « --apres=<pid du Kane qui se ferme> ».
const RELAUNCH_ARG: &str = "--apres=";

/// Bouton « Redémarrer Kane » (menu du logo).
#[tauri::command]
async fn restart_app(app: tauri::AppHandle) {
    restart_now(&app);
}

/* ---------- Lancement : dossier passé en argument (Windows + E, ouverture de dossiers) ---------- */

const HOME_ARG: &str = "::home";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct LaunchRequest {
    path: Option<String>,
    select: Option<String>,
    new_window: bool,
}

fn resolve_special_arg(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() {
        return HOME_ARG.into();
    }
    if let Some((vp, _)) = virtual_place(trimmed) {
        return vp;
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("shell:") {
        let alias = rest.trim_start_matches(':').trim();
        if let Some((vp, _)) = virtual_place(alias) {
            return vp;
        }
        let dir_str = |opt: Option<PathBuf>| opt.map(|p| p.to_string_lossy().into_owned());
        let mapped = match alias {
            "recyclebinfolder" => Some("::trash".to_string()),
            "networkplacesfolder" | "networkfolder" => Some("::network".to_string()),
            "mycomputerfolder" | "home" | "quick access" => Some(HOME_ARG.to_string()),
            "desktop" => dir_str(dirs::desktop_dir()),
            "downloads" | "{374de290-123f-4565-9164-39c4925e467b}" => dir_str(dirs::download_dir()),
            "personal" | "documents" => dir_str(dirs::document_dir()),
            "my pictures" | "pictures" => dir_str(dirs::picture_dir()),
            "my music" | "music" => dir_str(dirs::audio_dir()),
            "my video" | "videos" => dir_str(dirs::video_dir()),
            "profile" | "usersfilesfolder" => dir_str(dirs::home_dir()),
            "screenshots" => dir_str(screenshots_dir()),
            "appdata" => std::env::var("APPDATA").ok(),
            "localappdata" => std::env::var("LOCALAPPDATA").ok(),
            "startup" => std::env::var("APPDATA").ok().map(|a| format!(r"{a}\Microsoft\Windows\Start Menu\Programs\Startup")),
            "sendto" => std::env::var("APPDATA").ok().map(|a| format!(r"{a}\Microsoft\Windows\SendTo")),
            "recent" => std::env::var("APPDATA").ok().map(|a| format!(r"{a}\Microsoft\Windows\Recent")),
            "temp" => Some(std::env::temp_dir().to_string_lossy().into_owned()),
            _ => None,
        };
        return mapped.unwrap_or_else(|| HOME_ARG.to_string());
    }
    if trimmed.starts_with("::") {
        return virtual_place(trimmed).map(|(p, _)| p).unwrap_or_else(|| HOME_ARG.to_string());
    }
    if let Some(rest) = trimmed.strip_prefix("file:///").or_else(|| trimmed.strip_prefix("FILE:///")) {
        let decoded = pct_decode(rest).replace('/', "\\");
        return if decoded.len() == 2 && decoded.ends_with(':') { format!("{decoded}\\") } else { decoded };
    }
    let expanded = expand_path(trimmed.to_string());
    if expanded.len() == 2 && expanded.ends_with(':') {
        format!("{expanded}\\")
    } else {
        expanded
    }
}

/// Analyse complète des arguments façon `explorer.exe` (`/select,"..."`, `/e,`, `/n,`, `--new-window`, fichier, dossier, `shell:`, `::{GUID}`).
fn parse_launch_request(args: &[String]) -> LaunchRequest {
    let mut req = LaunchRequest::default();
    let mut select_next = false;
    let mut target: Option<String> = None;

    for raw in args.iter().skip(1) {
        let a = raw.trim();
        if a.is_empty() || a == "--background" || a.starts_with(RELAUNCH_ARG) {
            continue;
        }
        if a == "--new-window" {
            req.new_window = true;
            continue;
        }
        if a.starts_with("--") {
            continue;
        }
        if select_next {
            let p = resolve_special_arg(a.trim_start_matches(','));
            if p != HOME_ARG {
                target = Some(p);
                req.select = target.clone();
            }
            select_next = false;
            continue;
        }
        // Options combinées d'explorer.exe : `/n,/select,"C:\a\b.txt"`, `/e,"C:\dossier"`, `/select,C:\a\b.txt`
        let lower = a.to_ascii_lowercase();
        if lower.starts_with('/') {
            let mut rest = a;
            while !rest.is_empty() {
                let r_trim = rest.trim_start_matches([' ', ',']);
                let rl = r_trim.to_ascii_lowercase();
                if let Some(after) = rl.strip_prefix("/select") {
                    let tail = &r_trim[(r_trim.len() - after.len())..].trim_start_matches([' ', ',']);
                    if tail.is_empty() {
                        select_next = true;
                    } else {
                        let p = resolve_special_arg(tail);
                        if p != HOME_ARG {
                            target = Some(p.clone());
                            req.select = Some(p);
                        }
                    }
                    break;
                } else if rl == "/n" || rl.starts_with("/n,") || rl == "/newwindow" {
                    req.new_window = true;
                    rest = &r_trim[2.min(r_trim.len())..];
                } else if rl == "/e" || rl.starts_with("/e,") {
                    rest = &r_trim[2.min(r_trim.len())..];
                } else if rl == "/separate" || rl.starts_with("/separate,") {
                    rest = &r_trim[9.min(r_trim.len())..];
                } else if let Some(after) = rl.strip_prefix("/root") {
                    let tail = &r_trim[(r_trim.len() - after.len())..].trim_start_matches([' ', ',']);
                    if !tail.is_empty() {
                        target = Some(resolve_special_arg(tail));
                    }
                    break;
                } else if !r_trim.starts_with('/') {
                    if target.is_none() {
                        target = Some(resolve_special_arg(r_trim));
                    }
                    break;
                } else {
                    break;
                }
            }
            continue;
        }
        if target.is_none() {
            target = Some(resolve_special_arg(a));
        }
    }

    if let Some(sel) = req.select.take() {
        let p = Path::new(&sel);
        if let Some(parent) = p.parent().filter(|par| !par.as_os_str().is_empty()) {
            let par_s = parent.to_string_lossy().into_owned();
            req.path = Some(if par_s.len() == 2 && par_s.ends_with(':') { format!("{par_s}\\") } else { par_s });
            req.select = Some(sel);
        } else {
            req.path = Some(sel);
        }
    } else if let Some(t) = target {
        // Si un fichier existant est passé à Kane Explorer, ouvrir son dossier parent en le sélectionnant
        if !t.starts_with("::") && Path::new(&t).is_file() {
            if let Some(parent) = Path::new(&t).parent().filter(|par| !par.as_os_str().is_empty()) {
                let par_s = parent.to_string_lossy().into_owned();
                req.path = Some(if par_s.len() == 2 && par_s.ends_with(':') { format!("{par_s}\\") } else { par_s });
                req.select = Some(t);
            } else {
                req.path = Some(t);
            }
        } else {
            req.path = Some(t);
        }
    }
    req
}

#[derive(Default)]
struct LaunchPath(Mutex<Option<String>>);

/// Dossier à ouvrir au premier lancement (lu une seule fois par la fenêtre principale).
#[tauri::command]
fn launch_path(state: State<LaunchPath>) -> Option<String> {
    state.0.lock().ok()?.take()
}

/* ---------- Explorateur par défaut (Windows + E, ouverture des dossiers et verbes explicites) ---------- */

const VERB: &str = "KaneExplorer";
// Clé utilisée par Windows + E et par l'icône de l'Explorateur dans la barre des tâches
const WIN_E_KEY: &str = r"Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}";
const EXPLICIT_DIR_VERBS: [(&str, bool); 5] = [
    ("open", false),
    ("explore", false),
    ("opennewtab", false),
    ("opennewwindow", true),
    ("opennewprocess", true),
];

/// Kane est-il l'explorateur par défaut ?
#[cfg(windows)]
#[tauri::command]
async fn default_explorer_status() -> Result<bool, String> {
    blocking(|| win::reg_get(r"Software\Classes\Directory\shell", None).as_deref() == Some(VERB)).await
}

#[cfg(windows)]
fn apply_default_explorer_reg(enable: bool) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(err)?.to_string_lossy().into_owned();
    let exe_lower = exe.to_lowercase();
    let e = |r: windows::core::Result<()>| r.map_err(|_| "Impossible d'écrire dans le registre".to_string());
    for class in ["Directory", "Drive"] {
        let shell = format!(r"Software\Classes\{class}\shell");
        let verb = format!(r"{shell}\{VERB}");
        if enable {
            e(win::reg_set(&shell, None, VERB))?;
            e(win::reg_set(&verb, None, "Ouvrir dans Kane Explorer"))?;
            e(win::reg_set(&verb, Some("Icon"), &exe))?;
            let cmd_key = format!(r"{verb}\command");
            e(win::reg_set(&cmd_key, None, &format!("\"{exe}\" \"%1\"")))?;
            e(win::reg_set(&cmd_key, Some("DelegateExecute"), ""))?;
            // Verbes explicites (`ShellExecute("open" | "explore" | "opennewwindow"...)`) : sinon Windows hérite de
            // `Folder\shell\...` (`DelegateExecute` -> `explorer.exe`), ce qui faisait apparaître l'Explorateur Windows.
            for (vname, new_win) in EXPLICIT_DIR_VERBS {
                let vcmd = format!(r"{shell}\{vname}\command");
                let arg = if new_win { format!("\"{exe}\" --new-window \"%1\"") } else { format!("\"{exe}\" \"%1\"") };
                e(win::reg_set(&vcmd, None, &arg))?;
                e(win::reg_set(&vcmd, Some("DelegateExecute"), ""))?;
            }
        } else {
            if win::reg_get(&shell, None).as_deref() == Some(VERB) {
                win::reg_delete_value(&shell, None);
            }
            win::reg_delete_tree(&verb);
            for (vname, _) in EXPLICIT_DIR_VERBS {
                let vkey = format!(r"{shell}\{vname}");
                let vcmd = format!(r"{vkey}\command");
                if win::reg_get(&vcmd, None)
                    .map(|val| val.to_lowercase().contains("kane-explorer") || val.to_lowercase().contains(&exe_lower))
                    .unwrap_or(false)
                {
                    win::reg_delete_tree(&vkey);
                }
            }
        }
    }
    if enable {
        for sub in ["opennewwindow", "open"] {
            let cmd_key = format!(r"{WIN_E_KEY}\shell\{sub}\command");
            e(win::reg_set(&cmd_key, None, &format!("\"{exe}\" --new-window")))?;
            e(win::reg_set(&cmd_key, Some("DelegateExecute"), ""))?;
        }
    } else {
        win::reg_delete_tree(WIN_E_KEY);
    }
    Ok(())
}

/// Maintient à jour les verbes HKCU (`open`, `explore`, `Win+E`…) si Kane est déjà l'explorateur par défaut.
#[cfg(windows)]
fn sync_default_explorer_if_active() {
    if cfg!(debug_assertions) {
        return;
    }
    if win::reg_get(r"Software\Classes\Directory\shell", None).as_deref() == Some(VERB) {
        let _ = apply_default_explorer_reg(true);
    }
}

/// Fait de Kane l'explorateur par défaut (ou rétablit l'Explorateur Windows). Sans droits administrateur.
#[cfg(windows)]
#[tauri::command]
async fn set_default_explorer(enable: bool) -> Result<(), String> {
    blocking(move || apply_default_explorer_reg(enable)).await?
}

/// Ouvre un dossier dans l'Explorateur Windows d'origine (même si Kane est l'explorateur par défaut).
#[tauri::command]
async fn open_in_windows_explorer(path: String) -> Result<(), String> {
    BYPASS_GUARD_UNTIL.store(now_ms() + 3000, std::sync::atomic::Ordering::Relaxed);
    blocking(move || -> Result<(), String> {
        let target = if path == HOME_ARG { "shell:MyComputerFolder".to_string() } else { path };
        std::process::Command::new("explorer.exe").arg(target).spawn().map(|_| ()).map_err(err)
    })
    .await?
}

/// Ouvre la fenêtre officielle « Options des dossiers » de Windows.
#[tauri::command]
async fn windows_folder_options() -> Result<(), String> {
    blocking(move || -> Result<(), String> {
        std::process::Command::new("rundll32.exe")
            .args(["shell32.dll,Options_RunDLL", "0"])
            .spawn()
            .map(|_| ())
            .map_err(err)
    })
    .await?
}

/* ---------- Fonctions officielles de Windows ---------- */

/// Exécute `f` sur le thread de la fenêtre (obligatoire pour les menus et boîtes de dialogue Windows).
/// L'attente se fait sur un fil dédié (spawn_blocking) : un menu, un glisser ou une boîte de dialogue qui dure
/// n'occupe jamais un fil de l'exécuteur asynchrone (sinon, quand tous sont pris, plus rien ne répond).
#[cfg(windows)]
async fn on_main<R: Send + 'static>(
    window: &WebviewWindow,
    f: impl FnOnce(windows::Win32::Foundation::HWND) -> R + Send + 'static,
) -> Result<R, String> {
    let raw = window.hwnd().map_err(err)?.0 as isize;
    let (tx, rx) = std::sync::mpsc::channel();
    // Nommée pour la surveillance du fil principal (1.25.3) : « kane_explorer_lib::start_drag::{{closure}} » → glisser
    let name = main_fn_name(std::any::type_name_of_val(&f));
    window
        .run_on_main_thread(move || {
            let r = main_task(name, || f(windows::Win32::Foundation::HWND(raw as *mut std::ffi::c_void)));
            let _ = tx.send(r);
        })
        .map_err(err)?;
    blocking(move || rx.recv().map_err(err)).await?
}

/// Enveloppe le récepteur de dépôt de la fenêtre (éléments temporaires de 7-Zip, WinRAR… gardés pendant le dépôt).
/// Appelée par la page une fois prête ; renvoie le dossier temporaire de Windows (étiquette « Copier » au survol).
#[cfg(windows)]
#[tauri::command]
async fn drop_guard(window: WebviewWindow) -> Result<serde_json::Value, String> {
    let wrapped = on_main(&window, dropstage::guard).await?;
    Ok(serde_json::json!({ "temp": std::env::temp_dir().to_string_lossy(), "wrapped": wrapped }))
}

/// Chemins à utiliser pour un dépôt : les éléments temporaires mis de côté pendant le dépôt, sinon `None`.
#[cfg(windows)]
#[tauri::command]
fn drop_staged(paths: Vec<String>) -> Option<Vec<String>> {
    dropstage::resolve(&paths)
}

#[cfg(windows)]
#[tauri::command]
async fn shell_menu(window: WebviewWindow, paths: Vec<String>) -> Result<(), String> {
    on_main(&window, move |hwnd| win::context_menu(hwnd, &paths)).await?.map_err(err)
}

#[cfg(windows)]
#[tauri::command]
async fn properties(window: WebviewWindow, paths: Vec<String>) -> Result<(), String> {
    // Exécuté sur le fil STA principal (persistant) : `SHObjectProperties` / `SHMultiFileProperties` sont
    // asynchrones/non-bloquants et ont besoin que l'appartement COM et le HWND parent restent vivants.
    on_main(&window, move |hwnd| win::properties(hwnd, &paths)).await?.map_err(err)
}

#[cfg(windows)]
#[tauri::command]
async fn open_with(window: WebviewWindow, path: String) -> Result<(), String> {
    on_main(&window, move |hwnd| win::open_with(hwnd, &path)).await?.map_err(err)
}

#[cfg(windows)]
#[tauri::command]
async fn clipboard_set(window: WebviewWindow, paths: Vec<String>, cut: bool) -> Result<(), String> {
    on_main(&window, move |hwnd| win::clipboard_set(hwnd, &paths, cut)).await?.map_err(err)
}

#[cfg(windows)]
#[tauri::command]
async fn clipboard_get(window: WebviewWindow) -> Result<Clip, String> {
    let (paths, cut) = on_main(&window, win::clipboard_get).await?.map_err(err)?;
    Ok(Clip { paths, cut })
}

#[cfg(windows)]
#[tauri::command]
async fn clipboard_clear(window: WebviewWindow) -> Result<(), String> {
    on_main(&window, win::clipboard_clear).await?.map_err(err)
}

/// Colle une image du presse-papiers Windows dans `dir` sous forme de fichier PNG (ex. après Win+Maj+S).
#[cfg(windows)]
#[tauri::command]
async fn clipboard_paste_image(window: WebviewWindow, dir: String, name: Option<String>) -> Result<Option<String>, String> {
    let raw = on_main(&window, win::clipboard_get_image).await?.map_err(err)?;
    let Some((bytes, is_png)) = raw else {
        return Ok(None);
    };
    let out = blocking(move || -> Result<String, String> {
        let png_bytes = if is_png {
            bytes
        } else {
            let bmp = win::dib_to_bmp(&bytes).ok_or("Image du presse-papiers invalide")?;
            let img = image::load_from_memory_with_format(&bmp, image::ImageFormat::Bmp)
                .map_err(|e| format!("Impossible de décoder l’image du presse-papiers : {e}"))?;
            fileops::encode(&img, "png", 95)?
        };
        let base = name
            .as_deref()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty() && !s.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']))
            .unwrap_or("Capture.png");
        let dst = unique_path(Path::new(&dir), base, false);
        fs::write(&dst, png_bytes).map_err(|e| e.to_string())?;
        Ok(dst.to_string_lossy().into_owned())
    })
    .await??;
    Ok(Some(out))
}

/* ---------- Fonctions créatives (voir extras.rs) ---------- */

/// Exécute un travail lourd hors du fil principal.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(err)
}

#[tauri::command]
async fn image_meta(path: String) -> Result<Vec<(String, String)>, String> {
    blocking(move || extras::image_meta(Path::new(&path))).await
}

#[tauri::command]
async fn scan_prompts(dir: String) -> Result<std::collections::HashMap<String, String>, String> {
    blocking(move || extras::scan_prompts(Path::new(&dir))).await
}

#[tauri::command]
async fn file_columns(paths: Vec<String>, ai: bool, taken: Option<bool>) -> Result<Vec<columns::FileCols>, String> {
    blocking(move || columns::file_columns(&paths, ai, taken.unwrap_or(false))).await
}

#[tauri::command]
async fn trash_restore(paths: Vec<String>, skip: Option<usize>) -> Result<Vec<String>, String> {
    blocking(move || fsx::trash_restore(&paths, skip.unwrap_or(0))).await?
}

/* ---------- Archives : 7-Zip intégré (archive.rs) ---------- */

/// Fonction d'avancement d'un travail d'archive : évènement `archive-progress` vers la fenêtre qui l'a lancé.
fn archive_progress(window: &WebviewWindow, job: u32) -> impl FnMut(u32, &str) + Send + 'static {
    let (app, label) = (window.app_handle().clone(), window.label().to_string());
    move |pct: u32, file: &str| {
        let _ = app.emit_to(label.as_str(), "archive-progress", serde_json::json!({ "job": job, "pct": pct, "file": file }));
    }
}

/// Clé unique par fenêtre + numéro de travail côté JS (évite toute collision multi-fenêtres).
fn job_key(label: &str, job: u32) -> u64 {
    let mut h: u32 = 2166136261;
    for b in label.as_bytes() {
        h = (h ^ (*b as u32)).wrapping_mul(16777619);
    }
    ((h as u64) << 32) | (job as u64)
}

#[tauri::command]
async fn archive_list(window: WebviewWindow, job: u32, archive: String, password: Option<String>) -> Result<archive::ArchList, String> {
    let key = job_key(window.label(), job);
    blocking(move || archive::list(key, &archive, password.as_deref())).await?
}

#[tauri::command]
async fn archive_stamp(archive: String) -> Result<String, String> {
    blocking(move || archive::stamp(&archive)).await
}

#[tauri::command]
async fn archive_extract(window: WebviewWindow, job: u32, archive: String, names: Vec<String>, dest: String, password: Option<String>) -> Result<Option<String>, String> {
    let key = job_key(window.label(), job);
    let mut progress = archive_progress(&window, job);
    blocking(move || archive::extract(key, &archive, &names, &dest, password.as_deref(), &mut progress)).await?
}

#[tauri::command]
async fn archive_extract_temp(window: WebviewWindow, job: u32, archive: String, names: Vec<String>, password: Option<String>) -> Result<Vec<String>, String> {
    let key = job_key(window.label(), job);
    let mut progress = archive_progress(&window, job);
    blocking(move || archive::extract_temp(key, &archive, &names, password.as_deref(), &mut progress)).await?
}

/// Compresse en .zip ou .7z (nom libre dans le dossier des éléments). Renvoie (archive créée, avertissement).
#[tauri::command]
async fn archive_create(window: WebviewWindow, job: u32, paths: Vec<String>, name: String, format: String) -> Result<(String, Option<String>), String> {
    let key = job_key(window.label(), job);
    let mut progress = archive_progress(&window, job);
    blocking(move || {
        let parent = Path::new(paths.first().ok_or("Rien à compresser")?).parent().ok_or("Chemin invalide")?.to_path_buf();
        let out = archive::free_name(&parent, &name).to_string_lossy().into_owned();
        archive::create(key, &paths, &out, &format, &mut progress).map(|w| (out, w))
    })
    .await?
}

#[tauri::command]
fn archive_cancel(window: WebviewWindow, job: u32) {
    archive::cancel(job_key(window.label(), job));
}

#[tauri::command]
async fn archive_staging(parent: String, label: String) -> Result<String, String> {
    blocking(move || archive::staging(&parent, &label)).await?
}

#[tauri::command]
async fn archive_discard(path: String) -> Result<(), String> {
    blocking(move || archive::discard(&path)).await?
}

#[tauri::command]
async fn archive_finish_folder(staging: String, prefix: String, name: String) -> Result<String, String> {
    blocking(move || archive::finish_folder(&staging, &prefix, &name)).await?
}

#[tauri::command]
async fn move_items(moves: Vec<(String, String)>) -> Result<extras::MoveResult, String> {
    blocking(move || extras::move_items(&moves)).await
}

#[tauri::command]
async fn remove_empty_dirs(paths: Vec<String>) -> Result<(), String> {
    blocking(move || extras::remove_empty_dirs(&paths)).await
}

#[tauri::command]
async fn create_file(parent: String, name: String, content: String) -> Result<String, String> {
    blocking(move || extras::create_file(Path::new(&parent), name.trim(), &content)).await?
}


#[tauri::command]
async fn dir_info(path: String) -> Result<extras::DirInfo, String> {
    blocking(move || extras::dir_info(Path::new(&path))).await
}

#[tauri::command]
async fn scan_subdirs(dir: String) -> Result<Vec<extras::DirInfo>, String> {
    blocking(move || extras::scan_subdirs(Path::new(&dir))).await
}

#[tauri::command]
async fn git_status(path: String) -> Result<Option<extras::GitStatus>, String> {
    blocking(move || extras::git_status(Path::new(&path))).await
}

/// Raccourcis détectés : enregistrements OBS, Wallpaper Engine, Kane OS (créations, modèles d'IA), sorties Forge.
#[tauri::command]
async fn extra_places() -> Result<Vec<Place>, String> {
    blocking(|| {
        let mut out = Vec::new();
        let mut push = |name: String, p: PathBuf, kind: &str| {
            out.push(Place { name, path: p.to_string_lossy().into_owned(), kind: kind.into() })
        };
        if let Some(p) = extras::obs_folder() {
            push("Enregistrements OBS".into(), p, "obs");
        }
        #[cfg(windows)]
        for (i, p) in extras::wallpaper_engine_folders(win::steam_path()).into_iter().enumerate() {
            push(if i == 0 { "Wallpaper Engine".into() } else { format!("Wallpaper Engine ({})", i + 1) }, p, "we");
        }
        let drives = drive_roots();
        // Kane OS (<lecteur>:\KaneOS) : sorties communes de Kane App (studio, animation, montage…) et pool de modèles.
        // Les anciennes sorties de Forge (output\forge) sont dans « Créations Kane OS ».
        let kaneos: Vec<PathBuf> = drives.iter().map(|d| PathBuf::from(d).join("KaneOS")).filter(|k| k.join("launcher").is_dir()).collect();
        for k in &kaneos {
            for (name, sub) in [("Créations Kane OS", "output"), ("Modèles IA", "models")] {
                if k.join(sub).is_dir() {
                    push(name.into(), k.join(sub), "kaneos");
                }
            }
        }
        let mut roots: Vec<PathBuf> = drives.into_iter().map(PathBuf::from).collect();
        roots.extend([dirs::home_dir(), dirs::desktop_dir(), dirs::document_dir(), dirs::download_dir()].into_iter().flatten());
        let forge: Vec<PathBuf> = extras::forge_outputs(&roots).into_iter().filter(|p| !kaneos.iter().any(|k| p.starts_with(k))).collect();
        for (i, p) in forge.into_iter().enumerate() {
            push(if i == 0 { "Images Forge".into() } else { format!("Images Forge ({})", i + 1) }, p, "forge");
        }
        out
    })
    .await
}

#[tauri::command]
async fn dir_sizes(app: tauri::AppHandle, path: String) -> Result<Vec<extras::SizeEntry>, String> {
    blocking(move || extras::dir_sizes(Path::new(&path), &app.state::<extras::SizeCache>())).await
}

#[tauri::command]
fn cancel_scan() {
    extras::CANCEL.store(true, std::sync::atomic::Ordering::Relaxed);
}

#[tauri::command]
fn clear_size_cache(state: State<extras::SizeCache>) {
    if let Ok(mut c) = state.0.lock() {
        c.clear();
    }
}

#[tauri::command]
async fn find_duplicates(path: String) -> Result<Vec<Vec<extras::DupFile>>, String> {
    blocking(move || extras::find_duplicates(Path::new(&path))).await
}

#[tauri::command]
async fn rename_batch(pairs: Vec<(String, String)>) -> Result<Vec<String>, String> {
    blocking(move || extras::rename_batch(&pairs)).await?
}

#[derive(Serialize)]
struct Tools {
    ffmpeg: bool,
    git: bool,
    code: bool,
}

/// Outils externes installés (ffmpeg, git, VS Code).
#[tauri::command]
async fn tools() -> Result<Tools, String> {
    blocking(|| {
        let (a, b, c) = std::thread::scope(|s| {
            let a = s.spawn(|| video::ffmpeg_path().is_some()); // PATH, sinon ffmpeg de KaneClip / Kanevas
            let b = s.spawn(|| extras::tool_available("git"));
            let c = s.spawn(|| extras::tool_available("code"));
            (a.join().unwrap_or(false), b.join().unwrap_or(false), c.join().unwrap_or(false))
        });
        Tools { ffmpeg: a, git: b, code: c }
    })
    .await
}

#[tauri::command]
async fn convert(path: String, preset: String) -> Result<String, String> {
    blocking(move || {
        extras::convert(Path::new(&path), &preset, |dir, name| unique_path(dir, name, false))
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await?
}

/* ---------- Agrandir les images par IA (voir upscale.rs) ---------- */

fn upscale_own_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path().app_local_data_dir().unwrap_or_else(|_| std::env::temp_dir()).join("realesrgan")
}

#[derive(Serialize)]
struct UpscaleInfo {
    /// Moteur déjà présent (sinon il faut le télécharger)
    engine: bool,
    /// Dimensions de chaque image (None si illisible)
    dims: Vec<Option<(u32, u32)>>,
}

#[tauri::command]
async fn upscale_info(app: tauri::AppHandle, paths: Vec<String>) -> Result<UpscaleInfo, String> {
    blocking(move || UpscaleInfo {
        engine: upscale::engine_dir(&upscale_own_dir(&app)).is_some(),
        dims: paths.iter().map(|p| upscale::dimensions(Path::new(p))).collect(),
    })
    .await
}

#[tauri::command]
async fn upscale_download(app: tauri::AppHandle) -> Result<(), String> {
    blocking(move || upscale::download_engine(&upscale_own_dir(&app)).map(|_| ())).await?
}

#[derive(Serialize, Clone)]
struct UpscaleProgress {
    window: String,
    index: usize,
    total: usize,
    pct: f32,
}

#[derive(Serialize)]
struct UpscaleResult {
    done: Vec<String>,
    errors: Vec<String>,
    cancelled: bool,
}

/// Agrandit les images une par une ; l'avancement arrive par l'évènement `upscale-progress`.
#[tauri::command]
async fn upscale_run(window: WebviewWindow, paths: Vec<String>, model: String, factor: u32, tta: bool) -> Result<UpscaleResult, String> {
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    blocking(move || -> Result<UpscaleResult, String> {
        let _busy = upscale::Busy::take()?;
        let engine = upscale::engine_dir(&upscale_own_dir(&app)).ok_or("Moteur d'agrandissement absent")?;
        let total = paths.len();
        let mut r = UpscaleResult { done: Vec::new(), errors: Vec::new(), cancelled: false };
        for (index, p) in paths.iter().enumerate() {
            if upscale::cancelled() {
                break;
            }
            let send = |pct: f32| {
                let _ = app.emit("upscale-progress", UpscaleProgress { window: label.clone(), index, total, pct });
            };
            send(0.0);
            match upscale::upscale(&engine, Path::new(p), &model, factor, tta, |d, n| unique_path(d, n, false), &send) {
                Ok(out) => r.done.push(out.to_string_lossy().into_owned()),
                Err(_) if upscale::cancelled() => break,
                Err(e) => r.errors.push(format!("{} : {e}", Path::new(p).file_name().map(|n| n.to_string_lossy()).unwrap_or_default())),
            }
        }
        r.cancelled = upscale::cancelled();
        Ok(r)
    })
    .await?
}

#[tauri::command]
fn upscale_cancel() {
    upscale::cancel();
}

/// Copies « nom_partage » sans prompts ni EXIF. Renvoie les fichiers créés (les erreurs en toasts).
#[tauri::command]
async fn strip_metadata(paths: Vec<String>) -> Result<(Vec<String>, Vec<String>), String> {
    blocking(move || {
        let (mut done, mut errors) = (Vec::new(), Vec::new());
        for p in &paths {
            match imgtools::strip_metadata(Path::new(p), |d, n| unique_path(d, n, false)) {
                Ok(out) => done.push(out.to_string_lossy().into_owned()),
                Err(e) => errors.push(format!("{} : {e}", Path::new(p).file_name().map(|n| n.to_string_lossy()).unwrap_or_default())),
            }
        }
        (done, errors)
    })
    .await
}

/// Empreintes MD5 / SHA-1 / SHA-256 d'un fichier.
#[tauri::command]
async fn file_hashes(path: String) -> Result<fileops::Hashes, String> {
    blocking(move || fileops::file_hashes(Path::new(&path))).await?
}

/// Retire la marque « téléchargé depuis Internet » des fichiers.
#[tauri::command]
async fn unblock_files(paths: Vec<String>) -> Result<usize, String> {
    blocking(move || fileops::unblock(&paths)).await
}

/// Taille d'un dossier (`None` : remplacé par une demande plus récente).
#[tauri::command]
async fn folder_size(path: String) -> Result<Option<(u64, u64)>, String> {
    blocking(move || fileops::folder_size(Path::new(&path))).await
}

/// Première / dernière image d'une vidéo (`which` = "first", "last", "both"), ou celle de l'instant `time` ("at"), en PNG à côté.
#[tauri::command]
async fn video_frames(paths: Vec<String>, which: String, time: Option<f64>) -> Result<(Vec<String>, Vec<String>), String> {
    use video::Frame;
    blocking(move || {
        let frames = match which.as_str() {
            "first" => vec![Frame::First],
            "last" => vec![Frame::Last],
            "both" => vec![Frame::First, Frame::Last],
            "at" => vec![Frame::At(time.unwrap_or(0.0))],
            _ => return Err("Image inconnue".to_string()),
        };
        let (mut done, mut errors) = (Vec::new(), Vec::new());
        for p in &paths {
            for f in &frames {
                match video::save_frame(Path::new(p), f, |d, n| unique_path(d, n, false)) {
                    Ok(out) => done.push(out.to_string_lossy().into_owned()),
                    Err(e) => errors.push(format!("{} : {e}", Path::new(p).file_name().map(|n| n.to_string_lossy()).unwrap_or_default())),
                }
            }
        }
        Ok((done, errors))
    })
    .await?
}

/// Pages de PDF en images PNG / JPG / WebP (lecteur PDF de Windows). Renvoie (fichiers ou dossiers créés, erreurs).
#[tauri::command]
async fn pdf_to_images(paths: Vec<String>, format: String) -> Result<(Vec<String>, Vec<String>), String> {
    blocking(move || {
        let (mut done, mut errors) = (Vec::new(), Vec::new());
        for p in &paths {
            let name_for = |d: &Path, n: &str, dir: bool| unique_path(d, n, dir);
            match pdf::pdf_to_images(Path::new(p), &format, name_for) {
                Ok(out) => done.push(out.to_string_lossy().into_owned()),
                Err(e) => errors.push(format!("{} : {e}", Path::new(p).file_name().unwrap_or_default().to_string_lossy())),
            }
        }
        (done, errors)
    })
    .await
}

/// Assemble des images en un seul PDF, une page par image. Renvoie le PDF créé.
#[tauri::command]
async fn images_to_pdf(paths: Vec<String>) -> Result<String, String> {
    blocking(move || {
        let srcs: Vec<PathBuf> = paths.iter().map(PathBuf::from).collect();
        pdf::images_to_pdf(&srcs, |d, n| unique_path(d, n, false)).map(|p| p.to_string_lossy().into_owned())
    })
    .await?
}

/// Convertit des images en JPG / PNG / WebP sans ffmpeg. Renvoie (fichiers créés, erreurs).
#[tauri::command]
async fn convert_images(window: WebviewWindow, paths: Vec<String>, format: String, quality: u8) -> Result<(Vec<String>, Vec<String>), String> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    blocking(move || {
        // Plusieurs images à la fois (un dossier de photos d'iPhone : des centaines de HEIC de 12 Mpx) ;
        // avancement envoyé à la fenêtre : évènement « convert-progress » = [faites, total]
        let total = paths.len();
        let next = AtomicUsize::new(0);
        let finished = AtomicUsize::new(0);
        let names = Mutex::new(()); // deux conversions ne choisissent jamais le même nom libre
        let results = Mutex::new(vec![None; total]);
        let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8).min(total.max(1));
        std::thread::scope(|s| {
            for _ in 0..workers {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(p) = paths.get(i) else { break };
                    let r = fileops::convert_image(Path::new(p), &format, quality, |d, n| {
                        let _lock = names.lock();
                        let out = unique_path(d, n, false);
                        let _ = fs::File::create(&out); // réserve le nom
                        out
                    });
                    if let Ok(mut all) = results.lock() {
                        all[i] = Some(r);
                    }
                    let n = finished.fetch_add(1, Ordering::Relaxed) + 1;
                    if total > 1 {
                        let _ = window.emit_to(window.label(), "convert-progress", (n, total));
                    }
                });
            }
        });
        let (mut done, mut errors) = (Vec::new(), Vec::new());
        for (p, r) in paths.iter().zip(results.into_inner().unwrap_or_default()) {
            match r {
                Some(Ok(out)) => done.push(out.to_string_lossy().into_owned()),
                Some(Err(e)) => errors.push(format!("{} : {e}", Path::new(p).file_name().map(|n| n.to_string_lossy()).unwrap_or_default())),
                None => {}
            }
        }
        (done, errors)
    })
    .await
}

/// Copies réduites d'images (plus grand côté en pixels, ou pourcentage). Renvoie (fichiers créés, erreurs).
#[tauri::command]
async fn resize_images(paths: Vec<String>, max_side: u32, percent: u32) -> Result<(Vec<String>, Vec<String>), String> {
    blocking(move || {
        let (mut done, mut errors) = (Vec::new(), Vec::new());
        for p in &paths {
            match fileops::resize_image(Path::new(p), max_side, percent, |d, n| unique_path(d, n, false)) {
                Ok(out) => done.push(out.to_string_lossy().into_owned()),
                Err(e) => errors.push(format!("{} : {e}", Path::new(p).file_name().map(|n| n.to_string_lossy()).unwrap_or_default())),
            }
        }
        (done, errors)
    })
    .await
}

/// Différences entre deux dossiers.
#[tauri::command]
async fn compare_dirs(a: String, b: String) -> Result<fileops::CmpResult, String> {
    blocking(move || fileops::compare_dirs(Path::new(&a), Path::new(&b))).await?
}

/// Raccourci Windows (.lnk) vers `target`, créé dans `dir` (« Nom - Raccourci.lnk »).
#[tauri::command]
async fn create_shortcut(target: String, dir: String) -> Result<String, String> {
    blocking(move || -> Result<String, String> {
        let t = Path::new(&target);
        let name = t.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| target.trim_end_matches(['\\', ':']).to_string());
        let out = unique_path(Path::new(&dir), &format!("{name} - Raccourci.lnk"), false);
        #[cfg(windows)]
        win::create_shortcut(&target, &out.to_string_lossy()).map_err(err)?;
        Ok(out.to_string_lossy().into_owned())
    })
    .await?
}

/// Crée un dossier et ses parents (copie vers un sous-dossier absent de l'autre côté d'une comparaison).
#[tauri::command]
async fn make_dirs(path: String) -> Result<(), String> {
    blocking(move || fs::create_dir_all(&path).map_err(err)).await?
}

/// Dossier du Bureau (raccourcis « Envoyer vers le Bureau »).
#[tauri::command]
fn desktop_path() -> Option<String> {
    dirs::desktop_dir().map(|p| p.to_string_lossy().into_owned())
}

/// Images qui se ressemblent dans un dossier (avancement : évènement `similar-progress` = [fait, total]).
#[tauri::command]
async fn similar_images(window: WebviewWindow, path: String, recursive: bool) -> Result<Vec<Vec<imgtools::SimImage>>, String> {
    blocking(move || {
        let send = |done: usize, total: usize| {
            let _ = window.emit_to(window.label(), "similar-progress", (done, total));
        };
        imgtools::similar_images(Path::new(&path), recursive, &send)
    })
    .await
}

const PREVIEW_EXT: [&str; 12] = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "heic", "avif", "tif", "tiff", "mp4", "mkv"];
/// Entrées lues au plus par sous-dossier pour trouver ses aperçus (un dossier de 100 000 fichiers reste instantané).
const PREVIEW_SCAN: usize = 300;

fn file_entry(p: &Path, meta: &fs::Metadata) -> Entry {
    let attrs = attributes(meta);
    Entry {
        name: p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        path: p.to_string_lossy().into_owned(),
        is_dir: false,
        size: meta.len(),
        modified: millis(meta.modified()),
        created: millis(meta.created()),
        hidden: is_hidden(meta),
        protected: attrs & (ATTR_HIDDEN | ATTR_SYSTEM) == (ATTR_HIDDEN | ATTR_SYSTEM),
        attrs,
        display: None,
    }
}

/// Entrée de liste pour un chemin quelconque (résultat de recherche) : dossier ou fichier, liens suivis comme dans `list_dir`.
fn path_entry(p: &Path, meta: &fs::Metadata) -> Entry {
    let attrs = attributes(meta);
    let followed = if meta.file_type().is_symlink() { fs::metadata(p).ok() } else { None };
    let m = followed.as_ref().unwrap_or(meta);
    let is_dir = m.is_dir();
    Entry {
        name: p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        path: p.to_string_lossy().into_owned(),
        is_dir,
        size: if is_dir { 0 } else { m.len() },
        modified: millis(m.modified()),
        created: millis(m.created()),
        hidden: is_hidden(meta),
        protected: attrs & (ATTR_HIDDEN | ATTR_SYSTEM) == (ATTR_HIDDEN | ATTR_SYSTEM),
        attrs,
        display: None,
    }
}

#[derive(Serialize)]
struct SearchDone {
    entries: Vec<Entry>,
    #[serde(flatten)]
    summary: search::Summary,
}

/// Recherche dans les sous-dossiers de `root` : les résultats arrivent par lots (« search-hits ») pendant la recherche,
/// le dernier lot et le bilan avec la réponse. `exts` / `dirs` : filtres « type: » et « ext: » de la barre de recherche.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn search_tree(window: WebviewWindow, job: u32, root: String, roots: Option<Vec<String>>, words: Vec<String>, exts: Vec<String>, dirs: bool, hidden: bool, protected: bool, max: usize) -> Result<SearchDone, String> {
    let (app, label) = (window.app_handle().clone(), window.label().to_string());
    let key = job_key(&label, job);
    // Plusieurs dossiers de départ (1.27.0) : tous les dossiers partagés d'un ordinateur du réseau, ou de tout le Réseau
    let roots: Vec<PathBuf> = roots.filter(|r| !r.is_empty()).unwrap_or_else(|| vec![root]).into_iter().map(PathBuf::from).collect();
    blocking(move || {
        let q = search::Query { words, exts, dirs, hidden, protected, max: max.clamp(1, 50_000) };
        let (rest, summary) = search::run(key, &roots, &q, &mut |batch| {
            let entries: Vec<Entry> = batch.iter().map(|h| path_entry(&h.path, &h.meta)).collect();
            let _ = app.emit_to(label.as_str(), "search-hits", serde_json::json!({ "job": job, "entries": entries }));
        });
        SearchDone { entries: rest.iter().map(|h| path_entry(&h.path, &h.meta)).collect(), summary }
    })
    .await
}

/* ---------- Index de recherche instantanée (index.rs, 1.23.0) ---------- */

#[derive(Serialize)]
struct IndexStatus {
    on: bool,
    building: bool,
    count: usize,
    built_at: u64,
    build_ms: u64,
    pending: usize,
}

#[tauri::command]
async fn index_status() -> Result<IndexStatus, String> {
    let s = blocking(index::status).await?;
    Ok(IndexStatus { on: s.on, building: s.building, count: s.count, built_at: s.built_at, build_ms: s.build_ms, pending: s.pending })
}

/// Hors du fil principal (1.25.3) : la désactivation efface l'index sur le disque.
#[tauri::command]
async fn index_set(app: tauri::AppHandle, on: bool) -> Result<(), String> {
    let dir = app.path().app_local_data_dir().map_err(err)?;
    blocking(move || index::set(&dir, on)).await?
}

#[derive(Serialize)]
struct IndexHits {
    ready: bool,
    total: usize,
    entries: Vec<Entry>,
}

/// Recherche dans l'index : éléments (les plus pertinents d'abord) et nombre total trouvé.
#[tauri::command]
async fn index_search(query: String, max: usize) -> Result<IndexHits, String> {
    blocking(move || match index::search(&query, max.clamp(1, 20_000)) {
        None => IndexHits { ready: false, total: 0, entries: Vec::new() },
        Some((paths, total)) => IndexHits {
            ready: true,
            total,
            entries: paths.iter().filter_map(|p| fs::symlink_metadata(p).ok().map(|m| path_entry(Path::new(p), &m))).collect(),
        },
    })
    .await
}

/* ---------- Recherche d'images par description (vision.rs, 1.25.0) ---------- */

fn vision_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_local_data_dir().map(|d| d.join("vision")).map_err(err)
}

/// Hors du fil principal (1.25.3) : l'état attend le verrou de l'analyse, qui ne doit jamais figer la fenêtre.
#[tauri::command]
async fn vision_status() -> Result<vision::Status, String> {
    blocking(vision::status).await
}

#[tauri::command]
async fn vision_set(app: tauri::AppHandle, on: bool) -> Result<(), String> {
    let dir = vision_dir(&app)?;
    blocking(move || vision::set(&dir, on)).await?
}

#[tauri::command]
async fn vision_folders(folders: Vec<String>) -> Result<(), String> {
    blocking(move || vision::set_folders(folders)).await?
}

#[derive(Serialize)]
struct VisionHits {
    ready: bool,
    entries: Vec<Entry>,
    /// Ressemblance de chaque élément de `entries` (même ordre)
    scores: Vec<f32>,
}

fn vision_hits(found: Option<Vec<(String, f32)>>) -> VisionHits {
    let Some(found) = found else { return VisionHits { ready: false, entries: Vec::new(), scores: Vec::new() } };
    let mut entries = Vec::with_capacity(found.len());
    let mut scores = Vec::with_capacity(found.len());
    for (p, s) in found {
        if let Ok(m) = fs::symlink_metadata(&p) {
            entries.push(path_entry(Path::new(&p), &m));
            scores.push(s);
        }
    }
    VisionHits { ready: true, entries, scores }
}

/// Images qui correspondent à une description (« une femme aux cheveux blancs »), éventuellement dans un dossier.
#[tauri::command]
async fn vision_search(query: String, max: usize, within: Option<String>) -> Result<VisionHits, String> {
    blocking(move || vision::search(&query, max.clamp(1, 5000), within.as_deref()).map(vision_hits)).await?
}

/// Images qui ressemblent à celle-ci.
#[tauri::command]
async fn vision_similar(path: String, max: usize) -> Result<VisionHits, String> {
    blocking(move || vision::similar(&path, max.clamp(1, 5000)).map(vision_hits)).await?
}

/* ---------- Règles automatiques sur un dossier (rules.rs, 1.23.0) ---------- */

#[tauri::command]
fn rules_list() -> Vec<rules::Rule> {
    rules::list()
}

#[tauri::command]
fn rules_save(rules: Vec<rules::Rule>) -> Result<(), String> {
    rules::save(rules)
}

#[tauri::command]
async fn rules_apply_now(folder: String) -> Result<Vec<String>, String> {
    blocking(move || rules::apply_now(&folder)).await
}

#[tauri::command]
fn rules_log() -> Vec<String> {
    rules::recent_log()
}

/* ---------- Classement des enregistrements par jeu (games.rs, 1.23.0) ---------- */

/// (chemin, début, fin en ms) → (jeu, source) pour chaque enregistrement.
#[tauri::command]
async fn recording_games(app: tauri::AppHandle, items: Vec<(String, u64, u64)>) -> Result<Vec<Option<(String, String)>>, String> {
    let dir = app.path().app_local_data_dir().map_err(err)?;
    blocking(move || games::recording_games(&items, &dir)).await
}

/// Journal des jeux en plein écran : lit l'état, ou l'active / le désactive (désactiver l'efface).
#[tauri::command]
fn game_journal(app: tauri::AppHandle, on: Option<bool>) -> Result<bool, String> {
    let dir = app.path().app_local_data_dir().map_err(err)?;
    if let Some(on) = on {
        games::set_journal(&dir, on)?;
    }
    Ok(games::journal_enabled(&dir))
}

/* ---------- Corbeille dans Kane (trash.rs, 1.23.0) ---------- */

#[tauri::command]
async fn trash_list() -> Result<Vec<trash::TrashItem>, String> {
    blocking(|| trash::list(&index::fixed_drives())).await
}

/// Restaure des éléments de la Corbeille (chemins `$R…`) : (chemins restaurés, erreurs).
#[tauri::command]
async fn trash_restore_items(paths: Vec<String>) -> Result<(Vec<String>, Vec<String>), String> {
    blocking(move || {
        let (mut ok, mut errors) = (Vec::new(), Vec::new());
        for r in trash::restore(&paths) {
            match r {
                Ok(p) => ok.push(p),
                Err(e) => errors.push(e),
            }
        }
        trash::notify(&paths);
        (ok, errors)
    })
    .await
}

#[tauri::command]
async fn trash_delete(paths: Vec<String>) -> Result<(usize, Vec<String>), String> {
    blocking(move || {
        let r = trash::delete(&paths);
        trash::notify(&paths);
        r
    })
    .await
}

#[cfg(windows)]
#[tauri::command]
async fn trash_empty(window: WebviewWindow) -> Result<(), String> {
    let owner = window.hwnd().map_err(err)?.0 as isize;
    blocking(move || trash::empty(owner)).await?
}

#[tauri::command]
fn search_cancel(window: WebviewWindow, job: u32) {
    search::cancel(job_key(window.label(), job));
}

/// Barre d'adresse : « ~ » (dossier personnel) et variables d'environnement (%APPDATA%, %USERPROFILE%…) ;
/// une variable inconnue reste telle quelle.
#[tauri::command]
fn expand_path(path: String) -> String {
    let mut s = path.trim().to_string();
    if s == "~" || s.starts_with("~\\") {
        if let Some(h) = dirs::home_dir() {
            s = format!("{}{}", h.display(), &s[1..]);
        }
    }
    let mut out = String::new();
    let mut rest = s.as_str();
    while let Some(i) = rest.find('%') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        let Some(j) = after.find('%') else {
            out.push('%');
            rest = after;
            continue;
        };
        let name = &after[..j];
        match std::env::var(name) {
            Ok(v) if !name.is_empty() => out.push_str(&v),
            _ => {
                out.push('%');
                out.push_str(name);
                out.push('%');
            }
        }
        rest = &after[j + 1..];
    }
    out.push_str(rest);
    out
}

/// Entrées à jour des chemins donnés (ceux qui existent encore) : actualise une liste de résultats sans relancer la recherche.
#[tauri::command]
async fn entries_of(paths: Vec<String>) -> Result<Vec<Entry>, String> {
    blocking(move || paths.iter().filter_map(|p| fs::symlink_metadata(p).ok().map(|m| path_entry(Path::new(p), &m))).collect()).await
}

/// Jusqu'à 4 images (ou vidéos) de chaque sous-dossier : les dossiers de la grille montrent leur contenu.
#[tauri::command]
async fn folder_previews(dir: String) -> Result<Vec<(String, Vec<Entry>)>, String> {
    blocking(move || {
        let subdirs: Vec<PathBuf> = fs::read_dir(&dir)
            .map(|rd| rd.flatten().filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false)).map(|e| e.path()).collect())
            .unwrap_or_default();
        let scan = |d: &PathBuf| -> Option<(String, Vec<Entry>)> {
            let mut found = Vec::new();
            for e in fs::read_dir(d).ok()?.flatten().take(PREVIEW_SCAN) {
                let p = e.path();
                let ext = p.extension().and_then(|x| x.to_str()).map(|x| x.to_ascii_lowercase()).unwrap_or_default();
                if !PREVIEW_EXT.contains(&ext.as_str()) {
                    continue;
                }
                let Ok(m) = e.metadata() else { continue };
                if m.is_file() && !is_hidden(&m) {
                    found.push(file_entry(&p, &m));
                    if found.len() == 4 {
                        break;
                    }
                }
            }
            (!found.is_empty()).then(|| (d.to_string_lossy().into_owned(), found))
        };
        let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(8);
        let chunk = subdirs.len().div_ceil(workers).max(1);
        std::thread::scope(|s| {
            let jobs: Vec<_> = subdirs.chunks(chunk).map(|part| s.spawn(move || part.iter().filter_map(scan).collect::<Vec<_>>())).collect();
            jobs.into_iter().flat_map(|j| j.join().unwrap_or_default()).collect()
        })
    })
    .await
}

#[cfg(windows)]
#[tauri::command]
async fn clipboard_text(window: WebviewWindow, text: String) -> Result<(), String> {
    on_main(&window, move |hwnd| win::clipboard_text(hwnd, &text)).await?.map_err(err)
}

/// Copie une image : le fichier ET ses pixels (pour la coller dans Discord, un navigateur, un logiciel de dessin).
#[cfg(windows)]
#[tauri::command]
async fn clipboard_image(window: WebviewWindow, path: String) -> Result<(), String> {
    let p = path.clone();
    let (png, dib) = blocking(move || imgtools::clipboard_image(Path::new(&p))).await??;
    on_main(&window, move |hwnd| win::clipboard_set_image(hwnd, &path, png, dib)).await?.map_err(err)
}

#[tauri::command]
async fn open_in_code(path: String) -> Result<(), String> {
    blocking(move || -> Result<(), String> {
        extras::quiet("code.cmd").arg(&path).spawn().map(|_| ()).map_err(err)
    })
    .await?
}

/// « Programmes et fonctionnalités » affichait encore Kane 0.5.0 (éditeur « kane ») alors que la 1.13.0 était
/// installée : l'installateur ne réécrivait pas l'entrée. Kane la remet à jour lui-même, seulement s'il tourne
/// depuis le dossier qu'elle désigne (jamais depuis une version de développement).
#[cfg(windows)]
fn fix_uninstall_entry() {
    const KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Kane Explorer";
    if cfg!(debug_assertions) {
        return;
    }
    let (Some(loc), Ok(exe)) = (win::reg_get(KEY, Some("InstallLocation")), std::env::current_exe()) else { return };
    let here = exe.parent().map(|d| d.to_string_lossy().to_lowercase());
    if here.as_deref() != Some(loc.trim_matches('"').trim_end_matches('\\').to_lowercase().as_str()) {
        return;
    }
    for (name, value) in [("DisplayVersion", env!("CARGO_PKG_VERSION")), ("Publisher", "Kane")] {
        if win::reg_get(KEY, Some(name)).as_deref() != Some(value) {
            let _ = win::reg_set(KEY, Some(name), value);
        }
    }
}

/// Fiche d'un modèle d'IA (LoRA, checkpoint…) : en-tête .safetensors et fichiers voisins (models.rs).
#[tauri::command]
async fn model_info(path: String) -> Result<models::ModelInfo, String> {
    blocking(move || models::model_info(Path::new(&path))).await?
}

/// Kane App (Kanevas) installé ? Lu une fois : le menu « Ouvrir dans Kane App » n'apparaît que s'il l'est.
#[cfg(windows)]
#[tauri::command]
async fn kanevas_available() -> Result<bool, String> {
    blocking(|| models::kanevas_exe().is_some()).await
}

/// Ouvre des images dans Kane App (espace Retouche). Kanevas n'a qu'une instance : s'il est ouvert, il les reçoit.
#[cfg(windows)]
#[tauri::command]
async fn kanevas_open(paths: Vec<String>, studio: Option<String>) -> Result<(), String> {
    blocking(move || -> Result<(), String> {
        let exe = models::kanevas_exe().ok_or("KaneApp n'est pas installé")?;
        let mut cmd = std::process::Command::new(&exe);
        cmd.args(&paths);
        // « Envoyer vers KaneApp » : onglet du Studio IA où l'image arrive (KaneApp 1.26.1 et suivants ; ignoré avant)
        if let Some(t) = studio.filter(|t| ["img2img", "inpaint", "extras", "pnginfo"].contains(&t.as_str())) {
            cmd.arg(format!("--kane-studio={t}"));
        }
        if let Some(dir) = exe.parent() {
            cmd.current_dir(dir);
        }
        cmd.spawn().map(|_| ()).map_err(err)
    })
    .await?
}

#[cfg(windows)]
#[tauri::command]
async fn set_wallpaper(path: String) -> Result<(), String> {
    blocking(move || win::set_wallpaper(&path).map_err(err)).await?
}

#[cfg(windows)]
#[tauri::command]
async fn media_props(path: String) -> Result<Vec<(String, String)>, String> {
    blocking(move || win::media_props(&path).map_err(err)).await?
}

#[tauri::command]
async fn network_adapters() -> Result<Vec<extras::Adapter>, String> {
    blocking(extras::network_adapters).await
}

/// Bascule Ethernet / Wi-Fi (« wifi », « ethernet » ou « both »). Demande l'autorisation administrateur.
#[cfg(windows)]
#[tauri::command]
async fn network_switch(target: String) -> Result<(), String> {
    blocking(move || {
        let script = extras::network_switch_script(&target).ok_or("Aucune carte réseau correspondante")?;
        let file = std::env::temp_dir().join(format!("kane-reseau-{}.txt", std::process::id()));
        fs::write(&file, script).map_err(err)?;
        let r = win::run_netsh_elevated(&file.to_string_lossy()).map_err(|_| "Bascule annulée".to_string());
        let _ = fs::remove_file(&file);
        r
    })
    .await?
}

#[derive(Serialize)]
struct Mods {
    ctrl: bool,
    shift: bool,
}

#[cfg(windows)]
#[tauri::command]
async fn start_drag(window: WebviewWindow, paths: Vec<String>) -> Result<(), String> {
    on_main(&window, move |hwnd| win::start_drag(hwnd, &paths)).await?.map_err(err)
}

/// Fait passer une fenêtre Kane au premier plan (pendant un glisser-déposer notamment).
#[cfg(windows)]
#[tauri::command]
async fn raise_window(app: tauri::AppHandle, label: String, activate: bool) -> Result<(), String> {
    let w = app.get_webview_window(&label).ok_or("Fenêtre introuvable")?;
    on_main(&w, move |hwnd| win::raise(hwnd, activate)).await
}

#[cfg(windows)]
#[tauri::command]
fn key_state() -> Mods {
    let (ctrl, shift) = win::modifiers();
    Mods { ctrl, shift }
}

/// Existe-t-il un module d'aperçu Windows pour cette extension ?
#[cfg(windows)]
#[tauri::command]
async fn has_preview_handler(ext: String) -> bool {
    blocking(move || -> bool {
        win::preview_handler_clsid(&ext).is_some()
    })
    .await
    .unwrap_or_default()
}

#[cfg(windows)]
#[tauri::command]
async fn native_preview_show(window: WebviewWindow, path: String, x: i32, y: i32, w: i32, h: i32) -> Result<(), String> {
    on_main(&window, move |hwnd| win::native_preview_show(hwnd, &path, x, y, w, h)).await?.map_err(err)
}

#[cfg(windows)]
#[tauri::command]
async fn native_preview_move(window: WebviewWindow, x: i32, y: i32, w: i32, h: i32) -> Result<(), String> {
    on_main(&window, move |_| win::native_preview_move(x, y, w, h)).await
}

#[cfg(windows)]
#[tauri::command]
async fn native_preview_visible(window: WebviewWindow, visible: bool) -> Result<(), String> {
    on_main(&window, move |_| win::native_preview_visible(visible)).await
}

#[cfg(windows)]
#[tauri::command]
async fn native_preview_alive(window: WebviewWindow) -> Result<bool, String> {
    on_main(&window, |_| win::native_preview_alive()).await
}

#[cfg(windows)]
#[tauri::command]
async fn native_preview_close(window: WebviewWindow) -> Result<(), String> {
    on_main(&window, |_| win::native_preview_close()).await
}

/* ---------- Éditeur photo intégré & Parité Explorateur Windows ---------- */

#[tauri::command]
async fn read_image_for_edit(path: String) -> Result<imgtools::EditableImage, String> {
    blocking(move || imgtools::read_image_for_edit(Path::new(&path))).await?
}

#[tauri::command]
async fn save_edited_image(
    path: String,
    data_b64: String,
    format: Option<String>,
    quality: Option<u8>,
    overwrite: Option<bool>,
) -> Result<String, String> {
    blocking(move || {
        let out = imgtools::save_edited_image(
            Path::new(&path),
            &data_b64,
            format.as_deref(),
            quality.unwrap_or(92),
            overwrite.unwrap_or(false),
            |d, n| unique_path(d, n, false),
        )?;
        Ok(out.to_string_lossy().into_owned())
    })
    .await?
}

#[tauri::command]
async fn quick_transform_image(path: String, op: String, overwrite: Option<bool>) -> Result<String, String> {
    blocking(move || {
        let out = imgtools::quick_transform_image(
            Path::new(&path),
            &op,
            overwrite.unwrap_or(true),
            |d, n| unique_path(d, n, false),
        )?;
        Ok(out.to_string_lossy().into_owned())
    })
    .await?
}

#[cfg(windows)]
#[tauri::command]
async fn run_as_admin(path: String) -> Result<(), String> {
    blocking(move || explorer_plus::run_as_admin(&path)).await?
}

#[cfg(windows)]
#[tauri::command]
async fn print_file(path: String) -> Result<(), String> {
    blocking(move || explorer_plus::print_file(&path)).await?
}

#[cfg(windows)]
#[tauri::command]
async fn open_terminal_kind(path: String, kind: String) -> Result<(), String> {
    blocking(move || explorer_plus::open_terminal_kind(&path, &kind)).await?
}

#[cfg(windows)]
#[tauri::command]
async fn run_address_command(dir: String, command: String) -> Result<explorer_plus::AddressCommandResult, String> {
    blocking(move || explorer_plus::run_address_command(&dir, &command)).await?
}

#[tauri::command]
async fn delete_permanent(paths: Vec<String>) -> Result<usize, String> {
    blocking(move || explorer_plus::delete_permanent(&paths)).await?
}

#[cfg(windows)]
#[tauri::command]
async fn get_file_attributes(path: String) -> Result<explorer_plus::FileAttrs, String> {
    blocking(move || explorer_plus::get_file_attributes(&path)).await?
}

#[cfg(windows)]
#[tauri::command]
async fn set_file_attributes(
    paths: Vec<String>,
    readonly: Option<bool>,
    hidden: Option<bool>,
    system: Option<bool>,
    archive: Option<bool>,
) -> Result<usize, String> {
    blocking(move || explorer_plus::set_file_attributes(&paths, readonly, hidden, system, archive)).await?
}

#[cfg(windows)]
#[tauri::command]
async fn mount_disk_image(path: String) -> Result<String, String> {
    blocking(move || explorer_plus::mount_disk_image(&path)).await?
}

/// Libère tous les descripteurs de dossiers/aperçus détenus par Kane avant un formatage ou une éjection.
fn release_all_watchers(app: &tauri::AppHandle) {
    let old: Vec<_> = app
        .state::<WatchState>()
        .0
        .lock()
        .map(|mut m| m.drain().map(|(_, w)| w).collect())
        .unwrap_or_default();
    drop(old);
    #[cfg(windows)]
    let _ = win::native_preview_close();
}

#[tauri::command]
async fn release_drive_handles(app: tauri::AppHandle) -> Result<(), String> {
    blocking(move || {
        release_all_watchers(&app);
        std::thread::sleep(std::time::Duration::from_millis(120));
    })
    .await
}

#[cfg(windows)]
#[tauri::command]
async fn eject_drive(app: tauri::AppHandle, drive: String) -> Result<(), String> {
    blocking(move || {
        release_all_watchers(&app);
        std::thread::sleep(std::time::Duration::from_millis(150));
        explorer_plus::eject_drive(&drive)
    })
    .await?
}

#[cfg(windows)]
#[tauri::command]
async fn format_drive(app: tauri::AppHandle, window: WebviewWindow, drive: String) -> Result<(), String> {
    let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    blocking(move || {
        release_all_watchers(&app);
        std::thread::sleep(std::time::Duration::from_millis(150));
        explorer_plus::format_drive(hwnd, &drive)
    })
    .await?
}

#[cfg(windows)]
#[tauri::command]
async fn format_drive_direct(
    app: tauri::AppHandle,
    drive: String,
    fs: String,
    label: String,
    quick: bool,
) -> Result<(), String> {
    blocking(move || {
        release_all_watchers(&app);
        std::thread::sleep(std::time::Duration::from_millis(150));
        explorer_plus::format_drive_direct(&drive, &fs, &label, quick)
    })
    .await?
}

#[cfg(windows)]
#[tauri::command]
async fn rename_volume(drive: String, label: String) -> Result<(), String> {
    blocking(move || explorer_plus::rename_volume(&drive, &label)).await?
}

#[cfg(windows)]
#[tauri::command]
async fn open_system_tool(tool: String, arg: Option<String>) -> Result<(), String> {
    blocking(move || explorer_plus::open_system_tool(&tool, arg.as_deref())).await?
}

#[cfg(windows)]
#[tauri::command]
async fn disk_cleanup(drive: String) -> Result<(), String> {
    blocking(move || explorer_plus::disk_cleanup(&drive)).await?
}

#[tauri::command]
async fn create_empty_zip(dir: String, name: Option<String>) -> Result<String, String> {
    blocking(move || explorer_plus::create_empty_zip(&dir, name.as_deref())).await?
}

#[tauri::command]
async fn create_empty_bmp(dir: String, name: Option<String>) -> Result<String, String> {
    blocking(move || explorer_plus::create_empty_bmp(&dir, name.as_deref())).await?
}

#[cfg(windows)]
#[tauri::command]
async fn create_shortcut_custom(
    target: String,
    link_path: String,
    args: Option<String>,
    working_dir: Option<String>,
    description: Option<String>,
) -> Result<String, String> {
    blocking(move || {
        explorer_plus::create_shortcut_custom(
            &target,
            &link_path,
            args.as_deref(),
            working_dir.as_deref(),
            description.as_deref(),
        )
    })
    .await?
}

#[cfg(windows)]
#[tauri::command]
async fn paste_shortcut(window: WebviewWindow, dir: String) -> Result<Vec<String>, String> {
    let (paths, _) = on_main(&window, |hwnd| win::clipboard_get(hwnd))
        .await?
        .map_err(|e| e.message())?;
    if paths.is_empty() {
        return Err("Aucun fichier dans le presse-papiers".into());
    }
    blocking(move || {
        let parent = Path::new(&dir);
        let mut created = Vec::new();
        for target in paths {
            let p = Path::new(&target);
            let stem = p.file_stem().or_else(|| p.file_name()).map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "Raccourci".into());
            let link = unique_path(parent, &format!("{stem} - Raccourci.lnk"), false);
            let saved = explorer_plus::create_shortcut_custom(
                &target,
                &link.to_string_lossy(),
                None,
                None,
                None,
            )?;
            created.push(saved);
        }
        Ok(created)
    })
    .await?
}

#[cfg(windows)]
#[tauri::command]
async fn list_recent_files(limit: Option<usize>) -> Result<Vec<explorer_plus::RecentItem>, String> {
    Ok(blocking(move || explorer_plus::list_recent_files(limit.unwrap_or(24))).await?)
}

#[tauri::command]
async fn list_subfolders(path: String, show_hidden: Option<bool>) -> Result<Vec<explorer_plus::SubfolderItem>, String> {
    blocking(move || explorer_plus::list_subfolders(&path, show_hidden.unwrap_or(false))).await?
}

#[tauri::command]
async fn search_content(root: String, query: String, max_results: Option<usize>) -> Result<Vec<explorer_plus::ContentHit>, String> {
    blocking(move || explorer_plus::search_content(&root, &query, max_results.unwrap_or(100))).await?
}

#[cfg(windows)]
#[tauri::command]
async fn pdf_info(path: String) -> Result<pdf::PdfInfo, String> {
    blocking(move || pdf::pdf_info(Path::new(&path))).await?
}

#[cfg(windows)]
#[tauri::command]
async fn pdf_render_page(path: String, page_index: u32, max_dim: Option<u32>) -> Result<String, String> {
    blocking(move || pdf::pdf_render_page(Path::new(&path), page_index, max_dim.unwrap_or(1600))).await?
}

#[cfg(windows)]
#[tauri::command]
async fn pdf_save_pages(path: String, pages: Vec<pdf::PdfSaveSpec>, overwrite: Option<bool>) -> Result<String, String> {
    blocking(move || {
        let out = pdf::pdf_save_pages(Path::new(&path), &pages, overwrite.unwrap_or(false), |d, n| unique_path(d, n, false))?;
        Ok(out.to_string_lossy().into_owned())
    })
    .await?
}

#[tauri::command]
fn sync_window_glass(window: WebviewWindow, enabled: bool, dark: Option<bool>) {
    #[cfg(windows)]
    if let Ok(h) = window.hwnd() {
        win::apply_window_glass(h, enabled, dark);
    }
    #[cfg(not(windows))]
    let _ = (window, enabled, dark);
}

#[cfg(windows)]
#[tauri::command]
async fn pdf_merge(paths: Vec<String>) -> Result<String, String> {
    blocking(move || {
        let pbs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
        let out = pdf::pdf_merge(&pbs, |d, n| unique_path(d, n, false))?;
        Ok(out.to_string_lossy().into_owned())
    })
    .await?
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(hi), Some(lo)) = (hex_val(b[i + 1]), hex_val(b[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Cache RAM LRU (64 Mo) pour les miniatures Windows : réponse immédiate sans accès disque (`fs::metadata`)
/// dès que l'estampille `v=` est fournie dans l'URL, avant même de passer par la file STA.
#[cfg(windows)]
mod thumb_cache {
    use std::collections::{HashMap, VecDeque};
    use std::sync::{Condvar, Mutex, OnceLock};

    const MAX_BYTES: usize = 64 * 1024 * 1024;
    pub type Key = (String, i32, u8, u64);

    struct Cache {
        map: HashMap<Key, (Vec<u8>, &'static str, u64)>,
        bytes: usize,
        tick: u64,
    }

    fn cache() -> &'static Mutex<Cache> {
        static C: OnceLock<Mutex<Cache>> = OnceLock::new();
        C.get_or_init(|| Mutex::new(Cache { map: HashMap::new(), bytes: 0, tick: 0 }))
    }

    pub fn get(k: &Key) -> Option<(Vec<u8>, &'static str)> {
        let mut c = cache().lock().ok()?;
        let next_tick = c.tick + 1;
        let out = {
            let entry = c.map.get_mut(k)?;
            entry.2 = next_tick;
            (entry.0.clone(), entry.1)
        };
        c.tick = next_tick;
        Some(out)
    }

    pub fn put(k: Key, data: Vec<u8>, mime: &'static str) {
        if data.len() > 2 * 1024 * 1024 {
            return;
        }
        let Ok(mut c) = cache().lock() else { return };
        if let Some((old, _, _)) = c.map.remove(&k) {
            c.bytes = c.bytes.saturating_sub(old.len());
        }
        c.bytes += data.len();
        c.tick += 1;
        let t = c.tick;
        c.map.insert(k, (data, mime, t));
        while c.bytes > MAX_BYTES && c.map.len() > 1 {
            if let Some(oldest) = c.map.iter().min_by_key(|(_, v)| v.2).map(|(k, _)| k.clone()) {
                if let Some((old, _, _)) = c.map.remove(&oldest) {
                    c.bytes = c.bytes.saturating_sub(old.len());
                }
            } else {
                break;
            }
        }
    }

    /// Pool dédié de 4 à 8 fils MTA : ne sature jamais le pool `spawn_blocking` utilisé par `list_dir` / `paste`,
    /// évite tout blocage COM STA sans pompe de messages, et sert d'abord les requêtes les plus récentes (LIFO).
    struct Pool {
        queue: Mutex<VecDeque<(String, tauri::UriSchemeResponder)>>,
        cv: Condvar,
    }

    fn pool() -> &'static Pool {
        static P: OnceLock<Pool> = OnceLock::new();
        P.get_or_init(|| {
            let p = Pool { queue: Mutex::new(VecDeque::new()), cv: Condvar::new() };
            let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(4, 8);
            for _ in 0..workers {
                std::thread::spawn(|| {
                    let _com = crate::win::ComGuard::mta();
                    let pool = pool();
                    loop {
                        let job = {
                            let mut q = pool.queue.lock().unwrap();
                            while q.is_empty() {
                                q = pool.cv.wait(q).unwrap();
                            }
                            q.pop_back()
                        };
                        if let Some((uri, responder)) = job {
                            responder.respond(crate::thumb_response(&uri));
                        }
                    }
                });
            }
            p
        })
    }

    pub fn submit(uri: String, responder: tauri::UriSchemeResponder) {
        // Chemin ultra-rapide : si la miniature est déjà en RAM (avec `v=modified` dans l'URL), on répond sur-le-champ
        // sans file d'attente ni appel `fs::metadata` sur le disque.
        if let Some(hit) = crate::thumb_fast_ram_hit(&uri) {
            responder.respond(hit);
            return;
        }
        let p = pool();
        let mut q = p.queue.lock().unwrap();
        // Si une rafale de défilement dépasse 200 miniatures en attente, on répond 404 aux plus anciennes hors-écran
        while q.len() >= 200 {
            if let Some((_, stale)) = q.pop_front() {
                stale.respond(tauri::http::Response::builder().status(404).body(Vec::new()).unwrap());
            }
        }
        q.push_back((uri, responder));
        p.cv.notify_one();
    }
}

#[cfg(windows)]
fn parse_thumb_uri(uri: &str) -> (String, i32, bool, bool, Option<u64>) {
    let rest = uri.splitn(4, '/').nth(3).unwrap_or("");
    let (p, query) = rest.split_once('?').unwrap_or((rest, ""));
    let path = pct_decode(p);
    let mut size = 128;
    let mut thumb_only = true;
    let mut cache_only = false;
    let mut ver: Option<u64> = None;
    for kv in query.split('&') {
        match kv.split_once('=') {
            Some(("s", v)) => size = v.parse().unwrap_or(128).clamp(16, 1024),
            Some(("m", "i")) => thumb_only = false,
            Some(("m", "c")) => cache_only = true,
            Some(("v", v)) => ver = v.parse::<u64>().ok().filter(|&n| n > 0),
            _ => {}
        }
    }
    (path, size, thumb_only, cache_only, ver)
}

#[cfg(windows)]
fn thumb_fast_ram_hit(uri: &str) -> Option<tauri::http::Response<Vec<u8>>> {
    let (path, size, thumb_only, cache_only, ver) = parse_thumb_uri(uri);
    let mt = ver?;
    let mode_bits = (thumb_only as u8) | ((cache_only as u8) << 1);
    let key = (path.to_lowercase(), size, mode_bits, mt);
    let (bytes, mime) = thumb_cache::get(&key)?;
    tauri::http::Response::builder()
        .header("Access-Control-Allow-Origin", "*")
        .header("Content-Type", mime)
        .header("Cache-Control", "max-age=86400")
        .body(bytes)
        .ok()
}

/// Repli direct lorsque Windows Shell (`IShellItemImageFactory`) ne fournit pas de miniature
/// (PDF sans handler shell, SVG, WebP/AVIF/HEIC, ou option Windows « Toujours afficher des icônes »).
/// Jamais appelé pour les fichiers OneDrive « en ligne uniquement » (`cache_only`).
#[cfg(windows)]
fn fallback_thumbnail(path: &str, size: i32) -> Option<(Vec<u8>, &'static str)> {
    let p = Path::new(path);
    let ext = p.extension()?.to_string_lossy().to_ascii_lowercase();
    if ext == "pdf" {
        return pdf::render_first_page_thumb(p, size.clamp(32, 1024) as u32).ok();
    }
    if ext == "svg" {
        let len = fs::metadata(p).ok()?.len();
        if len > 0 && len <= 2 * 1024 * 1024 {
            return fs::read(p).ok().map(|b| (b, "image/svg+xml"));
        }
        return None;
    }
    if matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "tif" | "tiff" | "ico" | "heic" | "heif" | "hif" | "avif"
    ) {
        let len = fs::metadata(p).ok()?.len();
        if len == 0 || len > 80 * 1024 * 1024 {
            return None;
        }
        let img = heif::open_any(p).ok()?;
        let s = size.clamp(32, 1024) as u32;
        let thumb = img.thumbnail(s, s);
        let rgba = thumb.to_rgba8();
        let has_alpha = rgba.pixels().any(|px| px[3] < 255);
        if has_alpha {
            use image::codecs::png::{CompressionType, FilterType, PngEncoder};
            use image::{ExtendedColorType, ImageEncoder};
            let mut out = Vec::new();
            PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::NoFilter)
                .write_image(rgba.as_raw(), rgba.width(), rgba.height(), ExtendedColorType::Rgba8)
                .ok()?;
            return Some((out, "image/png"));
        }
        use image::codecs::jpeg::JpegEncoder;
        use image::{ExtendedColorType, ImageEncoder};
        let rgb = thumb.to_rgb8();
        let mut out = Vec::new();
        JpegEncoder::new_with_quality(&mut out, 85)
            .write_image(rgb.as_raw(), rgb.width(), rgb.height(), ExtendedColorType::Rgb8)
            .ok()?;
        return Some((out, "image/jpeg"));
    }
    None
}

/// Sert les miniatures Windows : http://thumb.localhost/<chemin encodé>?s=taille&m=t|i|c&v=modified
#[cfg(windows)]
fn thumb_response(uri: &str) -> tauri::http::Response<Vec<u8>> {
    let (path, size, thumb_only, cache_only, ver) = parse_thumb_uri(uri);
    let builder = tauri::http::Response::builder().header("Access-Control-Allow-Origin", "*");
    if path.is_empty() || path == "undefined" {
        return builder.status(404).body(Vec::new()).unwrap();
    }
    let mode_bits = (thumb_only as u8) | ((cache_only as u8) << 1);
    let mt = ver.or_else(|| fs::metadata(&path).ok().map(|m| millis(m.modified())));
    let key = mt.map(|m| (path.to_lowercase(), size, mode_bits, m));
    if let Some(ref k) = key {
        if let Some((bytes, mime)) = thumb_cache::get(k) {
            return builder
                .header("Content-Type", mime)
                .header("Cache-Control", "max-age=86400")
                .body(bytes)
                .unwrap();
        }
    }
    let res = win::thumbnail_encoded(&path, size, thumb_only, cache_only)
        .ok()
        .or_else(|| if !cache_only && thumb_only { fallback_thumbnail(&path, size) } else { None });
    match res {
        Some((bytes, mime)) => {
            if let Some(k) = key {
                thumb_cache::put(k, bytes.clone(), mime);
            }
            builder
                .header("Content-Type", mime)
                .header("Cache-Control", "max-age=86400")
                .body(bytes)
        }
        None => builder.status(404).body(Vec::new()),
    }
    .unwrap()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = PROCESS_START.set(now_ms());
    let args: Vec<String> = std::env::args().collect();
    // Relance (« Redémarrer Kane », Ctrl+Maj+F12) : l'ancien processus doit d'abord libérer l'instance unique
    #[cfg(windows)]
    if let Some(pid) = args.iter().find_map(|a| a.strip_prefix(RELAUNCH_ARG)).and_then(|p| p.parse::<u32>().ok()) {
        win::wait_process_exit(pid, 10_000);
    }
    let initial_req = parse_launch_request(&args);
    let initial_select = initial_req.select.clone();
    let context = tauri::generate_context!();
    // Deux lancements simultanés (démarrage de Windows, Windows + E, gardien) : un seul Kane, toujours (1.26.1)
    #[cfg(windows)]
    win::single_instance_gate(&context.config().identifier);
    tauri::Builder::default()
        // Une seule instance : un nouveau lancement (Windows + E, dossier ouvert ailleurs)
        // ouvre un onglet ou réveille instantanément la fenêtre principale dans le Kane déjà lancé.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if argv.iter().any(|a| a == "--background") {
                return; // deuxième lancement « en arrière-plan » (Windows + clé Run) : rien à ouvrir
            }
            let req = parse_launch_request(&argv);
            let path = req.path.unwrap_or_else(|| HOME_ARG.into());
            let force_new = req.new_window || (path == HOME_ARG && req.select.is_none());
            let app = app.clone();
            std::thread::spawn(move || deliver_open_request(&app, &path, req.select.as_deref(), force_new));
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(LaunchPath(Mutex::new(initial_req.path.filter(|p| p != HOME_ARG))))
        .manage(WatchState::default())
        .manage(extras::SizeCache::default())
        .register_asynchronous_uri_scheme_protocol("thumb", |_ctx, request, responder| {
            let uri = request.uri().to_string();
            #[cfg(windows)]
            thumb_cache::submit(uri, responder);
            #[cfg(not(windows))]
            tauri::async_runtime::spawn_blocking(move || responder.respond(thumb_response(&uri)));
        })
        .setup(move |app| {
            // 7-Zip intégré (ressources) ; extractions temporaires inutilisées depuis 24 h effacées
            archive::init(app.path().resource_dir().ok());
            // Journal des jeux (classement des enregistrements par jeu), seulement s'il a été activé
            if let Ok(dir) = app.path().app_local_data_dir() {
                if games::journal_enabled(&dir) {
                    games::start_journal(&dir);
                }
                // Index de recherche instantanée (facultatif)
                if index::enabled(&dir) {
                    index::start(&dir);
                }
                // Recherche d'images par description (facultative)
                if vision::enabled(&dir.join("vision")) {
                    vision::start(&dir.join("vision"));
                }
                // Règles automatiques des dossiers : surveillance par évènements, prévient toutes les fenêtres
                let h = app.handle().clone();
                rules::init(&dir, Box::new(move |folder: &str, text: &str| {
                    let _ = h.emit("rules-applied", serde_json::json!({ "folder": folder, "text": text }));
                }));
            }
            std::thread::spawn(|| archive::cleanup_temp(std::time::Duration::from_secs(24 * 3600)));
            #[cfg(windows)]
            std::thread::spawn(|| dropstage::cleanup(std::time::Duration::from_secs(24 * 3600)));
            start_main_thread_watchdog(app.handle().clone());
            let background = std::env::args().any(|a| a == "--background");
            BACKGROUND_ON.store(background || background_registered(), std::sync::atomic::Ordering::Relaxed);
            #[cfg(windows)]
            {
                let guard = win::reg_get(SETTINGS_KEY, Some("GuardExplorer")).map(|v| v != "0").unwrap_or(true);
                GUARD_ON.store(guard, std::sync::atomic::Ordering::Relaxed);
                win::CLOAK_EXPLORER.store(guard, std::sync::atomic::Ordering::Relaxed);
                start_explorer_guard(app.handle().clone());
                std::thread::spawn(|| {
                    fix_uninstall_entry();
                    sync_default_explorer_if_active();
                });
            }
            if background {
                // Lancé avec Windows : aucune fenêtre, mode économe ; tout le reste démarre à la première fenêtre
                #[cfg(windows)]
                win::eco_mode(true);
            } else {
                ensure_main_window(app.handle(), None, initial_select.clone())?;
            }
            Ok(())
        })
        .on_window_event(|window, event| main_task(format!("évènement de fenêtre {event:?}").chars().take(80).collect::<String>(), || {
            // Raccourcis de secours actifs seulement quand une fenêtre de Kane est au premier plan
            #[cfg(windows)]
            if let tauri::WindowEvent::Resized(_) = event {
                if let Ok(h) = window.hwnd() {
                    win::refresh_window_glass_on_resize(h);
                }
            }
            #[cfg(windows)]
            if let tauri::WindowEvent::Focused(on) = event {
                if *on {
                    win::hotkeys_active(true);
                } else {
                    let app = window.app_handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(150));
                        if !app.webview_windows().values().any(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false)) {
                            win::hotkeys_active(false);
                        }
                    });
                }
            }
            // Mode arrière-plan : fermer la fenêtre principale la gare en mémoire (invisible, aperçus/surveillances coupés)
            // pour que Windows + E et l'ouverture des dossiers réaffichent Kane en moins de 10 ms.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main"
                    && BACKGROUND_ON.load(std::sync::atomic::Ordering::Relaxed)
                    && !FORCE_EXIT.load(std::sync::atomic::Ordering::SeqCst)
                {
                    api.prevent_close();
                    #[cfg(windows)]
                    {
                        let _ = win::native_preview_close();
                        win::hotkeys_active(false);
                    }
                    let _ = window.hide();
                    if let Ok(mut map) = window.state::<WatchState>().0.lock() {
                        let prefix = format!("{}#", window.label());
                        map.retain(|k, _| k != window.label() && !k.starts_with(&prefix));
                    }
                    let _ = window.emit("window-parked", ());
                    schedule_idle(window.app_handle().clone());
                    return;
                }
            }
            // Fenêtre fermée : on arrête sa surveillance de dossier, l'aperçu natif et les hooks obsolètes
            if let tauri::WindowEvent::Destroyed = event {
                #[cfg(windows)]
                {
                    if let Ok(h) = window.hwnd() {
                        win::forget_window_glass(h);
                    }
                    let _ = win::native_preview_close();
                    dropstage::purge_dead();
                }
                if let Ok(mut map) = window.state::<WatchState>().0.lock() {
                    let prefix = format!("{}#", window.label());
                    map.retain(|k, _| k != window.label() && !k.starts_with(&prefix));
                }
                if BACKGROUND_ON.load(std::sync::atomic::Ordering::Relaxed) {
                    schedule_idle(window.app_handle().clone());
                }
            }
        }))
        .invoke_handler(tracked(tauri::generate_handler![
            list_dir,
            startup_report,
            diag_note,
            debug_block_main,
            startup_log,
            restart_app,
            quit_app,
            explorer_guard,
            background_status,
            set_background,
            launch_path,
            check_update,
            install_update,
            default_explorer_status,
            set_default_explorer,
            open_in_windows_explorer,
            image_meta,
            scan_prompts,
            dir_info,
            scan_subdirs,
            git_status,
            extra_places,
            dir_sizes,
            cancel_scan,
            clear_size_cache,
            find_duplicates,
            rename_batch,
            tools,
            convert,
            upscale_info,
            upscale_download,
            upscale_run,
            upscale_cancel,
            strip_metadata,
            file_hashes,
            unblock_files,
            folder_size,
            convert_images,
            pdf_to_images,
            images_to_pdf,
            video_frames,
            resize_images,
            compare_dirs,
            create_shortcut,
            desktop_path,
            make_dirs,
            clipboard_image,
            clipboard_text,
            similar_images,
            folder_previews,
            open_in_code,
            model_info,
            kanevas_available,
            kanevas_open,
            set_wallpaper,
            media_props,
            network_adapters,
            network_switch,
            onedrive_set,
            new_window,
            windows_folder_options,
            dir_count,
            path_states,
            file_columns,
            trash_restore,
            trash_list,
            index_status,
            index_set,
            index_search,
            vision_status,
            vision_set,
            vision_folders,
            vision_search,
            vision_similar,
            rules_list,
            rules_save,
            rules_apply_now,
            rules_log,
            recording_games,
            game_journal,
            trash_restore_items,
            trash_delete,
            trash_empty,
            search_tree,
            search_cancel,
            entries_of,
            expand_path,
            undo_moves,
            archive_list,
            archive_stamp,
            archive_extract,
            archive_extract_temp,
            archive_create,
            archive_cancel,
            archive_staging,
            archive_discard,
            archive_finish_folder,
            move_items,
            remove_empty_dirs,
            create_file,
            read_text,
            places,
            drives,
            open_path,
            archivers_list,
            open_in_archiver,
            net_computers,
            net_shares,
            net_login,
            net_map,
            net_disconnect,
            reveal_path,
            open_terminal,
            rename_entry,
            trash_paths,
            create_folder,
            paste,
            paste_conflicts,
            copy_cancel,
            copy_retry,
            watch_dir,
            shell_menu,
            properties,
            open_with,
            clipboard_set,
            clipboard_get,
            clipboard_clear,
            clipboard_paste_image,
            start_drag,
            drop_guard,
            drop_staged,
            raise_window,
            key_state,
            has_preview_handler,
            native_preview_show,
            native_preview_move,
            native_preview_visible,
            native_preview_alive,
            native_preview_close,
            read_image_for_edit,
            save_edited_image,
            quick_transform_image,
            run_as_admin,
            print_file,
            open_terminal_kind,
            run_address_command,
            delete_permanent,
            get_file_attributes,
            set_file_attributes,
            mount_disk_image,
            release_drive_handles,
            eject_drive,
            format_drive,
            format_drive_direct,
            rename_volume,
            open_system_tool,
            disk_cleanup,
            create_empty_zip,
            create_empty_bmp,
            create_shortcut_custom,
            paste_shortcut,
            list_recent_files,
            list_subfolders,
            search_content,
            pdf_info,
            pdf_render_page,
            pdf_save_pages,
            pdf_merge,
            sync_window_glass
        ]))
        .build(context)
        .expect("erreur au lancement de Kane Explorer")
        .run(|_app, event| {
            // Mode arrière-plan : fermer la dernière fenêtre ne ferme pas Kane (sauf « Quitter complètement Kane »)
            if let tauri::RunEvent::ExitRequested { api, code, .. } = &event {
                if code.is_none()
                    && BACKGROUND_ON.load(std::sync::atomic::Ordering::Relaxed)
                    && !FORCE_EXIT.load(std::sync::atomic::Ordering::SeqCst)
                {
                    api.prevent_exit();
                }
            }
        });
}

#[cfg(test)]
mod paste_tests {
    use super::*;

    #[test]
    fn pct_decode_utf8_sans_panic() {
        assert_eq!(pct_decode("C:/Images/100%€/%aé/test%20ok.png"), "C:/Images/100%€/%aé/test ok.png");
        assert_eq!(pct_decode("%"), "%");
        assert_eq!(pct_decode("%2"), "%2");
    }

    /// La surveillance du fil principal reconnaît un glisser même quand une commande s'exécute pendant ce temps.
    #[test]
    fn surveillance_glisser() {
        let drag = |_: u8| main_task("commande list_dir", || MAIN_TASK.lock().unwrap().clone());
        let name = main_fn_name(std::any::type_name_of_val(&drag).replace("surveillance_glisser", "start_drag").as_str());
        assert!(is_modal_task(&name), "{name}");
        let inside = main_task(name.clone(), || drag(0));
        assert_eq!(inside, vec![name, "commande list_dir".to_string()]);
        assert!(MAIN_TASK.lock().unwrap().is_empty());
        assert_eq!(main_fn_name("kane_explorer_lib::win::clipboard_get"), "presse-papiers (clipboard_get)");
    }

    /// « Garder les deux » sur un dossier déjà présent : « Projet (2) », sans rien fusionner ni dupliquer dedans.
    #[test]
    fn garder_les_deux_dossier() {
        let base = std::env::temp_dir().join(format!("kane-paste-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (src, dest) = (base.join("src").join("Projet"), base.join("dest"));
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(dest.join("Projet")).unwrap();
        fs::write(src.join("a.txt"), b"1").unwrap();
        fs::write(dest.join("Projet").join("a.txt"), b"2").unwrap();
        let (mut reserved, mut ops, mut merged, mut replaced) = (Default::default(), Vec::new(), Vec::new(), Vec::new());
        plan_paste(&src, &dest, Act::Both, &mut reserved, &mut ops, &mut merged, &mut replaced);
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].2.as_deref(), Some("Projet (2)"));
        assert!(merged.is_empty() && replaced.is_empty());
        // « Ignorer » (= fusionner en gardant l'existant) : fusion, rien à copier pour a.txt
        let (mut reserved, mut ops, mut merged, mut replaced) = (Default::default(), Vec::new(), Vec::new(), Vec::new());
        plan_paste(&src, &dest, Act::Skip, &mut reserved, &mut ops, &mut merged, &mut replaced);
        assert!(ops.is_empty() && merged.len() == 1);
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(windows)]
    #[test]
    fn dib_vers_bmp_valide() {
        let mut img = image::RgbaImage::new(2, 2);
        img.put_pixel(0, 0, image::Rgba([255, 0, 0, 255]));
        let mut full_bmp = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut full_bmp), image::ImageFormat::Bmp)
            .unwrap();
        let dib = &full_bmp[14..];
        let rebuilt = win::dib_to_bmp(dib).expect("en-tête BMP reconstruit");
        let decoded = image::load_from_memory_with_format(&rebuilt, image::ImageFormat::Bmp).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (2, 2));
        assert!(win::dib_to_bmp(&[0u8; 10]).is_none());
    }

    #[test]
    fn analyse_arguments_explorateur() {
        let s = |list: &[&str]| list.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(parse_launch_request(&s(&["kane"])), LaunchRequest { path: None, select: None, new_window: false });
        assert_eq!(parse_launch_request(&s(&["kane", "--new-window"])), LaunchRequest { path: None, select: None, new_window: true });
        assert_eq!(
            parse_launch_request(&s(&["kane", "--new-window", "D:\\Posts"])),
            LaunchRequest { path: Some("D:\\Posts".into()), select: None, new_window: true }
        );
        assert_eq!(
            parse_launch_request(&s(&["kane", "/select,C:\\Images\\photo.png"])),
            LaunchRequest { path: Some("C:\\Images".into()), select: Some("C:\\Images\\photo.png".into()), new_window: false }
        );
        assert_eq!(
            parse_launch_request(&s(&["kane", "/n,/select,\"D:\\Tests\\a b.txt\""])),
            LaunchRequest { path: Some("D:\\Tests".into()), select: Some("D:\\Tests\\a b.txt".into()), new_window: true }
        );
        assert_eq!(
            parse_launch_request(&s(&["kane", "/e,C:"])),
            LaunchRequest { path: Some("C:\\".into()), select: None, new_window: false }
        );
        assert_eq!(
            parse_launch_request(&s(&["kane", "shell:RecycleBinFolder"])),
            LaunchRequest { path: Some("::trash".into()), select: None, new_window: false }
        );
        assert_eq!(
            parse_launch_request(&s(&["kane", "::{F02C1A0D-BE21-4350-88B0-7367FC96EF3C}"])),
            LaunchRequest { path: Some("::network".into()), select: None, new_window: false }
        );
    }

    #[cfg(windows)]
    #[test]
    fn list_dir_win32_et_cache_miniatures() {
        let base = std::env::temp_dir().join(format!("kane-fastdir-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("SousDossier")).unwrap();
        let file = base.join("exemple.txt");
        fs::write(&file, b"bonjour kane").unwrap();

        let entries = list_dir_sync(&base.to_string_lossy()).unwrap();
        assert_eq!(entries.len(), 2);
        let d = entries.iter().find(|e| e.name == "SousDossier").expect("dossier trouvé");
        let f = entries.iter().find(|e| e.name == "exemple.txt").expect("fichier trouvé");
        assert!(d.is_dir && d.size == 0);
        assert!(!f.is_dir && f.size == 12 && f.modified > 0);

        // Réponse immédiate du cache RAM sans appel disque (même pour un chemin fictif)
        let fake_key = ("c:\\inexistant\\img.jpg".to_string(), 128, 1u8, 123456789u64);
        thumb_cache::put(fake_key, vec![1, 2, 3, 4], "image/jpeg");
        let resp = thumb_fast_ram_hit("http://thumb.localhost/C%3A%5Cinexistant%5Cimg.jpg?s=128&m=t&v=123456789")
            .expect("réponse immédiate en RAM");
        assert_eq!(resp.body(), &vec![1, 2, 3, 4]);

        // Repli direct (image PNG, SVG et PDF) + rejet propre d'un chemin "undefined"
        let bad = thumb_response("http://thumb.localhost/undefined?s=720&m=t&v=undefined");
        assert_eq!(bad.status(), 404);

        let png_path = base.join("mini.png");
        let mut img = image::RgbaImage::new(64, 48);
        for px in img.pixels_mut() {
            *px = image::Rgba([40, 120, 220, 255]);
        }
        img.save(&png_path).unwrap();
        let (jpg_bytes, jpg_mime) = fallback_thumbnail(&png_path.to_string_lossy(), 32).expect("repli image");
        assert_eq!(jpg_mime, "image/jpeg");
        assert!(!jpg_bytes.is_empty());

        let svg_path = base.join("icone.svg");
        fs::write(&svg_path, b"<svg xmlns='http://www.w3.org/2000/svg' width='32' height='32'></svg>").unwrap();
        let (svg_bytes, svg_mime) = fallback_thumbnail(&svg_path.to_string_lossy(), 64).expect("repli svg");
        assert_eq!(svg_mime, "image/svg+xml");
        assert!(!svg_bytes.is_empty());

        let pdf_path = pdf::images_to_pdf(&[png_path.clone()], |d, n| d.join(n)).expect("création PDF de test");
        let (pdf_bytes, pdf_mime) = fallback_thumbnail(&pdf_path.to_string_lossy(), 128).expect("repli miniature PDF");
        assert_eq!(pdf_mime, "image/png");
        assert!(pdf_bytes.len() > 100);

        let _ = fs::remove_dir_all(&base);
    }
}
