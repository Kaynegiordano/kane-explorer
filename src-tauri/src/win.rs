//! Intégration avec le shell Windows : menu contextuel officiel,
//! Propriétés, « Ouvrir avec » et presse-papiers partagé avec l'Explorateur.

use std::cell::RefCell;
use windows::core::{w, Interface, Result, HSTRING, PCSTR, PCWSTR};
use windows::Win32::Foundation::{GlobalFree, E_FAIL, HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::Com::IDataObject;
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT};
use windows::Win32::System::Ole::{CF_DIB, CF_DIBV5, CF_HDROP, DROPEFFECT};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;

const DROPEFFECT_COPY: u32 = 1;
const DROPEFFECT_MOVE: u32 = 2;
const DROPEFFECT_LINK: u32 = 4;
const CMIC_MASK_UNICODE: u32 = 0x4000;

/// Garde RAII COM : appelle `CoUninitialize` à la sortie seulement si `CoInitializeEx` a réussi.
pub(crate) struct ComGuard(bool);

impl ComGuard {
    pub(crate) fn init(coinit: windows::Win32::System::Com::COINIT) -> Self {
        let hr = unsafe { windows::Win32::System::Com::CoInitializeEx(None, coinit) };
        // S_OK (0) ou S_FALSE (1) : ce fil doit appeler CoUninitialize ; RPC_E_CHANGED_MODE : déjà initialisé autrement.
        Self(hr.is_ok())
    }
    pub(crate) fn mta() -> Self {
        Self::init(windows::Win32::System::Com::COINIT_MULTITHREADED)
    }
    #[allow(dead_code)]
    pub(crate) fn sta() -> Self {
        Self::init(windows::Win32::System::Com::COINIT_APARTMENTTHREADED)
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { windows::Win32::System::Com::CoUninitialize() };
        }
    }
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub(crate) fn shell_items(paths: &[String]) -> Result<IShellItemArray> {
    unsafe {
        let pidls: Vec<*mut ITEMIDLIST> =
            paths.iter().map(|p| ILCreateFromPathW(&HSTRING::from(p.as_str()))).collect();
        let result = if pidls.is_empty() || pidls.iter().any(|p| p.is_null()) {
            Err(E_FAIL.into())
        } else {
            let refs: Vec<*const ITEMIDLIST> = pidls.iter().map(|p| *p as *const _).collect();
            SHCreateShellItemArrayFromIDLists(&refs)
        };
        for p in pidls {
            if !p.is_null() {
                ILFree(Some(p));
            }
        }
        result
    }
}

thread_local! {
    // Menu affiché en ce moment : nécessaire pour remplir les sous-menus
    // dynamiques (« Ouvrir avec », « Envoyer vers »...).
    static ACTIVE_MENU: RefCell<Option<IContextMenu>> = const { RefCell::new(None) };
}

unsafe extern "system" fn menu_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM, _id: usize, _data: usize) -> LRESULT {
    if matches!(msg, WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR) {
        let handled = ACTIVE_MENU.with(|m| {
            let m = m.borrow();
            let cm = m.as_ref()?;
            if let Ok(cm3) = cm.cast::<IContextMenu3>() {
                let mut res = LRESULT(0);
                if cm3.HandleMenuMsg2(msg, wp, lp, Some(&mut res)).is_ok() {
                    return Some(res);
                }
            } else if let Ok(cm2) = cm.cast::<IContextMenu2>() {
                if cm2.HandleMenuMsg(msg, wp, lp).is_ok() {
                    return Some(LRESULT(0));
                }
            }
            None
        });
        if let Some(r) = handled {
            return r;
        }
    }
    DefSubclassProc(hwnd, msg, wp, lp)
}

/// Affiche le menu contextuel officiel de Windows à la position de la souris.
pub fn context_menu(hwnd: HWND, paths: &[String]) -> Result<()> {
    unsafe {
        let items = shell_items(paths)?;
        let cm: IContextMenu = items.BindToHandler(None, &BHID_SFUIObject)?;
        let menu = CreatePopupMenu()?;
        if let Err(e) = cm.QueryContextMenu(menu, 0, 1, 0x7FFF, CMF_NORMAL | CMF_EXPLORE).ok() {
            let _ = DestroyMenu(menu);
            return Err(e);
        }

        let mut pt = POINT::default();
        let _ = GetCursorPos(&mut pt);
        ACTIVE_MENU.with(|m| *m.borrow_mut() = Some(cm.clone()));
        let _ = SetWindowSubclass(hwnd, Some(menu_proc), 1, 0);
        let cmd = TrackPopupMenuEx(menu, (TPM_RETURNCMD | TPM_RIGHTBUTTON).0, pt.x, pt.y, hwnd, None);
        let _ = RemoveWindowSubclass(hwnd, Some(menu_proc), 1);
        ACTIVE_MENU.with(|m| *m.borrow_mut() = None);

        let id = cmd.0;
        let result = if id > 0 {
            let offset = (id - 1) as usize;
            let info = CMINVOKECOMMANDINFOEX {
                cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
                fMask: CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE,
                hwnd,
                lpVerb: PCSTR(offset as *const u8),
                lpVerbW: PCWSTR(offset as *const u16),
                nShow: SW_SHOWNORMAL.0,
                ptInvoke: pt,
                ..Default::default()
            };
            cm.InvokeCommand(&info as *const _ as *const CMINVOKECOMMANDINFO)
        } else {
            Ok(())
        };
        let _ = DestroyMenu(menu);
        result
    }
}

/// Fenêtre « Propriétés » de Windows (lecteur, dossier, fichier ou sélection multiple).
/// Doit être appelé sur un fil STA persistant (fil principal) : `SHObjectProperties` et `SHMultiFileProperties`
/// sont asynchrones/non-bloquants et ont besoin que l'appartement COM survive pendant l'ouverture de la fiche.
pub fn properties(hwnd: HWND, paths: &[String]) -> Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    unsafe {
        if paths.len() == 1 {
            let target = HSTRING::from(paths[0].as_str());
            if SHObjectProperties(Some(hwnd), SHOP_FILEPATH, &target, PCWSTR::null()).as_bool() {
                return Ok(());
            }
        }
        let items = shell_items(paths)?;
        let data: IDataObject = items.BindToHandler(None, &BHID_DataObject)?;
        SHMultiFileProperties(&data, 0)
    }
}

/// Boîte de dialogue « Ouvrir avec » de Windows.
pub fn open_with(hwnd: HWND, path: &str) -> Result<()> {
    unsafe {
        let file = HSTRING::from(path);
        let info = OPENASINFO {
            pcszFile: PCWSTR(file.as_ptr()),
            pcszClass: PCWSTR::null(),
            oaifInFlags: OAIF_ALLOW_REGISTRATION | OAIF_EXEC,
        };
        SHOpenWithDialog(Some(hwnd), &info)
    }
}

/// Place des fichiers dans le presse-papiers Windows (collables dans l'Explorateur).
pub fn clipboard_set(hwnd: HWND, paths: &[String], cut: bool) -> Result<()> {
    clipboard_set_ex(hwnd, paths, cut, None)
}

/// Fichier + image elle-même (PNG et DIB v5) : se colle dans l'Explorateur comme dans Discord, un navigateur, Photoshop…
pub fn clipboard_set_image(hwnd: HWND, path: &str, png: Vec<u8>, dib: Vec<u8>) -> Result<()> {
    clipboard_set_ex(hwnd, &[path.to_string()], false, Some((png, dib)))
}

/// Place du texte dans le presse-papiers (sans passer par le moteur web, qui peut demander une autorisation).
pub fn clipboard_text(hwnd: HWND, text: &str) -> Result<()> {
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    wide.push(0);
    let bytes: Vec<u8> = wide.iter().flat_map(|c| c.to_le_bytes()).collect();
    unsafe {
        let g = global_bytes(&bytes)?;
        if let Err(e) = OpenClipboard(Some(hwnd)) {
            let _ = GlobalFree(Some(g));
            return Err(e);
        }
        let _ = EmptyClipboard();
        let r = SetClipboardData(13, Some(HANDLE(g.0))); // CF_UNICODETEXT
        if r.is_err() {
            let _ = GlobalFree(Some(g));
        }
        let _ = CloseClipboard();
        r.map(|_| ())
    }
}

fn global_bytes(data: &[u8]) -> Result<HGLOBAL> {
    unsafe {
        let g = GlobalAlloc(GMEM_MOVEABLE, data.len().max(1))?;
        let p = GlobalLock(g) as *mut u8;
        if p.is_null() {
            let _ = GlobalFree(Some(g));
            return Err(E_FAIL.into());
        }
        std::ptr::copy_nonoverlapping(data.as_ptr(), p, data.len());
        let _ = GlobalUnlock(g);
        Ok(g)
    }
}

fn clipboard_set_ex(hwnd: HWND, paths: &[String], cut: bool, image: Option<(Vec<u8>, Vec<u8>)>) -> Result<()> {
    unsafe {
        let mut wide: Vec<u16> = Vec::new();
        for p in paths {
            wide.extend(p.encode_utf16());
            wide.push(0);
        }
        wide.push(0);

        let header = std::mem::size_of::<DROPFILES>();
        let files = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, header + wide.len() * 2)?;
        let ptr = GlobalLock(files) as *mut u8;
        if ptr.is_null() {
            let _ = GlobalFree(Some(files));
            return Err(E_FAIL.into());
        }
        let df = ptr as *mut DROPFILES;
        (*df).pFiles = header as u32;
        (*df).fWide = true.into();
        std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, ptr.add(header), wide.len() * 2);
        let _ = GlobalUnlock(files);

        let effect = match GlobalAlloc(GMEM_MOVEABLE, 4) {
            Ok(h) => h,
            Err(e) => {
                let _ = GlobalFree(Some(files));
                return Err(e);
            }
        };
        let p = GlobalLock(effect) as *mut u32;
        if p.is_null() {
            let _ = GlobalFree(Some(effect));
            let _ = GlobalFree(Some(files));
            return Err(E_FAIL.into());
        }
        *p = if cut { DROPEFFECT_MOVE } else { DROPEFFECT_COPY | DROPEFFECT_LINK };
        let _ = GlobalUnlock(effect);

        if let Err(e) = OpenClipboard(Some(hwnd)) {
            let _ = GlobalFree(Some(effect));
            let _ = GlobalFree(Some(files));
            return Err(e);
        }
        let _ = EmptyClipboard();
        let r = SetClipboardData(CF_HDROP.0 as u32, Some(HANDLE(files.0)));
        if r.is_err() {
            let _ = GlobalFree(Some(files));
        }
        let fmt = RegisterClipboardFormatW(w!("Preferred DropEffect"));
        if SetClipboardData(fmt, Some(HANDLE(effect.0))).is_err() {
            let _ = GlobalFree(Some(effect));
        }
        if let Some((png, dib)) = image {
            if let Ok(g) = global_bytes(&png) {
                if SetClipboardData(RegisterClipboardFormatW(w!("PNG")), Some(HANDLE(g.0))).is_err() {
                    let _ = GlobalFree(Some(g));
                }
            }
            if let Ok(g) = global_bytes(&dib) {
                if SetClipboardData(17, Some(HANDLE(g.0))).is_err() {
                    let _ = GlobalFree(Some(g));
                }
            }
        }
        let _ = CloseClipboard();
        r.map(|_| ())
    }
}

/// Lit les fichiers présents dans le presse-papiers Windows.
pub fn clipboard_get(hwnd: HWND) -> Result<(Vec<String>, bool)> {
    unsafe {
        OpenClipboard(Some(hwnd))?;
        let mut paths = Vec::new();
        let mut cut = false;
        if let Ok(h) = GetClipboardData(CF_HDROP.0 as u32) {
            let hdrop = HDROP(h.0);
            let n = DragQueryFileW(hdrop, u32::MAX, None);
            for i in 0..n {
                let len = DragQueryFileW(hdrop, i, None) as usize;
                let mut buf = vec![0u16; len + 1];
                DragQueryFileW(hdrop, i, Some(&mut buf));
                paths.push(String::from_utf16_lossy(&buf[..len]));
            }
            let fmt = RegisterClipboardFormatW(w!("Preferred DropEffect"));
            if let Ok(h2) = GetClipboardData(fmt) {
                let g = HGLOBAL(h2.0);
                let p = GlobalLock(g) as *const u32;
                if !p.is_null() {
                    cut = *p & DROPEFFECT_MOVE != 0 && *p & DROPEFFECT_COPY == 0;
                    let _ = GlobalUnlock(g);
                }
            }
        }
        let _ = CloseClipboard();
        Ok((paths, cut))
    }
}

/// Vide le presse-papiers (après un « couper / coller », comme l'Explorateur).
pub fn clipboard_clear(hwnd: HWND) -> Result<()> {
    unsafe {
        OpenClipboard(Some(hwnd))?;
        let _ = EmptyClipboard();
        CloseClipboard()
    }
}

/// Préfixe un bloc DIB/DIBV5 par un en-tête de fichier BMP (14 octets) pour le décodage par la crate `image`.
pub fn dib_to_bmp(dib: &[u8]) -> Option<Vec<u8>> {
    if dib.len() < 40 {
        return None;
    }
    let bi_size = u32::from_le_bytes(dib[0..4].try_into().ok()?);
    if (bi_size as usize) > dib.len() || bi_size < 40 {
        return None;
    }
    let bit_count = u16::from_le_bytes(dib[14..16].try_into().ok()?);
    let compression = u32::from_le_bytes(dib[16..20].try_into().ok()?);
    let clr_used = u32::from_le_bytes(dib[32..36].try_into().ok()?);
    let extra = if clr_used > 0 {
        clr_used.saturating_mul(4)
    } else if bit_count <= 8 && bit_count > 0 {
        (1u32 << bit_count).saturating_mul(4)
    } else if bi_size == 40 && compression == 3 {
        12 // BI_BITFIELDS : 3 masques DWORD
    } else {
        0
    };
    let off_bits = 14u32.checked_add(bi_size)?.checked_add(extra)?;
    let file_size = 14u32.checked_add(dib.len() as u32)?;
    let mut bmp = Vec::with_capacity(file_size as usize);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&file_size.to_le_bytes());
    bmp.extend_from_slice(&[0u8; 4]);
    bmp.extend_from_slice(&off_bits.to_le_bytes());
    bmp.extend_from_slice(dib);
    Some(bmp)
}

/// Lit une image présente dans le presse-papiers Windows (format « PNG », ou CF_DIBV5 / CF_DIB).
/// Renvoie `Ok(Some((bytes, is_png)))` si une image est présente, `Ok(None)` sinon.
pub fn clipboard_get_image(hwnd: HWND) -> Result<Option<(Vec<u8>, bool)>> {
    unsafe {
        OpenClipboard(Some(hwnd))?;
        let read_raw = |fmt: u32| -> Option<Vec<u8>> {
            let h = GetClipboardData(fmt).ok()?;
            let g = HGLOBAL(h.0);
            let sz = GlobalSize(g);
            if sz == 0 {
                return None;
            }
            let p = GlobalLock(g) as *const u8;
            if p.is_null() {
                return None;
            }
            let data = std::slice::from_raw_parts(p, sz).to_vec();
            let _ = GlobalUnlock(g);
            Some(data)
        };
        let png_fmt = RegisterClipboardFormatW(w!("PNG"));
        let res = if let Some(png) = read_raw(png_fmt) {
            if png.starts_with(b"\x89PNG\r\n\x1a\n") {
                Some((png, true))
            } else {
                None
            }
        } else {
            None
        }
        .or_else(|| read_raw(CF_DIBV5.0 as u32).map(|d| (d, false)))
        .or_else(|| read_raw(CF_DIB.0 as u32).map(|d| (d, false)));
        let _ = CloseClipboard();
        Ok(res)
    }
}

/* ---------------- Opérations de fichiers (moteur de l'Explorateur) ---------------- */

#[allow(dead_code)]
pub enum Op {
    Recycle,
    Copy,
    Move,
}

/// Corbeille / copie / déplacement via IFileOperation, exactement comme l'Explorateur :
/// fenêtre de progression, « Remplacer ou ignorer », « fichier utilisé », annulation (Ctrl+Z
/// dans l'Explorateur). À appeler depuis un fil dédié. Renvoie `true` si quelque chose a été annulé.
pub fn file_op(owner: isize, op: Op, paths: &[String], dest: Option<&str>, rename_on_collision: bool) -> Result<bool> {
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED};
    unsafe {
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let result = (|| -> Result<bool> {
            let fo: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
            let mut flags = FOF_ALLOWUNDO | FOFX_ADDUNDORECORD;
            match op {
                Op::Recycle => flags |= FOF_NOCONFIRMATION | FOF_WANTNUKEWARNING | FOFX_RECYCLEONDELETE,
                _ if rename_on_collision => flags |= FOF_RENAMEONCOLLISION,
                _ => {}
            }
            fo.SetOperationFlags(flags)?;
            fo.SetOwnerWindow(HWND(owner as *mut _))?;
            let items = shell_items(paths)?;
            match op {
                Op::Recycle => fo.DeleteItems(&items)?,
                Op::Copy | Op::Move => {
                    let target: IShellItem = SHCreateItemFromParsingName(&HSTRING::from(dest.unwrap_or_default()), None)?;
                    if matches!(op, Op::Copy) {
                        fo.CopyItems(&items, &target)?;
                    } else {
                        fo.MoveItems(&items, &target)?;
                    }
                }
            }
            let performed = fo.PerformOperations();
            let aborted = fo.GetAnyOperationsAborted().map(|b| b.as_bool()).unwrap_or(false);
            match performed {
                Ok(()) => Ok(aborted),
                // Annulation par l'utilisateur : pas une erreur
                Err(e) if aborted || e.code().0 as u32 == 0x8027_0000 => Ok(true),
                Err(e) => Err(e),
            }
        })();
        if init.is_ok() {
            CoUninitialize();
        }
        result
    }
}

/* ---------------- Glisser-déposer ---------------- */

/// Fait passer une fenêtre au premier plan, même pendant un glisser-déposer
/// (passage temporaire « toujours visible », que Windows autorise sans restriction).
pub fn raise(hwnd: HWND, activate: bool) {
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW;
        let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, flags);
        let _ = SetWindowPos(hwnd, Some(HWND_NOTOPMOST), 0, 0, 0, 0, flags);
        if activate {
            let _ = SetForegroundWindow(hwnd);
        }
    }
}

/// Fenêtres à ne jamais faire passer devant : barre des tâches, Bureau, image du glisser.
fn ignored_window(h: HWND) -> bool {
    let mut buf = [0u16; 64];
    let n = unsafe { GetClassNameW(h, &mut buf) } as usize;
    let class = String::from_utf16_lossy(&buf[..n]);
    matches!(
        class.as_str(),
        "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "Progman" | "WorkerW" | "SysDragImage" | "NotifyIconOverflowWindow" | "XamlExplorerHostIslandWindow"
    )
}

fn is_taskbar(h: HWND) -> bool {
    let mut buf = [0u16; 64];
    let n = unsafe { GetClassNameW(h, &mut buf) } as usize;
    matches!(String::from_utf16_lossy(&buf[..n]).as_str(), "Shell_TrayWnd" | "Shell_SecondaryTrayWnd")
}

/// Identifiant d'application (AppUserModelID) d'une fenêtre, tel que la barre des tâches l'utilise pour regrouper ses boutons.
fn window_app_id(h: HWND) -> Option<String> {
    use windows::Win32::Foundation::PROPERTYKEY;
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, PSFormatForDisplayAlloc, SHGetPropertyStoreForWindow, PDFF_DEFAULT};
    let key = PROPERTYKEY { fmtid: windows::core::GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3), pid: 5 };
    unsafe {
        let store: IPropertyStore = SHGetPropertyStoreForWindow(h).ok()?;
        let value = store.GetValue(&key).ok()?;
        if value.is_empty() {
            return None;
        }
        let text = PSFormatForDisplayAlloc(&key, &value, PDFF_DEFAULT).ok()?;
        let s = text.to_string().ok();
        CoTaskMemFree(Some(text.0 as *const _));
        s.filter(|s| !s.is_empty())
    }
}

/// Chemin complet du programme qui possède la fenêtre (journal des jeux, games.rs).
pub fn window_exe_path(h: HWND) -> Option<String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, Some(&mut pid));
        let proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 520];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(proc, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _ = CloseHandle(proc);
        ok.then(|| String::from_utf16_lossy(&buf[..len as usize]))
    }
}

/// Nom du programme (sans « .exe », en minuscules) qui possède la fenêtre.
fn window_exe_stem(h: HWND) -> Option<String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, Some(&mut pid));
        let proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 520];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(proc, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _ = CloseHandle(proc);
        if !ok {
            return None;
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        std::path::Path::new(&path).file_stem().map(|s| s.to_string_lossy().to_lowercase())
    }
}

/// Fenêtres visibles de premier niveau, de la plus haute à la plus basse dans l'ordre Z.
fn top_level_windows() -> Vec<HWND> {
    unsafe extern "system" fn cb(h: HWND, lp: LPARAM) -> windows::core::BOOL {
        let list = &mut *(lp.0 as *mut Vec<HWND>);
        let ex = GetWindowLongW(h, GWL_EXSTYLE) as u32;
        if IsWindowVisible(h).as_bool() && GetWindow(h, GW_OWNER).is_err() && ex & WS_EX_TOOLWINDOW.0 == 0 {
            let mut t = [0u16; 4];
            if GetWindowTextW(h, &mut t) > 0 {
                list.push(h);
            }
        }
        true.into()
    }
    let mut list: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut list as *mut _ as isize));
    }
    list
}

/// Fenêtre correspondant au bouton de la barre des tâches situé sous `pt` (lecture par UI Automation).
fn taskbar_button_window(auto: &windows::Win32::UI::Accessibility::IUIAutomation, pt: POINT) -> Option<HWND> {
    let el = unsafe { auto.ElementFromPoint(pt) }.ok()?;
    let id = unsafe { el.CurrentAutomationId() }.ok()?.to_string();
    let name = unsafe { el.CurrentName() }.ok()?.to_string().to_lowercase();
    let app = id.strip_prefix("Appid: ")?.to_string(); // sinon : ce n'est pas un bouton d'application
    let wins = top_level_windows();
    // 1. même identifiant d'application ; 2. même programme (identifiant du bouton qui contient son nom) ;
    // 3. titre de la fenêtre (« Kane OS - 1 fenêtre en cours d'exécution » ↔ « Kane OS »)
    if let Some(h) = wins.iter().find(|h| window_app_id(**h).is_some_and(|a| a.eq_ignore_ascii_case(&app))) {
        return Some(*h);
    }
    let app_l = app.to_lowercase();
    if let Some(h) = wins.iter().find(|h| window_exe_stem(**h).is_some_and(|stem| stem.len() > 2 && app_l.contains(&stem))) {
        return Some(*h);
    }
    let base = name.split(" - ").next().unwrap_or("").trim().to_string();
    wins.into_iter().find(|h| {
        let mut buf = [0u16; 160];
        let n = unsafe { GetWindowTextW(*h, &mut buf) } as usize;
        let title = String::from_utf16_lossy(&buf[..n]).to_lowercase();
        base.len() > 2 && (title == base || title.starts_with(&base) || (title.len() > 2 && name.starts_with(&title)))
    })
}

/// Pendant un glisser : la fenêtre survolée (n'importe quel logiciel) passe au premier plan
/// après un court instant, pour voir où l'on dépose. S'arrête quand `stop` passe à vrai.
fn watch_drag_hover(stop: std::sync::Arc<std::sync::atomic::AtomicBool>) {
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};
    std::thread::spawn(move || {
        use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
        use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation};
        let _com = ComGuard::mta();
        let mut last: isize = 0;
        let mut since = Instant::now();
        let mut raised: isize = 0;
        let mut auto: Option<IUIAutomation> = None;
        let mut anchor = POINT::default(); // barre des tâches : position où le curseur s'est arrêté
        let mut anchor_since = Instant::now();
        let mut anchor_done = false;
        while !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(40));
            unsafe {
                let mut pt = POINT::default();
                if GetCursorPos(&mut pt).is_err() {
                    continue;
                }
                let root = GetAncestor(WindowFromPoint(pt), GA_ROOT);
                let id = root.0 as isize;
                if id == 0 {
                    continue;
                }
                // Au-dessus d'un bouton de la barre des tâches : après un instant, sa fenêtre passe devant
                // (Windows 11 ne le fait pas pour les glissers venant d'un autre programme)
                if is_taskbar(root) {
                    if (pt.x - anchor.x).abs() > 6 || (pt.y - anchor.y).abs() > 6 {
                        anchor = pt;
                        anchor_since = Instant::now();
                        anchor_done = false;
                    } else if !anchor_done && anchor_since.elapsed() >= Duration::from_millis(450) {
                        anchor_done = true;
                        if auto.is_none() {
                            auto = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok();
                        }
                        if let Some(target) = auto.as_ref().and_then(|a| taskbar_button_window(a, pt)) {
                            if GetForegroundWindow() != target {
                                raise(target, true);
                            }
                        }
                    }
                    last = id;
                    continue;
                }
                if id != last {
                    last = id;
                    since = Instant::now();
                } else if id != raised
                    && since.elapsed() >= Duration::from_millis(450)
                    && GetForegroundWindow() != root
                    && !ignored_window(root)
                {
                    raise(root, true);
                    raised = id;
                }
            }
        }
    });
}

/// Démarre un glisser-déposer Windows (vers le Bureau, l'Explorateur, d'autres logiciels...).
pub fn start_drag(hwnd: HWND, paths: &[String]) -> Result<()> {
    use std::sync::{atomic::AtomicBool, atomic::Ordering, Arc};
    let stop = Arc::new(AtomicBool::new(false));
    watch_drag_hover(stop.clone());
    crate::dropstage::OWN_DRAG.store(true, Ordering::Relaxed);
    let r = start_drag_inner(hwnd, paths);
    crate::dropstage::OWN_DRAG.store(false, Ordering::Relaxed);
    stop.store(true, Ordering::Relaxed);
    r
}

fn start_drag_inner(hwnd: HWND, paths: &[String]) -> Result<()> {
    unsafe {
        // Autorise la fenêtre de destination (autre fenêtre Kane) à passer au premier plan
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        let items = shell_items(paths)?;
        let data: IDataObject = items.BindToHandler(None, &BHID_DataObject)?;
        let all = DROPEFFECT(DROPEFFECT_COPY | DROPEFFECT_MOVE | DROPEFFECT_LINK);
        SHDoDragDrop(Some(hwnd), &data, None, all).map(|_| ())
    }
}

/// Touches Ctrl / Maj enfoncées (pour choisir copier ou déplacer au dépôt).
pub fn modifiers() -> (bool, bool) {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_CONTROL, VK_SHIFT};
    unsafe { (GetAsyncKeyState(VK_CONTROL.0 as i32) < 0, GetAsyncKeyState(VK_SHIFT.0 as i32) < 0) }
}


/* ---------------- Fenêtres de l'Explorateur Windows (remplacées par Kane) ---------------- */

/// Fenêtres visibles de l'Explorateur de fichiers de Windows (classe « CabinetWClass »). Aucun accès COM : très léger.
pub fn explorer_hwnds() -> Vec<isize> {
    unsafe extern "system" fn cb(h: HWND, lp: LPARAM) -> windows::core::BOOL {
        let list = &mut *(lp.0 as *mut Vec<isize>);
        let mut buf = [0u16; 32];
        let n = GetClassNameW(h, &mut buf) as usize;
        if IsWindowVisible(h).as_bool() && String::from_utf16_lossy(&buf[..n]) == "CabinetWClass" {
            list.push(h.0 as isize);
        }
        true.into()
    }
    let mut list: Vec<isize> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut list as *mut _ as isize));
    }
    list
}

/// « file:///C:/Users/x/Mes%20images » -> « C:\Users\x\Mes images » ; dossiers virtuels (Corbeille, Panneau de configuration…) : None.
fn url_to_path(url: &str) -> Option<String> {
    let rest = url.strip_prefix("file://")?;
    let (host, path) = match rest.strip_prefix('/') {
        Some(p) => ("", p),
        None => rest.split_once('/').unwrap_or((rest, "")),
    };
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    let decoded = String::from_utf8(out).ok()?.replace('/', "\\");
    if decoded.starts_with("::") || decoded.contains("::{") {
        return None;
    }
    if host.is_empty() {
        let b = decoded.as_bytes();
        let drive = b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':';
        let short = b.len() == 2;
        drive.then(|| if short { format!("{decoded}\\") } else { decoded.clone() })
    } else {
        Some(format!("\\\\{host}\\{decoded}"))
    }
}

/// Masquage instantané (alpha = 0) des nouvelles fenêtres de l'Explorateur pendant leur reprise par Kane :
/// évite tout flash blanc/sombre à l'écran tout en laissant `explorer.exe` terminer sa navigation COM (`IShellWindows`).
pub static CLOAK_EXPLORER: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// Rend une fenêtre de l'Explorateur totalement transparente sans la cacher au sens Win32 (`IsWindowVisible` reste vrai).
/// Renvoie `true` si `WS_EX_LAYERED` a été ajouté par Kane (pour pouvoir l'annuler proprement sur le Panneau de configuration).
pub fn cloak_explorer_window(hwnd: isize) -> bool {
    use windows::Win32::Foundation::COLORREF;
    let h = HWND(hwnd as *mut _);
    unsafe {
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        let added = (ex & WS_EX_LAYERED.0 as isize) == 0;
        if added {
            let _ = SetWindowLongPtrW(h, GWL_EXSTYLE, ex | WS_EX_LAYERED.0 as isize);
        }
        let _ = SetLayeredWindowAttributes(h, COLORREF(0), 0, LWA_ALPHA);
        added
    }
}

/// Rétablit l'opacité normale d'une fenêtre laissée à Windows (ex. Panneau de configuration).
pub fn uncloak_explorer_window(hwnd: isize, added_layered: bool) {
    use windows::Win32::Foundation::COLORREF;
    let h = HWND(hwnd as *mut _);
    unsafe {
        let _ = SetLayeredWindowAttributes(h, COLORREF(0), 255, LWA_ALPHA);
        if added_layered {
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            let _ = SetWindowLongPtrW(h, GWL_EXSTYLE, ex & !(WS_EX_LAYERED.0 as isize));
        }
    }
}

/// Prévient (sans aucune boucle d'attente : zéro CPU au repos) quand une fenêtre de l'Explorateur Windows apparaît :
/// crochet d'évènement `EVENT_OBJECT_SHOW` sur un fil dédié. Le fil ne se réveille que pour une vraie fenêtre « CabinetWClass ».
pub fn watch_explorer_windows(tx: std::sync::mpsc::Sender<(isize, bool)>) {
    use std::sync::{Mutex, OnceLock};
    use windows::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
    static TX: OnceLock<Mutex<std::sync::mpsc::Sender<(isize, bool)>>> = OnceLock::new();
    unsafe extern "system" fn on_show(_: HWINEVENTHOOK, event: u32, hwnd: HWND, id_object: i32, id_child: i32, _: u32, _: u32) {
        if event != 0x8002 || id_object != 0 || id_child != 0 || hwnd.0.is_null() {
            return; // EVENT_OBJECT_SHOW, objet « fenêtre » seulement
        }
        let mut buf = [0u16; 32];
        let n = GetClassNameW(hwnd, &mut buf) as usize;
        if String::from_utf16_lossy(&buf[..n]) == "CabinetWClass" {
            let raw = hwnd.0 as isize;
            let added_layered = if CLOAK_EXPLORER.load(std::sync::atomic::Ordering::Relaxed) {
                cloak_explorer_window(raw)
            } else {
                false
            };
            if let Some(tx) = TX.get().and_then(|m| m.lock().ok()) {
                let _ = tx.send((raw, added_layered));
            }
        }
    }
    let _ = TX.set(Mutex::new(tx));
    std::thread::spawn(|| unsafe {
        // WINEVENT_OUTOFCONTEXT (0) | WINEVENT_SKIPOWNPROCESS (2)
        let hook = SetWinEventHook(0x8002, 0x8002, None, Some(on_show), 0, 0, 2);
        if hook.0.is_null() {
            return;
        }
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    });
}

/// Mode « efficacité » de Windows (EcoQoS) : le processus tourne sur les cœurs économes, à priorité réduite, tant qu'aucune fenêtre n'est ouverte.
pub fn eco_mode(on: bool) {
    use windows::Win32::System::Threading::{
        GetCurrentProcess, ProcessPowerThrottling, SetProcessInformation, PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        PROCESS_POWER_THROTTLING_EXECUTION_SPEED, PROCESS_POWER_THROTTLING_STATE,
    };
    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        StateMask: if on { PROCESS_POWER_THROTTLING_EXECUTION_SPEED } else { 0 },
    };
    unsafe {
        let _ = SetProcessInformation(
            GetCurrentProcess(),
            ProcessPowerThrottling,
            &state as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
        );
    }
}

/// Dossier affiché par une fenêtre de l'Explorateur et élément mis en évidence (« Afficher dans le dossier »), lus via IShellWindows.
/// À appeler depuis un fil où COM est initialisé. None : fenêtre pas encore prête ou dossier virtuel.
pub fn explorer_location(hwnd: isize) -> Option<(String, Option<String>)> {
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_ALL};
    unsafe {
        let sw: IShellWindows = CoCreateInstance(&ShellWindows, None, CLSCTX_ALL).ok()?;
        let count = sw.Count().ok()?;
        for i in 0..count {
            let Ok(disp) = sw.Item(&windows::Win32::System::Variant::VARIANT::from(i)) else { continue };
            let Ok(wb) = disp.cast::<IWebBrowser2>() else { continue };
            let Ok(h) = wb.HWND() else { continue };
            if h.0 as isize != hwnd {
                continue;
            }
            let path = url_to_path(&wb.LocationURL().ok()?.to_string())?;
            let selected = (|| {
                let doc = wb.Document().ok()?;
                let view: IShellFolderViewDual = doc.cast().ok()?;
                // Priorité à SelectedItems() (« Afficher dans le dossier » / `/select,`) : FocusedItem() pointe souvent
                // sur le 1er élément même sans sélection demandée.
                if let Ok(items) = view.SelectedItems() {
                    if items.Count().unwrap_or(0) > 0 {
                        if let Ok(item) = items.Item(&windows::Win32::System::Variant::VARIANT::from(0i32)) {
                            if let Ok(p) = item.Path() {
                                let s = p.to_string();
                                if !s.is_empty() && !s.starts_with("::") {
                                    return Some(s);
                                }
                            }
                        }
                    }
                }
                let item = view.FocusedItem().ok()?;
                let p = item.Path().ok()?.to_string();
                (!p.is_empty() && !p.starts_with("::")).then_some(p)
            })();
            return Some((path, selected));
        }
        None
    }
}

/// Emplacement d'une fenêtre de l'Explorateur sans chemin sur disque (Accueil, Ce PC, Corbeille…) : son nom d'analyse,
/// « ::{GUID} » (ex. Ce PC = ::{20D04FE0-3AEA-1069-A2D8-08002B30309D}).
pub fn explorer_virtual_id(hwnd: isize) -> Option<String> {
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_ALL};
    unsafe {
        let sw: IShellWindows = CoCreateInstance(&ShellWindows, None, CLSCTX_ALL).ok()?;
        for i in 0..sw.Count().ok()? {
            let Ok(disp) = sw.Item(&windows::Win32::System::Variant::VARIANT::from(i)) else { continue };
            let Ok(wb) = disp.cast::<IWebBrowser2>() else { continue };
            if wb.HWND().ok()?.0 as isize != hwnd {
                continue;
            }
            let view: IShellFolderViewDual = wb.Document().ok()?.cast().ok()?;
            let folder: Folder2 = view.Folder().ok()?.cast().ok()?;
            return Some(folder.Self_().ok()?.Path().ok()?.to_string());
        }
        None
    }
}

/// Ferme une fenêtre (demande polie, comme la croix).
pub fn close_window(hwnd: isize) {
    unsafe {
        let _ = PostMessageW(Some(HWND(hwnd as *mut _)), WM_CLOSE, WPARAM(0), LPARAM(0));
    }
}

/* ---------------- Décodage par les codecs de Windows (HEIC, HEIF, AVIF…) ---------------- */

/// Décode une image avec les codecs installés dans Windows (WIC : « Extensions d'image HEIF » + « HEVC », AV1…),
/// formats que la crate `image` ne lit pas. Renvoie largeur, hauteur, pixels RGBA et l'orientation signalée par le codec
/// (1 = droite, sinon valeur EXIF 2-8 à appliquer).
pub fn wic_decode(path: &str) -> Result<(u32, u32, Vec<u8>, u16)> {
    use windows::Win32::Foundation::GENERIC_READ;
    use windows::Win32::Graphics::Imaging::*;
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    let _com = ComGuard::mta();
    unsafe {
        let factory: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
        let decoder = factory.CreateDecoderFromFilename(&HSTRING::from(path), None, GENERIC_READ, WICDecodeMetadataCacheOnDemand)?;
        let frame = decoder.GetFrame(0)?;
        let mut orientation = 1u16;
        if let Ok(q) = frame.GetMetadataQueryReader() {
            let mut v = PROPVARIANT::default();
            if q.GetMetadataByName(w!("System.Photo.Orientation"), &mut v).is_ok() {
                orientation = u16::try_from(&v).ok().filter(|o| (1..=8).contains(o)).unwrap_or(1);
            }
        }
        let conv = factory.CreateFormatConverter()?;
        conv.Initialize(&frame, &GUID_WICPixelFormat32bppRGBA, WICBitmapDitherTypeNone, None::<&IWICPalette>, 0.0, WICBitmapPaletteTypeCustom)?;
        let (mut w, mut h) = (0u32, 0u32);
        conv.GetSize(&mut w, &mut h)?;
        let mut buf = vec![0u8; w as usize * h as usize * 4];
        conv.CopyPixels(std::ptr::null(), w * 4, &mut buf)?;
        Ok((w, h, buf, orientation))
    }
}

/* ---------------- Miniatures Windows ---------------- */

/// Miniature (ou icône) d'un fichier via le moteur de Windows : JPEG q85 si opaque (beaucoup plus léger/rapide), PNG RGBA sinon.
pub fn thumbnail_encoded(path: &str, size: i32, thumb_only: bool, cache_only: bool) -> Result<(Vec<u8>, &'static str)> {
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::DeleteObject;
    let _com = ComGuard::mta();
    unsafe {
        let factory: IShellItemImageFactory = SHCreateItemFromParsingName(&HSTRING::from(path), None)?;
        let mut flags = SIIGBF_BIGGERSIZEOK;
        if thumb_only {
            flags |= SIIGBF_THUMBNAILONLY;
        }
        if cache_only {
            flags |= SIIGBF_THUMBNAILONLY | SIIGBF_INCACHEONLY;
        }
        // Windows répond parfois « pas encore prêt » (E_PENDING) : réessai progressif court pour ne pas bloquer le pool
        let mut attempt = 0;
        let hbmp = loop {
            match factory.GetImage(SIZE { cx: size, cy: size }, flags) {
                Err(e) if e.code() == windows::core::HRESULT(0x8000000A_u32 as i32) && attempt < 18 => {
                    attempt += 1;
                    let wait = if attempt <= 4 { 12 } else if attempt <= 10 { 25 } else { 40 };
                    std::thread::sleep(std::time::Duration::from_millis(wait));
                }
                r => break r?,
            }
        };
        let encoded = bitmap_to_encoded(hbmp);
        let _ = DeleteObject(hbmp.into());
        encoded
    }
}

/// Miniature (ou icône) encodée en PNG (compatibilité).
#[allow(dead_code)]
pub fn thumbnail_png(path: &str, size: i32, thumb_only: bool, cache_only: bool) -> Result<Vec<u8>> {
    thumbnail_encoded(path, size, thumb_only, cache_only).map(|(b, _)| b)
}

/// Miniature Windows d'une image ou d'une vidéo, en pixels RVB (recherche par description, vision.rs).
/// `cache_only` : seulement si Windows l'a déjà (fichiers OneDrive restés en ligne : rien n'est téléchargé).
pub fn thumbnail_rgb(path: &str, size: i32, cache_only: bool) -> Result<(u32, u32, Vec<u8>)> {
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::*;
    let _com = ComGuard::mta();
    unsafe {
        let factory: IShellItemImageFactory = SHCreateItemFromParsingName(&HSTRING::from(path), None)?;
        let mut flags = SIIGBF_BIGGERSIZEOK | SIIGBF_THUMBNAILONLY;
        if cache_only {
            flags |= SIIGBF_INCACHEONLY;
        }
        let mut attempt = 0;
        let hbmp = loop {
            match factory.GetImage(SIZE { cx: size, cy: size }, flags) {
                Err(e) if e.code() == windows::core::HRESULT(0x8000000A_u32 as i32) && attempt < 20 => {
                    attempt += 1;
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                r => break r?,
            }
        };
        let mut bm = BITMAP::default();
        GetObjectW(hbmp.into(), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _));
        let (w, h) = (bm.bmWidth, bm.bmHeight.abs());
        if w <= 0 || h <= 0 {
            let _ = DeleteObject(hbmp.into());
            return Err(E_FAIL.into());
        }
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let hdc = GetDC(None);
        let lines = GetDIBits(hdc, hbmp, 0, h as u32, Some(buf.as_mut_ptr() as *mut _), &mut info, DIB_RGB_COLORS);
        ReleaseDC(None, hdc);
        let _ = DeleteObject(hbmp.into());
        if lines == 0 {
            return Err(E_FAIL.into());
        }
        // BGRA (alpha prémultiplié) -> RVB sur fond blanc
        let has_alpha = buf.chunks_exact(4).any(|p| p[3] != 0);
        let mut rgb = Vec::with_capacity((w * h * 3) as usize);
        for p in buf.chunks_exact(4) {
            let a = if has_alpha { p[3] as u32 } else { 255 };
            for c in [p[2], p[1], p[0]] {
                rgb.push((c as u32 + (255 - a)).min(255) as u8);
            }
        }
        Ok((w as u32, h as u32, rgb))
    }
}

/// La fenêtre au premier plan occupe-t-elle tout son écran (jeu, vidéo en plein écran) ? Le bureau ne compte pas.
pub fn foreground_is_fullscreen() -> bool {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::UI::WindowsAndMessaging::{GetClassNameW, GetForegroundWindow, GetWindowRect};
    unsafe {
        let h = GetForegroundWindow();
        if h.0.is_null() {
            return false;
        }
        let mut buf = [0u16; 32];
        let n = GetClassNameW(h, &mut buf) as usize;
        let class = String::from_utf16_lossy(&buf[..n]);
        if class == "Progman" || class == "WorkerW" || class == "Shell_TrayWnd" {
            return false;
        }
        let mut r = RECT::default();
        let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        GetWindowRect(h, &mut r).is_ok()
            && GetMonitorInfoW(MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST), &mut mi).as_bool()
            && r.left <= mi.rcMonitor.left
            && r.top <= mi.rcMonitor.top
            && r.right >= mi.rcMonitor.right
            && r.bottom >= mi.rcMonitor.bottom
    }
}

unsafe fn bitmap_to_encoded(hbmp: windows::Win32::Graphics::Gdi::HBITMAP) -> Result<(Vec<u8>, &'static str)> {
    use image::codecs::jpeg::JpegEncoder;
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    use image::{ExtendedColorType, ImageEncoder};
    use windows::Win32::Graphics::Gdi::*;
    let mut bm = BITMAP::default();
    GetObjectW(hbmp.into(), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _));
    let (w, h) = (bm.bmWidth, bm.bmHeight.abs());
    if w <= 0 || h <= 0 {
        return Err(E_FAIL.into());
    }
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h, // de haut en bas
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut buf = vec![0u8; (w * h * 4) as usize];
    let hdc = GetDC(None);
    let lines = GetDIBits(hdc, hbmp, 0, h as u32, Some(buf.as_mut_ptr() as *mut _), &mut info, DIB_RGB_COLORS);
    ReleaseDC(None, hdc);
    if lines == 0 {
        return Err(E_FAIL.into());
    }
    // Une vraie transparence existe seulement s'il y a au moins un pixel transparent ET un pixel non nul
    let mut any_nonzero_a = false;
    let mut any_partial_a = false;
    for p in buf.chunks_exact(4) {
        let a = p[3];
        if a != 0 { any_nonzero_a = true; }
        if a != 255 { any_partial_a = true; }
        if any_nonzero_a && any_partial_a { break; }
    }
    let real_alpha = any_nonzero_a && any_partial_a;
    if !real_alpha {
        // Image opaque (photo, miniature vidéo…) : RGB8 → JPEG q85 (3–6× plus léger et 2–3× plus rapide que PNG RGBA)
        let mut rgb = Vec::with_capacity((w * h * 3) as usize);
        for p in buf.chunks_exact(4) {
            rgb.push(p[2]);
            rgb.push(p[1]);
            rgb.push(p[0]);
        }
        let mut out = Vec::new();
        JpegEncoder::new_with_quality(&mut out, 85)
            .write_image(&rgb, w as u32, h as u32, ExtendedColorType::Rgb8)
            .map_err(|_| windows::core::Error::from(E_FAIL))?;
        return Ok((out, "image/jpeg"));
    }
    // BGRA (alpha prémultiplié) -> RGBA → PNG rapide
    for p in buf.chunks_exact_mut(4) {
        p.swap(0, 2);
        if p[3] > 0 && p[3] < 255 {
            let a = p[3] as u32;
            for c in &mut p[..3] {
                *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
    let mut out = Vec::new();
    PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::NoFilter)
        .write_image(&buf, w as u32, h as u32, ExtendedColorType::Rgba8)
        .map_err(|_| windows::core::Error::from(E_FAIL))?;
    Ok((out, "image/png"))
}

/* ---------------- Aperçu natif (Word, Excel, PowerPoint...) ---------------- */

const PREVIEW_HANDLER: PCWSTR = w!("{8895b1c6-b41f-4c1c-a562-0d564250836f}");

/// Module d'aperçu Windows enregistré pour cette extension, s'il existe.
pub fn preview_handler_clsid(ext: &str) -> Option<windows::core::GUID> {
    use windows::core::PWSTR;
    use windows::Win32::System::Com::CLSIDFromString;
    unsafe {
        let assoc = HSTRING::from(format!(".{ext}"));
        let mut buf = [0u16; 64];
        let mut len = buf.len() as u32;
        AssocQueryStringW(ASSOCF_NONE, ASSOCSTR_SHELLEXTENSION, &assoc, PREVIEW_HANDLER, Some(PWSTR(buf.as_mut_ptr())), &mut len)
            .ok()
            .ok()?;
        CLSIDFromString(PCWSTR(buf.as_ptr())).ok()
    }
}

struct Native {
    host: HWND,
    parent: HWND,
    handler: IPreviewHandler,
}

/// Coordonnées dans la fenêtre de Kane -> coordonnées écran.
fn to_screen(parent: HWND, x: i32, y: i32) -> POINT {
    let mut pt = POINT { x, y };
    unsafe {
        let _ = windows::Win32::Graphics::Gdi::ClientToScreen(parent, &mut pt);
    }
    pt
}

thread_local! {
    static NATIVE: RefCell<Option<Native>> = const { RefCell::new(None) };
}

/// Affiche l'aperçu officiel de Windows dans un rectangle de la fenêtre (pixels physiques).
pub fn native_preview_show(parent: HWND, path: &str, x: i32, y: i32, w: i32, h: i32) -> Result<()> {
    use windows::Win32::Foundation::{E_NOINTERFACE, RECT};
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER, CLSCTX_LOCAL_SERVER, STGM_READ, STGM_SHARE_DENY_NONE};
    use windows::Win32::UI::Shell::PropertiesSystem::{IInitializeWithFile, IInitializeWithStream};
    native_preview_close();
    unsafe {
        let ext = std::path::Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("");
        let clsid = preview_handler_clsid(ext).ok_or(windows::core::Error::from(E_FAIL))?;
        let wpath = HSTRING::from(path);
        // Crée le module puis l'initialise avec la première méthode qu'il accepte
        let open = |ctx| -> Result<IPreviewHandler> {
            let handler: IPreviewHandler = CoCreateInstance(&clsid, None, ctx)?;
            let mut res: Result<()> = Err(E_NOINTERFACE.into());
            if let Ok(i) = handler.cast::<IInitializeWithFile>() {
                res = i.Initialize(&wpath, STGM_READ.0);
            }
            if res.is_err() {
                if let Ok(i) = handler.cast::<IInitializeWithItem>() {
                    res = SHCreateItemFromParsingName::<_, _, IShellItem>(&wpath, None)
                        .and_then(|item| i.Initialize(&item, STGM_READ.0));
                }
            }
            if res.is_err() {
                if let Ok(i) = handler.cast::<IInitializeWithStream>() {
                    res = SHCreateStreamOnFileEx(&wpath, (STGM_READ | STGM_SHARE_DENY_NONE).0, 0, false, None)
                        .and_then(|s| i.Initialize(&s, STGM_READ.0));
                }
            }
            res.map(|_| handler)
        };
        // Petite fenêtre « collée » au-dessus de Kane : le moteur web dessine par-dessus
        // ses fenêtres enfants, une fenêtre détenue (owned) reste toujours visible.
        let pt = to_screen(parent, x, y);
        let host = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            w!("STATIC"),
            w!(""),
            WS_POPUP | WS_VISIBLE | WS_CLIPCHILDREN,
            pt.x,
            pt.y,
            w,
            h,
            Some(parent),
            None,
            None,
            None,
        )?;
        let rc = RECT { left: 0, top: 0, right: w, bottom: h };
        // Hors processus d'abord (comme l'Explorateur : un module défaillant ne peut pas planter Kane)
        let mut last = Err(E_FAIL.into());
        for ctx in [CLSCTX_LOCAL_SERVER, CLSCTX_INPROC_SERVER] {
            let attempt = open(ctx).and_then(|handler| {
                match handler.SetWindow(host, &rc).and_then(|_| handler.DoPreview()) {
                    Ok(()) => {
                        // Certains modules ne prennent leur taille qu'après l'affichage
                        let _ = handler.SetRect(&rc);
                        fit_children(host, w, h);
                        Ok(handler)
                    }
                    Err(e) => {
                        let _ = handler.Unload();
                        Err(e)
                    }
                }
            });
            match attempt {
                Ok(handler) => {
                    NATIVE.with(|n| *n.borrow_mut() = Some(Native { host, parent, handler }));
                    return Ok(());
                }
                Err(e) => last = Err(e),
            }
        }
        let _ = DestroyWindow(host);
        last
    }
}

/// Étire la fenêtre du module d'aperçu à la taille du cadre (certains modules oublient de le faire).
unsafe fn fit_children(host: HWND, w: i32, h: i32) {
    if let Ok(child) = GetWindow(host, GW_CHILD) {
        let _ = SetWindowPos(child, None, 0, 0, w, h, SWP_NOZORDER | SWP_NOACTIVATE);
    }
}

pub fn native_preview_move(x: i32, y: i32, w: i32, h: i32) {
    use windows::Win32::Foundation::RECT;
    NATIVE.with(|n| {
        if let Some(n) = n.borrow().as_ref() {
            unsafe {
                let pt = to_screen(n.parent, x, y);
                let _ = SetWindowPos(n.host, None, pt.x, pt.y, w, h, SWP_NOACTIVATE | SWP_NOZORDER);
                let _ = n.handler.SetRect(&RECT { left: 0, top: 0, right: w, bottom: h });
                fit_children(n.host, w, h);
            }
        }
    });
}

/// L'aperçu natif affiche-t-il réellement quelque chose (fenêtre du module non vide) ?
pub fn native_preview_alive() -> bool {
    use windows::Win32::Foundation::RECT;
    NATIVE.with(|n| {
        let n = n.borrow();
        let Some(n) = n.as_ref() else { return false };
        unsafe {
            let Ok(child) = GetWindow(n.host, GW_CHILD) else { return false };
            let mut r = RECT::default();
            GetWindowRect(child, &mut r).is_ok() && r.right > r.left && r.bottom > r.top
        }
    })
}

pub fn native_preview_visible(visible: bool) {
    NATIVE.with(|n| {
        if let Some(n) = n.borrow().as_ref() {
            unsafe {
                let _ = ShowWindow(n.host, if visible { SW_SHOWNA } else { SW_HIDE });
            }
        }
    });
}

pub fn native_preview_close() {
    if let Some(n) = NATIVE.with(|n| n.borrow_mut().take()) {
        unsafe {
            let _ = n.handler.Unload();
            let _ = DestroyWindow(n.host);
        }
    }
}

/* ---------------- Fond d'écran, propriétés, registre ---------------- */

/// Définit une image comme fond d'écran Windows.
pub fn set_wallpaper(path: &str) -> Result<()> {
    let mut wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        SystemParametersInfoW(
            SPI_SETDESKWALLPAPER,
            0,
            Some(wide.as_mut_ptr() as *mut _),
            SPIF_UPDATEINIFILE | SPIF_SENDCHANGE,
        )
    }
}

/// Date de prise de vue (ms depuis 1970) : EXIF d'une photo (`System.Photo.DateTaken`), sinon date d'encodage d'une
/// vidéo de téléphone (`System.Media.DateEncoded`). Vue « Photos » et colonne « Prise de vue » (1.23.0).
pub fn date_taken(path: &str) -> Option<u64> {
    use windows::Win32::Storage::EnhancedStorage::{PKEY_Media_DateEncoded, PKEY_Photo_DateTaken};
    use windows::Win32::System::Com::StructuredStorage::PropVariantToFileTime;
    use windows::Win32::System::Variant::PSTF_UTC;
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreFromParsingName, GPS_DEFAULT};
    let _com = ComGuard::mta();
    unsafe {
        let store: IPropertyStore = SHGetPropertyStoreFromParsingName(&HSTRING::from(path), None, GPS_DEFAULT).ok()?;
        for key in [PKEY_Photo_DateTaken, PKEY_Media_DateEncoded] {
            let Ok(v) = store.GetValue(&key) else { continue };
            if v.is_empty() {
                continue;
            }
            if let Ok(ft) = PropVariantToFileTime(&v, PSTF_UTC) {
                let t = ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64;
                let ms = (t / 10_000).saturating_sub(11_644_473_600_000);
                if ms > 0 {
                    return Some(ms);
                }
            }
        }
        None
    }
}

/// Durée d'une vidéo / piste audio en secondes via le magasin de propriétés Windows (`PKEY_Media_Duration`, unités 100 ns).
pub fn media_duration_secs(path: &str) -> Option<f64> {
    use windows::Win32::Storage::EnhancedStorage::PKEY_Media_Duration;
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreFromParsingName, GPS_DEFAULT};
    let _com = ComGuard::mta();
    unsafe {
        let store: IPropertyStore = SHGetPropertyStoreFromParsingName(&HSTRING::from(path), None, GPS_DEFAULT).ok()?;
        let v = store.GetValue(&PKEY_Media_Duration).ok()?;
        let ticks = u64::try_from(&v).ok()?;
        (ticks > 0).then(|| ticks as f64 / 10_000_000.0)
    }
}

/// Propriétés lues par Windows (durée, résolution, images/s, débit, codec, appareil photo...).
pub fn media_props(path: &str) -> Result<Vec<(String, String)>> {
    use windows::Win32::Foundation::PROPERTYKEY;
    use windows::Win32::Storage::EnhancedStorage::*;
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, PSFormatForDisplayAlloc, SHGetPropertyStoreFromParsingName, GPS_DEFAULT, PDFF_DEFAULT};
    let keys: [(&str, PROPERTYKEY); 24] = [
        ("Durée", PKEY_Media_Duration),
        ("Largeur", PKEY_Video_FrameWidth),
        ("Hauteur", PKEY_Video_FrameHeight),
        ("Images/s", PKEY_Video_FrameRate),
        ("Débit vidéo", PKEY_Video_EncodingBitrate),
        ("Débit total", PKEY_Video_TotalBitrate),
        ("Codec vidéo", PKEY_Video_FourCC),
        ("Débit audio", PKEY_Audio_EncodingBitrate),
        ("Fréquence", PKEY_Audio_SampleRate),
        ("Canaux", PKEY_Audio_ChannelCount),
        ("Titre", PKEY_Title),
        ("Artiste", PKEY_Music_Artist),
        ("Album", PKEY_Music_AlbumTitle),
        ("Dimensions", PKEY_Image_Dimensions),
        ("Prise de vue", PKEY_Photo_DateTaken),
        ("Marque", PKEY_Photo_CameraManufacturer),
        ("Appareil", PKEY_Photo_CameraModel),
        ("Ouverture", PKEY_Photo_FNumber),
        ("Temps d'exposition", PKEY_Photo_ExposureTime),
        ("Sensibilité ISO", PKEY_Photo_ISOSpeed),
        ("Focale", PKEY_Photo_FocalLength),
        ("Flash", PKEY_Photo_Flash),
        ("Profondeur", PKEY_Image_BitDepth),
        ("Orientation", PKEY_Photo_OrientationText),
    ];
    let _com = ComGuard::mta();
    unsafe {
        let store: IPropertyStore = SHGetPropertyStoreFromParsingName(&HSTRING::from(path), None, GPS_DEFAULT)?;
        let mut out = Vec::new();
        for (label, key) in keys {
            let Ok(value) = store.GetValue(&key) else { continue };
            if value.is_empty() {
                continue;
            }
            // Codec : code FourCC (ex. « H264 ») plutôt qu'un nombre
            if label == "Codec vidéo" {
                if let Ok(n) = u32::try_from(&value) {
                    let s: String = n.to_le_bytes().iter().map(|&b| b as char).collect();
                    if s.chars().all(|c| c.is_ascii_graphic()) {
                        out.push((label.to_string(), s.trim().to_string()));
                    }
                }
                continue;
            }
            if let Ok(text) = PSFormatForDisplayAlloc(&key, &value, PDFF_DEFAULT) {
                let s = text.to_string().unwrap_or_default();
                CoTaskMemFree(Some(text.0 as *const _));
                let s = s.trim_matches(|c: char| c.is_whitespace() || c == '\u{200e}' || c == '\u{200f}').to_string();
                if !s.is_empty() {
                    out.push((label.to_string(), s));
                }
            }
        }
        Ok(out)
    }
}

/// Exécute un fichier de commandes `netsh` en administrateur (Windows affiche sa demande d'autorisation) et attend
/// la fin (30 s au plus). Depuis 1.21.0 : plus de PowerShell caché et élevé (signal fort pour les antivirus).
pub fn run_netsh_elevated(script_file: &str) -> Result<()> {
    use windows::Win32::System::Threading::WaitForSingleObject;
    let params = HSTRING::from(format!("-f \"{script_file}\""));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS,
        lpVerb: w!("runas"),
        lpFile: w!("netsh.exe"),
        lpParameters: PCWSTR(params.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };
    unsafe {
        ShellExecuteExW(&mut info)?; // refus de l'utilisateur = erreur
        if !info.hProcess.is_invalid() {
            WaitForSingleObject(info.hProcess, 30_000);
            let _ = windows::Win32::Foundation::CloseHandle(info.hProcess);
        }
    }
    Ok(())
}

/// Attend la fin d'un processus (relance de Kane : l'ancien doit libérer l'« instance unique »).
pub fn wait_process_exit(pid: u32, ms: u32) {
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    unsafe {
        if let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            WaitForSingleObject(h, ms);
            let _ = windows::Win32::Foundation::CloseHandle(h);
        }
    }
}

/// Instance unique sans faille (1.26.1). Le module de Tauri laisse tourner un second Kane quand le premier a déjà
/// son verrou mais pas encore sa fenêtre de réception (`<id>-sic`) : au démarrage de Windows, deux lancements
/// rapprochés donnaient deux Kane qui se partageaient WebView2, et une fenêtre restait vide (26/11). Appelé tout
/// au début : le premier Kane prend ce verrou ; un suivant attend (15 s au plus) que la fenêtre de réception du
/// premier existe, puis le module de Tauri lui transmet la demande et le ferme comme d'habitude.
pub fn single_instance_gate(id: &str) {
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;
    unsafe {
        let name = HSTRING::from(format!("{id}-kane-gate"));
        let Ok(handle) = CreateMutexW(None, false, &name) else { return };
        if GetLastError() != ERROR_ALREADY_EXISTS {
            let _ = handle; // jamais fermé : gardé jusqu'à la fin du processus
            return;
        }
        let _ = windows::Win32::Foundation::CloseHandle(handle);
        let (class, title) = (HSTRING::from(format!("{id}-sic")), HSTRING::from(format!("{id}-siw")));
        let t0 = std::time::Instant::now();
        while t0.elapsed() < std::time::Duration::from_secs(15) {
            if FindWindowW(&class, &title).is_ok_and(|h| !h.is_invalid()) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
    }
}

/// Raccourcis de secours (Ctrl+Maj+F5 recharger, Ctrl+Maj+F12 redémarrer), même si la page est figée.
/// Fil dédié avec `RegisterHotKey`, actif seulement tant qu'une fenêtre de Kane est au premier plan
/// (`hotkeys_active`) : aucun raccourci pris aux autres logiciels, et plus de lecture du clavier en boucle
/// (`GetAsyncKeyState` toutes les 120 ms jusqu'en 1.20.0, ce que font les enregistreurs de frappe).
/// `on_key(1 | 2, fenêtre au premier plan)`.
pub fn start_hotkeys(on_key: impl Fn(u8, isize) + Send + 'static) {
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, VK_F12, VK_F5};
    std::thread::spawn(move || unsafe {
        let mut msg = MSG::default();
        let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE); // crée la file de messages du fil
        HOTKEY_THREAD.store(GetCurrentThreadId(), std::sync::atomic::Ordering::Relaxed);
        let mut on = false;
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
            match msg.message {
                WM_HOTKEY => {
                    let fg = GetForegroundWindow();
                    let mut pid = 0u32;
                    GetWindowThreadProcessId(fg, Some(&mut pid));
                    if pid == std::process::id() {
                        on_key(msg.wParam.0 as u8, fg.0 as isize);
                    }
                }
                m if m == WM_APP + 1 && !on => {
                    let mods = MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT;
                    let _ = RegisterHotKey(None, 1, mods, VK_F5.0 as u32);
                    let _ = RegisterHotKey(None, 2, mods, VK_F12.0 as u32);
                    on = true;
                }
                m if m == WM_APP + 2 && on => {
                    let _ = UnregisterHotKey(None, 1);
                    let _ = UnregisterHotKey(None, 2);
                    on = false;
                }
                _ => {}
            }
        }
    });
}

static HOTKEY_THREAD: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// Active les raccourcis de secours quand une fenêtre de Kane passe au premier plan, les rend aux autres sinon.
pub fn hotkeys_active(on: bool) {
    let tid = HOTKEY_THREAD.load(std::sync::atomic::Ordering::Relaxed);
    if tid != 0 {
        unsafe {
            let _ = PostThreadMessageW(tid, if on { WM_APP + 1 } else { WM_APP + 2 }, WPARAM(0), LPARAM(0));
        }
    }
}

/* ----- Réseau : cartes et détection des branchements ----- */

/// Carte réseau physique (avec connecteur, comme `Get-NetAdapter -Physical`) : (nom, description, état, type).
/// État : Up, Disconnected, Disabled, Not Present ; type : ethernet | wifi. Lecture native (GetIfTable2), sans
/// lancer PowerShell (0,7 s et 60 Mo jusqu'en 1.20.0).
pub fn physical_adapters() -> Vec<(String, String, String, String)> {
    use windows::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetIfTable2, MIB_IF_TABLE2};
    let text = |s: &[u16]| String::from_utf16_lossy(&s[..s.iter().position(|&c| c == 0).unwrap_or(s.len())]);
    let mut out: Vec<(String, String, String, String)> = Vec::new();
    unsafe {
        let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        if GetIfTable2(&mut table).is_err() || table.is_null() {
            return out;
        }
        let t = &*table;
        for r in std::slice::from_raw_parts(t.Table.as_ptr(), t.NumEntries as usize) {
            let flags = r.InterfaceAndOperStatusFlags._bitfield;
            // Bit 0 : matériel ; bit 1 : filtre (doublon) ; bit 2 : connecteur présent (= « Physical »)
            if flags & 1 == 0 || flags & 2 != 0 || flags & 4 == 0 {
                continue;
            }
            let kind = match (r.PhysicalMediumType.0, r.Type) {
                (9, _) | (_, 71) => "wifi",
                (14, _) | (_, 6) => "ethernet",
                _ => continue, // Bluetooth, etc.
            };
            let status = match r.OperStatus.0 {
                1 => "Up",
                6 => "Not Present",
                _ if r.AdminStatus.0 == 2 => "Disabled",
                _ => "Disconnected",
            };
            let name = text(&r.Alias);
            if name.is_empty() || out.iter().any(|a| a.0 == name) {
                continue;
            }
            // Comme Get-NetAdapter : une carte dont le périphérique n'est plus là (adaptateur USB débranché,
            // ancienne instance) est cachée
            if status == "Not Present" && !pnp_present(&r.InterfaceGuid) {
                continue;
            }
            out.push((name, text(&r.Description), status.into(), kind.into()));
        }
        FreeMibTable(table as *const _);
    }
    out
}

/// Télécharge une adresse https dans `dest` par WinHTTP (redirections suivies, proxy du système).
/// Remplace en 1.21.0 un curl.exe caché (signal « téléchargeur » pour les antivirus).
pub fn http_download(url: &str, dest: &std::path::Path) -> std::result::Result<(), String> {
    http_download_with(url, dest, &mut |_| true)
}

/// Comme `http_download`, avec l'avancement (octets reçus) ; `progress` renvoie `false` pour abandonner.
pub fn http_download_with(url: &str, dest: &std::path::Path, progress: &mut dyn FnMut(u64) -> bool) -> std::result::Result<(), String> {
    use std::io::Write;
    use windows::Win32::Networking::WinHttp::*;
    let rest = url.strip_prefix("https://").ok_or("Adresse non sécurisée")?;
    let (host, path) = rest.split_once('/').map(|(h, p)| (h.to_string(), format!("/{p}"))).unwrap_or((rest.to_string(), "/".into()));
    let fail = |what: &str| format!("Téléchargement impossible ({what})");
    unsafe {
        let session = WinHttpOpen(w!("Kane Explorer"), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, PCWSTR::null(), PCWSTR::null(), 0);
        if session.is_null() {
            return Err(fail("session"));
        }
        let conn = WinHttpConnect(session, &HSTRING::from(host), INTERNET_DEFAULT_HTTPS_PORT, 0);
        let req = if conn.is_null() {
            std::ptr::null_mut()
        } else {
            WinHttpOpenRequest(conn, w!("GET"), &HSTRING::from(path), PCWSTR::null(), PCWSTR::null(), std::ptr::null(), WINHTTP_FLAG_SECURE)
        };
        let result = (|| -> std::result::Result<(), String> {
            if req.is_null() {
                return Err(fail("connexion"));
            }
            WinHttpSendRequest(req, None, None, 0, 0, 0).map_err(|e| fail(&e.message()))?;
            WinHttpReceiveResponse(req, std::ptr::null_mut()).map_err(|e| fail(&e.message()))?;
            let (mut status, mut len) = (0u32, 4u32);
            WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, PCWSTR::null(), Some(&mut status as *mut u32 as *mut _), &mut len, std::ptr::null_mut())
                .map_err(|e| fail(&e.message()))?;
            if status != 200 {
                return Err(fail(&format!("réponse {status}")));
            }
            let mut file = std::fs::File::create(dest).map_err(|e| e.to_string())?;
            let mut got = 0u64;
            let mut buf = vec![0u8; 1 << 16];
            loop {
                let mut avail = 0u32;
                WinHttpQueryDataAvailable(req, &mut avail).map_err(|e| fail(&e.message()))?;
                if avail == 0 {
                    break;
                }
                let mut read = 0u32;
                let want = avail.min(buf.len() as u32);
                WinHttpReadData(req, buf.as_mut_ptr() as *mut _, want, &mut read).map_err(|e| fail(&e.message()))?;
                file.write_all(&buf[..read as usize]).map_err(|e| e.to_string())?;
                got += read as u64;
                if !progress(got) {
                    return Err("Téléchargement annulé".into());
                }
            }
            Ok(())
        })();
        for h in [req, conn, session] {
            if !h.is_null() {
                let _ = WinHttpCloseHandle(h);
            }
        }
        if result.is_err() {
            let _ = std::fs::remove_file(dest);
        }
        result
    }
}

/// Le périphérique Plug-and-Play d'une interface réseau est-il présent ? (identifiant PnP lu dans
/// HKLM\…\Network\{classe}\{interface}\Connection\PnPInstanceId, puis CM_Locate_DevNode « normal »).
fn pnp_present(guid: &windows::core::GUID) -> bool {
    use windows::Win32::Devices::DeviceAndDriverInstallation::{CM_Locate_DevNodeW, CM_LOCATE_DEVNODE_NORMAL, CR_SUCCESS};
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
    let g = guid;
    let key = format!(
        r"SYSTEM\CurrentControlSet\Control\Network\{{4D36E972-E325-11CE-BFC1-08002BE10318}}\{{{:08X}-{:04X}-{:04X}-{:02X}{:02X}-{:02X}{:02X}{:02X}{:02X}{:02X}{:02X}}}\Connection",
        g.data1, g.data2, g.data3, g.data4[0], g.data4[1], g.data4[2], g.data4[3], g.data4[4], g.data4[5], g.data4[6], g.data4[7]
    );
    let mut buf = [0u16; 512];
    let mut size = (buf.len() * 2) as u32;
    unsafe {
        let r = RegGetValueW(HKEY_LOCAL_MACHINE, &HSTRING::from(key), w!("PnPInstanceId"), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut size));
        if r.is_err() {
            return true; // inconnu : on affiche la carte (comportement d'avant)
        }
        let mut devinst = 0u32;
        CM_Locate_DevNodeW(&mut devinst, PCWSTR(buf.as_ptr()), CM_LOCATE_DEVNODE_NORMAL) == CR_SUCCESS
    }
}

/// Empreinte des cartes réseau matérielles (nom + état). Lecture native, instantanée :
/// sert à détecter un branchement (ex. adaptateur USB) sans relancer PowerShell en boucle.
pub fn network_signature() -> String {
    use windows::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetIfTable2, MIB_IF_TABLE2};
    unsafe {
        let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        if GetIfTable2(&mut table).is_err() || table.is_null() {
            return String::new();
        }
        let t = &*table;
        let rows = std::slice::from_raw_parts(t.Table.as_ptr(), t.NumEntries as usize);
        let mut sig = String::new();
        for r in rows {
            // Bit 0 : interface matérielle (exclut les cartes virtuelles, tunnels...)
            if r.InterfaceAndOperStatusFlags._bitfield & 1 == 0 {
                continue;
            }
            let n = r.Alias.iter().position(|&c| c == 0).unwrap_or(r.Alias.len());
            sig.push_str(&String::from_utf16_lossy(&r.Alias[..n]));
            sig.push_str(&format!(":{}:{};", r.OperStatus.0, r.AdminStatus.0));
        }
        FreeMibTable(table as *const _);
        sig
    }
}

/* ----- Noms affichés et dossiers connus ----- */

/// Nom affiché par l'Explorateur (traduction via desktop.ini, ex. « Captures d'écran »).
pub fn display_name(path: &str) -> Option<String> {
    let mut info = SHFILEINFOW::default();
    let ok = unsafe {
        SHGetFileInfoW(
            &HSTRING::from(path),
            Default::default(),
            Some(&mut info),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            SHGFI_DISPLAYNAME,
        )
    };
    if ok == 0 {
        return None;
    }
    let n = info.szDisplayName.iter().position(|&c| c == 0).unwrap_or(0);
    (n > 0).then(|| String::from_utf16_lossy(&info.szDisplayName[..n]))
}

/// Emplacement réel du dossier « Captures d'écran » (peut être dans OneDrive).
pub fn known_folder_screenshots() -> Option<std::path::PathBuf> {
    use windows::Win32::System::Com::CoTaskMemFree;
    unsafe {
        let p = SHGetKnownFolderPath(&FOLDERID_Screenshots, KNOWN_FOLDER_FLAG(0), None).ok()?;
        let s = p.to_string().ok();
        CoTaskMemFree(Some(p.0 as *const _));
        s.map(std::path::PathBuf::from)
    }
}

/* ----- Registre de l'utilisateur (HKCU) ----- */

/// Écrit une valeur texte (`name` = None : valeur par défaut de la clé), en créant la clé si besoin.
pub fn reg_set(subkey: &str, name: Option<&str>, value: &str) -> Result<()> {
    use windows::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
    let data: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    let name = name.map(HSTRING::from);
    unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            &HSTRING::from(subkey),
            name.as_ref().map(|n| PCWSTR(n.as_ptr())).unwrap_or(PCWSTR::null()),
            REG_SZ.0,
            Some(data.as_ptr() as *const _),
            (data.len() * 2) as u32,
        )
        .ok()
    }
}

/// Lit une valeur texte (`name` = None : valeur par défaut).
pub fn reg_get(subkey: &str, name: Option<&str>) -> Option<String> {
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};
    let name = name.map(HSTRING::from);
    let mut buf = [0u16; 1024];
    let mut len = (buf.len() * 2) as u32;
    unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            &HSTRING::from(subkey),
            name.as_ref().map(|n| PCWSTR(n.as_ptr())).unwrap_or(PCWSTR::null()),
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr() as *mut _),
            Some(&mut len),
        )
        .ok()
        .ok()?;
    }
    let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
    Some(String::from_utf16_lossy(&buf[..n]))
}

/// Supprime une valeur (`name` = None : valeur par défaut).
pub fn reg_delete_value(subkey: &str, name: Option<&str>) {
    use windows::Win32::System::Registry::{RegDeleteKeyValueW, HKEY_CURRENT_USER};
    let name = name.map(HSTRING::from);
    unsafe {
        let _ = RegDeleteKeyValueW(
            HKEY_CURRENT_USER,
            &HSTRING::from(subkey),
            name.as_ref().map(|n| PCWSTR(n.as_ptr())).unwrap_or(PCWSTR::null()),
        );
    }
}

/// Supprime une clé et tout son contenu.
pub fn reg_delete_tree(subkey: &str) {
    use windows::Win32::System::Registry::{RegDeleteKeyW, RegDeleteTreeW, HKEY_CURRENT_USER};
    let k = HSTRING::from(subkey);
    unsafe {
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &k);
        let _ = RegDeleteKeyW(HKEY_CURRENT_USER, &k);
    }
}

/// Programmes installés pour l'utilisateur (« Programmes et fonctionnalités ») : (nom affiché, commande de désinstallation).
pub fn uninstall_entries() -> Vec<(String, String)> {
    use windows::Win32::System::Registry::{RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_READ};
    const ROOT: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
    let mut out = Vec::new();
    unsafe {
        let mut key = HKEY::default();
        if RegOpenKeyExW(HKEY_CURRENT_USER, &HSTRING::from(ROOT), None, KEY_READ, &mut key).is_err() {
            return out;
        }
        for i in 0..2000 {
            let mut name = [0u16; 256];
            let mut len = name.len() as u32;
            if RegEnumKeyExW(key, i, Some(windows::core::PWSTR(name.as_mut_ptr())), &mut len, None, None, None, None).is_err() {
                break;
            }
            let sub = format!("{ROOT}\\{}", String::from_utf16_lossy(&name[..len as usize]));
            if let Some(display) = reg_get(&sub, Some("DisplayName")) {
                out.push((display, reg_get(&sub, Some("UninstallString")).unwrap_or_default()));
            }
        }
        let _ = RegCloseKey(key);
    }
    out
}

/// Dossier d'installation de Steam (registre).
pub fn steam_path() -> Option<std::path::PathBuf> {
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};
    unsafe {
        let mut buf = [0u16; 520];
        let mut len = (buf.len() * 2) as u32;
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Valve\\Steam"),
            w!("SteamPath"),
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr() as *mut _),
            Some(&mut len),
        )
        .ok()
        .ok()?;
        let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
        Some(std::path::PathBuf::from(String::from_utf16_lossy(&buf[..n]).replace('/', "\\")))
    }
}

#[cfg(test)]
mod tests {
    /// Emplacements des fenêtres de l'Explorateur ouvertes : `cargo test fenetres_explorateur -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn fenetres_explorateur() {
        unsafe {
            let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_APARTMENTTHREADED);
        }
        for h in super::explorer_hwnds() {
            println!("{h} : {:?} / {:?}", super::explorer_location(h), super::explorer_virtual_id(h));
        }
    }

    /// Écriture / lecture / suppression dans une clé temporaire (aucune clé réelle touchée).
    #[test]
    fn registre_aller_retour() {
        let key = r"Software\KaneRegTest\Directory\shell\KaneExplorer\command";
        let cmd = r#""C:\Program Files\Kane\kane-explorer.exe" "%1""#;
        super::reg_set(key, None, cmd).unwrap();
        super::reg_set(key, Some("DelegateExecute"), "").unwrap();
        assert_eq!(super::reg_get(key, None).as_deref(), Some(cmd));
        assert_eq!(super::reg_get(key, Some("DelegateExecute")).as_deref(), Some(""));
        super::reg_delete_tree(r"Software\KaneRegTest");
        assert!(super::reg_get(key, None).is_none());
    }
    /// Téléchargement natif avec redirection GitHub (fichier public de Kane) : `cargo test telechargement -- --ignored`
    #[test]
    #[ignore]
    fn telechargement_https() {
        let dest = std::env::temp_dir().join(format!("kane-latest-{}.json", std::process::id()));
        super::http_download("https://github.com/Kaynegiordano/kane-explorer/releases/latest/download/latest.json", &dest).unwrap();
        let txt = std::fs::read_to_string(&dest).unwrap();
        let _ = std::fs::remove_file(&dest);
        assert!(txt.contains("\"version\""), "{txt}");
        assert!(super::http_download("https://github.com/Kaynegiordano/kane-explorer/releases/download/v0.0.0/absent.zip", &dest).is_err());
        assert!(!dest.exists());
    }

    /// Raccourcis de secours : pris quand Kane est actif, rendus sinon (aucune frappe simulée).
    #[test]
    fn raccourcis_de_secours() {
        use windows::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, VK_F12};
        let mods = MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT;
        let free = || unsafe {
            let ok = RegisterHotKey(None, 99, mods, VK_F12.0 as u32).is_ok();
            if ok {
                let _ = UnregisterHotKey(None, 99);
            }
            ok
        };
        if !free() {
            eprintln!("Ctrl+Maj+F12 déjà pris par un autre logiciel : test ignoré");
            return;
        }
        super::start_hotkeys(|_, _| {});
        while super::HOTKEY_THREAD.load(std::sync::atomic::Ordering::Relaxed) == 0 {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        super::hotkeys_active(true);
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(!free(), "Kane actif : le raccourci doit être réservé");
        super::hotkeys_active(false);
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(free(), "Kane inactif : le raccourci doit être rendu");
    }

    /// Noms traduits par Windows et dossier « Captures d'écran » (lecture seule).
    #[test]
    fn noms_traduits() {
        let shots = super::known_folder_screenshots().expect("dossier Captures d'écran");
        let name = super::display_name(&shots.to_string_lossy()).unwrap_or_default();
        println!("dossier : {} -> affiché : {}", shots.display(), name);
        assert!(!name.is_empty());
    }
}

/* ---------------- Raccourcis (.lnk) ---------------- */

/// Crée un raccourci Windows `lnk` vers `target` (fichier, dossier ou lecteur).
pub fn create_shortcut(target: &str, lnk: &str) -> Result<()> {
    use windows::Win32::System::Com::{CoCreateInstance, IPersistFile, CLSCTX_INPROC_SERVER};
    let _com = ComGuard::mta();
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        link.SetPath(&HSTRING::from(target))?;
        if let Some(dir) = std::path::Path::new(target).parent() {
            let _ = link.SetWorkingDirectory(&HSTRING::from(dir.as_os_str()));
        }
        link.cast::<IPersistFile>()?.Save(&HSTRING::from(lnk), true)
    }
}

/* ---------------- Verre dépoli DWM (style KaneBar) ---------------- */

/// Détecte si Windows utilise le thème sombre pour les applications (`AppsUseLightTheme == 0`).
pub fn system_uses_dark_theme() -> bool {
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let mut val: u32 = 1;
    let mut sz: u32 = 4;
    let ok = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
            w!("AppsUseLightTheme"),
            RRF_RT_REG_DWORD,
            None,
            Some(&mut val as *mut u32 as *mut _),
            Some(&mut sz),
        )
        .is_ok()
    };
    ok && val == 0
}

#[derive(Clone, Copy)]
struct GlassState {
    enabled: bool,
    dark: Option<bool>,
    zoomed: bool,
}

fn glass_states() -> &'static std::sync::Mutex<std::collections::HashMap<isize, GlassState>> {
    static MAP: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<isize, GlassState>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Active ou coupe le fond en verre dépoli translucide (Acrylic SWCA sans voile opaque Microsoft en fenêtre
/// normale, bascule automatique sur BlurBehind SWCA en fenêtre agrandie/maximisée car DWM coupe Acrylic en mode
/// `WS_MAXIMIZE`). Reste translucide même fenêtre inactive, avec coins arrondis natifs Windows 11.
pub fn apply_window_glass(hwnd: HWND, enabled: bool, dark: Option<bool>) {
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use windows::Win32::Graphics::Dwm::{
        DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMSBT_NONE, DWMSBT_TRANSIENTWINDOW,
        DWMWA_SYSTEMBACKDROP_TYPE, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE,
        DWMWCP_ROUND, DWM_SYSTEMBACKDROP_TYPE, DWM_WINDOW_CORNER_PREFERENCE,
    };
    use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryW};
    use windows::Win32::UI::Controls::MARGINS;

    #[repr(C)]
    struct AccentPolicy {
        accent_state: u32,
        accent_flags: u32,
        gradient_color: u32,
        animation_id: u32,
    }
    #[repr(C)]
    struct WindowCompositionAttribData {
        attrib: u32,
        pv_data: *mut c_void,
        cb_data: usize,
    }
    type SwcaFn = unsafe extern "system" fn(HWND, *mut WindowCompositionAttribData) -> i32;

    static SWCA: OnceLock<Option<SwcaFn>> = OnceLock::new();
    let swca = *SWCA.get_or_init(|| unsafe {
        let hmod = GetModuleHandleW(w!("user32.dll")).or_else(|_| LoadLibraryW(w!("user32.dll"))).ok()?;
        let proc = GetProcAddress(hmod, PCSTR(b"SetWindowCompositionAttribute\0".as_ptr()))?;
        Some(std::mem::transmute::<_, SwcaFn>(proc))
    });

    let zoomed = unsafe { IsZoomed(hwnd).as_bool() };
    if let Ok(mut map) = glass_states().lock() {
        map.insert(hwnd.0 as isize, GlassState { enabled, dark, zoomed });
    }

    let is_dark: u32 = u32::from(dark.unwrap_or_else(system_uses_dark_theme));
    let corner: DWM_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND;
    let margins = if enabled {
        MARGINS { cxLeftWidth: -1, cxRightWidth: -1, cyTopHeight: -1, cyBottomHeight: -1 }
    } else {
        MARGINS { cxLeftWidth: 1, cxRightWidth: 1, cyTopHeight: 1, cyBottomHeight: 1 }
    };

    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &is_dark as *const u32 as *const _,
            std::mem::size_of::<u32>() as u32,
        );
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &corner as *const DWM_WINDOW_CORNER_PREFERENCE as *const _,
            std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        );
        let _ = DwmExtendFrameIntoClientArea(hwnd, &margins);

        if let Some(set_wca) = swca {
            let none: DWM_SYSTEMBACKDROP_TYPE = DWMSBT_NONE;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_SYSTEMBACKDROP_TYPE,
                &none as *const DWM_SYSTEMBACKDROP_TYPE as *const _,
                std::mem::size_of::<DWM_SYSTEMBACKDROP_TYPE>() as u32,
            );
            let mut policy = if !enabled {
                AccentPolicy { accent_state: 0, accent_flags: 0, gradient_color: 0, animation_id: 0 }
            } else if zoomed {
                // En fenêtre maximisée, DWM désactive le flou d'Acrylic SWCA (état 4) :
                // BlurBehind (état 3) conserve un flou uniforme sur tout l'écran sans laisser passer le fond net.
                AccentPolicy { accent_state: 3, accent_flags: 2, gradient_color: 0, animation_id: 0 }
            } else {
                AccentPolicy {
                    accent_state: 4, // ACCENT_ENABLE_ACRYLICBLURBEHIND
                    accent_flags: 0,
                    gradient_color: 0x01FF_FFFF, // alpha minimal 1/255 : flou gaussien pur teinté par le CSS
                    animation_id: 0,
                }
            };
            let mut data = WindowCompositionAttribData {
                attrib: 19, // WCA_ACCENT_POLICY
                pv_data: &mut policy as *mut _ as *mut c_void,
                cb_data: std::mem::size_of::<AccentPolicy>(),
            };
            let _ = set_wca(hwnd, &mut data);
        } else {
            let backdrop: DWM_SYSTEMBACKDROP_TYPE = if enabled { DWMSBT_TRANSIENTWINDOW } else { DWMSBT_NONE };
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_SYSTEMBACKDROP_TYPE,
                &backdrop as *const DWM_SYSTEMBACKDROP_TYPE as *const _,
                std::mem::size_of::<DWM_SYSTEMBACKDROP_TYPE>() as u32,
            );
        }
    }
}

/// Maintient le flou d'arrière-plan lors d'un agrandissement ou d'une restauration de la fenêtre.
pub fn refresh_window_glass_on_resize(hwnd: HWND) {
    let state = glass_states().lock().ok().and_then(|m| m.get(&(hwnd.0 as isize)).copied());
    let Some(st) = state else { return };
    if !st.enabled {
        return;
    }
    let zoomed = unsafe { IsZoomed(hwnd).as_bool() };
    if zoomed != st.zoomed {
        apply_window_glass(hwnd, st.enabled, st.dark);
    }
}

/// Nettoie l'état verre d'une fenêtre fermée.
pub fn forget_window_glass(hwnd: HWND) {
    if let Ok(mut map) = glass_states().lock() {
        map.remove(&(hwnd.0 as isize));
    }
}
