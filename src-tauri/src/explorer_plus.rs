//! Parité Explorateur Windows : exécution admin, impression, terminaux, suppression définitive,
//! attributs de fichiers, montage ISO/VHD, éjection lecteur, formatage, nettoyage de disque,
//! raccourcis avancés, dossier compressé vide, fichiers récents, sous-dossiers et recherche de contenu.

use serde::Serialize;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/* ---------------- Attributs & zone de téléchargement ---------------- */

#[derive(Serialize)]
pub struct FileAttrs {
    pub readonly: bool,
    pub hidden: bool,
    pub system: bool,
    pub archive: bool,
    pub blocked: bool,
}

#[cfg(windows)]
pub fn get_file_attributes(path: &str) -> Result<FileAttrs, String> {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::{
        GetFileAttributesW, FILE_ATTRIBUTE_ARCHIVE, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_READONLY,
        FILE_ATTRIBUTE_SYSTEM, INVALID_FILE_ATTRIBUTES,
    };
    let wide = HSTRING::from(path);
    let raw = unsafe { GetFileAttributesW(&wide) };
    if raw == INVALID_FILE_ATTRIBUTES {
        return Err("Impossible de lire les attributs du fichier".into());
    }
    let blocked = fs::metadata(format!("{path}:Zone.Identifier")).is_ok();
    Ok(FileAttrs {
        readonly: (raw & FILE_ATTRIBUTE_READONLY.0) != 0,
        hidden: (raw & FILE_ATTRIBUTE_HIDDEN.0) != 0,
        system: (raw & FILE_ATTRIBUTE_SYSTEM.0) != 0,
        archive: (raw & FILE_ATTRIBUTE_ARCHIVE.0) != 0,
        blocked,
    })
}

#[cfg(windows)]
pub fn set_file_attributes(
    paths: &[String],
    readonly: Option<bool>,
    hidden: Option<bool>,
    system: Option<bool>,
    archive: Option<bool>,
) -> Result<usize, String> {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::{
        GetFileAttributesW, SetFileAttributesW, FILE_ATTRIBUTE_ARCHIVE, FILE_ATTRIBUTE_HIDDEN,
        FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_SYSTEM, FILE_FLAGS_AND_ATTRIBUTES,
        INVALID_FILE_ATTRIBUTES,
    };
    let mut done = 0usize;
    for path in paths {
        let wide = HSTRING::from(path.as_str());
        let raw = unsafe { GetFileAttributesW(&wide) };
        if raw == INVALID_FILE_ATTRIBUTES {
            continue;
        }
        let mut next = raw;
        let mut apply = |opt: Option<bool>, bit: u32| {
            if let Some(on) = opt {
                if on {
                    next |= bit;
                } else {
                    next &= !bit;
                }
            }
        };
        apply(readonly, FILE_ATTRIBUTE_READONLY.0);
        apply(hidden, FILE_ATTRIBUTE_HIDDEN.0);
        apply(system, FILE_ATTRIBUTE_SYSTEM.0);
        apply(archive, FILE_ATTRIBUTE_ARCHIVE.0);
        unsafe {
            SetFileAttributesW(&wide, FILE_FLAGS_AND_ATTRIBUTES(next))
                .map_err(|e| format!("Attributs impossibles à modifier : {}", e.message()))?;
        }
        done += 1;
    }
    Ok(done)
}

/* ---------------- Verbes Shell (Admin, Impression, Terminaux) ---------------- */

#[cfg(windows)]
fn shell_verb(verb: &str, file: &str, params: Option<&str>, dir: Option<&str>) -> Result<(), String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::{ShellExecuteExW, SHELLEXECUTEINFOW};
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let v = HSTRING::from(verb);
    let f = HSTRING::from(file);
    let p = params.map(HSTRING::from);
    let d = dir.map(HSTRING::from);
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        lpVerb: PCWSTR(v.as_ptr()),
        lpFile: PCWSTR(f.as_ptr()),
        lpParameters: p.as_ref().map_or(PCWSTR::null(), |s| PCWSTR(s.as_ptr())),
        lpDirectory: d.as_ref().map_or(PCWSTR::null(), |s| PCWSTR(s.as_ptr())),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    unsafe {
        ShellExecuteExW(&mut info).map_err(|e| format!("Action refusée ou impossible : {}", e.message()))
    }
}

#[cfg(windows)]
pub fn run_as_admin(path: &str) -> Result<(), String> {
    let dir = Path::new(path).parent().and_then(|p| p.to_str());
    shell_verb("runas", path, None, dir)
}

#[cfg(windows)]
pub fn print_file(path: &str) -> Result<(), String> {
    let dir = Path::new(path).parent().and_then(|p| p.to_str());
    shell_verb("print", path, None, dir)
}

#[cfg(windows)]
pub fn open_terminal_kind(path: &str, kind: &str) -> Result<(), String> {
    match kind {
        "wt" => {
            if Command::new("wt").args(["-d", path]).spawn().is_ok() {
                return Ok(());
            }
            Command::new("powershell")
                .args(["-NoExit"])
                .current_dir(path)
                .spawn()
                .map(|_| ())
                .map_err(|e| e.to_string())
        }
        "wt-admin" => {
            let params = format!("-d \"{}\"", path.trim_end_matches('\\'));
            shell_verb("runas", "wt.exe", Some(&params), Some(path))
                .or_else(|_| open_terminal_kind(path, "powershell-admin"))
        }
        "powershell" => Command::new("powershell.exe")
            .args(["-NoExit"])
            .current_dir(path)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string()),
        "powershell-admin" => {
            let escaped = path.replace('\'', "''");
            let params = format!("-NoExit -Command \"Set-Location -LiteralPath '{escaped}'\"");
            shell_verb("runas", "powershell.exe", Some(&params), Some(path))
        }
        "cmd" => Command::new("cmd.exe")
            .args(["/K"])
            .current_dir(path)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string()),
        "cmd-admin" => {
            let params = format!("/K cd /d \"{}\"", path.trim_end_matches('\\'));
            shell_verb("runas", "cmd.exe", Some(&params), Some(path))
        }
        _ => open_terminal_kind(path, "wt"),
    }
}

/* ---------------- Suppression définitive (Maj+Suppr) ---------------- */

pub fn delete_permanent(paths: &[String]) -> Result<usize, String> {
    let mut done = 0usize;
    for p in paths {
        let pb = PathBuf::from(p);
        if !pb.exists() && fs::symlink_metadata(&pb).is_err() {
            continue;
        }
        let meta = fs::symlink_metadata(&pb).map_err(|e| format!("{p} : {e}"))?;
        if meta.is_dir() && !meta.file_type().is_symlink() {
            // Enlever l'attribut lecture seule si nécessaire avant suppression
            clear_readonly_recursive(&pb);
            fs::remove_dir_all(&pb).map_err(|e| format!("Impossible de supprimer « {} » : {e}", pb.display()))?;
        } else {
            clear_readonly_one(&pb);
            fs::remove_file(&pb).map_err(|e| format!("Impossible de supprimer « {} » : {e}", pb.display()))?;
        }
        done += 1;
    }
    Ok(done)
}

fn clear_readonly_one(p: &Path) {
    if let Ok(meta) = fs::metadata(p) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(p, perms);
        }
    }
}

fn clear_readonly_recursive(dir: &Path) {
    clear_readonly_one(dir);
    if let Ok(rd) = fs::read_dir(dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() && !entry.file_type().map(|t| t.is_symlink()).unwrap_or(false) {
                clear_readonly_recursive(&p);
            } else {
                clear_readonly_one(&p);
            }
        }
    }
}

/* ---------------- Lecteurs : type, montage ISO/VHD, éjection, formatage, nettoyage ---------------- */

#[cfg(windows)]
pub fn drive_type_str(path: &str) -> &'static str {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    let wide = HSTRING::from(path);
    match unsafe { GetDriveTypeW(&wide) } {
        2 => "removable",
        3 => "fixed",
        4 => "network",
        5 => "cdrom",
        6 => "ramdisk",
        _ => "unknown",
    }
}

#[cfg(windows)]
pub fn mount_disk_image(path: &str) -> Result<String, String> {
    let escaped = path.replace('\'', "''");
    let script = format!(
        "$img = Mount-DiskImage -ImagePath '{escaped}' -PassThru; \
         $vol = $img | Get-Volume; \
         if ($vol -and $vol.DriveLetter) {{ \"$($vol.DriveLetter):\\\" }}"
    );
    let out = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { "Impossible de monter l'image disque".into() } else { err });
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[cfg(windows)]
pub fn eject_drive(drive: &str) -> Result<(), String> {
    let letter = drive.chars().next().filter(|c| c.is_ascii_alphabetic()).ok_or("Lecteur invalide")?;
    let root = format!("{}:", letter.to_ascii_uppercase());
    let script = format!(
        "$d = '{root}'; \
         try {{ \
           $vol = Get-Volume -DriveLetter '{letter}' -ErrorAction SilentlyContinue; \
           $img = $vol | Get-DiskImage -ErrorAction SilentlyContinue; \
           if ($img) {{ Dismount-DiskImage -ImagePath $img.ImagePath | Out-Null; exit 0 }} \
         }} catch {{}}; \
         $shell = New-Object -ComObject Shell.Application; \
         $item = $shell.NameSpace(17).ParseName($d); \
         if ($item) {{ $item.InvokeVerb('Eject'); exit 0 }} \
         exit 1",
        letter = letter.to_ascii_uppercase()
    );
    let out = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("Impossible d'éjecter {root} (vérifiez qu'aucun fichier n'est ouvert)"));
    }
    Ok(())
}

#[cfg(windows)]
pub fn format_drive(drive: &str) -> Result<(), String> {
    let letter = drive.chars().next().filter(|c| c.is_ascii_alphabetic()).ok_or("Lecteur invalide")?;
    let idx = (letter.to_ascii_uppercase() as u32) - ('A' as u32);
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::{SHFormatDrive, SHFMT_ID_DEFAULT, SHFMT_OPT_FULL};
    unsafe {
        let _ = SHFormatDrive(HWND::default(), idx, SHFMT_ID_DEFAULT, SHFMT_OPT_FULL);
    }
    Ok(())
}

#[cfg(windows)]
pub fn disk_cleanup(drive: &str) -> Result<(), String> {
    let letter = drive.chars().next().filter(|c| c.is_ascii_alphabetic()).ok_or("Lecteur invalide")?;
    Command::new("cleanmgr.exe")
        .args(["/d", &letter.to_ascii_uppercase().to_string()])
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/* ---------------- Dossier compressé vide & Raccourcis avancés ---------------- */

pub fn create_empty_zip(dir: &str, name: Option<&str>) -> Result<String, String> {
    let base = name.unwrap_or("Nouveau dossier compressé").trim();
    let stem = base.strip_suffix(".zip").unwrap_or(base);
    let parent = Path::new(dir);
    let mut candidate = parent.join(format!("{stem}.zip"));
    let mut n = 2u32;
    while candidate.exists() {
        candidate = parent.join(format!("{stem} ({n}).zip"));
        n += 1;
    }
    let file = File::create(&candidate).map_err(|e| e.to_string())?;
    let z = zip::ZipWriter::new(file);
    z.finish().map_err(|e| e.to_string())?;
    Ok(candidate.to_string_lossy().into_owned())
}

#[cfg(windows)]
pub fn create_shortcut_custom(
    target: &str,
    link_path: &str,
    args: Option<&str>,
    working_dir: Option<&str>,
    description: Option<&str>,
) -> Result<String, String> {
    use windows::core::{Interface, HSTRING};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let init = hr.is_ok();
        let res = (|| -> Result<String, String> {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| e.message())?;
            link.SetPath(&HSTRING::from(target)).map_err(|e| e.message())?;
            if let Some(a) = args.filter(|s| !s.is_empty()) {
                link.SetArguments(&HSTRING::from(a)).map_err(|e| e.message())?;
            }
            let wd = working_dir
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| Path::new(target).parent().map(|p| p.to_string_lossy().into_owned()));
            if let Some(w) = wd {
                link.SetWorkingDirectory(&HSTRING::from(w)).map_err(|e| e.message())?;
            }
            if let Some(d) = description.filter(|s| !s.is_empty()) {
                link.SetDescription(&HSTRING::from(d)).map_err(|e| e.message())?;
            }
            let final_path = if link_path.to_ascii_lowercase().ends_with(".lnk") {
                link_path.to_string()
            } else {
                format!("{link_path}.lnk")
            };
            let pf: IPersistFile = link.cast().map_err(|e| e.message())?;
            pf.Save(&HSTRING::from(final_path.as_str()), true).map_err(|e| e.message())?;
            Ok(final_path)
        })();
        if init {
            CoUninitialize();
        }
        res
    }
}

/* ---------------- Fichiers récents Windows ---------------- */

#[derive(Serialize)]
pub struct RecentItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub modified: u64,
}

#[cfg(windows)]
fn resolve_lnk(lnk: &Path) -> Option<String> {
    use windows::core::{Interface, HSTRING};
    use windows::Win32::System::Com::{
        CoCreateInstance, IPersistFile, CLSCTX_INPROC_SERVER, STGM_READ,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let pf: IPersistFile = link.cast().ok()?;
        pf.Load(&HSTRING::from(lnk.to_string_lossy().as_ref()), STGM_READ).ok()?;
        let mut buf = [0u16; 1024];
        link.GetPath(&mut buf, std::ptr::null_mut(), 0).ok()?;
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let target = String::from_utf16_lossy(&buf[..len]);
        (!target.is_empty()).then_some(target)
    }
}

#[cfg(windows)]
pub fn list_recent_files(limit: usize) -> Vec<RecentItem> {
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    let Some(roaming) = dirs::data_dir() else { return Vec::new() };
    let recent_dir = roaming.join("Microsoft").join("Windows").join("Recent");
    let Ok(rd) = fs::read_dir(&recent_dir) else { return Vec::new() };
    let mut lnks: Vec<(u64, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()).map(|x| x.eq_ignore_ascii_case("lnk")) != Some(true) {
                return None;
            }
            let m = e.metadata().ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
            Some((m, p))
        })
        .collect();
    lnks.sort_by(|a, b| b.0.cmp(&a.0));

    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let init = hr.is_ok();
        for (modified, lnk) in lnks.into_iter().take(limit * 3) {
            if out.len() >= limit {
                break;
            }
            let Some(target) = resolve_lnk(&lnk) else { continue };
            let key = target.to_lowercase();
            if !seen.insert(key) {
                continue;
            }
            let pb = Path::new(&target);
            if !pb.exists() || pb.file_name().is_none() {
                continue;
            }
            let name = pb.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| target.clone());
            out.push(RecentItem {
                name,
                is_dir: pb.is_dir(),
                path: target,
                modified,
            });
        }
        if init {
            CoUninitialize();
        }
    }
    out
}

/* ---------------- Sous-dossiers rapides (arborescence & fil d'Ariane) ---------------- */

#[derive(Serialize)]
pub struct SubfolderItem {
    pub name: String,
    pub path: String,
    pub has_children: bool,
}

pub fn list_subfolders(path: &str, show_hidden: bool) -> Result<Vec<SubfolderItem>, String> {
    let rd = fs::read_dir(path).map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if !ft.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        #[cfg(windows)]
        if !show_hidden {
            use std::os::windows::fs::MetadataExt;
            if let Ok(m) = entry.metadata() {
                let a = m.file_attributes();
                if (a & 0x2) != 0 || (a & 0x4) != 0 {
                    continue;
                }
            }
        }
        let p = entry.path();
        let has_children = fs::read_dir(&p)
            .ok()
            .map(|mut it| it.any(|c| c.ok().and_then(|ce| ce.file_type().ok()).is_some_and(|t| t.is_dir())))
            .unwrap_or(false);
        items.push(SubfolderItem {
            name,
            path: p.to_string_lossy().into_owned(),
            has_children,
        });
    }
    items.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(items)
}

/* ---------------- Recherche dans le contenu des fichiers texte ---------------- */

#[derive(Serialize)]
pub struct ContentHit {
    pub path: String,
    pub name: String,
    pub line: usize,
    pub snippet: String,
}

const TEXT_EXTS: &[&str] = &[
    "txt", "md", "log", "json", "yaml", "yml", "toml", "ini", "cfg", "conf", "xml", "csv",
    "html", "htm", "css", "scss", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rs", "go",
    "java", "c", "h", "cpp", "hpp", "cs", "ps1", "bat", "cmd", "sh", "sql", "env", "svg",
];

pub fn search_content(root: &str, query: &str, max_results: usize) -> Result<Vec<ContentHit>, String> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let mut hits = Vec::new();
    let mut stack = vec![PathBuf::from(root)];
    let mut scanned = 0usize;
    while let Some(dir) = stack.pop() {
        if hits.len() >= max_results || scanned > 6000 {
            break;
        }
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            if hits.len() >= max_results {
                break;
            }
            let Ok(ft) = entry.file_type() else { continue };
            let p = entry.path();
            if ft.is_dir() {
                let n = entry.file_name().to_string_lossy().to_lowercase();
                if matches!(n.as_str(), "node_modules" | ".git" | "target" | ".venv" | "venv" | "__pycache__") {
                    continue;
                }
                stack.push(p);
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
            if !TEXT_EXTS.contains(&ext.as_str()) {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() > 2 * 1024 * 1024 {
                continue;
            }
            scanned += 1;
            let Ok(text) = fs::read_to_string(&p) else { continue };
            for (idx, line) in text.lines().enumerate() {
                if line.to_lowercase().contains(&q) {
                    let trimmed = line.trim();
                    let snippet: String = trimmed.chars().take(160).collect();
                    hits.push(ContentHit {
                        path: p.to_string_lossy().into_owned(),
                        name: entry.file_name().to_string_lossy().into_owned(),
                        line: idx + 1,
                        snippet,
                    });
                    break;
                }
            }
        }
    }
    Ok(hits)
}

/* ---------------- Image BMP vierge (Nouveau > Image Bitmap) ---------------- */

pub fn create_empty_bmp(dir: &str, name: Option<&str>) -> Result<String, String> {
    let base = name.unwrap_or("Nouvelle image bitmap").trim();
    let stem = base.strip_suffix(".bmp").unwrap_or(base);
    let parent = Path::new(dir);
    let mut candidate = parent.join(format!("{stem}.bmp"));
    let mut n = 2u32;
    while candidate.exists() {
        candidate = parent.join(format!("{stem} ({n}).bmp"));
        n += 1;
    }
    let img = image::RgbImage::from_pixel(1280, 720, image::Rgb([255, 255, 255]));
    img.save_with_format(&candidate, image::ImageFormat::Bmp).map_err(|e| e.to_string())?;
    Ok(candidate.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zip_bmp_subfolders_and_content_search() {
        let base = std::env::temp_dir().join(format!("kane_ep_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("sub_a")).unwrap();
        fs::create_dir_all(base.join("sub_b\\nested")).unwrap();
        fs::write(base.join("notes.txt"), "Bonjour Kane Explorer\nLigne 2 test\n").unwrap();

        let z = create_empty_zip(base.to_str().unwrap(), Some("demo")).unwrap();
        assert!(Path::new(&z).is_file());
        assert!(z.ends_with(".zip"));

        let bmp = create_empty_bmp(base.to_str().unwrap(), Some("toile")).unwrap();
        assert!(Path::new(&bmp).is_file());
        assert!(bmp.ends_with(".bmp"));

        let subs = list_subfolders(base.to_str().unwrap(), false).unwrap();
        assert_eq!(subs.len(), 2);
        assert!(!subs[0].has_children);
        assert!(subs[1].has_children);

        let hits = search_content(base.to_str().unwrap(), "kane explorer", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].line, 1);

        let n = delete_permanent(&[base.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(n, 1);
        assert!(!base.exists());
    }
}
