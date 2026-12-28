//! How the window looks. You change it in the header; it is kept in style.json.
use crate::browser::Pipe;
use crate::daemon::State;
use crate::gate::config_dir;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

/// Every setting with its default. Numbers also have their limits.
const COLORS: [(&str, &str); 3] = [("accent", "#ff8a1f"), ("background", "#0e0d0c"), ("text", "#ece6df")];
const NUMBERS: [(&str, u64, u64, u64); 8] = [
    ("glass_opacity", 42, 0, 100),
    ("onshape_opacity", 48, 0, 100),
    ("blur", 30, 0, 80),
    ("radius", 12, 0, 28),
    ("gap", 8, 0, 32),
    ("terminal_width", 460, 280, 1200),
    ("font_size", 13, 9, 22),
    ("saturation", 120, 0, 200),
];
const SWITCHES: [(&str, bool); 3] = [("glass", true), ("onshape_style", true), ("onshape_font", true)];
const MAX_IMAGE: u64 = 40_000_000;

pub fn defaults() -> Value {
    let mut v = json!({});
    COLORS.iter().for_each(|(k, d)| v[k] = json!(d));
    NUMBERS.iter().for_each(|(k, d, ..)| v[k] = json!(d));
    SWITCHES.iter().for_each(|(k, d)| v[k] = json!(d));
    v
}

fn is_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// Takes over the known, valid values. These end up in CSS, so nothing else may pass.
fn merge(style: &mut Value, new: &Value) {
    for (k, _) in COLORS {
        if let Some(c) = new[k].as_str().filter(|c| is_color(c)) {
            style[k] = json!(c.to_lowercase());
        }
    }
    for (k, _, least, most) in NUMBERS {
        if let Some(n) = new[k].as_u64() {
            style[k] = json!(n.clamp(least, most));
        }
    }
    for (k, _) in SWITCHES {
        if let Some(b) = new[k].as_bool() {
            style[k] = json!(b);
        }
    }
}

fn file() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("style.json"))
}

fn saved() -> Value {
    file().ok().and_then(|f| std::fs::read(f).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn load() -> Value {
    let mut v = defaults();
    merge(&mut v, &saved());
    v
}

/// A change from the header: some settings, or a reset.
pub fn change(style: &mut Value, msg: &Value) -> Result<(), String> {
    if msg["reset"] == true {
        *style = defaults();
    }
    merge(style, &msg["set"]);
    // Keep "wallpaper" and "folder", which are set by hand in the file.
    let mut all = saved();
    if !all.is_object() {
        all = json!({});
    }
    for (k, v) in style.as_object().into_iter().flatten() {
        all[k] = v.clone();
    }
    let f = file()?;
    std::fs::create_dir_all(f.parent().unwrap()).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(&all).unwrap() + "\n";
    std::fs::write(&f, text).map_err(|e| format!("could not save {}: {e}", f.display()))
}

fn path_setting(name: &str) -> Option<PathBuf> {
    let p = saved()[name].as_str()?.to_string();
    let home = PathBuf::from(std::env::var_os("HOME")?);
    Some(p.strip_prefix("~/").map_or_else(|| PathBuf::from(&p), |rest| home.join(rest)))
}

/// Where the terminal starts, if you set "folder" in style.json.
pub fn folder() -> Option<PathBuf> {
    path_setting("folder")
}

fn wallpaper() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    path_setting("wallpaper").or_else(|| {
        [".local/state/omarchy/current/background", ".config/omarchy/current/background"].map(|p| home.join(p)).into_iter().find(|p| p.exists())
    })
}

fn image_type(b: &[u8]) -> Option<&'static str> {
    match b {
        [0xff, 0xd8, ..] => Some("jpeg"),
        [0x89, b'P', b'N', b'G', ..] => Some("png"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("webp"),
        _ => None,
    }
}

/// Asks Hyprland over its own socket. None on other desktops.
fn hyprland(question: &str) -> Option<Value> {
    let dir = PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR")?).join("hypr").join(std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE")?);
    let mut s = UnixStream::connect(dir.join(".socket.sock")).ok()?;
    s.set_read_timeout(Some(Duration::from_millis(500))).ok()?;
    s.write_all(question.as_bytes()).ok()?;
    let mut text = String::new();
    s.read_to_string(&mut text).ok()?;
    serde_json::from_str(&text).ok()
}

/// Where the bridge's windows are on the desktop, so the glass lines up with the wallpaper.
fn windows(pid: u32) -> Value {
    let (Some(clients), Some(monitors)) = (hyprland("j/clients"), hyprland("j/monitors")) else { return json!([]) };
    let list = clients.as_array().into_iter().flatten().filter(|c| c["pid"] == pid).filter_map(|c| {
        let m = monitors.as_array()?.iter().find(|m| m["id"] == c["monitor"])?;
        let scale = m["scale"].as_f64().filter(|s| *s > 0.0)?;
        // A turned screen reports its size as if it were not turned.
        let turned = m["transform"].as_u64().unwrap_or(0) % 2 == 1;
        let side = |k: &str| m[k].as_f64().unwrap_or(0.0) / scale;
        let (w, h) = if turned { (side("height"), side("width")) } else { (side("width"), side("height")) };
        Some(json!({ "title": c["title"], "x": c["at"][0].as_f64()? - m["x"].as_f64()?, "y": c["at"][1].as_f64()? - m["y"].as_f64()?, "w": w, "h": h }))
    });
    Value::Array(list.collect())
}

/// Keeps the glass in line with the wallpaper and the window's place. Sends only what changed.
pub fn watch(state: Arc<Mutex<State>>, pipe: Arc<Pipe>, pid: u32) {
    let mut seen: HashMap<(String, i64), (Option<(PathBuf, SystemTime)>, Value)> = HashMap::new();
    let mut image = (None, String::new());
    loop {
        std::thread::sleep(Duration::from_millis(400));
        let (pages, glass) = {
            let st = state.lock().unwrap();
            (st.headers.iter().map(|(s, c)| (s.clone(), *c)).collect::<Vec<_>>(), st.style["glass"] == true)
        };
        if !glass || pages.is_empty() {
            continue;
        }
        let now = wallpaper().and_then(|p| {
            let p = p.canonicalize().ok()?;
            let m = p.metadata().ok().filter(|m| m.len() <= MAX_IMAGE)?;
            Some((p, m.modified().ok()?))
        });
        let places = windows(pid);
        seen.retain(|k, _| pages.contains(k));
        for (session, context) in pages {
            let key = (session, context);
            let old = seen.get(&key);
            let (new_image, new_place) = (old.map(|o| &o.0) != Some(&now), old.map(|o| &o.1) != Some(&places));
            if !new_image && !new_place {
                continue;
            }
            let mut msg = json!({ "windows": places });
            if new_image {
                if image.0 != now {
                    let bytes = now.as_ref().and_then(|(p, _)| std::fs::read(p).ok()).unwrap_or_default();
                    let url = image_type(&bytes).map(|t| format!("data:image/{t};base64,{}", crate::terminal::base64(&bytes)));
                    image = (now.clone(), url.unwrap_or_default());
                }
                msg["image"] = json!(image.1);
            }
            pipe.send(Some(&key.0), "Runtime.evaluate", json!({ "contextId": key.1, "expression": format!("window.__osbLook?.glass({msg})") }));
            seen.insert(key, (now.clone(), places.clone()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_valid_settings_are_taken() {
        let mut s = defaults();
        merge(&mut s, &json!({ "accent": "#FF0000", "text": "red;}*{x", "blur": 9999, "glass": false, "other": 1, "gap": -4 }));
        assert_eq!((&s["accent"], &s["text"], &s["blur"], &s["glass"]), (&json!("#ff0000"), &json!("#ece6df"), &json!(80), &json!(false)));
        assert!(s.get("other").is_none() && s["gap"] == 8);
    }
}
