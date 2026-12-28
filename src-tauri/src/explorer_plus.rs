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
#[cfg(windows)]
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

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
            Command::new("powershell.exe")
                .args(["-NoExit"])
                .current_dir(path)
                .creation_flags(CREATE_NEW_CONSOLE)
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
            .creation_flags(CREATE_NEW_CONSOLE)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string()),
        "pwsh" => {
            if Command::new("pwsh.exe")
                .args(["-NoExit"])
                .current_dir(path)
                .creation_flags(CREATE_NEW_CONSOLE)
                .spawn()
                .is_ok()
            {
                return Ok(());
            }
            open_terminal_kind(path, "powershell")
        }
        "powershell-admin" => {
            let escaped = path.replace('\'', "''");
            let params = format!("-NoExit -Command \"Set-Location -LiteralPath '{escaped}'\"");
            shell_verb("runas", "powershell.exe", Some(&params), Some(path))
        }
        "cmd" => Command::new("cmd.exe")
            .args(["/K"])
            .current_dir(path)
            .creation_flags(CREATE_NEW_CONSOLE)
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

/* ---------------- Exécution de commandes depuis la barre d'adresse ---------------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddressCommandResult {
    pub handled: bool,
    pub label: String,
}

const CMD_BUILTINS: &[&str] = &[
    "assoc", "call", "cls", "color", "copy", "date", "del", "dir", "echo", "erase", "for",
    "ftype", "if", "md", "mkdir", "mklink", "move", "path", "popd", "pushd", "rd", "ren",
    "rename", "rmdir", "set", "start", "time", "title", "type", "ver", "vol",
];

/// Lanceurs .cmd/.bat connus qui ouvrent une application graphique et rendent la main :
/// exécutés sans fenêtre console persistante pour éviter une fenêtre noire inutile.
const GUI_WRAPPER_STEMS: &[&str] = &[
    "agy",
    "antigravity",
    "clion",
    "code",
    "code-insiders",
    "codium",
    "cursor",
    "datagrip",
    "fleet",
    "goland",
    "idea",
    "phpstorm",
    "pycharm",
    "rider",
    "subl",
    "webstorm",
    "windsurf",
    "zed",
];

fn split_command_head(input: &str) -> (&str, &str) {
    let s = input.trim();
    if let Some(after_open) = s.strip_prefix('"') {
        if let Some(end) = after_open.find('"') {
            return (&after_open[..end], after_open[end + 1..].trim());
        }
        return (s, "");
    }
    match s.find(char::is_whitespace) {
        Some(idx) => (&s[..idx], s[idx..].trim()),
        None => (s, ""),
    }
}

fn has_shell_operators(input: &str) -> bool {
    let mut in_quotes = false;
    for ch in input.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
        } else if !in_quotes && matches!(ch, '&' | '|' | '>' | '<') {
            return true;
        }
    }
    false
}

fn looks_like_uri_scheme(input: &str) -> bool {
    let Some((scheme, rest)) = input.split_once(':') else {
        return false;
    };
    if scheme.len() < 2 || rest.is_empty() {
        return false;
    }
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

fn expand_env_vars(s: &str) -> String {
    if !s.contains('%') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if let Some(rel_end) = s[i + 1..].find('%') {
                let end = i + 1 + rel_end;
                let key = &s[i + 1..end];
                if !key.is_empty() {
                    if let Ok(val) = std::env::var(key) {
                        out.push_str(&val);
                        i = end + 1;
                        continue;
                    }
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Lit le sous-système PE d'un exécutable Windows : 2 = GUI, 3 = CUI (console).
fn pe_subsystem(path: &Path) -> Option<u16> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = File::open(path).ok()?;
    let mut dos = [0u8; 64];
    f.read_exact(&mut dos).ok()?;
    if &dos[0..2] != b"MZ" {
        return None;
    }
    let pe_offset = u32::from_le_bytes([dos[60], dos[61], dos[62], dos[63]]) as u64;
    f.seek(SeekFrom::Start(pe_offset)).ok()?;
    let mut pe = [0u8; 96];
    f.read_exact(&mut pe).ok()?;
    if &pe[0..4] != b"PE\0\0" {
        return None;
    }
    let magic = u16::from_le_bytes([pe[24], pe[25]]);
    if magic != 0x010b && magic != 0x020b {
        return None;
    }
    Some(u16::from_le_bytes([pe[92], pe[93]]))
}

fn pathext_list() -> Vec<String> {
    let raw = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC".into());
    let mut exts: Vec<String> = raw
        .split(';')
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| e.starts_with('.'))
        .collect();
    for needed in [".exe", ".cmd", ".bat", ".com", ".ps1", ".msc"] {
        if !exts.iter().any(|e| e == needed) {
            exts.push(needed.into());
        }
    }
    exts
}

fn has_runnable_extension(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        Path::new(&lower).extension().and_then(|e| e.to_str()),
        Some("exe" | "com" | "bat" | "cmd" | "ps1" | "msc" | "cpl" | "lnk" | "vbs" | "msi" | "wsf")
    )
}

#[cfg(windows)]
fn lookup_app_path(prog: &str) -> Option<PathBuf> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Registry::{
        RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    };

    let candidates: Vec<String> = if prog.contains('.') {
        vec![prog.to_string()]
    } else {
        vec![format!("{prog}.exe"), prog.to_string()]
    };
    for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for cand in &candidates {
            let subkey = format!("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\{cand}");
            let mut buf = [0u16; 1024];
            let mut len = (buf.len() * 2) as u32;
            let ok = unsafe {
                RegGetValueW(
                    root,
                    &HSTRING::from(&subkey),
                    PCWSTR::null(),
                    RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ,
                    None,
                    Some(buf.as_mut_ptr() as *mut _),
                    Some(&mut len),
                )
                .is_ok()
            };
            if ok && len >= 2 {
                let n = (len as usize / 2).saturating_sub(1);
                let val = String::from_utf16_lossy(&buf[..n]);
                let cleaned = expand_env_vars(val.trim().trim_matches('"'));
                let pb = PathBuf::from(&cleaned);
                if pb.is_file() {
                    return Some(pb);
                }
            }
        }
    }
    None
}

#[derive(Debug, PartialEq, Eq)]
enum ResolvedCommand {
    File(PathBuf),
    CmdBuiltin,
}

#[cfg(windows)]
fn resolve_command_target(prog: &str, work_dir: &Path) -> Option<ResolvedCommand> {
    let expanded = expand_env_vars(prog);
    let exts = pathext_list();
    let has_ext = has_runnable_extension(&expanded);

    // 1. Chemin explicite (absolu ou relatif, ex. .\script.bat, C:\...\git.exe)
    if expanded.contains('\\') || expanded.contains('/') {
        let base = if Path::new(&expanded).is_absolute() {
            PathBuf::from(&expanded)
        } else {
            work_dir.join(&expanded)
        };
        if has_ext && base.is_file() {
            return Some(ResolvedCommand::File(base));
        }
        for ext in &exts {
            let cand = PathBuf::from(format!("{}{ext}", base.to_string_lossy()));
            if cand.is_file() {
                return Some(ResolvedCommand::File(cand));
            }
        }
        if base.is_file() {
            return Some(ResolvedCommand::File(base));
        }
        return None;
    }

    // 2. Dossier courant puis PATH (avec PATHEXT pour éviter de capturer un script POSIX sans extension comme `npm`)
    let mut dirs_to_search: Vec<PathBuf> = vec![work_dir.to_path_buf()];
    if let Some(path_var) = std::env::var_os("PATH") {
        dirs_to_search.extend(std::env::split_paths(&path_var));
    }
    for dir in dirs_to_search {
        if has_ext {
            let exact = dir.join(&expanded);
            if exact.is_file() {
                return Some(ResolvedCommand::File(exact));
            }
        }
        for ext in &exts {
            let cand = dir.join(format!("{expanded}{ext}"));
            if cand.is_file() {
                return Some(ResolvedCommand::File(cand));
            }
        }
    }

    // 3. Registre Windows App Paths (chrome, msedge, winword, excel, etc.)
    if let Some(app) = lookup_app_path(&expanded) {
        return Some(ResolvedCommand::File(app));
    }

    // 4. Commandes internes de cmd.exe (dir, mkdir, echo, copy, del, start, etc.)
    let lower = expanded.to_ascii_lowercase();
    if CMD_BUILTINS.contains(&lower.as_str()) {
        return Some(ResolvedCommand::CmdBuiltin);
    }

    None
}

#[cfg(windows)]
fn spawn_cmd_keep(work_dir: &Path, raw: &str) -> Result<(), String> {
    Command::new("cmd.exe")
        .raw_arg(format!("/S /K \"{raw}\""))
        .current_dir(work_dir)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Impossible d’exécuter la commande : {e}"))
}

#[cfg(windows)]
fn spawn_cmd_hidden(work_dir: &Path, raw: &str) -> Result<(), String> {
    Command::new("cmd.exe")
        .raw_arg(format!("/S /C \"{raw}\""))
        .current_dir(work_dir)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Impossible d’exécuter la commande : {e}"))
}

#[cfg(windows)]
fn short_command_label(raw: &str) -> String {
    let clean: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() <= 64 {
        clean
    } else {
        let head: String = clean.chars().take(61).collect();
        format!("{head}…")
    }
}

/// Exécute une commande tapée dans la barre d'adresse (comme dans l'Explorateur Windows) :
/// - Programmes CLI (`git clone ...`, `npm install`, `python ...`, `cargo ...`, commandes CMD) → terminal ouvert dans le dossier courant (reste ouvert pour voir la sortie).
/// - Applications GUI (`notepad`, `calc`, `explorer .`, `code .`, `chrome`, `.msc`) → lancées directement sans console parasite.
/// - Protocoles URI (`ms-settings:...`, `shell:...`) → ouverts par le shell Windows.
#[cfg(windows)]
pub fn run_address_command(dir: &str, raw_command: &str) -> Result<AddressCommandResult, String> {
    let trimmed = raw_command.trim();
    if trimmed.is_empty() {
        return Ok(AddressCommandResult { handled: false, label: String::new() });
    }

    let work_dir = if !dir.is_empty() && Path::new(dir).is_dir() {
        PathBuf::from(dir)
    } else {
        dirs::home_dir().unwrap_or_else(|| PathBuf::from("C:\\"))
    };
    let work_dir_str = work_dir.to_string_lossy().into_owned();
    let (prog, rest) = split_command_head(trimmed);
    let prog_lower = prog.to_ascii_lowercase();
    let has_ops = has_shell_operators(trimmed);
    let label = short_command_label(trimmed);

    // 1. Protocole URI Windows (ms-settings:..., shell:..., vscode:..., mailto:...)
    if rest.is_empty() && !has_ops && looks_like_uri_scheme(trimmed) {
        shell_verb("open", trimmed, None, Some(&work_dir_str))?;
        return Ok(AddressCommandResult { handled: true, label });
    }

    // 2. Terminaux ouverts directement sans arguments
    if rest.is_empty() && !has_ops {
        match prog_lower.as_str() {
            "cmd" | "cmd.exe" => {
                open_terminal_kind(&work_dir_str, "cmd")?;
                return Ok(AddressCommandResult { handled: true, label });
            }
            "powershell" | "powershell.exe" => {
                open_terminal_kind(&work_dir_str, "powershell")?;
                return Ok(AddressCommandResult { handled: true, label });
            }
            "pwsh" | "pwsh.exe" => {
                open_terminal_kind(&work_dir_str, "pwsh")?;
                return Ok(AddressCommandResult { handled: true, label });
            }
            "wt" | "wt.exe" => {
                open_terminal_kind(&work_dir_str, "wt")?;
                return Ok(AddressCommandResult { handled: true, label });
            }
            _ => {}
        }
    }

    // 3. Résolution de la commande (PATH, PATHEXT, dossier courant, App Paths, commandes CMD)
    let Some(resolved) = resolve_command_target(prog, &work_dir) else {
        return Ok(AddressCommandResult { handled: false, label: String::new() });
    };

    // 4. Ligne composée (pipes, redirections, &&, ||) → toujours dans un terminal visible
    if has_ops {
        spawn_cmd_keep(&work_dir, trimmed)?;
        return Ok(AddressCommandResult { handled: true, label });
    }

    match resolved {
        ResolvedCommand::CmdBuiltin => {
            if prog_lower == "start" {
                spawn_cmd_hidden(&work_dir, trimmed)?;
            } else {
                spawn_cmd_keep(&work_dir, trimmed)?;
            }
            Ok(AddressCommandResult { handled: true, label })
        }
        ResolvedCommand::File(path) => {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default();
            let stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            let path_str = path.to_string_lossy().into_owned();
            let rest_opt = (!rest.is_empty()).then_some(rest);

            match ext.as_str() {
                "exe" => {
                    if stem == "cmd" {
                        Command::new(&path)
                            .raw_arg(rest)
                            .current_dir(&work_dir)
                            .creation_flags(CREATE_NEW_CONSOLE)
                            .spawn()
                            .map_err(|e| format!("Impossible d’exécuter cmd : {e}"))?;
                    } else if stem == "powershell" || stem == "pwsh" {
                        let lower_rest = rest.to_ascii_lowercase();
                        let args = if lower_rest.contains("-noexit") || lower_rest.contains("-noninteractive") {
                            rest.to_string()
                        } else {
                            format!("-NoExit {rest}")
                        };
                        Command::new(&path)
                            .raw_arg(args)
                            .current_dir(&work_dir)
                            .creation_flags(CREATE_NEW_CONSOLE)
                            .spawn()
                            .map_err(|e| format!("Impossible d’exécuter PowerShell : {e}"))?;
                    } else if stem == "wt" || pe_subsystem(&path) == Some(2) {
                        shell_verb("open", &path_str, rest_opt, Some(&work_dir_str))?;
                    } else {
                        spawn_cmd_keep(&work_dir, trimmed)?;
                    }
                }
                "cmd" | "bat" => {
                    if GUI_WRAPPER_STEMS.contains(&stem.as_str()) {
                        spawn_cmd_hidden(&work_dir, trimmed)?;
                    } else {
                        spawn_cmd_keep(&work_dir, trimmed)?;
                    }
                }
                "com" => {
                    spawn_cmd_keep(&work_dir, trimmed)?;
                }
                "ps1" => {
                    let arg = if rest.is_empty() {
                        format!("-NoExit -ExecutionPolicy Bypass -File \"{path_str}\"")
                    } else {
                        format!("-NoExit -ExecutionPolicy Bypass -File \"{path_str}\" {rest}")
                    };
                    Command::new("powershell.exe")
                        .raw_arg(arg)
                        .current_dir(&work_dir)
                        .creation_flags(CREATE_NEW_CONSOLE)
                        .spawn()
                        .map_err(|e| format!("Impossible d’exécuter le script PowerShell : {e}"))?;
                }
                _ => {
                    shell_verb("open", &path_str, rest_opt, Some(&work_dir_str))?;
                }
            }
            Ok(AddressCommandResult { handled: true, label })
        }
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
    let up = letter.to_ascii_uppercase();
    let root = format!("{up}:");
    let script = format!(
        "$d = '{root}'; \
         try {{ \
           $vol = Get-Volume -DriveLetter '{up}' -ErrorAction SilentlyContinue; \
           $img = $vol | Get-DiskImage -ErrorAction SilentlyContinue; \
           if ($img) {{ Dismount-DiskImage -ImagePath $img.ImagePath | Out-Null; exit 0 }} \
         }} catch {{}}; \
         $shell = New-Object -ComObject Shell.Application; \
         $item = $shell.NameSpace(17).ParseName($d); \
         if ($item) {{ $item.InvokeVerb('Eject'); exit 0 }} \
         exit 1"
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

/// Ouvre l'assistant natif Windows « Formater » (`SHFormatDrive`) sur un fil STA dédié avec fenêtre parente.
#[cfg(windows)]
pub fn format_drive(hwnd: isize, drive: &str) -> Result<(), String> {
    let letter = drive.chars().next().filter(|c| c.is_ascii_alphabetic()).ok_or("Lecteur invalide")?;
    let up = letter.to_ascii_uppercase();
    let sys_drive = std::env::var("SystemDrive")
        .ok()
        .and_then(|s| s.chars().next())
        .map(|c| c.to_ascii_uppercase())
        .unwrap_or('C');
    if up == sys_drive {
        return Err(format!("Impossible de formater le lecteur système {up}:"));
    }
    let idx = (up as u32) - ('A' as u32);
    std::thread::spawn(move || {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::Shell::{SHFormatDrive, SHFMT_ID_DEFAULT, SHFMT_OPT};
        let _com = crate::win::ComGuard::sta();
        unsafe {
            // SHFMT_OPT(0) = option par défaut (Formatage rapide coché, identique à l'Explorateur Windows)
            let _ = SHFormatDrive(HWND(hwnd as *mut _), idx, SHFMT_ID_DEFAULT, SHFMT_OPT(0));
        }
    })
    .join()
    .map_err(|_| "Opération interrompue".to_string())?;
    Ok(())
}

/// Exécute un programme avec élévation UAC (`runas`) et attend sa fin ; renvoie le code de sortie.
#[cfg(windows)]
fn run_elevated_wait(file: &str, params: &str, show: i32) -> Result<u32, String> {
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_CANCELLED};
    use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE};
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
    let f = HSTRING::from(file);
    let p = HSTRING::from(params);
    let mut sei = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS,
        lpVerb: w!("runas"),
        lpFile: PCWSTR(f.as_ptr()),
        lpParameters: PCWSTR(p.as_ptr()),
        nShow: show,
        ..Default::default()
    };
    unsafe {
        if ShellExecuteExW(&mut sei).is_err() {
            if GetLastError() == ERROR_CANCELLED {
                return Err("Opération annulée (autorisation administrateur refusée).".into());
            }
            return Err("Impossible de lancer l'opération en mode administrateur.".into());
        }
        let h = sei.hProcess;
        if h.is_invalid() {
            return Ok(0);
        }
        let _ = WaitForSingleObject(h, INFINITE);
        let mut code = 0u32;
        let _ = GetExitCodeProcess(h, &mut code);
        let _ = CloseHandle(h);
        Ok(code)
    }
}

/// Formate un lecteur directement avec élévation UAC (`Format-Volume -Force`) : démonte les verrous récalcitrants
/// qui font échouer `SHFormatDrive` (« Windows n'a pas pu effectuer le formatage »).
#[cfg(windows)]
pub fn format_drive_direct(drive: &str, fs: &str, label: &str, quick: bool) -> Result<(), String> {
    let letter = drive.chars().next().filter(|c| c.is_ascii_alphabetic()).ok_or("Lecteur invalide")?;
    let up = letter.to_ascii_uppercase();
    let sys_drive = std::env::var("SystemDrive")
        .ok()
        .and_then(|s| s.chars().next())
        .map(|c| c.to_ascii_uppercase())
        .unwrap_or('C');
    if up == sys_drive {
        return Err(format!("Impossible de formater le lecteur système {up}:"));
    }
    let fs_norm = match fs.trim().to_ascii_uppercase().as_str() {
        "NTFS" => "NTFS",
        "EXFAT" => "exFAT",
        "FAT32" => "FAT32",
        _ => return Err("Système de fichiers non pris en charge (NTFS, exFAT ou FAT32)".into()),
    };
    let clean_label: String = label
        .trim()
        .chars()
        .filter(|c| !matches!(c, '\'' | '"' | '`' | '$' | '\r' | '\n' | '\\' | '/' | ':' | '*' | '?' | '<' | '>' | '|'))
        .take(if fs_norm == "FAT32" { 11 } else { 32 })
        .collect();

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let ps1 = std::env::temp_dir().join(format!("kane-fmt-{stamp}.ps1"));
    let err_file = std::env::temp_dir().join(format!("kane-fmt-{stamp}.err"));
    let err_esc = err_file.to_string_lossy().replace('\'', "''");
    let full_flag = if quick { "" } else { " -Full" };
    let label_arg = if clean_label.is_empty() {
        String::new()
    } else {
        format!(" -NewFileSystemLabel '{}'", clean_label.replace('\'', "''"))
    };
    let script = format!(
        "$ErrorActionPreference = 'Stop'\r\n\
         try {{\r\n\
           Format-Volume -DriveLetter '{up}' -FileSystem '{fs_norm}'{label_arg}{full_flag} -Force -Confirm:$false | Out-Null\r\n\
           exit 0\r\n\
         }} catch {{\r\n\
           [IO.File]::WriteAllText('{err_esc}', $_.Exception.Message, [Text.UTF8Encoding]::new($false))\r\n\
           exit 1\r\n\
         }}\r\n"
    );
    std::fs::write(&ps1, script.as_bytes()).map_err(|e| e.to_string())?;
    let params = format!(
        "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"{}\"",
        ps1.to_string_lossy()
    );
    let res = run_elevated_wait("powershell.exe", &params, 0);
    let err_msg = std::fs::read_to_string(&err_file).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let _ = std::fs::remove_file(&ps1);
    let _ = std::fs::remove_file(&err_file);

    let code = res?;
    if code != 0 {
        return Err(err_msg.unwrap_or_else(|| {
            format!("Impossible de formater {up}: (vérifiez que le lecteur n'est pas protégé en écriture ou utilisez Gestion des disques).")
        }));
    }
    Ok(())
}

/// Renomme le nom de volume d'un lecteur (`SetVolumeLabelW`, avec repli administrateur si nécessaire).
#[cfg(windows)]
pub fn rename_volume(drive: &str, label: &str) -> Result<(), String> {
    let letter = drive.chars().next().filter(|c| c.is_ascii_alphabetic()).ok_or("Lecteur invalide")?;
    let up = letter.to_ascii_uppercase();
    let clean: String = label
        .trim()
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .take(32)
        .collect();
    let root_w: Vec<u16> = format!("{up}:\\\0").encode_utf16().collect();
    let label_w: Vec<u16> = clean.encode_utf16().chain(std::iter::once(0)).collect();
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::SetVolumeLabelW(
            root_w.as_ptr(),
            if clean.is_empty() { std::ptr::null() } else { label_w.as_ptr() },
        ) != 0
    };
    if ok {
        return Ok(());
    }
    // Disque fixe NTFS : demande une élévation UAC si le compte standard n'a pas le droit
    let params = format!("/c label {up}: {}", clean.replace('&', "").replace('|', "").replace('^', ""));
    let code = run_elevated_wait("cmd.exe", &params, 0)?;
    if code != 0 {
        return Err(format!("Impossible de renommer le volume {up}:"));
    }
    Ok(())
}

/// Ouvre les outils classiques de Windows (Gestion des disques, Nettoyage, Défragmentation,
/// Retirer en toute sécurité, Gestionnaire de périphériques, Panneau de configuration, etc.).
#[cfg(windows)]
pub fn open_system_tool(tool: &str, arg: Option<&str>) -> Result<(), String> {
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let drive_letter = arg
        .and_then(|s| s.chars().next())
        .filter(|c| c.is_ascii_alphabetic())
        .map(|c| c.to_ascii_uppercase());

    let (verb, file, params): (&str, String, String) = match tool {
        "diskmgmt" => ("open", "diskmgmt.msc".into(), String::new()),
        "devmgmt" => ("open", "devmgmt.msc".into(), String::new()),
        "compmgmt" => ("open", "compmgmt.msc".into(), String::new()),
        "dfrgui" => ("open", "dfrgui.exe".into(), String::new()),
        "cleanmgr" => (
            "open",
            "cleanmgr.exe".into(),
            drive_letter.map(|l| format!("/d {l}")).unwrap_or_default(),
        ),
        "hotplug" => ("open", "rundll32.exe".into(), "shell32.dll,Control_RunDLL hotplug.dll".into()),
        "taskmgr" => ("open", "taskmgr.exe".into(), String::new()),
        "resmon" => ("open", "resmon.exe".into(), String::new()),
        "services" => ("open", "services.msc".into(), String::new()),
        "control" => ("open", "control.exe".into(), String::new()),
        "sysdm" => ("open", "sysdm.cpl".into(), String::new()),
        "env" => ("open", "rundll32.exe".into(), "sysdm.cpl,EditEnvironmentVariables".into()),
        "storage" => ("open", "ms-settings:storagesense".into(), String::new()),
        "about" => ("open", "ms-settings:about".into(), String::new()),
        "apps" => ("open", "ms-settings:appsfeatures".into(), String::new()),
        "network" => ("open", "ncpa.cpl".into(), String::new()),
        "eventvwr" => ("open", "eventvwr.msc".into(), String::new()),
        "regedit" => ("open", "regedit.exe".into(), String::new()),
        "chkdsk" => {
            let l = drive_letter.ok_or("Lecteur invalide pour la vérification")?;
            (
                "runas",
                "cmd.exe".into(),
                format!("/k echo Verification du lecteur {l}: ... && chkdsk {l}: /scan"),
            )
        }
        _ => return Err(format!("Outil système inconnu : {tool}")),
    };

    let f = HSTRING::from(file.as_str());
    let p = HSTRING::from(params.as_str());
    let v = if verb == "runas" { w!("runas") } else { w!("open") };
    let r = unsafe {
        ShellExecuteW(
            None,
            v,
            PCWSTR(f.as_ptr()),
            if params.is_empty() { PCWSTR::null() } else { PCWSTR(p.as_ptr()) },
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (r.0 as isize) <= 32 {
        return Err(format!("Impossible d'ouvrir {file}"));
    }
    Ok(())
}

#[cfg(windows)]
pub fn disk_cleanup(drive: &str) -> Result<(), String> {
    open_system_tool("cleanmgr", Some(drive))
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

    #[test]
    fn address_command_parsing_and_resolution() {
        assert_eq!(
            split_command_head("git clone https://github.com/a/b.git"),
            ("git", "clone https://github.com/a/b.git")
        );
        assert_eq!(
            split_command_head("\"C:\\Program Files\\Git\\cmd\\git.exe\" status --short"),
            ("C:\\Program Files\\Git\\cmd\\git.exe", "status --short")
        );
        assert!(has_shell_operators("git status && echo ok"));
        assert!(!has_shell_operators("echo \"a & b | c\""));
        assert!(looks_like_uri_scheme("ms-settings:display"));
        assert!(looks_like_uri_scheme("shell:startup"));
        assert!(!looks_like_uri_scheme("C:\\Windows"));
        assert!(!looks_like_uri_scheme("git clone https://example.com"));

        #[cfg(windows)]
        {
            let notepad = Path::new(r"C:\Windows\System32\notepad.exe");
            let cmd_exe = Path::new(r"C:\Windows\System32\cmd.exe");
            if notepad.is_file() {
                assert_eq!(pe_subsystem(notepad), Some(2));
            }
            if cmd_exe.is_file() {
                assert_eq!(pe_subsystem(cmd_exe), Some(3));
            }
            let tmp = std::env::temp_dir();
            assert!(matches!(resolve_command_target("cmd", &tmp), Some(ResolvedCommand::File(_))));
            assert!(matches!(resolve_command_target("dir", &tmp), Some(ResolvedCommand::CmdBuiltin)));
            assert!(resolve_command_target("commande_inexistante_xyz_987", &tmp).is_none());

            // Vérifie que cmd.exe /S /C préserve les guillemets internes et les espaces
            let probe = tmp.join(format!("kane_cmd_probe_{}.txt", std::process::id()));
            let _ = fs::remove_file(&probe);
            let raw = format!("echo \"hello world\" > \"{}\"", probe.display());
            let status = Command::new("cmd.exe")
                .raw_arg(format!("/S /C \"{raw}\""))
                .current_dir(&tmp)
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .unwrap();
            assert!(status.success());
            let content = fs::read_to_string(&probe).unwrap();
            assert!(content.contains("\"hello world\""));
            let _ = fs::remove_file(&probe);
        }
    }
}
