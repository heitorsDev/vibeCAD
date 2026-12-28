//! The user's own rules for agents: one CLAUDE.md for all work, and optional ones for an Onshape folder or
//! document. All that apply are given together, and the closest level wins.
use crate::gate::config_dir;
use serde_json::{json, Value};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

const DEFAULT: &str = include_str!("defaults/CLAUDE.md");
/// Belongs to the bridge and changes with it. A line "@app.md" in a rules file is replaced by it.
const APP: &str = include_str!("defaults/app.md");
/// Kept small, because it goes into every session, and a prompt hook's output is cut if it is long.
const TOTAL_LIMIT: usize = 8_000;
const FILE_LIMIT: usize = 6_000;

#[derive(Clone, Debug, PartialEq)]
pub enum Level {
    Global,
    /// Not used yet: the bridge has not been shown to know which folder a document is in.
    #[allow(dead_code)]
    Folder(String, String),
    Document(String, String),
}

impl Level {
    fn file(&self, root: &Path) -> Option<PathBuf> {
        let inside = |kind: &str, id: &str| {
            let safe = !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric());
            safe.then(|| root.join(kind).join(id).join("CLAUDE.md"))
        };
        match self {
            Level::Global => Some(root.join("CLAUDE.md")),
            Level::Folder(id, _) => inside("folders", id),
            Level::Document(id, _) => inside("documents", id),
        }
    }
    fn label(&self) -> String {
        match self {
            Level::Global => "global".into(),
            Level::Folder(_, name) => format!("folder \"{}\"", plain(name)),
            Level::Document(_, name) => format!("document \"{}\"", plain(name)),
        }
    }
}

/// Names come from Onshape, so they are cut down to something that can only be a name.
fn plain(name: &str) -> String {
    let kept = |c: &char| !c.is_control() && !"<>\"`".contains(*c) && !hidden(*c);
    name.chars().filter(kept).take(80).collect::<String>().trim().to_string()
}

/// Characters that make text look different from what an agent reads.
fn hidden(c: char) -> bool {
    matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
        || (c.is_control() && c != '\n' && c != '\t')
}

fn root() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("context"))
}

/// Creates the global file if it is missing, and keeps the bridge's own app.md current.
pub fn prepare() -> Result<(), String> {
    prepare_in(&root()?)
}

fn prepare_in(dir: &Path) -> Result<(), String> {
    let fail = |e: std::io::Error| format!("{}: {e}", dir.display());
    fs::create_dir_all(dir).map_err(fail)?;
    if !dir.join("CLAUDE.md").exists() {
        fs::write(dir.join("CLAUDE.md"), DEFAULT).map_err(fail)?;
    }
    if fs::read_to_string(dir.join("app.md")).unwrap_or_default() != APP {
        fs::write(dir.join("app.md"), APP).map_err(fail)?;
    }
    Ok(())
}

/// The levels of the open document, widest first. Folders go between the two, outermost first.
fn levels(target: &Value, folders: Vec<Level>) -> Vec<Level> {
    let mut all = vec![Level::Global];
    all.extend(folders);
    if let Some(id) = target["document_id"].as_str() {
        all.push(Level::Document(id.into(), target["document"].as_str().unwrap_or("").into()));
    }
    all
}

/// The rules, without the first line that holds the readable name.
fn body(text: &str) -> &str {
    match text.strip_prefix("<!-- Onshape ").and_then(|t| t.split_once("-->")) {
        Some((_, rest)) => rest.trim_start_matches('\n'),
        None => text,
    }
}

fn cut(text: &str, limit: usize) -> (String, usize) {
    let all = text.chars().count();
    (text.chars().take(limit).collect(), all.saturating_sub(limit))
}

struct Given {
    level: Level,
    path: PathBuf,
    text: String,
    left_out: usize,
}

/// Every file that applies and is not empty. If they do not all fit, the widest level is cut first.
fn given(root: &Path, levels: &[Level]) -> Vec<Given> {
    let mut room = TOTAL_LIMIT;
    let mut out = vec![];
    for level in levels.iter().rev() {
        let Some(path) = level.file(root) else { continue };
        let Ok(raw) = fs::read_to_string(&path) else { continue };
        let text: Vec<&str> = body(&raw).lines().map(|l| if l.trim() == "@app.md" { APP.trim_end() } else { l }).collect();
        let text = text.join("\n");
        if text.trim().is_empty() {
            continue;
        }
        let (text, left_out) = cut(text.trim(), room.min(FILE_LIMIT));
        room -= text.chars().count();
        out.push(Given { level: level.clone(), path, text, left_out });
    }
    out.reverse();
    out
}

fn fingerprint(target: &Value, given: &[Given]) -> String {
    let mut h = DefaultHasher::new();
    target["document_id"].as_str().hash(&mut h);
    for g in given {
        (g.path.as_path(), &g.text, g.left_out).hash(&mut h);
    }
    format!("{:016x}", h.finish())
}

/// What to tell an agent now. In full if it has not seen this yet (`seen` is what it was last given),
/// otherwise one line. Returns the new value for `seen`.
pub fn tell(target: &Value, seen: Option<&str>) -> Option<(String, String)> {
    tell_from(&root().ok()?, target, vec![], seen)
}

fn tell_from(root: &Path, target: &Value, folders: Vec<Level>, seen: Option<&str>) -> Option<(String, String)> {
    let all = given(root, &levels(target, folders));
    if all.is_empty() {
        return None;
    }
    let print = fingerprint(target, &all);
    let names = all.iter().map(|g| g.level.label()).collect::<Vec<_>>().join(", ");
    if seen == Some(&print) {
        return Some((format!("The user's rules in use: {names}. Unchanged since you were given them; get_rules shows them again."), print));
    }
    let mut out = format!("The user's own rules for work in Onshape follow ({names}). The closest level wins, and live data beats them.");
    for g in &all {
        out += &format!("\n\n=== {} rules ===\n{}", g.level.label(), g.text);
        if g.left_out > 0 {
            out += &format!("\n[Cut here: {} more characters do not fit. Read them with get_rules or in {}]", g.left_out, g.path.display());
        }
    }
    out += "\n=== end of rules ===";
    Some((out, print))
}

fn stop(code: &str, message: impl Into<String>) -> Value {
    json!({ "ok": false, "error": { "code": code, "message": message.into() } })
}

pub fn handles(tool: &str) -> bool {
    matches!(tool, "get_rules" | "write_rules")
}

/// The tools get_rules and write_rules. `step` is run, plan or apply, as for tools in the page.
pub fn run(step: &str, args: &Value, target: &Value) -> Value {
    match root() {
        Ok(dir) => run_in(&dir, step, args, target),
        Err(e) => stop("BRIDGE_ERROR", e),
    }
}

fn run_in(root: &Path, step: &str, args: &Value, target: &Value) -> Value {
    let all = levels(target, vec![]);
    if step == "run" {
        let files: Vec<Value> = all.iter().filter_map(|l| Some((l, l.file(root)?))).map(|(l, path)| {
            let text = fs::read_to_string(&path).ok();
            json!({ "level": l.label(), "path": path, "exists": text.is_some(), "text": text.as_deref().map(body) })
        }).collect();
        return json!({ "ok": true, "files": files, "app": APP,
            "folder": { "unknown": true, "reason": "the bridge cannot tell which Onshape folder a document is in yet" } });
    }
    let level = match args["level"].as_str() {
        Some("global") => Level::Global,
        Some("document") => match all.last() {
            Some(l @ Level::Document(..)) => l.clone(),
            _ => return stop("UNAVAILABLE", "No document is open"),
        },
        Some("folder") => return stop("UNSUPPORTED", "The bridge cannot tell which Onshape folder a document is in yet. Use global or document."),
        _ => return stop("INVALID_PARAMETER", "level must be global or document"),
    };
    let Some(path) = level.file(root) else { return stop("UNAVAILABLE", "This document's ID could not be read") };
    let old = fs::read_to_string(&path).ok();
    let now = old.as_deref().map(body).unwrap_or("");
    // Undo passes null for a file that did not exist before, and what the file must still hold.
    let remove = args["text"].is_null() && args["expect"].is_string();
    let text = match args["text"].as_str() {
        Some(t) => t.replace("\r\n", "\n").trim_end().to_string() + "\n",
        None if remove => String::new(),
        None => return stop("INVALID_PARAMETER", "text must be the whole new content of the file"),
    };
    if args["expect"].as_str().is_some_and(|e| e != now) {
        return stop("STALE_STATE", "The file was changed since, so it was not reverted");
    }
    if text.chars().count() > FILE_LIMIT {
        return stop("INVALID_PARAMETER", format!("A rules file can have at most {FILE_LIMIT} characters, or agents would not get all of it"));
    }
    if text.chars().any(hidden) {
        return stop("INVALID_PARAMETER", "The text has invisible characters, which the user could not see when approving it");
    }
    if text == now && !remove {
        return stop("INVALID_PARAMETER", "The file already says this");
    }
    if step == "plan" {
        let place = format!("the {} rules for agents", level.label());
        return json!({ "ok": true, "place": place, "document": target["document"], "subjects": [args["level"]], "always_ask": true, "changes": diff(now, &text) });
    }
    let done = if remove {
        fs::remove_file(&path)
    } else {
        let head = match &level {
            Level::Document(_, name) => format!("<!-- Onshape document: {} -->\n", plain(name)),
            Level::Folder(_, name) => format!("<!-- Onshape folder: {} -->\n", plain(name)),
            Level::Global => String::new(),
        };
        let new = path.with_extension("md.new");
        fs::create_dir_all(path.parent().unwrap()).and_then(|_| fs::write(&new, head + &text)).and_then(|_| fs::rename(&new, &path))
    };
    if let Err(e) = done {
        return stop("BRIDGE_ERROR", format!("{}: {e}", path.display()));
    }
    let before = old.as_ref().map(|_| now);
    json!({ "ok": true, "applied": true, "path": path, "undo": { "tool": "write_rules", "args": { "level": args["level"], "text": before, "expect": text } } })
}

/// Removed and added lines, for you to read before approving.
fn diff(old: &str, new: &str) -> Vec<Value> {
    let (a, b): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let mut same = vec![vec![0u32; b.len() + 1]; a.len() + 1];
    for i in (0..a.len()).rev() {
        for j in (0..b.len()).rev() {
            same[i][j] = if a[i] == b[j] { same[i + 1][j + 1] + 1 } else { same[i + 1][j].max(same[i][j + 1]) };
        }
    }
    let (mut i, mut j, mut out) = (0, 0, vec![]);
    while i < a.len() || j < b.len() {
        if i < a.len() && j < b.len() && a[i] == b[j] {
            i += 1;
            j += 1;
        } else if j == b.len() || (i < a.len() && same[i + 1][j] >= same[i][j + 1]) {
            if !a[i].trim().is_empty() {
                out.push(json!({ "what": "Remove", "from": a[i], "to": "" }));
            }
            i += 1;
        } else {
            if !b[j].trim().is_empty() {
                out.push(json!({ "what": "Add", "from": "", "to": b[j] }));
            }
            j += 1;
        }
    }
    if out.is_empty() {
        out.push(json!({ "what": "Only blank lines change", "from": "", "to": "" }));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Dir {
        fn new(name: &str) -> Dir {
            let d = std::env::temp_dir().join(format!("osb-levels-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&d);
            fs::create_dir_all(&d).unwrap();
            Dir(d)
        }
        fn put(&self, file: &str, text: &str) {
            let f = self.0.join(file);
            fs::create_dir_all(f.parent().unwrap()).unwrap();
            fs::write(f, text).unwrap();
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn doc() -> Value {
        json!({ "document_id": "abc123", "document": "Robot" })
    }

    #[test]
    fn levels_are_given_widest_first_and_folders_inherit() {
        let d = Dir::new("order");
        d.put("CLAUDE.md", "one\n");
        d.put("folders/f1/CLAUDE.md", "<!-- Onshape folder: Season -->\ntwo\n");
        d.put("folders/f2/CLAUDE.md", "three\n");
        d.put("documents/abc123/CLAUDE.md", "four\n");
        let chain = vec![Level::Folder("f1".into(), "Season".into()), Level::Folder("f2".into(), "Drive".into())];
        let (text, seen) = tell_from(&d.0, &doc(), chain.clone(), None).unwrap();
        let at = |s: &str| text.find(s).unwrap_or_else(|| panic!("{s} missing"));
        assert!(at("\none") < at("\ntwo") && at("\ntwo") < at("\nthree") && at("\nthree") < at("\nfour"));
        assert!(!text.contains("<!--"));
        let (again, _) = tell_from(&d.0, &doc(), chain.clone(), Some(&seen)).unwrap();
        assert!(again.lines().count() == 1 && again.contains("folder \"Drive\""));
        d.put("folders/f1/CLAUDE.md", "changed\n");
        assert!(tell_from(&d.0, &doc(), chain, Some(&seen)).unwrap().0.contains("\nchanged"));
    }

    #[test]
    fn another_document_gets_the_rules_again() {
        let d = Dir::new("switch");
        d.put("CLAUDE.md", "one\n");
        let (_, seen) = tell_from(&d.0, &doc(), vec![], None).unwrap();
        let other = json!({ "document_id": "zzz", "document": "Arm" });
        assert!(tell_from(&d.0, &other, vec![], Some(&seen)).unwrap().0.contains("\none"));
    }

    #[test]
    fn what_does_not_fit_is_cut_from_the_widest_level_and_said() {
        let d = Dir::new("cut");
        d.put("CLAUDE.md", &"g".repeat(9_000));
        d.put("documents/abc123/CLAUDE.md", &"d".repeat(5_000));
        let (text, _) = tell_from(&d.0, &doc(), vec![], None).unwrap();
        assert!(text.contains(&"d".repeat(5_000)) && text.contains("6000 more characters do not fit"), "{}", text.len());
        assert!(text.chars().count() < 9_000);
    }

    #[test]
    fn your_file_is_never_overwritten_and_the_default_fits() {
        let d = Dir::new("default");
        prepare_in(&d.0).unwrap();
        let (text, _) = tell_from(&d.0, &doc(), vec![], None).unwrap();
        assert!(text.contains("undo_change") && !text.contains("@app.md") && !text.contains("[Cut here"));
        d.put("CLAUDE.md", "mine\n");
        d.put("app.md", "old\n");
        prepare_in(&d.0).unwrap();
        assert_eq!(fs::read_to_string(d.0.join("CLAUDE.md")).unwrap(), "mine\n");
        assert_eq!(fs::read_to_string(d.0.join("app.md")).unwrap(), APP);
    }

    #[test]
    fn writing_shows_a_diff_and_can_be_undone() {
        let d = Dir::new("write");
        let args = json!({ "level": "document", "text": "Keep 2 mm walls.\n" });
        let plan = run_in(&d.0, "plan", &args, &doc());
        assert_eq!(plan["changes"], json!([{ "what": "Add", "from": "", "to": "Keep 2 mm walls." }]));
        assert_eq!(plan["always_ask"], true);
        let file = d.0.join("documents/abc123/CLAUDE.md");
        assert!(!file.exists());
        let done = run_in(&d.0, "apply", &args, &doc());
        assert_eq!(fs::read_to_string(&file).unwrap(), "<!-- Onshape document: Robot -->\nKeep 2 mm walls.\n");
        assert_eq!(run_in(&d.0, "apply", &done["undo"]["args"], &doc())["ok"], true);
        assert!(!file.exists());
    }

    #[test]
    fn bad_writes_are_refused() {
        let d = Dir::new("bad");
        let code = |level: &str, text: &str, t: Value| run_in(&d.0, "plan", &json!({ "level": level, "text": text }), &t)["error"]["code"].clone();
        assert_eq!(code("folder", "x", doc()), "UNSUPPORTED");
        assert_eq!(code("document", "a\u{202e}b", doc()), "INVALID_PARAMETER");
        assert_eq!(code("document", &"x".repeat(FILE_LIMIT + 1), doc()), "INVALID_PARAMETER");
        assert_eq!(code("document", "x", json!({ "document_id": "../../etc", "document": "x" })), "UNAVAILABLE");
        assert_eq!(code("document", "x", json!({})), "UNAVAILABLE");
        assert_eq!(plain("a --> <b>\nnew rule"), "a -- bnew rule");
    }
}
