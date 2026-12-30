//! Finds newer releases on GitHub and installs them. Only the user can start an install, with a click
//! in the Settings panel: there is no tool or command for it.
use crate::browser::Pipe;
use crate::daemon::{now_ms, testing, update_headers, State};
use crate::gate::config_dir;
use crate::platform;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const RELEASES: &str = "https://api.github.com/repos/heitorsDev/vibeCAD/releases?per_page=30";
const DOWNLOADS: &str = "https://github.com/heitorsDev/vibeCAD/releases/download/";
const EVERY: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(Clone, PartialEq, Debug)]
struct Offer {
    version: String,
    url: String,
    sha256: String,
}

#[derive(Clone, Copy, PartialEq, Default)]
enum Step {
    #[default]
    Idle,
    Checking,
    Downloading,
    Installing,
    /// The new version starts the next time vibeCAD does.
    Installed,
}

pub struct Update {
    /// Look for updates without being asked.
    automatic: bool,
    candidates: bool,
    step: Step,
    offer: Option<Offer>,
    checked_at: Option<u64>,
    error: Option<String>,
    /// The user asked to close vibeCAD and open the new version.
    pub restart: bool,
}

impl Default for Update {
    fn default() -> Self {
        Update { automatic: true, candidates: false, step: Step::Idle, offer: None, checked_at: None, error: None, restart: false }
    }
}

fn file() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("update.json"))
}

impl Update {
    pub fn load() -> Update {
        let saved: Value = file().ok().and_then(|f| std::fs::read(f).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Update { automatic: saved["automatic"].as_bool().unwrap_or(true), candidates: saved["candidates"].as_bool().unwrap_or(false), ..Update::default() }
    }

    fn save(&self) -> Result<(), String> {
        let f = file()?;
        let text = serde_json::to_string_pretty(&json!({ "automatic": self.automatic, "candidates": self.candidates })).unwrap() + "\n";
        std::fs::create_dir_all(f.parent().unwrap()).and_then(|_| std::fs::write(&f, text)).map_err(|e| format!("could not save {}: {e}", f.display()))
    }

    pub fn describe(&self) -> Value {
        let step = match self.step {
            Step::Idle => "idle",
            Step::Checking => "checking",
            Step::Downloading => "downloading",
            Step::Installing => "installing",
            Step::Installed => "installed",
        };
        json!({ "version": VERSION, "automatic": self.automatic, "candidates": self.candidates, "step": step,
            "offer": self.offer.as_ref().map(|o| &o.version), "checked_at": self.checked_at, "error": self.error })
    }
}

/// Orders versions. A candidate comes before its final version. None for anything else.
fn order(version: &str) -> Option<(u64, u64, u64, u64)> {
    let version = version.strip_prefix('v').unwrap_or(version);
    let (numbers, candidate) = version.split_once('-').map_or((version, None), |(n, c)| (n, Some(c)));
    let mut n = numbers.split('.').map(|p| p.parse::<u64>().ok());
    let numbers = (n.next()??, n.next()??, n.next()??);
    if n.next().is_some() {
        return None;
    }
    let last = match candidate {
        None => u64::MAX,
        Some(c) => c.strip_prefix("rc.")?.parse().ok()?,
    };
    Some((numbers.0, numbers.1, numbers.2, last))
}

/// The newest release that is newer than this one and has a program for this system.
fn newest(releases: &Value, current: &str, candidates: bool, downloads: &str) -> Option<Offer> {
    // A test build has another suffix. Its final version is newer.
    let now = order(current).or_else(|| order(current.split('-').next()?).map(|(a, b, c, _)| (a, b, c, 0)))?;
    let found = releases.as_array()?.iter().filter(|r| r["draft"] != true).filter_map(|r| {
        let tag = r["tag_name"].as_str()?;
        let at = order(tag)?;
        if at <= now || (!candidates && (r["prerelease"] == true || at.3 != u64::MAX)) {
            return None;
        }
        let asset = r["assets"].as_array()?.iter().find(|a| a["name"] == platform::PACKAGE)?;
        let url = asset["browser_download_url"].as_str().filter(|u| u.starts_with(downloads))?;
        let sha256 = asset["digest"].as_str()?.strip_prefix("sha256:")?;
        Some((at, Offer { version: tag.trim_start_matches('v').into(), url: url.into(), sha256: sha256.to_lowercase() }))
    });
    found.max_by_key(|(at, _)| *at).map(|(_, offer)| offer)
}

/// Where releases are listed, and how their downloads begin. The tests have a server of their own.
fn source() -> (String, String) {
    match std::env::var("VIBECAD_UPDATE_URL") {
        Ok(url) if testing() => (format!("{url}/releases"), url),
        _ => (RELEASES.into(), DOWNLOADS.into()),
    }
}

/// Runs a program without a window. The error is the last thing it said.
pub fn run(cmd: &mut Command) -> Result<Vec<u8>, String> {
    let name = cmd.get_program().to_string_lossy().into_owned();
    let out = cmd.stdin(Stdio::null()).output().map_err(|e| format!("{name} did not start: {e}"))?;
    if out.status.success() {
        return Ok(out.stdout);
    }
    let said = String::from_utf8_lossy(&out.stderr);
    Err(said.lines().rev().find(|l| !l.trim().is_empty()).map_or_else(|| format!("{name} failed ({})", out.status), |l| l.trim().chars().take(300).collect()))
}

fn curl(url: &str, limit: u32) -> Command {
    let mut c = platform::curl();
    let schemes = if testing() { "=http,https" } else { "=https" };
    c.args(["--disable", "--fail", "--silent", "--show-error", "--location", "--proto", schemes, "--proto-redir", schemes]);
    c.args(["--max-time", &limit.to_string(), "--user-agent", "vibeCAD", url]);
    c
}

fn look(candidates: bool) -> Result<Option<Offer>, String> {
    let (list, downloads) = source();
    let releases = serde_json::from_slice(&run(&mut curl(&list, 30))?).map_err(|_| "GitHub's answer could not be read".to_string())?;
    Ok(newest(&releases, VERSION, candidates, &downloads))
}

fn download(offer: &Offer, dir: &Path) -> Result<PathBuf, String> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot prepare {}: {e}", dir.display()))?;
    let package = dir.join(platform::PACKAGE);
    run(curl(&offer.url, 900).arg("--output").arg(&package))?;
    let bytes = std::fs::read(&package).map_err(|e| e.to_string())?;
    let sum: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    if sum != offer.sha256 {
        return Err("The download does not match its checksum, so it was not installed.".into());
    }
    Ok(package)
}

type Shared = Arc<Mutex<State>>;

/// Changes the state and shows it.
fn set(state: &Shared, pipe: &Pipe, f: impl FnOnce(&mut Update)) {
    let mut st = state.lock().unwrap();
    f(&mut st.update);
    update_headers(&st, pipe);
}

fn check(state: &Shared, pipe: &Pipe) {
    let candidates = {
        let mut st = state.lock().unwrap();
        if st.update.step != Step::Idle {
            return;
        }
        st.update.step = Step::Checking;
        update_headers(&st, pipe);
        st.update.candidates
    };
    let found = look(candidates);
    let mut again = false;
    set(state, pipe, |u| {
        u.step = Step::Idle;
        // The setting changed meanwhile, so this answer is for another question.
        again = u.candidates != candidates;
        if again {
            return;
        }
        match found {
            Ok(offer) => {
                u.offer = offer;
                u.checked_at = Some(now_ms());
                u.error = None;
            }
            Err(e) => u.error = Some(format!("Could not check for updates: {e}")),
        }
    });
    if again {
        check(state, pipe);
    }
}

fn install(state: &Shared, pipe: &Pipe, dir: &Path) {
    let offer = {
        let mut st = state.lock().unwrap();
        let Some(offer) = st.update.offer.clone().filter(|_| st.update.step == Step::Idle) else { return };
        st.update.step = Step::Downloading;
        st.update.error = None;
        update_headers(&st, pipe);
        offer
    };
    let done = download(&offer, dir).and_then(|package| {
        set(state, pipe, |u| u.step = Step::Installing);
        platform::install(&package, dir)
    });
    let _ = std::fs::remove_dir_all(dir);
    set(state, pipe, |u| match done {
        Ok(()) => u.step = Step::Installed,
        Err(e) => {
            u.step = Step::Idle;
            u.error = Some(format!("The update was not installed: {e}"));
        }
    });
}

/// Looks now and then, if the user wants that.
pub fn watch(state: Shared, pipe: Arc<Pipe>) {
    if testing() && std::env::var_os("VIBECAD_UPDATE_URL").is_none() {
        return;
    }
    loop {
        if state.lock().unwrap().update.automatic {
            check(&state, &pipe);
        }
        std::thread::sleep(EVERY);
    }
}

/// A click in the Settings panel. The caller holds the state, so slow work goes to its own thread.
pub fn control(msg: &Value, st: &mut State, state: &Shared, pipe: &Arc<Pipe>, dir: PathBuf) -> Result<(), String> {
    let (s, p) = (state.clone(), pipe.clone());
    match msg["what"].as_str() {
        Some("check") => {
            std::thread::spawn(move || check(&s, &p));
        }
        Some("install") => {
            std::thread::spawn(move || install(&s, &p, &dir));
        }
        Some("restart") if st.update.step == Step::Installed => {
            st.update.restart = true;
            pipe.send(None, "Browser.close", json!({}));
        }
        Some("set") => {
            if let Some(on) = msg["automatic"].as_bool() {
                st.update.automatic = on;
            }
            if let Some(on) = msg["candidates"].as_bool() {
                st.update.candidates = on;
                if st.update.step == Step::Idle {
                    st.update.offer = None;
                }
                std::thread::spawn(move || check(&s, &p));
            }
            return st.update.save();
        }
        _ => return Err("unknown update request".into()),
    }
    Ok(())
}

/// Opens the installed version, once this one is gone.
pub fn reopen() -> Result<(), String> {
    let mut c = Command::new(platform::installed().ok_or("the installed program was not found")?);
    c.arg("start").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    platform::detach(&mut c);
    c.spawn().map(|_| ()).map_err(|e| format!("the new version did not start: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, prerelease: bool) -> Value {
        json!({ "tag_name": tag, "prerelease": prerelease, "assets": [{ "name": platform::PACKAGE, "digest": "sha256:AB", "browser_download_url": format!("{DOWNLOADS}{tag}/x") }] })
    }

    fn offered(releases: Value, current: &str, candidates: bool) -> Option<String> {
        newest(&releases, current, candidates, DOWNLOADS).map(|o| o.version)
    }

    #[test]
    fn versions_are_ordered() {
        let sorted = ["0.1.0", "0.2.0-rc.1", "0.2.0-rc.2", "0.2.0-rc.10", "v0.2.0", "0.10.0"].map(|v| order(v).unwrap());
        assert!(sorted.is_sorted());
        for bad in ["", "1.2", "1.2.3.4", "1.2.x", "1.2.3-beta", "windows-exe"] {
            assert_eq!(order(bad), None, "{bad}");
        }
    }

    #[test]
    fn candidates_are_offered_only_if_wanted() {
        let all = json!([release("0.3.0-rc.1", true), release("v0.2.0", false), release("v0.1.0", false)]);
        assert_eq!(offered(all.clone(), "0.1.0", false).as_deref(), Some("0.2.0"));
        assert_eq!(offered(all.clone(), "0.1.0", true).as_deref(), Some("0.3.0-rc.1"));
        assert_eq!(offered(all.clone(), "0.2.0-rc.3", false).as_deref(), Some("0.2.0"), "a candidate moves on to its final version");
        assert_eq!(offered(all.clone(), "0.2.0-test.1", false).as_deref(), Some("0.2.0"));
        assert_eq!(offered(all.clone(), "0.2.0", false), None);
        assert_eq!(offered(all, "0.3.0-rc.1", false), None, "never an older one");
        assert_eq!(offered(json!([release("0.3.0-rc.1", false)]), "0.1.0", false), None, "the name counts too");
    }

    #[test]
    fn only_complete_releases_from_this_repository_count() {
        let mut elsewhere = release("v0.2.0", false);
        elsewhere["assets"][0]["browser_download_url"] = json!("https://example.com/x");
        let mut unchecked = release("v0.2.0", false);
        unchecked["assets"][0]["digest"] = Value::Null;
        let mut other_system = release("v0.2.0", false);
        other_system["assets"][0]["name"] = json!("other");
        let mut draft = release("v0.2.0", false);
        draft["draft"] = json!(true);
        for r in [elsewhere, unchecked, other_system, draft] {
            assert_eq!(offered(json!([r]), "0.1.0", true), None);
        }
        assert_eq!(offered(json!({ "message": "rate limit" }), "0.1.0", true), None);
    }
}
