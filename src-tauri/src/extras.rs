//! Fonctions « créatives » : métadonnées IA (Forge / A1111), projets,
//! Wallpaper Engine, Git, analyse de l'espace disque, doublons, renommage en lot, ffmpeg.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

/// Lance un programme sans ouvrir de fenêtre console.
pub fn quiet(program: &str) -> Command {
    let mut c = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c
}

/// Fichier OneDrive « en ligne uniquement » : le lire le téléchargerait, on l'évite.
pub fn cloud_only(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const OFFLINE: u32 = 0x1000;
        const RECALL_ON_OPEN: u32 = 0x4_0000;
        const RECALL_ON_DATA_ACCESS: u32 = 0x40_0000;
        m.file_attributes() & (OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS) != 0
    }
    #[cfg(not(windows))]
    {
        let _ = m;
        false
    }
}

/* ---------------- Métadonnées de génération IA ---------------- */

/// Textes intégrés à une image : « parameters » (Forge / A1111)...
pub fn image_meta(path: &Path) -> Vec<(String, String)> {
    image_meta_with(path, false)
}

/// `quick` (lecture de tout un dossier) : un PNG dont les textes de génération précèdent l'image (Forge, A1111,
/// ComfyUI, InvokeAI, NovelAI : tous par PIL) n'est pas lu au-delà. Kanevas, lui, les écrit après l'image :
/// sans texte de génération avant les données, on continue jusqu'au bout. L'aperçu d'un fichier lit toujours tout.
fn image_meta_with(path: &Path, quick: bool) -> Vec<(String, String)> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let r = match ext.as_str() {
        "png" => png_text(path, quick),
        "jpg" | "jpeg" => jpeg_comment(path),
        "webp" => webp_comment(path),
        _ => None,
    };
    r.unwrap_or_default()
}

/// Clés des textes de génération (Forge / A1111, ComfyUI, InvokeAI, NovelAI).
const AI_KEYS: [&str; 6] = ["parameters", "prompt", "workflow", "invokeai_metadata", "sd-metadata", "Comment"];

/// Lit les blocs tEXt / iTXt d'un PNG en sautant les données d'image (rapide).
fn png_text(path: &Path, quick: bool) -> Option<Vec<(String, String)>> {
    let mut f = BufReader::with_capacity(8 * 1024, File::open(path).ok()?);
    let mut sig = [0u8; 8];
    f.read_exact(&mut sig).ok()?;
    if &sig != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let mut out = Vec::new();
    loop {
        let mut head = [0u8; 8];
        if f.read_exact(&mut head).is_err() {
            break;
        }
        let len = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as u64;
        let kind = &head[4..8];
        if (kind == b"tEXt" || kind == b"iTXt") && len < 8 * 1024 * 1024 {
            let mut data = vec![0u8; len as usize];
            f.read_exact(&mut data).ok()?;
            f.seek_relative(4).ok()?; // CRC
            if let Some(nul) = data.iter().position(|&b| b == 0) {
                let key = String::from_utf8_lossy(&data[..nul]).into_owned();
                let rest = &data[nul + 1..];
                let text = if kind == b"tEXt" {
                    rest.iter().map(|&b| b as char).collect() // latin-1
                } else {
                    // iTXt : drapeau compression, méthode, langue\0, mot-clé traduit\0, texte
                    if rest.len() < 2 || rest[0] != 0 {
                        continue; // texte compressé : ignoré
                    }
                    let mut p = &rest[2..];
                    for _ in 0..2 {
                        let n = p.iter().position(|&b| b == 0).unwrap_or(p.len());
                        p = &p[(n + 1).min(p.len())..];
                    }
                    String::from_utf8_lossy(p).into_owned()
                };
                out.push((key, text));
            }
        } else if kind == b"IEND" || (quick && kind == b"IDAT" && out.iter().any(|(k, _)| AI_KEYS.contains(&k.as_str()))) {
            break;
        } else {
            f.seek_relative(len as i64 + 4).ok()?;
        }
    }
    Some(out)
}

/// JPEG : commentaire EXIF « UserComment » (format utilisé par Forge / A1111).
/// Seuls les en-têtes de segments sont lus, jusqu'au début de l'image (quelques Ko au lieu de 512 Ko par photo).
fn jpeg_comment(path: &Path) -> Option<Vec<(String, String)>> {
    let mut f = BufReader::with_capacity(8 * 1024, File::open(path).ok()?);
    let mut soi = [0u8; 2];
    f.read_exact(&mut soi).ok()?;
    if soi != [0xFF, 0xD8] {
        return None;
    }
    for _ in 0..64 {
        let mut h = [0u8; 4];
        f.read_exact(&mut h).ok()?;
        if h[0] != 0xFF || matches!(h[1], 0xDA | 0xD9) {
            break; // données d'image (SOS) ou fin : plus de métadonnées après
        }
        let len = u16::from_be_bytes([h[2], h[3]]) as usize;
        if len < 2 {
            break;
        }
        if h[1] == 0xE1 {
            let mut seg = vec![0u8; len - 2];
            f.read_exact(&mut seg).ok()?;
            if seg.starts_with(b"Exif\0\0") {
                return tiff_user_comment(&seg[6..]).map(|t| vec![("parameters".into(), t)]);
            }
        } else {
            f.seek_relative(len as i64 - 2).ok()?;
        }
    }
    None
}

/// WebP : bloc EXIF du conteneur RIFF (souvent après l'image : on saute de bloc en bloc sans lire les données).
fn webp_comment(path: &Path) -> Option<Vec<(String, String)>> {
    let mut f = BufReader::with_capacity(8 * 1024, File::open(path).ok()?);
    let mut head = [0u8; 12];
    f.read_exact(&mut head).ok()?;
    if &head[..4] != b"RIFF" || &head[8..12] != b"WEBP" {
        return None;
    }
    for _ in 0..64 {
        let mut c = [0u8; 8];
        if f.read_exact(&mut c).is_err() {
            break;
        }
        let len = u32::from_le_bytes([c[4], c[5], c[6], c[7]]) as usize;
        if &c[..4] == b"EXIF" {
            if len > 16 * 1024 * 1024 {
                return None;
            }
            let mut exif = vec![0u8; len];
            f.read_exact(&mut exif).ok()?;
            let body = exif.strip_prefix(b"Exif\0\0").unwrap_or(&exif);
            return tiff_user_comment(body).map(|t| vec![("parameters".into(), t)]);
        }
        f.seek_relative((len + (len & 1)) as i64).ok()?;
    }
    None
}

/// Cherche la balise UserComment (0x9286) dans un bloc TIFF/EXIF.
fn tiff_user_comment(t: &[u8]) -> Option<String> {
    let le = t.get(..2)? == b"II";
    let u16_at = |o: usize| -> Option<u16> {
        let b = t.get(o..o + 2)?;
        Some(if le { u16::from_le_bytes([b[0], b[1]]) } else { u16::from_be_bytes([b[0], b[1]]) })
    };
    let u32_at = |o: usize| -> Option<u32> {
        let b = t.get(o..o + 4)?;
        Some(if le { u32::from_le_bytes([b[0], b[1], b[2], b[3]]) } else { u32::from_be_bytes([b[0], b[1], b[2], b[3]]) })
    };
    let find = |ifd: usize, tag: u16| -> Option<(u32, u32)> {
        let n = u16_at(ifd)? as usize;
        (0..n).find_map(|k| {
            let e = ifd + 2 + k * 12;
            (u16_at(e)? == tag).then(|| Some((u32_at(e + 4)?, u32_at(e + 8)?)))?
        })
    };
    let ifd0 = u32_at(4)? as usize;
    let (_, exif_ifd) = find(ifd0, 0x8769)?;
    let (count, offset) = find(exif_ifd as usize, 0x9286)?;
    let data = t.get(offset as usize..offset as usize + count as usize)?;
    let (prefix, body) = data.split_at(8.min(data.len()));
    let text = if prefix.starts_with(b"UNICODE") {
        // UTF-16 (gros-boutiste chez piexif, parfois petit-boutiste)
        let be = body.first() == Some(&0);
        let wide: Vec<u16> = body
            .chunks_exact(2)
            .map(|c| if be { u16::from_be_bytes([c[0], c[1]]) } else { u16::from_le_bytes([c[0], c[1]]) })
            .collect();
        String::from_utf16_lossy(&wide)
    } else {
        String::from_utf8_lossy(body).into_owned()
    };
    let text = text.trim_matches(char::from(0)).trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// Prompts de toutes les images d'un dossier (pour la recherche « p: »).
pub fn scan_prompts(dir: &Path) -> HashMap<String, String> {
    let files: Vec<PathBuf> = fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.metadata().map(|m| !cloud_only(&m)).unwrap_or(false))
                .map(|e| e.path())
                .filter(|p| {
                    matches!(
                        p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(),
                        Some("png" | "jpg" | "jpeg" | "webp")
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let out = Mutex::new(HashMap::new());
    let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(8);
    let chunk = files.len().div_ceil(workers).max(1);
    std::thread::scope(|s| {
        for part in files.chunks(chunk) {
            let out = &out;
            s.spawn(move || {
                for p in part {
                    let text: Vec<String> = image_meta_with(p, true).into_iter().map(|(_, v)| v).collect();
                    if !text.is_empty() {
                        out.lock().unwrap().insert(p.to_string_lossy().into_owned(), text.join("\n"));
                    }
                }
            });
        }
    });
    out.into_inner().unwrap()
}

/* ---------------- Dossiers : projets, Git, Wallpaper Engine ---------------- */

#[derive(Serialize, Default, Clone)]
pub struct WeProject {
    pub title: String,
    pub kind: String,
    pub preview: Option<String>,
}

#[derive(Serialize, Default)]
pub struct DirInfo {
    pub path: String,
    pub git_branch: Option<String>,
    pub projects: Vec<String>,
    pub we: Option<WeProject>,
}

/// Branche Git d'un dépôt (lecture directe de .git/HEAD, sans lancer git).
fn git_branch_at(repo: &Path) -> Option<String> {
    let dotgit = repo.join(".git");
    let gitdir = if dotgit.is_dir() {
        dotgit
    } else {
        let txt = fs::read_to_string(&dotgit).ok()?; // sous-module / worktree : « gitdir: ... »
        let p = PathBuf::from(txt.strip_prefix("gitdir:")?.trim());
        if p.is_absolute() { p } else { repo.join(p) }
    };
    let head = fs::read_to_string(gitdir.join("HEAD")).ok()?;
    Some(match head.trim().strip_prefix("ref: refs/heads/") {
        Some(b) => b.to_string(),
        None => head.trim().chars().take(7).collect(), // HEAD détachée
    })
}

/// Dépôt Git contenant ce dossier (remonte l'arborescence).
pub fn git_root(path: &Path) -> Option<PathBuf> {
    path.ancestors().find(|p| p.join(".git").exists()).map(Path::to_path_buf)
}

fn we_project(dir: &Path) -> Option<WeProject> {
    let txt = fs::read_to_string(dir.join("project.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&txt).ok()?;
    let kind = v.get("type")?.as_str()?.to_lowercase();
    let preview = v
        .get("preview")
        .and_then(|p| p.as_str())
        .map(|p| dir.join(p))
        .filter(|p| p.exists())
        .map(|p| p.to_string_lossy().into_owned());
    Some(WeProject {
        title: v.get("title").and_then(|t| t.as_str()).unwrap_or("").to_string(),
        kind,
        preview,
    })
}

/// Types de projets reconnus dans un dossier (d'après ses fichiers).
fn project_kinds(dir: &Path) -> Vec<String> {
    let Ok(rd) = fs::read_dir(dir) else { return vec![] };
    let names: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().to_lowercase()).collect();
    let has = |n: &str| names.iter().any(|x| x == n);
    let ends = |s: &str| names.iter().any(|x| x.ends_with(s));
    let mut k = Vec::new();
    let mut add = |cond: bool, name: &str| {
        if cond {
            k.push(name.to_string());
        }
    };
    add(has("package.json"), "Node.js");
    add(has("cargo.toml"), "Rust");
    add(has("pyproject.toml") || has("requirements.txt") || has("setup.py"), "Python");
    add(ends(".sln") || ends(".csproj"), ".NET");
    add(has("go.mod"), "Go");
    add(has("cmakelists.txt"), "C/C++");
    add(has("default.project.json") || ends(".rbxl") || ends(".rbxlx"), "Roblox");
    add(ends(".uproject"), "Unreal");
    add(has("projectsettings") && has("assets"), "Unity");
    add(ends(".veg"), "VEGAS");
    add(has("webui.bat") || has("webui-user.bat") || has("launch.py"), "Stable Diffusion");
    add(has("project.json") && (has("scene.json") || ends(".mp4")), "Wallpaper Engine");
    if has("index.html") && k.is_empty() {
        k.push("Site web".into());
    }
    k
}

pub fn dir_info(path: &Path) -> DirInfo {
    DirInfo {
        path: path.to_string_lossy().into_owned(),
        git_branch: git_root(path).and_then(|r| git_branch_at(&r)),
        projects: project_kinds(path),
        we: we_project(path),
    }
}

/// Infos des sous-dossiers (badges Git, projets, Wallpaper Engine).
pub fn scan_subdirs(dir: &Path) -> Vec<DirInfo> {
    let Ok(rd) = fs::read_dir(dir) else { return vec![] };
    let dirs: Vec<PathBuf> = rd
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.path())
        .collect();
    let probe = |p: &PathBuf| -> Option<DirInfo> {
        let branch = p.join(".git").exists().then(|| git_branch_at(p)).flatten();
        let we = we_project(p);
        let projects = if branch.is_some() || p.join("package.json").exists() || p.join("Cargo.toml").exists() {
            project_kinds(p)
        } else {
            vec![]
        };
        (branch.is_some() || we.is_some() || !projects.is_empty()).then(|| DirInfo {
            path: p.to_string_lossy().into_owned(),
            git_branch: branch,
            projects,
            we,
        })
    };
    // Petits dossiers : sur place ; sinon 8 fils (disque réseau ou OneDrive : les attentes se chevauchent)
    if dirs.len() < 32 {
        return dirs.iter().filter_map(probe).collect();
    }
    let out = Mutex::new(Vec::new());
    let next = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|s| {
        for _ in 0..8 {
            s.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(p) = dirs.get(i) else { break };
                if let Some(d) = probe(p) {
                    out.lock().unwrap().push(d);
                }
            });
        }
    });
    out.into_inner().unwrap()
}

#[derive(Serialize)]
pub struct GitStatus {
    pub branch: String,
    pub changed: usize,
    pub ahead: usize,
    pub behind: usize,
}

/// État du dépôt (nécessite git installé).
pub fn git_status(path: &Path) -> Option<GitStatus> {
    let root = git_root(path)?;
    let out = quiet("git").arg("-C").arg(&root).args(["status", "--porcelain=v1", "-b"]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let txt = String::from_utf8_lossy(&out.stdout);
    let mut lines = txt.lines();
    let head = lines.next().unwrap_or("");
    let branch = head.trim_start_matches("## ").split("...").next().unwrap_or("").to_string();
    let num = |key: &str| {
        head.split(key).nth(1).and_then(|s| s.split(|c: char| !c.is_ascii_digit()).next()).and_then(|n| n.parse().ok()).unwrap_or(0)
    };
    Some(GitStatus { branch, changed: lines.count(), ahead: num("ahead "), behind: num("behind ") })
}

/* ---------------- Raccourcis : OBS, Wallpaper Engine, Forge ---------------- */

/// Dossier d'enregistrement configuré dans OBS Studio.
pub fn obs_folder() -> Option<PathBuf> {
    let profiles = dirs::config_dir()?.join("obs-studio").join("basic").join("profiles");
    for profile in fs::read_dir(profiles).ok()?.flatten() {
        let Ok(ini) = fs::read_to_string(profile.path().join("basic.ini")) else { continue };
        for line in ini.lines() {
            for key in ["RecFilePath=", "FilePath="] {
                if let Some(v) = line.strip_prefix(key) {
                    // OBS écrit parfois les antislashs doublés (C:\\Users\\...) : on les ramène à un seul (sauf le \\ d'un chemin réseau)
                    let v = v.trim();
                    let (head, tail) = if v.starts_with("\\\\") { v.split_at(2) } else { ("", v) };
                    let mut tail = tail.to_string();
                    while tail.contains("\\\\") {
                        tail = tail.replace("\\\\", "\\");
                    }
                    let p = PathBuf::from(format!("{head}{tail}"));
                    if p.is_dir() {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

/// Dossiers « workshop » de Wallpaper Engine (toutes les bibliothèques Steam).
pub fn wallpaper_engine_folders(steam: Option<PathBuf>) -> Vec<PathBuf> {
    let Some(steam) = steam else { return vec![] };
    let mut libs = vec![steam.clone()];
    if let Ok(vdf) = fs::read_to_string(steam.join("steamapps").join("libraryfolders.vdf")) {
        for line in vdf.lines() {
            let l = line.trim();
            if let Some(rest) = l.strip_prefix("\"path\"") {
                let p = rest.trim().trim_matches('"').replace("\\\\", "\\");
                libs.push(PathBuf::from(p));
            }
        }
    }
    let mut out: Vec<PathBuf> = libs
        .into_iter()
        .map(|l| l.join("steamapps").join("workshop").join("content").join("431960"))
        .filter(|p| p.is_dir())
        .collect();
    out.dedup();
    out
}

/// Dossiers « outputs » de Stable Diffusion Forge / A1111 (recherche peu profonde).
pub fn forge_outputs(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut check = |dir: &Path| {
        for cand in [dir.join("outputs"), dir.join("webui").join("outputs")] {
            if cand.is_dir() && !found.contains(&cand) {
                found.push(cand);
            }
        }
    };
    for root in roots {
        let Ok(rd) = fs::read_dir(root) else { continue };
        for e in rd.flatten().filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false)) {
            let name = e.file_name().to_string_lossy().to_lowercase();
            if name.contains("forge") || name.contains("stable-diffusion") || name.contains("webui") {
                check(&e.path());
            }
            // un niveau de plus (ex. D:\IA\webui_forge)
            if name.contains("ia") || name.contains("ai") || name.contains("sd") || name.contains("stable") {
                if let Ok(rd2) = fs::read_dir(e.path()) {
                    for e2 in rd2.flatten() {
                        let n2 = e2.file_name().to_string_lossy().to_lowercase();
                        if n2.contains("forge") || n2.contains("stable-diffusion") || n2.contains("webui") {
                            check(&e2.path());
                        }
                    }
                }
            }
        }
    }
    found
}

/* ---------------- Analyse de l'espace disque ---------------- */

pub static CANCEL: AtomicBool = AtomicBool::new(false);

#[derive(Default)]
pub struct SizeCache(pub Mutex<HashMap<String, (u64, u64)>>); // chemin (minuscules) -> (taille, nb fichiers)

fn key(p: &Path) -> String {
    p.to_string_lossy().to_lowercase()
}

/// Taille d'un dossier (récursif), en mémorisant celle de chaque sous-dossier.
fn walk_size(dir: &Path, cache: &mut HashMap<String, (u64, u64)>) -> (u64, u64) {
    if CANCEL.load(Ordering::Relaxed) {
        return (0, 0);
    }
    let (mut size, mut files) = (0u64, 0u64);
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                let (s, f) = walk_size(&e.path(), cache);
                size += s;
                files += f;
            } else if ft.is_file() {
                size += e.metadata().map(|m| m.len()).unwrap_or(0);
                files += 1;
            }
            // liens / jonctions ignorés (évite les doubles comptes et les boucles)
        }
    }
    cache.insert(key(dir), (size, files));
    (size, files)
}

#[derive(Serialize)]
pub struct SizeEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub files: u64,
}

/// Taille de chaque élément d'un dossier, sous-dossiers analysés en parallèle.
pub fn dir_sizes(dir: &Path, cache: &SizeCache) -> Vec<SizeEntry> {
    CANCEL.store(false, Ordering::Relaxed);
    let Ok(rd) = fs::read_dir(dir) else { return vec![] };
    let entries: Vec<_> = rd.flatten().collect();
    let mut out = Vec::new();
    let mut todo = Vec::new();
    for e in &entries {
        let Ok(ft) = e.file_type() else { continue };
        let name = e.file_name().to_string_lossy().into_owned();
        if ft.is_dir() {
            let p = e.path();
            if let Some(&(s, f)) = cache.0.lock().unwrap().get(&key(&p)) {
                out.push(SizeEntry { name, path: p.to_string_lossy().into_owned(), is_dir: true, size: s, files: f });
            } else {
                todo.push((name, p));
            }
        } else if ft.is_file() {
            let size = e.metadata().map(|m| m.len()).unwrap_or(0);
            out.push(SizeEntry { name, path: e.path().to_string_lossy().into_owned(), is_dir: false, size, files: 1 });
        }
    }
    let results = Mutex::new(Vec::new());
    let next = std::sync::atomic::AtomicUsize::new(0);
    // 8 fils au plus (avant : un fil par sous-dossier, des milliers pour un gros dossier)
    std::thread::scope(|s| {
        for _ in 0..todo.len().min(8) {
            s.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some((name, p)) = todo.get(i) else { break };
                let mut local = HashMap::new();
                let (size, files) = walk_size(p, &mut local);
                results.lock().unwrap().push((SizeEntry { name: name.clone(), path: p.to_string_lossy().into_owned(), is_dir: true, size, files }, local));
            });
        }
    });
    let mut c = cache.0.lock().unwrap();
    for (entry, local) in results.into_inner().unwrap() {
        if !CANCEL.load(Ordering::Relaxed) {
            c.extend(local);
        }
        out.push(entry);
    }
    out.sort_by(|a, b| b.size.cmp(&a.size));
    out
}

/* ---------------- Doublons ---------------- */

#[derive(Serialize, Clone)]
pub struct DupFile {
    pub path: String,
    pub size: u64,
    pub modified: u64,
}

fn hash_file(p: &Path, limit: Option<u64>, buf: &mut [u8]) -> Option<[u8; 32]> {
    let f = File::open(p).ok()?;
    let mut r: Box<dyn Read> = match limit {
        Some(l) => Box::new(f.take(l)),
        None => Box::new(f),
    };
    let mut h = Sha256::new();
    loop {
        if CANCEL.load(Ordering::Relaxed) {
            return None;
        }
        let n = r.read(buf).ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Some(h.finalize().into())
}

/// Fichiers identiques (même taille, puis même contenu SHA-256), récursif.
pub fn find_duplicates(dir: &Path) -> Vec<Vec<DupFile>> {
    CANCEL.store(false, Ordering::Relaxed);
    let mut by_size: HashMap<u64, Vec<DupFile>> = HashMap::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        if CANCEL.load(Ordering::Relaxed) {
            return vec![];
        }
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                stack.push(e.path());
            } else if ft.is_file() {
                let Ok(m) = e.metadata() else { continue };
                if m.len() < 1024 || cloud_only(&m) {
                    continue; // tout petits fichiers sans intérêt ; fichiers OneDrive non téléchargés
                }
                let modified = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                by_size.entry(m.len()).or_default().push(DupFile { path: e.path().to_string_lossy().into_owned(), size: m.len(), modified });
            }
        }
    }
    let mut groups = Vec::new();
    let mut quick_buf = vec![0u8; 64 * 1024];
    let mut full_buf = vec![0u8; 256 * 1024];
    for (_, files) in by_size.into_iter().filter(|(_, v)| v.len() > 1) {
        // 1) empreinte rapide SHA-256 sur le début du fichier, 2) empreinte SHA-256 complète
        let mut quick: HashMap<[u8; 32], Vec<DupFile>> = HashMap::new();
        for f in files {
            if let Some(h) = hash_file(Path::new(&f.path), Some(64 * 1024), &mut quick_buf) {
                quick.entry(h).or_default().push(f);
            }
        }
        for (_, cands) in quick.into_iter().filter(|(_, v)| v.len() > 1) {
            let mut full: HashMap<[u8; 32], Vec<DupFile>> = HashMap::new();
            for f in cands {
                if let Some(h) = hash_file(Path::new(&f.path), None, &mut full_buf) {
                    full.entry(h).or_default().push(f);
                }
            }
            groups.extend(full.into_values().filter(|v| v.len() > 1));
        }
        if CANCEL.load(Ordering::Relaxed) {
            return vec![];
        }
    }
    for g in &mut groups {
        g.sort_by_key(|f| f.modified); // le plus ancien en premier (= l'original)
    }
    groups.sort_by(|a, b| (b[0].size * (b.len() as u64 - 1)).cmp(&(a[0].size * (a.len() as u64 - 1))));
    groups
}

/* ---------------- Renommage en lot ---------------- */

/// Renomme plusieurs éléments en deux temps (évite les collisions entre eux).
pub fn rename_batch(pairs: &[(String, String)]) -> Result<Vec<String>, String> {
    let sources: Vec<String> = pairs.iter().map(|(s, _)| s.to_lowercase()).collect();
    let mut targets = Vec::new();
    for (src, name) in pairs {
        let name = name.trim();
        if name.is_empty() || name.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
            return Err(format!("Nom invalide : « {name} »"));
        }
        let t = Path::new(src).parent().ok_or("Chemin invalide")?.join(name);
        let tl = t.to_string_lossy().to_lowercase();
        if targets.iter().any(|x: &PathBuf| x.to_string_lossy().to_lowercase() == tl) {
            return Err(format!("Deux éléments recevraient le même nom : « {name} »"));
        }
        if t.exists() && !sources.contains(&tl) {
            return Err(format!("« {name} » existe déjà"));
        }
        targets.push(t);
    }
    // Deux temps (noms provisoires puis définitifs) : permet d'échanger des noms (A → B, B → A).
    // Un fichier verrouillé (ouvert ailleurs) garde son nom d'origine ; jusqu'en 1.21.0, une erreur en cours de route
    // laissait les fichiers déjà traités sous leur nom provisoire « ~kane-….tmp ».
    let stamp = std::process::id();
    let mut temps: Vec<Option<PathBuf>> = Vec::new();
    for (i, (src, _)) in pairs.iter().enumerate() {
        let tmp = Path::new(src).with_file_name(format!("~kane-{stamp}-{i}.tmp"));
        temps.push(fs::rename(src, &tmp).is_ok().then_some(tmp));
    }
    let mut out = Vec::new();
    for (((src, _), tmp), target) in pairs.iter().zip(&temps).zip(&targets) {
        let Some(tmp) = tmp else {
            out.push(src.clone()); // pas bougé
            continue;
        };
        // (le nom visé peut encore être pris par un fichier verrouillé : fs::rename l'écraserait)
        if !target.exists() && fs::rename(tmp, target).is_ok() {
            out.push(target.to_string_lossy().into_owned());
        } else {
            let _ = fs::rename(tmp, src); // nom d'origine
            out.push(src.clone());
        }
    }
    if out.iter().zip(pairs).all(|(o, (src, _))| o == src) {
        return Err("Aucun élément n'a pu être renommé (fichiers utilisés par un autre programme ?)".into());
    }
    Ok(out)
}

/* ---------------- Réseau (Ethernet / Wi-Fi) ---------------- */

#[derive(Serialize, Clone)]
pub struct Adapter {
    pub name: String,
    pub description: String,
    pub status: String, // Up, Disconnected, Disabled...
    pub kind: String,   // ethernet | wifi
}

/// Cartes réseau physiques (lecture seule, sans droits administrateur) : lecture native par Windows
/// (`win::physical_adapters`, GetIfTable2), plus de PowerShell caché depuis 1.21.0.
pub fn network_adapters() -> Vec<Adapter> {
    #[cfg(windows)]
    {
        crate::win::physical_adapters()
            .into_iter()
            .map(|(name, description, status, kind)| Adapter { name, description, status, kind })
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// Fichier de commandes `netsh` de bascule réseau (exécuté en administrateur). Cibles :
/// « only:<nom> » (n'utiliser que cette carte), « enable:<nom> », « disable:<nom> »,
/// « all » (tout activer), « wifi » / « ethernet » (par type). La carte à activer passe toujours en premier.
pub fn network_switch_script(target: &str) -> Option<String> {
    let adapters = network_adapters();
    network_switch_lines(&adapters, target)
}

fn network_switch_lines(adapters: &[Adapter], target: &str) -> Option<String> {
    let line = |name: &str, on: bool| {
        format!("interface set interface name=\"{}\" admin={}\r\n", name.replace('"', ""), if on { "enabled" } else { "disabled" })
    };
    let lines = |names: Vec<&str>, on: bool| names.into_iter().map(|n| line(n, on)).collect::<String>();
    let known = |name: &str| adapters.iter().any(|a| a.name == name);
    let names = |f: &dyn Fn(&Adapter) -> bool| adapters.iter().filter(|a| f(a)).map(|a| a.name.as_str()).collect::<Vec<_>>();
    let script = if let Some(name) = target.strip_prefix("only:") {
        if !known(name) {
            return None;
        }
        format!("{}{}", line(name, true), lines(names(&|a| a.name != name), false))
    } else if let Some(name) = target.strip_prefix("enable:") {
        known(name).then(|| line(name, true))?
    } else if let Some(name) = target.strip_prefix("disable:") {
        known(name).then(|| line(name, false))?
    } else {
        match target {
            "wifi" => format!("{}{}", lines(names(&|a| a.kind == "wifi"), true), lines(names(&|a| a.kind == "ethernet"), false)),
            "ethernet" => format!("{}{}", lines(names(&|a| a.kind == "ethernet"), true), lines(names(&|a| a.kind == "wifi"), false)),
            "all" | "both" => lines(names(&|_| true), true),
            _ => return None,
        }
    };
    (!script.is_empty()).then_some(script)
}

/* ---------------- Conversions (ffmpeg) ---------------- */

pub fn tool_available(name: &str) -> bool {
    let arg = if name == "code" { "--version" } else { "-version" };
    let program = if name == "code" { "code.cmd" } else { name };
    quiet(program).arg(arg).output().map(|o| o.status.success()).unwrap_or(false)
}

fn duration_secs(input: &Path) -> Option<f64> {
    let probe = crate::video::ffmpeg_path()
        .and_then(|p| p.parent().map(|d| d.join("ffprobe.exe")))
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "ffprobe".to_string());
    if let Ok(out) = quiet(&probe)
        .args(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"])
        .arg(input)
        .output()
    {
        if let Ok(v) = String::from_utf8_lossy(&out.stdout).trim().parse::<f64>() {
            if v > 0.0 {
                return Some(v);
            }
        }
    }
    #[cfg(windows)]
    if let Some(secs) = crate::win::media_duration_secs(&input.to_string_lossy()) {
        return Some(secs);
    }
    None
}

/// Convertit un fichier avec ffmpeg selon un préréglage. Renvoie le chemin créé.
pub fn convert(input: &Path, preset: &str, unique: impl Fn(&Path, &str) -> PathBuf) -> Result<PathBuf, String> {
    let stem = input.file_stem().and_then(|s| s.to_str()).unwrap_or("fichier").to_string();
    let dir = input.parent().ok_or("Chemin invalide")?;
    let (suffix, args): (&str, Vec<String>) = match preset {
        "discord" => {
            // Vise ~9,5 Mo (limite Discord gratuite : 10 Mo)
            let dur = duration_secs(input).ok_or("Durée de la vidéo introuvable (ffprobe)")?.max(1.0);
            let total = 9.5 * 8.0 * 1024.0 * 1024.0 / dur;
            let v = ((total - 96_000.0).max(120_000.0)) as u64;
            ("_discord.mp4", vec![
                "-c:v".into(), "libx264".into(), "-preset".into(), "veryfast".into(),
                "-b:v".into(), v.to_string(), "-maxrate".into(), v.to_string(), "-bufsize".into(), (v * 2).to_string(),
                "-vf".into(), "scale='min(1280,iw)':-2".into(),
                "-c:a".into(), "aac".into(), "-b:a".into(), "96k".into(), "-movflags".into(), "+faststart".into(),
            ])
        }
        "mp4" => ("_h264.mp4", vec![
            "-c:v".into(), "libx264".into(), "-crf".into(), "20".into(), "-preset".into(), "medium".into(),
            "-c:a".into(), "aac".into(), "-b:a".into(), "192k".into(), "-movflags".into(), "+faststart".into(),
        ]),
        // H.265 : environ deux fois plus léger que H.264 à qualité égale (étiquette hvc1 : lu par Windows et les Mac)
        "h265" => ("_h265.mp4", vec![
            "-c:v".into(), "libx265".into(), "-crf".into(), "24".into(), "-preset".into(), "medium".into(), "-tag:v".into(), "hvc1".into(),
            "-c:a".into(), "aac".into(), "-b:a".into(), "160k".into(), "-movflags".into(), "+faststart".into(),
        ]),
        "webm" => (".webm", vec![
            "-c:v".into(), "libvpx-vp9".into(), "-crf".into(), "32".into(), "-b:v".into(), "0".into(), "-row-mt".into(), "1".into(),
            "-c:a".into(), "libopus".into(), "-b:a".into(), "128k".into(),
        ]),
        // MKV : simple changement de conteneur, instantané, sans perte
        "mkv" => (".mkv", vec!["-map".into(), "0".into(), "-c".into(), "copy".into()]),
        "mp3" => (".mp3", vec!["-vn".into(), "-c:a".into(), "libmp3lame".into(), "-q:a".into(), "2".into()]),
        "wav" => (".wav", vec!["-vn".into(), "-c:a".into(), "pcm_s16le".into()]),
        "flac" => (".flac", vec!["-vn".into(), "-c:a".into(), "flac".into()]),
        "m4a" => (".m4a", vec!["-vn".into(), "-c:a".into(), "aac".into(), "-b:a".into(), "192k".into()]),
        "opus" => (".opus", vec!["-vn".into(), "-c:a".into(), "libopus".into(), "-b:a".into(), "128k".into()]),
        "gif" => (".gif", vec![
            "-vf".into(), "fps=15,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse".into(),
            "-loop".into(), "0".into(),
        ]),
        "jpg" => (".jpg", vec!["-q:v".into(), "2".into()]),
        "png" => (".png", vec![]),
        "webp" => (".webp", vec!["-quality".into(), "90".into()]),
        // AVIF (image fixe) : libaom, 2 s pour 17 Mpx ; la transparence n'est pas conservée
        "avif" => (".avif", vec![
            "-c:v".into(), "libaom-av1".into(), "-crf".into(), "28".into(), "-cpu-used".into(), "6".into(), "-row-mt".into(), "1".into(),
            "-still-picture".into(), "1".into(), "-pix_fmt".into(), "yuv420p".into(),
        ]),
        _ => return Err("Préréglage inconnu".into()),
    };
    let out = unique(dir, &format!("{stem}{suffix}"));
    let res = crate::video::ffmpeg()?
        .args(["-hide_banner", "-loglevel", "error", "-y", "-i"])
        .arg(input)
        .args(&args)
        .arg(&out)
        .output()
        .map_err(|e| format!("ffmpeg introuvable : {e}"))?;
    if !res.status.success() {
        let _ = fs::remove_file(&out);
        let msg = String::from_utf8_lossy(&res.stderr);
        return Err(format!("Échec de la conversion : {}", msg.lines().last().unwrap_or("erreur inconnue")));
    }
    Ok(out)
}

/* ---------------- Ranger (déplacements groupés, annulables), ZIP ---------------- */

#[derive(Serialize, Default)]
pub struct MoveResult {
    /// Déplacements réellement effectués : (ancien chemin, nouveau chemin)
    pub done: Vec<(String, String)>,
    pub failed: Vec<String>,
}

/// Nom libre dans `dir` : "photo.png" -> "photo (2).png"
fn free_name(dir: &Path, name: &str) -> PathBuf {
    let p = dir.join(name);
    if !p.exists() {
        return p;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (2..).map(|n| dir.join(format!("{stem} ({n}){ext}"))).find(|c| !c.exists()).unwrap()
}

/// Déplace chaque (source, destination) ; crée les dossiers manquants, ne remplace jamais rien.
pub fn move_items(moves: &[(String, String)]) -> MoveResult {
    let mut r = MoveResult::default();
    for (from, to) in moves {
        let to = Path::new(to);
        let (Some(parent), Some(name)) = (to.parent(), to.file_name()) else {
            r.failed.push(from.clone());
            continue;
        };
        let ok = fs::create_dir_all(parent).is_ok() && {
            let target = free_name(parent, &name.to_string_lossy());
            match fs::rename(from, &target) {
                Ok(()) => {
                    r.done.push((from.clone(), target.to_string_lossy().into_owned()));
                    true
                }
                Err(_) => false,
            }
        };
        if !ok {
            r.failed.push(from.clone());
        }
    }
    r
}

/// Supprime les dossiers vides indiqués (annulation d'un rangement) ; ignore les autres.
pub fn remove_empty_dirs(paths: &[String]) {
    for p in paths {
        let _ = fs::remove_dir(p);
    }
}

pub fn create_file(parent: &Path, name: &str, content: &str) -> Result<String, String> {
    if name.is_empty() || name.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
        return Err("Nom invalide. Ces caractères sont interdits : \\ / : * ? \" < > |".into());
    }
    let target = free_name(parent, name);
    fs::write(&target, content).map_err(|e| e.to_string())?;
    Ok(target.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Renommage en lot : échange de noms, et un fichier verrouillé garde son nom sans rien écraser ni laisser de « ~kane-….tmp ».
    #[test]
    fn renommage_en_lot() {
        let dir = std::env::temp_dir().join(format!("kane-lot-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let p = |n: &str| dir.join(n).to_string_lossy().into_owned();
        for (n, c) in [("a.txt", "A"), ("b.txt", "B"), ("c.txt", "C")] {
            fs::write(dir.join(n), c).unwrap();
        }
        // Échange a <-> b
        let out = rename_batch(&[(p("a.txt"), "b.txt".into()), (p("b.txt"), "a.txt".into())]).unwrap();
        assert_eq!(out, vec![p("b.txt"), p("a.txt")]);
        assert_eq!(fs::read_to_string(dir.join("b.txt")).unwrap(), "A");
        // c verrouillé (ouvert sans partage) : a -> c impossible, c -> d impossible ; rien n'est écrasé
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let lock = fs::OpenOptions::new().read(true).share_mode(0).open(dir.join("c.txt")).unwrap();
            let out = rename_batch(&[(p("c.txt"), "d.txt".into()), (p("b.txt"), "e.txt".into())]).unwrap();
            assert_eq!(out, vec![p("c.txt"), p("e.txt")]);
            assert!(rename_batch(&[(p("c.txt"), "f.txt".into())]).is_err());
            drop(lock);
            assert_eq!(fs::read_to_string(dir.join("c.txt")).unwrap(), "C");
        }
        let left: Vec<String> = fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert!(left.iter().all(|n| !n.starts_with("~kane-")), "{left:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    /// Durée de la lecture des prompts d'un vrai dossier : `SCAN_DIR=… cargo test --lib mesure_scan -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn mesure_scan() {
        let dir = std::env::var("SCAN_DIR").unwrap();
        for essai in 1..=3 {
            let t = std::time::Instant::now();
            let n = scan_prompts(Path::new(&dir)).len();
            println!("essai {essai} : {n} images avec prompt, {:?}", t.elapsed());
        }
        // La lecture rapide doit trouver les mêmes textes que la lecture complète
        let rapide = scan_prompts(Path::new(&dir));
        for e in fs::read_dir(&dir).unwrap().flatten() {
            let complet: Vec<String> = image_meta(&e.path()).into_iter().map(|(_, v)| v).collect();
            let key = e.path().to_string_lossy().into_owned();
            assert_eq!(rapide.get(&key).cloned().unwrap_or_default(), complet.join("\n"), "{key}");
        }
    }

    fn temp_file(name: &str, bytes: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kane-meta-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        fs::write(&p, bytes).unwrap();
        p
    }

    fn png_chunk(kind: &[u8], data: &[u8]) -> Vec<u8> {
        [&(data.len() as u32).to_be_bytes()[..], kind, data, &[0, 0, 0, 0]].concat()
    }

    /// EXIF minimal (petit-boutiste) : IFD0 → sous-IFD EXIF → UserComment « ASCII\0\0\0 » + texte.
    fn exif_with_comment(text: &str) -> Vec<u8> {
        let comment = [&b"ASCII\0\0\0"[..], text.as_bytes()].concat();
        let mut t = b"II*\0".to_vec();
        t.extend_from_slice(&8u32.to_le_bytes()); // IFD0 en 8
        t.extend_from_slice(&1u16.to_le_bytes());
        t.extend_from_slice(&[0x69, 0x87, 4, 0, 1, 0, 0, 0]);
        t.extend_from_slice(&26u32.to_le_bytes()); // sous-IFD EXIF en 26
        t.extend_from_slice(&0u32.to_le_bytes());
        t.extend_from_slice(&1u16.to_le_bytes());
        t.extend_from_slice(&[0x86, 0x92, 7, 0]);
        t.extend_from_slice(&(comment.len() as u32).to_le_bytes());
        t.extend_from_slice(&44u32.to_le_bytes()); // texte en 44
        t.extend_from_slice(&0u32.to_le_bytes());
        t.extend_from_slice(&comment);
        t
    }

    #[test]
    fn png_textes_avant_et_apres_l_image() {
        let sig = b"\x89PNG\r\n\x1a\n".to_vec();
        let png = [sig, png_chunk(b"IHDR", &[0; 13]), png_chunk(b"tEXt", b"parameters\0chat, 1girl"), png_chunk(b"IDAT", &[1; 300]),
            png_chunk(b"tEXt", b"apres\0x"), png_chunk(b"IEND", &[])].concat();
        let p = temp_file("a.png", &png);
        assert_eq!(image_meta(&p), vec![("parameters".into(), "chat, 1girl".into()), ("apres".into(), "x".into())]);
        assert_eq!(image_meta_with(&p, true), vec![("parameters".into(), "chat, 1girl".into())]); // arrêt aux données d'image
        // Kanevas : prompt après l'image, rien avant -> lu jusqu'au bout
        let sig = b"\x89PNG\r\n\x1a\n".to_vec();
        let kanevas = [sig, png_chunk(b"IHDR", &[0; 13]), png_chunk(b"IDAT", &[1; 300]), png_chunk(b"IDAT", &[1; 300]),
            png_chunk(b"iTXt", b"parameters\0\0\0\0\0chat"), png_chunk(b"IEND", &[])].concat();
        assert_eq!(image_meta_with(&temp_file("k.png", &kanevas), true), vec![("parameters".into(), "chat".into())]);
    }

    #[test]
    fn jpeg_commentaire_apres_d_autres_segments() {
        let exif = [&b"Exif\0\0"[..], &exif_with_comment("Steps: 20, Seed: 42")].concat();
        let seg = |m: u8, d: &[u8]| [&[0xFF, m][..], &((d.len() + 2) as u16).to_be_bytes(), d].concat();
        let jpg = [&[0xFF, 0xD8][..], &seg(0xE0, b"JFIF\0\x01\x01"), &seg(0xE2, &[9; 500]), &seg(0xE1, &exif), &[0xFF, 0xDA, 0, 2], &[7; 2000]].concat();
        let p = temp_file("a.jpg", &jpg);
        assert_eq!(image_meta(&p), vec![("parameters".into(), "Steps: 20, Seed: 42".into())]);
        let sans = [&[0xFF, 0xD8][..], &seg(0xE0, b"JFIF\0"), &[0xFF, 0xDA, 0, 2], &[7; 50]].concat();
        assert!(image_meta(&temp_file("b.jpg", &sans)).is_empty());
    }

    #[test]
    fn webp_exif_apres_l_image() {
        let chunk = |k: &[u8], d: &[u8]| [k, &(d.len() as u32).to_le_bytes()[..], d, if d.len() % 2 == 1 { &[0][..] } else { &[][..] }].concat();
        let body = [chunk(b"VP8X", &[0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0]), chunk(b"VP8L", &[1; 4001]),
            chunk(b"EXIF", &[&b"Exif\0\0"[..], &exif_with_comment("chat")].concat())].concat();
        let webp = [&b"RIFF"[..], &((body.len() + 4) as u32).to_le_bytes(), b"WEBP", &body].concat();
        assert_eq!(image_meta(&temp_file("a.webp", &webp)), vec![("parameters".into(), "chat".into())]);
    }
}

#[cfg(test)]
mod reseau_tests {
    use super::*;

    fn a(name: &str, kind: &str) -> Adapter {
        Adapter { name: name.into(), description: String::new(), status: "Up".into(), kind: kind.into() }
    }

    /// Lignes netsh de la bascule : la carte choisie d'abord, les autres ensuite ; noms inconnus refusés.
    #[test]
    fn lignes_netsh() {
        let list = [a("Wi-Fi 2", "wifi"), a("CPL", "ethernet"), a("Reseau Principal", "ethernet")];
        assert_eq!(
            network_switch_lines(&list, "only:CPL").unwrap(),
            "interface set interface name=\"CPL\" admin=enabled\r\ninterface set interface name=\"Wi-Fi 2\" admin=disabled\r\ninterface set interface name=\"Reseau Principal\" admin=disabled\r\n"
        );
        assert_eq!(network_switch_lines(&list, "disable:Wi-Fi 2").unwrap(), "interface set interface name=\"Wi-Fi 2\" admin=disabled\r\n");
        assert!(network_switch_lines(&list, "wifi").unwrap().starts_with("interface set interface name=\"Wi-Fi 2\" admin=enabled"));
        assert!(network_switch_lines(&list, "only:Inconnue").is_none());
        assert!(network_switch_lines(&list, "nimporte").is_none());
    }

    /// Lecture native comparée à « Get-NetAdapter -Physical » (lecture seule) :
    /// `cargo test cartes_reseau -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn cartes_reseau() {
        let native = network_adapters();
        println!("natif : {:#?}", native.iter().map(|a| (&a.name, &a.status, &a.kind, &a.description)).collect::<Vec<_>>());
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", "Get-NetAdapter -Physical | ForEach-Object { $_.Name + '|' + $_.Status }"])
            .output()
            .unwrap();
        let ps: Vec<(String, String)> = String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| l.trim().split_once('|').map(|(n, s)| (n.to_string(), s.to_string())))
            .collect();
        println!("Get-NetAdapter : {ps:?}");
        for (n, s) in &ps {
            let m = native.iter().find(|a| &a.name == n).unwrap_or_else(|| panic!("{n} absent de la lecture native"));
            assert_eq!(&m.status, s, "{n}");
        }
        assert_eq!(native.len(), ps.len(), "cartes en trop dans la lecture native");
    }
}
