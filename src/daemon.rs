//! Holds the latest state of each Onshape page and answers local clients.
use crate::browser::{self, Pipe};
use crate::gate::Gate;
use crate::platform::{self, Listener, Stream};
use crate::terminal::Terminal;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const ADAPTER: &str = include_str!("adapter.js");
const TOOLS: &str = include_str!("page.js");
/// Goes inside page.js, so it shares its helpers.
const MORE_TOOLS: &str = concat!(include_str!("page_features.js"), include_str!("page_ui.js"), include_str!("page_assembly.js"), include_str!("page_tabs.js"), include_str!("page_import.js"), include_str!("page_sketch.js"));
/// Everything drawn around Onshape, as one script. Each part checks that it is on an allowed page.
const HEADER: &str = concat!("(() => {\n\"use strict\";\nif (window !== window.top || window.__osbHeader) return;\nconst allowed = __OSB_HOSTS__, host = location.hostname;\n",
    "if (!allowed.some((h) => host === h || host.endsWith(\".\" + h))) return;\n",
    // The first page can load before we are attached. Its scripts would then get keys typed in the terminal
    // before we do, so it loads again, with us first.
    "if (document.scripts.length) { document.documentElement.setAttribute(\"data-vibecad-reload\", \"\"); location.reload(); return; }\n",
    include_str!("look.js"), include_str!("header.js"), include_str!("../vendor/xterm/xterm.js"), "\n;",
    include_str!("../vendor/xterm/addon-fit.js"), "\n;", include_str!("terminal.js"), "})();");
const TERMINAL_CSS: &str = include_str!("../vendor/xterm/xterm.css");
const BINDING: &str = "__osbSend";
const CONTROL: &str = "__osbControl";
const INPUT: &str = "__osbInput";
/// Isolated script world of the header; page scripts cannot use CONTROL.
const HEADER_WORLD: &str = "vibecad-header";
const HOME: &str = "https://cad.onshape.com/documents";
/// The page reports at least every 2 s; silence beyond this means it is stuck.
const STALE_MS: u64 = 6000;

#[derive(Default)]
pub struct State {
    /// Browser target id -> attached session id (empty while attaching).
    targets: HashMap<String, String>,
    /// Session id -> last report and when it arrived.
    pages: HashMap<String, (Value, u64)>,
    /// Session id -> script context of its header.
    pub headers: HashMap<String, i64>,
    pub revision: u64,
    sharing: bool,
    pub gate: Gate,
    /// How the window looks.
    pub style: Value,
    pub update: crate::update::Update,
    /// Changes made by agents since vibeCAD started, newest last.
    pub log: Vec<Value>,
    pub changes: u64,
    pub asks: u64,
    /// The change waiting for your answer.
    pub pending: Option<(u64, std::sync::mpsc::Sender<crate::tools::Answer>, Value)>,
    /// Session of the page whose tool is running, and how much that page is scaled down.
    /// Only this page may ask for input.
    pub active: Option<(String, f64)>,
    /// A tool is changing or showing something, with or without real input.
    pub working: bool,
    /// When an agent last received context.
    pub read_at: Option<u64>,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
}

fn private_dir(path: &Path) -> Result<(), String> {
    platform::private_dir(path).map_err(|e| format!("cannot prepare {}: {e}", path.display()))
}

fn socket_path() -> Result<PathBuf, String> {
    Ok(runtime_dir()?.join("daemon.sock"))
}

pub fn runtime_dir() -> Result<PathBuf, String> {
    let base = std::env::var_os("VIBECAD_RUNTIME").map_or_else(platform::runtime_base, |d| Ok(d.into()))?;
    Ok(base.join("vibecad"))
}

fn profile_path() -> Result<PathBuf, String> {
    if let Some(p) = std::env::var_os("VIBECAD_PROFILE") {
        return Ok(p.into());
    }
    Ok(platform::data_dir()?.join("chromium"))
}

/// Remembers "off" between runs, so vibeCAD never turns itself back on.
fn off_marker() -> Result<PathBuf, String> {
    Ok(profile_path()?.with_file_name("off"))
}

fn set_sharing(st: &mut State, pipe: &Pipe, on: bool) -> Result<(), String> {
    let marker = off_marker()?;
    let saved = if on { fs::remove_file(&marker) } else { fs::write(&marker, "") };
    st.sharing = on;
    if !on {
        st.pages.clear();
    }
    for session in st.targets.values().filter(|s| !s.is_empty()) {
        pause(pipe, session, !on);
    }
    update_headers(st, pipe);
    match saved {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("could not save the setting: {e}")),
        _ => Ok(()),
    }
}

fn pause(pipe: &Pipe, session: &str, paused: bool) {
    pipe.send(Some(session), "Runtime.evaluate", json!({ "expression": format!("window.__osbPaused={paused}") }));
}

pub fn update_headers(st: &State, pipe: &Pipe) {
    for (session, context) in &st.headers {
        let report = st.pages.get(session).map(|(v, _)| v);
        let info = json!({ "sharing": st.sharing, "read_at": st.read_at,
            "selected": report.map(|v| v["selection"]["total"].clone()),
            "detail": report.and_then(crate::context::headline).unwrap_or("Open a document to share it".into()),
            "ask": st.pending.as_ref().map(|(_, _, ask)| ask), "rules": st.gate.describe(), "style": st.style, "update": st.update.describe(), "busy": st.working, "hands": st.active.is_some(),
            "log": st.log.iter().rev().take(50).collect::<Vec<_>>() });
        pipe.send(Some(session), "Runtime.evaluate",
            json!({ "contextId": context, "expression": format!("__osbHeader({info})") }));
    }
}

fn allowed_hosts() -> Vec<String> {
    let mut hosts = vec!["onshape.com".to_string()];
    hosts.extend(std::env::var("VIBECAD_TEST_HOST")); // the mock page
    hosts
}

fn is_onshape(url: &str, hosts: &[String]) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else { return false };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or("").split(':').next().unwrap_or("");
    matches!(scheme, "https" | "http")
        && hosts.iter().any(|h| host == h || host.ends_with(&format!(".{h}")))
}

pub fn request(cmd: &str) -> Result<Value, String> {
    request_within(cmd, Duration::from_millis(1000))
}

pub fn request_within(cmd: &str, limit: Duration) -> Result<Value, String> {
    let not_running = |_| "vibeCAD is not running. Start it with: vibecad start".to_string();
    let mut s = Stream::connect(socket_path()?).map_err(not_running)?;
    let limit = Some(limit);
    s.set_read_timeout(limit).and(s.set_write_timeout(limit)).map_err(|e| e.to_string())?;
    writeln!(s, "{cmd}").map_err(|e| e.to_string())?;
    let mut line = String::new();
    BufReader::new(s).read_line(&mut line).map_err(|e| format!("bridge did not answer: {e}"))?;
    serde_json::from_str(&line).map_err(|e| format!("bad answer from bridge: {e}"))
}

pub fn start(url: Option<&str>) -> Result<(), String> {
    let hosts = allowed_hosts();
    let url = url.unwrap_or(HOME);
    if !is_onshape(url, &hosts) {
        return Err(format!("not an Onshape address: {url}"));
    }
    if request("ping").is_ok() {
        return browser::open_window(&profile_path()?, url).map_err(|e| format!("cannot open a window: {e}"));
    }
    if std::env::var_os("VIBECAD_PROFILE").is_none() {
        crate::moved::adopt()?;
    }
    let (socket, profile) = (socket_path()?, profile_path()?);
    private_dir(socket.parent().unwrap())?;
    private_dir(&profile)?;
    let _ = fs::remove_file(&socket); // left over from a crash: nothing answered above
    let listener = Listener::bind(&socket).map_err(|e| format!("cannot open socket: {e}"))?;
    platform::private_socket(&socket).map_err(|e| e.to_string())?;

    let (mut child, pipe, messages) =
        browser::launch(&profile, url).map_err(|e| format!("cannot start Chromium: {e}"))?;
    let pipe = Arc::new(pipe);
    let state = Arc::new(Mutex::new(State { sharing: !off_marker()?.exists(), gate: Gate::load()?, style: crate::style::load(), update: crate::update::Update::load(), ..State::default() }));

    let (s, p) = (state.clone(), pipe.clone());
    let turn = Arc::new(Mutex::new(()));
    std::thread::spawn(move || {
        for client in listener.incoming().flatten() {
            let (s, p, t) = (s.clone(), p.clone(), turn.clone());
            std::thread::spawn(move || answer(client, &s, &t, &p));
        }
    });

    if let Err(e) = crate::levels::prepare() {
        eprintln!("The rules for agents could not be prepared: {e}");
    }
    let terminal = Terminal::new(pipe.clone(), profile.parent().unwrap().to_path_buf(), HEADER_WORLD);
    let (s, p, pid) = (state.clone(), pipe.clone(), child.id());
    std::thread::spawn(move || crate::style::watch(s, p, pid));
    let (s, p) = (state.clone(), pipe.clone());
    std::thread::spawn(move || crate::update::watch(s, p));
    let hosts_json = json!(hosts).to_string();
    let scripts = [ADAPTER, HEADER, TOOLS].map(|s| s.replace("// __OSB_MORE__", MORE_TOOLS).replace("__OSB_PENDING__", if crate::tools::try_pending() { "true" } else { "false" }).replace("__OSB_HOSTS__", &hosts_json).replace("__OSB_TERMINAL_CSS__", &json!(TERMINAL_CSS).to_string()));
    pipe.send(None, "Target.setDiscoverTargets", json!({ "discover": true }));
    for msg in messages {
        if !pipe.resolve(&msg) {
            terminal.browser_event(&msg);
            handle(&msg, &state, &pipe, &scripts, &hosts, &terminal);
        }
    }
    terminal.shutdown();
    let _ = child.wait();
    let _ = fs::remove_file(&socket);
    let restart = state.lock().unwrap().update.restart;
    if restart { crate::update::reopen() } else { Ok(()) }
}

fn handle(msg: &Value, state: &Arc<Mutex<State>>, pipe: &Arc<Pipe>, scripts: &[String; 3], hosts: &[String], terminal: &Arc<Terminal>) {
    let p = &msg["params"];
    let text = |v: &Value| v.as_str().unwrap_or("").to_string();
    match msg["method"].as_str() {
        Some("Target.targetCreated" | "Target.targetInfoChanged") => {
            let info = &p["targetInfo"];
            let id = text(&info["targetId"]);
            let ours = info["type"] == "page" && is_onshape(info["url"].as_str().unwrap_or(""), hosts);
            let mut st = state.lock().unwrap();
            match (ours, st.targets.get(&id).cloned()) {
                (true, None) => {
                    st.targets.insert(id.clone(), String::new());
                    pipe.send(None, "Target.attachToTarget", json!({ "targetId": id, "flatten": true }));
                }
                // Left Onshape, for example to an external sign-in page: let go of it.
                (false, Some(session)) if !session.is_empty() => {
                    st.targets.remove(&id);
                    st.pages.remove(&session);
                    st.headers.remove(&session);
                    pipe.send(None, "Target.detachFromTarget", json!({ "sessionId": session }));
                }
                _ => {}
            }
        }
        Some("Target.attachedToTarget") => {
            let session = text(&p["sessionId"]);
            state.lock().unwrap().targets.insert(text(&p["targetInfo"]["targetId"]), session.clone());
            let s = Some(session.as_str());
            pipe.send(s, "Runtime.enable", json!({}));
            pipe.send(s, "Page.enable", json!({}));
            pipe.send(s, "Runtime.addBinding", json!({ "name": BINDING }));
            pipe.send(s, "Runtime.addBinding", json!({ "name": CONTROL, "executionContextName": HEADER_WORLD }));
            pipe.send(s, "Runtime.addBinding", json!({ "name": INPUT }));
            let [adapter, header, tools] = scripts;
            // First, so it can tell the others that the page is about to load again.
            pipe.send(s, "Page.addScriptToEvaluateOnNewDocument",
                json!({ "source": header, "worldName": HEADER_WORLD, "runImmediately": true }));
            pipe.send(s, "Page.addScriptToEvaluateOnNewDocument", json!({ "source": tools, "runImmediately": true }));
            pipe.send(s, "Page.addScriptToEvaluateOnNewDocument", json!({ "source": adapter, "runImmediately": true }));
        }
        Some("Runtime.bindingCalled") if p["name"] == BINDING => {
            if let Ok(report) = serde_json::from_str::<Value>(p["payload"].as_str().unwrap_or("")) {
                let session = text(&msg["sessionId"]);
                let mut st = state.lock().unwrap();
                if !st.targets.values().any(|s| *s == session) {
                    return;
                }
                if !st.sharing {
                    pause(pipe, &session, true);
                    return;
                }
                accept(&mut st, pipe, session, report);
            }
        }
        Some("Runtime.bindingCalled") if p["name"] == INPUT => {
            let session = text(&msg["sessionId"]);
            let active = state.lock().unwrap().active.clone().filter(|(s, _)| *s == session);
            if let (Some((_, scale)), Ok(payload)) = (active, serde_json::from_str::<Value>(p["payload"].as_str().unwrap_or(""))) {
                let pipe = pipe.clone();
                std::thread::spawn(move || crate::tools::input(&session, scale, &payload, &pipe));
            }
        }
        Some("Runtime.bindingCalled") if p["name"] == CONTROL => {
            let request = p["payload"].as_str().and_then(|s| s.strip_prefix("terminal ")).and_then(|s| serde_json::from_str::<Value>(s).ok());
            if request.as_ref().is_some_and(|r| terminal.typed(r)) {
                return;
            }
            let mut st = state.lock().unwrap();
            match p["payload"].as_str() {
                Some(json) if json.starts_with('{') => {
                    let msg: Value = serde_json::from_str(json).unwrap_or_default();
                    let done = if msg["do"] == "update" {
                        profile_path().and_then(|p| crate::update::control(&msg, &mut st, state, pipe, p.with_file_name("update")))
                    } else {
                        crate::tools::control(&msg, &mut st)
                    };
                    if let Err(e) = done {
                        eprintln!("{e}");
                    }
                    update_headers(&st, pipe);
                }
                Some("hello") => {
                    if let Some(context) = p["executionContextId"].as_i64() {
                        st.headers.insert(text(&msg["sessionId"]), context);
                        update_headers(&st, pipe);
                    }
                }
                Some(c @ ("share_on" | "share_off")) => {
                    if let Err(e) = set_sharing(&mut st, pipe, c == "share_on") {
                        eprintln!("{e}");
                    }
                }
                Some(_) if request.is_some() => {
                    let mut now = current(&st);
                    now["sharing"] = json!(st.sharing);
                    let context = p["executionContextId"].as_i64().unwrap_or(0);
                    if terminal.control(&text(&msg["sessionId"]), context, &request.unwrap(), &now) {
                        st.read_at = Some(now_ms());
                        update_headers(&st, pipe);
                    }
                }
                _ => {}
            }
        }
        // A reload: the old report no longer describes the page.
        Some("Page.frameNavigated") if p["frame"]["parentId"].is_null() => {
            let session = text(&msg["sessionId"]);
            state.lock().unwrap().pages.remove(&session);
        }
        Some("Target.detachedFromTarget") => {
            let session = text(&p["sessionId"]);
            let mut st = state.lock().unwrap();
            st.pages.remove(&session);
            st.headers.remove(&session);
            st.targets.retain(|_, s| *s != session);
        }
        Some("Target.targetDestroyed") => {
            state.lock().unwrap().targets.remove(&text(&p["targetId"]));
        }
        _ => {}
    }
}

/// Takes in what a page says about itself. Reports come on their own and with tool answers, by two routes, so
/// one can arrive after a newer one. That one is ignored.
pub fn accept(st: &mut State, pipe: &Pipe, session: String, report: Value) {
    if !st.sharing || !st.targets.values().any(|s| *s == session) {
        return;
    }
    let old = st.pages.get(&session).map(|(v, _)| v);
    if old.is_some_and(|o| order(&report) < order(o)) {
        return;
    }
    let changed = old.and_then(crate::context::headline) != crate::context::headline(&report);
    let key = |v: &Value| (v["target"].clone(), v["model_rev"].clone());
    if old.map(key) != Some(key(&report)) {
        st.revision += 1;
    }
    st.pages.insert(session, (report, now_ms()));
    if changed {
        update_headers(st, pipe);
    }
}

/// When the page was loaded, then the number of its report.
fn order(report: &Value) -> (f64, f64) {
    let n = |i: usize| report["order"][i].as_f64().unwrap_or(0.0);
    (n(0), n(1))
}

pub fn current(st: &State) -> Value {
    if !st.sharing {
        return json!({ "available": false, "reason": "The user turned vibeCAD off. They can turn it on with the switch at the top of the Onshape window." });
    }
    // The page you used last is the one the agent sees.
    let page = st
        .pages
        .values()
        .filter(|(v, _)| v["target"].is_object())
        .max_by_key(|(v, _)| v["focused_at"].as_u64().unwrap_or(0));
    let Some((report, at)) = page else {
        return json!({ "available": false, "reason": "No Onshape document tab is open in the vibeCAD window." });
    };
    let age = now_ms().saturating_sub(*at);
    if age > STALE_MS {
        return json!({ "available": false, "reason": format!("The Onshape page has not reported for {} s.", age / 1000) });
    }
    let mut out = json!({ "available": true, "revision": st.revision, "report_age_ms": age,
        "delivery_ms": at.saturating_sub(report["sent_at"].as_u64().unwrap_or(*at)) });
    for (k, v) in report.as_object().into_iter().flatten() {
        out[k] = v.clone();
    }
    out
}

/// Session of the page you used last.
pub fn front_session(st: &State) -> Option<String> {
    let live = st.pages.iter().filter(|(_, (v, _))| v["target"].is_object());
    live.max_by_key(|(_, (v, _))| v["focused_at"].as_u64().unwrap_or(0)).map(|(s, _)| s.clone())
}

/// For developing vibeCAD: runs a script in the page. It skips the permission gate, so it only
/// exists when the user starts vibeCAD with VIBECAD_DEV set.
fn dev_eval(script: &str, state: &Mutex<State>, pipe: &Pipe) -> Value {
    if std::env::var_os("VIBECAD_DEV").is_none() {
        return json!({ "error": "unknown command" });
    }
    let script: String = serde_json::from_str(script).unwrap_or_default();
    let Some(session) = front_session(&state.lock().unwrap()) else { return json!({ "error": "no page" }) };
    match crate::tools::active(state, &session, pipe, true, || pipe.eval(&session, None, &script, Duration::from_secs(50))) {
        Ok(v) => json!({ "value": v }),
        Err(e) => json!({ "error": e }),
    }
}

pub fn testing() -> bool {
    std::env::var_os("VIBECAD_TEST_HOST").is_some()
}

/// Lets the end-to-end tests press a header button with a real click. Only with the mock page.
fn test_press_text(label: &str, state: &Mutex<State>, pipe: &Pipe) -> Value {
    let Some((session, context)) = state.lock().unwrap().headers.iter().next().map(|(s, c)| (s.clone(), *c)) else { return json!({ "ok": false }) };
    let at = pipe.eval(&session, Some(context), &format!("__osbFind({})", json!(label)), Duration::from_secs(3)).unwrap_or_default();
    if at.is_null() {
        return json!({ "ok": false });
    }
    for kind in ["mousePressed", "mouseReleased"] {
        let click = json!({ "type": kind, "x": at["x"], "y": at["y"], "button": "left", "clickCount": 1 });
        let _ = pipe.call(Some(&session), "Input.dispatchMouseEvent", click, Duration::from_secs(3));
    }
    json!({ "ok": true })
}

/// Lets the end-to-end test press real keys and see the window. Only with the mock page.
fn test_cdp(call: &str, state: &Mutex<State>, pipe: &Pipe) -> Value {
    if !testing() && std::env::var_os("VIBECAD_DEV").is_none() {
        return json!({ "error": "unknown command" });
    }
    let call: Value = serde_json::from_str(call).unwrap_or_default();
    let session = state.lock().unwrap().headers.keys().next().cloned();
    match pipe.call(session.as_deref(), call["method"].as_str().unwrap_or(""), call["params"].clone(), Duration::from_secs(10)) {
        Ok(v) => json!({ "result": v }),
        Err(e) => json!({ "error": e }),
    }
}

fn answer(client: Stream, state: &Mutex<State>, turn: &Mutex<()>, pipe: &Pipe) {
    let _ = client.set_read_timeout(Some(Duration::from_secs(1)));
    let mut line = String::new();
    if BufReader::new(&client).read_line(&mut line).is_err() {
        return;
    }
    let reply = if let Some(script) = line.trim().strip_prefix("dev_eval ") {
        dev_eval(script, state, pipe)
    } else if let Some(label) = line.trim().strip_prefix("test_press_text ").filter(|_| testing()) {
        test_press_text(label, state, pipe)
    } else if let Some(call) = line.trim().strip_prefix("tool ") {
        match serde_json::from_str(call) {
            Ok(call) => crate::tools::run(&call, state, turn, pipe),
            Err(e) => json!({ "error": e.to_string() }),
        }
    } else if let Some(call) = line.trim().strip_prefix("test_cdp ") {
        test_cdp(call, state, pipe)
    } else {
        let mut st = state.lock().unwrap();
        match line.trim() {
            "ping" => json!({ "ok": true }),
            "state" => current(&st),
            "context" => {
                let now = current(&st);
                if now["available"] == true {
                    st.read_at = Some(now_ms());
                    update_headers(&st, pipe);
                }
                now
            }
            c @ ("share_on" | "share_off") => match set_sharing(&mut st, pipe, c == "share_on") {
                Ok(()) => json!({ "sharing": st.sharing }),
                Err(e) => json!({ "sharing": st.sharing, "warning": e }),
            },
            // Lets the end-to-end test press the real switch. Only with the mock page.
            c if c.starts_with("test_press ") && testing() => {
                let at: Vec<f64> = c.split(' ').skip(1).filter_map(|n| n.parse().ok()).collect();
                for session in st.headers.keys() {
                    for kind in ["mousePressed", "mouseReleased"] {
                        pipe.send(Some(session), "Input.dispatchMouseEvent",
                            json!({ "type": kind, "x": at.first(), "y": at.get(1), "button": "left", "clickCount": 1 }));
                    }
                }
                json!({ "ok": true })
            }
            "stop" => {
                pipe.send(None, "Browser.close", json!({}));
                json!({ "stopping": true })
            }
            _ => json!({ "error": "unknown command" }),
        }
    };
    let _ = writeln!(&client, "{reply}");
}

#[cfg(test)]
mod tests {
    use super::is_onshape;

    #[test]
    fn only_onshape_addresses_match() {
        let h = vec!["onshape.com".to_string()];
        for ok in ["https://cad.onshape.com/documents", "https://acme.onshape.com/x", "https://onshape.com"] {
            assert!(is_onshape(ok, &h), "{ok}");
        }
        for bad in [
            "https://evilonshape.com/", "https://onshape.com.evil.io/", "https://evil.io/?u=onshape.com",
            "https://onshape.com@evil.io/", "https://accounts.google.com/", "file:///onshape.com", "about:blank",
        ] {
            assert!(!is_onshape(bad, &h), "{bad}");
        }
    }
}
