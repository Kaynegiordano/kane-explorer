//! Émetteur KanePulse (Live Activities) vers `%LOCALAPPDATA%\KaneBar\activities\<app>.json`.
//! Écriture atomique (`.tmp` + rename) et repli silencieux si KaneBar est absent.

use serde::Serialize;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct Activity<'a> {
    pub id: &'a str,
    pub app: &'a str,
    pub title: &'a str,
    pub detail: &'a str,
    pub progress: Option<f64>,
    pub eta_s: Option<u64>,
    pub output_path: Option<&'a str>,
    pub accent: Option<&'a str>,
    pub done: bool,
    pub ttl_s: u64,
}

#[derive(Serialize)]
struct WireActivity<'a> {
    schema: u8,
    id: &'a str,
    app: &'a str,
    title: &'a str,
    detail: &'a str,
    progress: Option<f64>,
    eta_s: Option<u64>,
    output_path: Option<&'a str>,
    accent: Option<&'a str>,
    done: bool,
    ts: u64,
    ttl_s: u64,
    ttl_secs: u64,
}

fn activities_dir() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("KANEPULSE_DIR") {
        if !custom.trim().is_empty() {
            return Some(PathBuf::from(custom));
        }
    }
    let local = std::env::var_os("LOCALAPPDATA")?;
    Some(PathBuf::from(local).join("KaneBar").join("activities"))
}

fn safe_key(key: &str) -> String {
    let cleaned: String = key
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c.to_ascii_lowercase() } else { '_' })
        .collect();
    if cleaned.is_empty() { "app".into() } else { cleaned }
}

fn file_for(app_key: &str) -> Option<PathBuf> {
    Some(activities_dir()?.join(format!("{}.json", safe_key(app_key))))
}

pub fn emit(app_key: &str, act: &Activity<'_>) {
    if std::env::var("KANEPULSE_DISABLE").ok().as_deref() == Some("1") {
        return;
    }
    let Some(target) = file_for(app_key) else { return };
    if let Some(parent) = target.parent() {
        if fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    let ttl = act.ttl_s.clamp(1, 3600);
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let wire = WireActivity {
        schema: 1,
        id: act.id,
        app: act.app,
        title: act.title,
        detail: act.detail,
        progress: act.progress.filter(|p| p.is_finite()).map(|p| p.clamp(0.0, 1.0)),
        eta_s: act.eta_s,
        output_path: act.output_path.filter(|s| !s.trim().is_empty()),
        accent: act.accent,
        done: act.done,
        ts,
        ttl_s: ttl,
        ttl_secs: ttl,
    };
    let Ok(bytes) = serde_json::to_vec(&wire) else { return };
    let tmp = target.with_extension(format!("json.tmp.{}", std::process::id()));
    if fs::write(&tmp, &bytes).is_ok() {
        if fs::rename(&tmp, &target).is_err() {
            let _ = fs::remove_file(&tmp);
        }
    }
}

pub fn clear(app_key: &str) {
    let Some(target) = file_for(app_key) else { return };
    let _ = fs::remove_file(&target);
    let tmp = target.with_extension(format!("json.tmp.{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_emit_and_clear() {
        let dir = std::env::temp_dir().join(format!("kane-pulse-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        std::env::set_var("KANEPULSE_DIR", &dir);
        emit("explorer-test", &Activity {
            id: "copy-1",
            app: "Kane Explorer",
            title: "Copie de fichiers",
            detail: "video.mp4 (1/2)",
            progress: Some(0.5),
            eta_s: Some(12),
            output_path: Some("C:\\tmp\\out"),
            accent: Some("#3b82f6"),
            done: false,
            ttl_s: 15,
        });
        let p = dir.join("explorer-test.json");
        let raw = fs::read_to_string(&p).unwrap();
        let val: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(val["schema"], 1);
        assert_eq!(val["app"], "Kane Explorer");
        assert_eq!(val["progress"], 0.5);
        assert_eq!(val["eta_s"], 12);
        assert_eq!(val["ttl_s"], 15);
        assert_eq!(val["done"], false);
        clear("explorer-test");
        assert!(!p.exists());
        let _ = fs::remove_dir_all(&dir);
        std::env::remove_var("KANEPULSE_DIR");
    }
}
