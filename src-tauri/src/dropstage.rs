//! Dépôts venant d'autres logiciels qui ne donnent que des fichiers temporaires (1.27.1).
//!
//! 7-Zip (et WinRAR, les pièces jointes…) n'extrait l'élément glissé qu'au moment du dépôt, dans
//! `%TEMP%\7zE…`, puis efface ce dossier dès que `DoDragDrop` lui rend la main, c'est-à-dire juste après
//! le `IDropTarget::Drop` de Kane. Tauri ne transmet le dépôt à la page qu'ensuite (évènement asynchrone) :
//! quand la page lançait la copie, l'élément n'existait déjà plus (« « 7zE… » n'existe plus »).
//!
//! Correctif : le récepteur de dépôt de wry (`OleDropTargetInterface` des fenêtres de WebView2) est enveloppé.
//! Pendant `Drop`, avant de rendre la main, les éléments situés dans le dossier temporaire de Windows sont
//! mis de côté dans `%TEMP%\KaneDrop\…` par liens physiques (instantané, rien n'est recopié ; copie seulement
//! si le lien est impossible). La page demande ensuite ces chemins à `drop_staged` et les déplace vers le
//! dossier choisi. Les glissers partis de Kane lui-même ne sont jamais touchés (`OWN_DRAG`).

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows::core::{implement, w, Interface, Ref, BOOL};
use windows::Win32::Foundation::{HWND, LPARAM, POINTL};
use windows::Win32::System::Com::{IDataObject, DVASPECT_CONTENT, FORMATETC, TYMED_HGLOBAL};
use windows::Win32::System::Ole::{
    IDropTarget, IDropTarget_Impl, RegisterDragDrop, ReleaseStgMedium, RevokeDragDrop, CF_HDROP, DROPEFFECT,
};
use windows::Win32::System::SystemServices::MODIFIERKEYS_FLAGS;
use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};
use windows::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetPropW, IsWindow};

/// Un glisser lancé par Kane (`win::start_drag`) est en cours : ses dépôts dans Kane restent ordinaires.
pub static OWN_DRAG: AtomicBool = AtomicBool::new(false);

/// Éléments mis de côté : chemin reçu (minuscules) → copie gardée par Kane, avec l'heure du dépôt.
static STAGED: Mutex<Vec<(String, PathBuf, Instant)>> = Mutex::new(Vec::new());
static COUNTER: AtomicU32 = AtomicU32::new(0);

thread_local! {
    /// Fenêtres déjà enveloppées (fil principal seulement).
    static WRAPPED: std::cell::RefCell<HashSet<isize>> = std::cell::RefCell::new(HashSet::new());
}

fn key(p: &str) -> String {
    p.trim_end_matches('\\').to_lowercase()
}

/// Dossier des éléments mis de côté.
pub fn root() -> PathBuf {
    std::env::temp_dir().join("KaneDrop")
}

/// L'élément est-il dans le dossier temporaire de Windows (hors des dossiers temporaires de Kane) ?
fn in_windows_temp(p: &Path, temp: &Path) -> bool {
    let Ok(c) = fs::canonicalize(p) else { return false };
    c.starts_with(temp) && !c.starts_with(temp.join("KaneDrop")) && !c.starts_with(temp.join("KaneArchive"))
}

/// Recrée `src` sous `dst` : dossiers recréés, fichiers liés (même disque) ou copiés.
fn link_tree(src: &Path, dst: &Path) -> io::Result<()> {
    let md = fs::symlink_metadata(src)?;
    if md.is_dir() {
        fs::create_dir(dst)?;
        for e in fs::read_dir(src)? {
            let e = e?;
            link_tree(&e.path(), &dst.join(e.file_name()))?;
        }
        Ok(())
    } else {
        fs::hard_link(src, dst).or_else(|_| fs::copy(src, dst).map(|_| ()))
    }
}

/// Efface les mises de côté plus vieilles que `max_age` (dépôt annulé, conflit refusé…).
pub fn cleanup(max_age: Duration) {
    let Ok(dir) = fs::read_dir(root()) else { return };
    for e in dir.flatten() {
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_none_or(|age| age > max_age);
        if old {
            let _ = fs::remove_dir_all(e.path());
        }
    }
    if let Ok(mut st) = STAGED.lock() {
        st.retain(|(_, p, t)| t.elapsed() < max_age && p.exists());
    }
}

/// Met de côté les éléments déposés qui sont dans le dossier temporaire de Windows. Renvoie le nombre gardé.
pub fn stage(paths: &[String]) -> usize {
    let Ok(temp) = fs::canonicalize(std::env::temp_dir()) else { return 0 };
    let todo: Vec<&String> = paths.iter().filter(|p| in_windows_temp(Path::new(p), &temp)).collect();
    if todo.is_empty() {
        return 0;
    }
    cleanup(Duration::from_secs(3600));
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let dir = root().join(format!("{stamp}-{}", COUNTER.fetch_add(1, Ordering::Relaxed)));
    if fs::create_dir_all(&dir).is_err() {
        return 0;
    }
    let mut kept = 0;
    for p in todo {
        let src = Path::new(p);
        let Some(name) = src.file_name() else { continue };
        let dst = dir.join(name);
        match link_tree(src, &dst) {
            Ok(()) => {
                if let Ok(mut st) = STAGED.lock() {
                    st.push((key(p), dst, Instant::now()));
                }
                kept += 1;
            }
            Err(_) => {
                let _ = fs::remove_dir_all(&dst).or_else(|_| fs::remove_file(&dst));
            }
        }
    }
    if kept == 0 {
        let _ = fs::remove_dir(&dir);
    }
    kept
}

/// Chemins à utiliser pour un dépôt : les éléments mis de côté remplacent les chemins temporaires reçus.
/// `None` si aucun élément n'a été mis de côté (dépôt ordinaire).
pub fn resolve(paths: &[String]) -> Option<Vec<String>> {
    let mut st = STAGED.lock().ok()?;
    let mut any = false;
    let out = paths
        .iter()
        .map(|p| match st.iter().rposition(|(k, _, _)| *k == key(p)) {
            Some(i) => {
                any = true;
                st.remove(i).1.to_string_lossy().into_owned()
            }
            None => p.clone(),
        })
        .collect();
    any.then_some(out)
}

/// Chemins de fichiers d'un objet de données (CF_HDROP). Chez 7-Zip, cette lecture déclenche l'extraction.
unsafe fn hdrop_paths(data: &IDataObject) -> Vec<String> {
    let fmt = FORMATETC {
        cfFormat: CF_HDROP.0,
        ptd: std::ptr::null_mut(),
        dwAspect: DVASPECT_CONTENT.0,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as u32,
    };
    let Ok(mut medium) = data.GetData(&fmt) else { return Vec::new() };
    let hdrop = HDROP(medium.u.hGlobal.0 as _);
    let mut out = Vec::new();
    for i in 0..DragQueryFileW(hdrop, u32::MAX, None) {
        let n = DragQueryFileW(hdrop, i, None) as usize;
        let mut buf = vec![0u16; n + 1];
        DragQueryFileW(hdrop, i, Some(&mut buf));
        out.push(String::from_utf16_lossy(&buf[..n]));
    }
    ReleaseStgMedium(&mut medium);
    out
}

/// Enveloppe du récepteur de wry : tout lui est transmis, `Drop` met d'abord les éléments temporaires de côté.
#[implement(IDropTarget)]
struct StagingTarget {
    inner: IDropTarget,
}

#[allow(non_snake_case)]
impl IDropTarget_Impl for StagingTarget_Impl {
    fn DragEnter(&self, pDataObj: Ref<'_, IDataObject>, grfKeyState: MODIFIERKEYS_FLAGS, pt: &POINTL, pdwEffect: *mut DROPEFFECT) -> windows::core::Result<()> {
        unsafe { self.inner.DragEnter(pDataObj.as_ref(), grfKeyState, *pt, pdwEffect) }
    }

    fn DragOver(&self, grfKeyState: MODIFIERKEYS_FLAGS, pt: &POINTL, pdwEffect: *mut DROPEFFECT) -> windows::core::Result<()> {
        unsafe { self.inner.DragOver(grfKeyState, *pt, pdwEffect) }
    }

    fn DragLeave(&self) -> windows::core::Result<()> {
        unsafe { self.inner.DragLeave() }
    }

    fn Drop(&self, pDataObj: Ref<'_, IDataObject>, grfKeyState: MODIFIERKEYS_FLAGS, pt: &POINTL, pdwEffect: *mut DROPEFFECT) -> windows::core::Result<()> {
        if !OWN_DRAG.load(Ordering::Relaxed) {
            if let Some(data) = pDataObj.as_ref() {
                let paths = unsafe { hdrop_paths(data) };
                stage(&paths);
            }
        }
        unsafe { self.inner.Drop(pDataObj.as_ref(), grfKeyState, *pt, pdwEffect) }
    }
}

/// Purge les HWNDs détruits pour éviter toute collision si Windows recycle un identifiant de fenêtre.
pub fn purge_dead() {
    WRAPPED.with(|w| w.borrow_mut().retain(|&h| unsafe { IsWindow(Some(HWND(h as _))).as_bool() }));
}

/// Enveloppe les récepteurs de dépôt des fenêtres enfants (WebView2) de `top`. À appeler sur le fil principal.
/// Renvoie le nombre de récepteurs enveloppés dans cette fenêtre (0 : wry n'en a pas encore inscrit).
pub fn guard(top: HWND) -> usize {
    purge_dead();
    unsafe extern "system" fn each(h: HWND, _: LPARAM) -> BOOL {
        let id = h.0 as isize;
        if WRAPPED.with(|w| w.borrow().contains(&id)) {
            return true.into();
        }
        let raw = GetPropW(h, w!("OleDropTargetInterface")).0;
        if raw.is_null() {
            return true.into();
        }
        let Some(inner) = IDropTarget::from_raw_borrowed(&raw).cloned() else { return true.into() };
        let wrapper: IDropTarget = StagingTarget { inner: inner.clone() }.into();
        if RevokeDragDrop(h).is_ok() {
            if RegisterDragDrop(h, &wrapper).is_ok() {
                WRAPPED.with(|w| w.borrow_mut().insert(id));
            } else {
                let _ = RegisterDragDrop(h, &inner);
            }
        }
        true.into()
    }
    unsafe {
        let _ = EnumChildWindows(Some(top), Some(each), LPARAM(0));
    }
    let mut n = 0;
    unsafe extern "system" fn count(h: HWND, l: LPARAM) -> BOOL {
        if WRAPPED.with(|w| w.borrow().contains(&(h.0 as isize))) {
            *(l.0 as *mut usize) += 1;
        }
        true.into()
    }
    unsafe {
        let _ = EnumChildWindows(Some(top), Some(count), LPARAM(&mut n as *mut usize as isize));
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn element_temporaire_garde_apres_effacement() {
        // Simule 7-Zip : un dossier « 7zE… » dans %TEMP%, effacé juste après le dépôt
        let src_dir = std::env::temp_dir().join(format!("7zE-kane-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&src_dir);
        fs::create_dir_all(src_dir.join("Dossier").join("sous")).unwrap();
        fs::write(src_dir.join("Dossier").join("sous").join("a.txt"), "contenu").unwrap();
        fs::write(src_dir.join("image.png"), "png").unwrap();
        let dropped = vec![
            src_dir.join("Dossier").to_string_lossy().into_owned(),
            src_dir.join("image.png").to_string_lossy().into_owned(),
        ];
        assert_eq!(stage(&dropped), 2);
        fs::remove_dir_all(&src_dir).unwrap(); // 7-Zip efface son dossier temporaire
        let kept = resolve(&dropped).expect("éléments mis de côté");
        assert_eq!(fs::read_to_string(Path::new(&kept[0]).join("sous").join("a.txt")).unwrap(), "contenu");
        assert_eq!(fs::read_to_string(&kept[1]).unwrap(), "png");
        assert!(resolve(&dropped).is_none(), "une mise de côté ne sert qu'une fois");
        let _ = fs::remove_dir_all(Path::new(&kept[0]).parent().unwrap());
    }

    /// Récepteur factice à la place de celui de wry : note ce qu'il reçoit.
    #[implement(IDropTarget)]
    struct Recorder {
        drops: std::rc::Rc<std::cell::Cell<u32>>,
    }

    #[allow(non_snake_case)]
    impl IDropTarget_Impl for Recorder_Impl {
        fn DragEnter(&self, _: Ref<'_, IDataObject>, _: MODIFIERKEYS_FLAGS, _: &POINTL, _: *mut DROPEFFECT) -> windows::core::Result<()> {
            Ok(())
        }
        fn DragOver(&self, _: MODIFIERKEYS_FLAGS, _: &POINTL, _: *mut DROPEFFECT) -> windows::core::Result<()> {
            Ok(())
        }
        fn DragLeave(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn Drop(&self, _: Ref<'_, IDataObject>, _: MODIFIERKEYS_FLAGS, _: &POINTL, _: *mut DROPEFFECT) -> windows::core::Result<()> {
            self.drops.set(self.drops.get() + 1);
            Ok(())
        }
    }

    #[test]
    fn enveloppe_le_recepteur_d_une_fenetre() {
        use windows::Win32::System::Ole::OleInitialize;
        use windows::Win32::UI::Shell::BHID_DataObject;
        use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_CHILD, WS_OVERLAPPED};
        unsafe {
            let _ = OleInitialize(None);
            let parent = CreateWindowExW(WINDOW_EX_STYLE(0), w!("STATIC"), w!(""), WS_OVERLAPPED, 0, 0, 10, 10, None, None, None, None).unwrap();
            let child = CreateWindowExW(WINDOW_EX_STYLE(0), w!("STATIC"), w!(""), WS_CHILD, 0, 0, 10, 10, Some(parent), None, None, None).unwrap();
            let drops = std::rc::Rc::new(std::cell::Cell::new(0));
            let rec: IDropTarget = Recorder { drops: drops.clone() }.into();
            RegisterDragDrop(child, &rec).unwrap();
            assert_eq!(guard(parent), 1);
            assert_eq!(guard(parent), 1); // une seule enveloppe

            // Le récepteur inscrit est maintenant l'enveloppe ; un dépôt « 7-Zip » lui arrive
            let raw = GetPropW(child, w!("OleDropTargetInterface")).0;
            let target = IDropTarget::from_raw_borrowed(&raw).cloned().unwrap();
            assert_ne!(target.as_raw(), rec.as_raw());
            let dir = std::env::temp_dir().join(format!("7zE-kane-guard-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            let file = dir.join("photo.txt");
            fs::write(&file, "extrait").unwrap();
            let name = file.to_string_lossy().into_owned();
            let data: IDataObject = crate::win::shell_items(std::slice::from_ref(&name)).unwrap().BindToHandler(None, &BHID_DataObject).unwrap();
            let mut effect = windows::Win32::System::Ole::DROPEFFECT_COPY;
            target.Drop(&data, MODIFIERKEYS_FLAGS(0), POINTL { x: 0, y: 0 }, &mut effect).unwrap();
            assert_eq!(drops.get(), 1, "le dépôt est transmis au récepteur d'origine");
            drop(data);
            fs::remove_dir_all(&dir).unwrap(); // 7-Zip efface son dossier dès le dépôt fini

            let kept = resolve(&[name]).expect("élément mis de côté pendant le dépôt");
            assert_eq!(fs::read_to_string(&kept[0]).unwrap(), "extrait");
            let _ = fs::remove_dir_all(Path::new(&kept[0]).parent().unwrap());

            // Un glisser parti de Kane n'est pas mis de côté
            fs::create_dir_all(&dir).unwrap();
            fs::write(&file, "x").unwrap();
            let name = file.to_string_lossy().into_owned();
            let data: IDataObject = crate::win::shell_items(std::slice::from_ref(&name)).unwrap().BindToHandler(None, &BHID_DataObject).unwrap();
            OWN_DRAG.store(true, Ordering::Relaxed);
            target.Drop(&data, MODIFIERKEYS_FLAGS(0), POINTL { x: 0, y: 0 }, &mut effect).unwrap();
            OWN_DRAG.store(false, Ordering::Relaxed);
            assert!(resolve(&[name]).is_none());
            drop(data);
            let _ = fs::remove_dir_all(&dir);

            let _ = RevokeDragDrop(child);
            let _ = DestroyWindow(child);
            let _ = DestroyWindow(parent);
        }
    }

    #[test]
    fn element_ordinaire_ignore() {
        let dir = std::env::current_dir().unwrap();
        assert_eq!(stage(&[dir.join("Cargo.toml").to_string_lossy().into_owned()]), 0);
    }
}
