//! Réseau (1.27.0) : PC et NAS visibles sur le réseau local, leurs dossiers partagés, lecteurs réseau (Z:…).
//! L'utilisateur ne voyait « pas les lecteurs réseau » dans Kane : rien de tout cela n'existait.
//! - `computers` : le dossier « Réseau » de Windows (découverte du réseau), seulement les ordinateurs (\\NOM).
//! - `shares` : dossiers partagés d'un ordinateur (NetShareEnum), sans les partages cachés ($).
//! - `login` : fenêtre d'identifiants de Windows pour un ordinateur qui en demande.
//! - `map_dialog` / `disconnect` : « Connecter un lecteur réseau » (fenêtre officielle) et déconnexion.
//! Tout ce qui peut attendre le réseau a une limite de temps : un PC éteint ne bloque jamais Kane.

use std::time::Duration;

use serde::Serialize;
use windows::core::{HSTRING, PWSTR};
use windows::Win32::Foundation::HWND;

#[derive(Serialize, Clone, Debug)]
pub struct NetComputer {
    pub name: String,
    /// \\NOM
    pub path: String,
}

/// Ordinateurs du dossier « Réseau » de Windows (60 s au plus : la première découverte dépasse souvent 15 s ; la page attend en fond).
pub fn computers() -> Result<Vec<NetComputer>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(computers_now());
    });
    rx.recv_timeout(Duration::from_secs(60)).unwrap_or_else(|_| Err("Le réseau ne répond pas (découverte trop lente)".into()))
}

fn computers_now() -> Result<Vec<NetComputer>, String> {
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::Win32::UI::Shell::{BHID_EnumItems, FOLDERID_NetworkFolder, IEnumShellItems, IShellItem, SHGetKnownFolderItem, KF_FLAG_DEFAULT, SIGDN_DESKTOPABSOLUTEPARSING, SIGDN_NORMALDISPLAY};
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let res = (|| -> windows::core::Result<Vec<NetComputer>> {
            let folder: IShellItem = SHGetKnownFolderItem(&FOLDERID_NetworkFolder, KF_FLAG_DEFAULT, None)?;
            let items: IEnumShellItems = folder.BindToHandler(None, &BHID_EnumItems)?;
            let mut out = Vec::new();
            loop {
                let mut item = [None];
                let mut got = 0u32;
                if items.Next(&mut item, Some(&mut got)).is_err() || got == 0 {
                    break;
                }
                let Some(item) = item[0].take() else { break };
                let take = |sigdn| item.GetDisplayName(sigdn).ok().map(|p| {
                    let s = p.to_string().unwrap_or_default();
                    windows::Win32::System::Com::CoTaskMemFree(Some(p.0 as *const _));
                    s
                });
                let Some(path) = take(SIGDN_DESKTOPABSOLUTEPARSING) else { continue };
                // Ordinateurs seulement (\\NOM) : pas les box, imprimantes ni lecteurs multimédias
                if !path.starts_with("\\\\") || path[2..].contains('\\') {
                    continue;
                }
                let name = take(SIGDN_NORMALDISPLAY).filter(|n| !n.is_empty()).unwrap_or_else(|| path[2..].to_string());
                out.push(NetComputer { name, path });
            }
            out.sort_by_key(|c| c.name.to_lowercase());
            out.dedup_by(|a, b| a.path.eq_ignore_ascii_case(&b.path));
            Ok(out)
        })();
        CoUninitialize();
        res.map_err(|e| e.message().to_string())
    }
}

/// « \\NOM » ou « \\NOM\ » → « NOM ». Autre chose → None.
pub fn server_of(path: &str) -> Option<String> {
    let rest = path.strip_prefix("\\\\")?.trim_end_matches('\\');
    (!rest.is_empty() && !rest.contains('\\')).then(|| rest.to_string())
}

/// Erreurs reconnues par la page : identifiants demandés (proposer « Se connecter »).
pub const NEED_LOGIN: &str = "IDENTIFIANTS";

/// Dossiers partagés de `\\server` (12 s au plus). Erreur `NEED_LOGIN` si l'ordinateur demande des identifiants.
pub fn shares(server: &str) -> Result<Vec<String>, String> {
    let server = server.to_string();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(shares_now(&server));
    });
    rx.recv_timeout(Duration::from_secs(12)).unwrap_or_else(|_| Err("Cet ordinateur ne répond pas (éteint, en veille ou hors du réseau)".into()))
}

fn shares_now(server: &str) -> Result<Vec<String>, String> {
    use windows::Win32::NetworkManagement::NetManagement::NetApiBufferFree;
    use windows::Win32::Storage::FileSystem::{NetShareEnum, SHARE_INFO_1, STYPE_DISKTREE, STYPE_MASK};
    let mut buf: *mut u8 = std::ptr::null_mut();
    let (mut read, mut total) = (0u32, 0u32);
    let code = unsafe { NetShareEnum(&HSTRING::from(format!("\\\\{server}")), 1, &mut buf, u32::MAX, &mut read, &mut total, None) };
    if code != 0 {
        if !buf.is_null() {
            unsafe { NetApiBufferFree(Some(buf as *const _)) };
        }
        return Err(match code {
            5 | 1326 | 1219 | 86 | 1244 => NEED_LOGIN.into(),
            53 | 51 | 64 | 67 | 1231 | 1232 => "Ordinateur introuvable sur le réseau (nom incorrect, éteint, ou partage désactivé)".into(),
            c => format!("Partages illisibles (erreur Windows {c})"),
        });
    }
    let mut out = Vec::new();
    unsafe {
        let list = std::slice::from_raw_parts(buf as *const SHARE_INFO_1, read as usize);
        for s in list {
            let name = s.shi1_netname.to_string().unwrap_or_default();
            if (s.shi1_type.0 & STYPE_MASK.0) == STYPE_DISKTREE.0 && !name.ends_with('$') && !name.is_empty() {
                out.push(name);
            }
        }
        NetApiBufferFree(Some(buf as *const _));
    }
    out.sort_by_key(|n| n.to_lowercase());
    Ok(out)
}

/// Fenêtre d'identifiants de Windows pour `\\server` (connexion gardée pour la session). Ok(false) : annulé.
pub fn login(hwnd: HWND, server: &str) -> Result<bool, String> {
    use windows::Win32::NetworkManagement::WNet::{WNetAddConnection3W, CONNECT_INTERACTIVE, CONNECT_PROMPT, NETRESOURCEW, RESOURCETYPE_ANY};
    let mut remote: Vec<u16> = format!("\\\\{server}\\IPC$").encode_utf16().chain([0]).collect();
    let res = NETRESOURCEW { dwType: RESOURCETYPE_ANY, lpRemoteName: PWSTR(remote.as_mut_ptr()), ..Default::default() };
    let code = unsafe { WNetAddConnection3W(Some(hwnd), &res, None, None, CONNECT_INTERACTIVE | CONNECT_PROMPT) };
    match code.0 {
        0 => Ok(true),
        1223 => Ok(false), // annulé
        c => Err(format!("Connexion refusée (erreur Windows {c})")),
    }
}

/// Fenêtre officielle « Connecter un lecteur réseau » ; `remote` (\\NOM\partage) la préremplit. Ok(None) : annulé.
pub fn map_dialog(hwnd: HWND, remote: Option<&str>) -> Result<Option<String>, String> {
    use windows::Win32::NetworkManagement::WNet::{WNetConnectionDialog1W, CONNDLG_RO_PATH, CONNDLG_USE_MRU, CONNECTDLGSTRUCTW, NETRESOURCEW, RESOURCETYPE_DISK};
    let mut path: Vec<u16> = remote.unwrap_or("").encode_utf16().chain([0]).collect();
    let mut res = NETRESOURCEW { dwType: RESOURCETYPE_DISK, ..Default::default() };
    if remote.is_some() {
        res.lpRemoteName = PWSTR(path.as_mut_ptr());
    }
    let mut dlg = CONNECTDLGSTRUCTW {
        cbStructure: std::mem::size_of::<CONNECTDLGSTRUCTW>() as u32,
        hwndOwner: hwnd,
        lpConnRes: &mut res,
        dwFlags: if remote.is_some() { CONNDLG_RO_PATH } else { CONNDLG_USE_MRU },
        dwDevNum: 0,
    };
    let code = unsafe { WNetConnectionDialog1W(&mut dlg) };
    match code.0 {
        0 => Ok(Some(if dlg.dwDevNum > 0 && dlg.dwDevNum <= 26 { format!("{}:\\", (b'A' + dlg.dwDevNum as u8 - 1) as char) } else { String::new() })),
        1223 | u32::MAX => Ok(None),
        c => Err(format!("Lecteur réseau non connecté (erreur Windows {c})")),
    }
}

/// Déconnecte un lecteur réseau (Z:) et l'oublie (plus reconnecté au démarrage).
pub fn disconnect(letter: &str) -> Result<(), String> {
    use windows::Win32::NetworkManagement::WNet::{WNetCancelConnection2W, CONNECT_UPDATE_PROFILE};
    let name = format!("{}:", letter.trim_end_matches(['\\', ':']));
    let code = unsafe { WNetCancelConnection2W(&HSTRING::from(name), CONNECT_UPDATE_PROFILE, false) };
    match code.0 {
        0 => Ok(()),
        2401 | 2404 => Err("Des fichiers de ce lecteur sont ouverts : fermez-les, puis réessayez".into()),
        c => Err(format!("Déconnexion impossible (erreur Windows {c})")),
    }
}

/// Chemin réseau d'un lecteur (« Z:\ » → « \\NAS\Photos »), None pour un disque local. Instantané (aucun accès réseau).
pub fn remote_of(root: &str) -> Option<String> {
    use windows::Win32::NetworkManagement::WNet::WNetGetConnectionW;
    let local = HSTRING::from(&root[..2]);
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let code = unsafe { WNetGetConnectionW(&local, Some(PWSTR(buf.as_mut_ptr())), &mut len) };
    // 0 = connecté, 1201 = mémorisé mais déconnecté (le chemin est quand même rendu)
    if code.0 != 0 && code.0 != 1201 {
        return None;
    }
    let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
    Some(String::from_utf16_lossy(&buf[..n])).filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nom_du_serveur() {
        assert_eq!(server_of(r"\\NAS").as_deref(), Some("NAS"));
        assert_eq!(server_of(r"\\192.168.1.20\").as_deref(), Some("192.168.1.20"));
        assert_eq!(server_of(r"\\NAS\Photos"), None);
        assert_eq!(server_of(r"C:\"), None);
        assert_eq!(server_of(r"\\"), None);
    }

    /// Ce PC lui-même (\\localhost) : la liste des partages répond (vide ou non), sans erreur ni attente.
    #[test]
    #[ignore]
    fn partages_de_ce_pc() {
        let r = shares("localhost");
        assert!(r.is_ok() || r.as_ref().err().map(String::as_str) == Some(NEED_LOGIN), "{r:?}");
    }
}
