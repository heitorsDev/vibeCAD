//! The tools agents can call, and how one call runs: check, ask you, apply, log.
use crate::browser::Pipe;
use crate::daemon::{accept, current, front_session, now_ms, update_headers, State};
use crate::gate::{Decision, Gate, Mode, Request, Rules};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::{mpsc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

const READ_LIMIT: Duration = Duration::from_secs(45);
const EDIT_LIMIT: Duration = Duration::from_secs(150);
const ANSWER_LIMIT: Duration = Duration::from_secs(180);
const LOG_SIZE: usize = 200;

/// Definitions shown to agents, from tools.json. "x" says how vibeCAD treats the tool:
/// read (never asks), show (changes only the view or selection) or edit (goes through the gate).
/// "pending" tools have not run in real Onshape yet. Agents neither see nor reach them.
pub fn definitions() -> Value {
    let all = every_tool();
    let on = |v: &Value| v["pending"] != true || try_pending();
    let mut shown: Vec<Value> = all.as_array().into_iter().flatten().filter(|t| on(t)).cloned().collect();
    for t in &mut shown {
        if let Some(args) = t["args"].as_object_mut() {
            args.retain(|_, a| on(a));
            args.values_mut().filter_map(Value::as_object_mut).for_each(|a| drop(a.shift_remove("pending")));
        }
    }
    shown.into()
}

fn every_tool() -> Value {
    serde_json::from_str(include_str!("tools.json")).expect("tools.json is checked by a test")
}

pub fn pending() -> Vec<String> {
    every_tool().as_array().into_iter().flatten().filter(|t| t["pending"] == true).filter_map(|t| t["name"].as_str().map(str::to_string)).collect()
}

/// Developers and the tests can run pending tools. The permission gate still applies.
pub fn try_pending() -> bool {
    std::env::var_os("VIBECAD_DEV").is_some()
}

fn kind(name: &str) -> Option<String> {
    let all = definitions();
    let tool = all.as_array()?.iter().find(|t| t["name"] == name)?;
    tool["x"].as_str().map(str::to_string)
}

fn fail(code: &str, message: impl Into<String>) -> Value {
    json!({ "ok": false, "error": { "code": code, "message": message.into() } })
}

/// CAD formats that Onshape can read. An agent may offer nothing else for upload, whatever the file is called.
const CAD_FILES: [&str; 27] = ["step", "stp", "iges", "igs", "x_t", "x_b", "xmt_txt", "xmt_bin", "sldprt", "sldasm", "stl", "obj", "3mf", "gltf", "glb", "ipt", "iam", "prt", "asm",
    "catpart", "catproduct", "cgr", "sat", "sab", "jt", "3dm", "par"];

/// A file on this computer that an agent wants to bring into the document.
struct Upload {
    path: String,
    folder: String,
    /// What the page is told: it can check that it got the approved file.
    about: Value,
}

impl Upload {
    fn find(path: &str) -> Result<Upload, (&'static str, String)> {
        let p = Path::new(path);
        if !p.is_absolute() {
            return Err(("INVALID_PARAMETER", "path must be the full path of a file on this computer".into()));
        }
        // Follows links, so that a link called part.step cannot stand for another kind of file.
        let real = p.canonicalize().map_err(|_| ("NOT_FOUND", format!("There is no file {path}")))?;
        let cad = |p: &Path| p.extension().and_then(|e| e.to_str()).is_some_and(|e| CAD_FILES.contains(&e.to_lowercase().as_str()));
        if !cad(p) || !cad(&real) {
            return Err(("UNSUPPORTED", format!("Only CAD files can be imported: {}", CAD_FILES.join(", "))));
        }
        let about = real.metadata().ok().filter(|m| m.is_file() && m.len() > 0).ok_or(("INVALID_PARAMETER", format!("{path} is empty or not a file")))?;
        let modified = about.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
        let folder = p.parent().map(|d| d.display().to_string()).unwrap_or_default();
        let name = p.file_name().unwrap_or_default().to_string_lossy();
        Ok(Upload { path: path.into(), folder, about: json!({ "name": name, "size": about.len(), "modified": modified }) })
    }

    /// The browser reads the file itself, so its size does not matter here.
    fn hand_over(&self, session: &str, pipe: &Pipe) -> Result<(), String> {
        let limit = Duration::from_secs(10);
        let input = pipe.call(Some(session), "Runtime.evaluate", json!({ "expression": "window.__osb.fileInput()" }), limit)?;
        let id = input["result"]["objectId"].as_str().ok_or("the page did not answer")?;
        pipe.call(Some(session), "DOM.setFileInputFiles", json!({ "files": [self.path], "objectId": id }), limit).map(|_| ())
    }
}

pub struct Answer {
    pub choice: String,
    pub note: String,
}

/// Runs one call. `turn` lets edits run one at a time.
pub fn run(call: &Value, state: &Mutex<State>, turn: &Mutex<()>, pipe: &Pipe) -> Value {
    let mut call = call.clone();
    let name = call["tool"].as_str().unwrap_or("").to_string();
    let name = name.as_str();
    if !try_pending() && pending().iter().any(|p| p == name) {
        return fail("UNSUPPORTED", format!("{name} is built, but has not been checked in real Onshape yet, so it is off. Give the user the manual steps."));
    }
    let Some(kind) = kind(name) else { return fail("UNSUPPORTED", format!("There is no tool named {name}")) };
    let session = {
        let mut st = state.lock().unwrap();
        let now = current(&st);
        if now["available"] != true {
            return fail("UNAVAILABLE", now["reason"].as_str().unwrap_or("Onshape is not available"));
        }
        st.read_at = Some(now_ms());
        update_headers(&st, pipe);
        front_session(&st).unwrap_or_default()
    };
    // Undoing runs the logged opposite of the change as an ordinary edit.
    let mut page_tool = name.to_string();
    let mut page_args = call["args"].clone();
    if name == "undo_change" {
        let st = state.lock().unwrap();
        let Some(entry) = st.log.iter().find(|e| e["id"] == call["args"]["change_id"]) else {
            return fail("NOT_FOUND", "There is no such change in this session's log");
        };
        if entry["undone"] == true {
            return fail("NOT_FOUND", "That change was already undone");
        }
        if entry["undo"].is_null() {
            return fail("UNSUPPORTED", "vibeCAD cannot revert that change. The user can press Ctrl+Z in Onshape.");
        }
        page_tool = entry["undo"]["tool"].as_str().unwrap_or("").to_string();
        page_args = entry["undo"]["args"].clone();
    }
    if !page_args.is_object() {
        page_args = json!({});
        call["args"] = json!({});
    }
    let upload = if page_tool == "import_file" {
        match Upload::find(page_args["path"].as_str().unwrap_or("")) {
            Ok(u) => {
                page_args.as_object_mut().unwrap().shift_remove("path");
                page_args["file"] = u.about.clone();
                Some(u)
            }
            Err((code, why)) => return fail(code, why),
        }
    } else {
        None
    };
    let file_tool = crate::levels::handles(&page_tool);
    let in_page = |method: &str, limit: Duration| {
        if let (Some(u), "apply") = (&upload, method) {
            if let Err(e) = u.hand_over(&session, pipe) {
                let mut out = fail("BRIDGE_ERROR", format!("The file could not be given to Onshape: {e}"));
                out["error"]["applied"] = json!(false);
                return out;
            }
        }
        if file_tool {
            let target = current(&state.lock().unwrap())["target"].clone();
            return crate::levels::run(method, &page_args, &target);
        }
        let script = format!("window.__osb.{method}({}, {page_args})", json!(page_tool));
        let mut out = pipe.eval(&session, None, &script, limit).unwrap_or_else(|e| fail("BRIDGE_ERROR", e));
        // Without this, the revision in the answer could be older than the change the tool just made.
        let report = out.as_object_mut().and_then(|o| o.shift_remove("page_report")).unwrap_or_default();
        if report["target"].is_object() {
            accept(&mut state.lock().unwrap(), pipe, session.clone(), report);
        }
        if let (Some(u), Some(change)) = (&upload, out["changes"].get_mut(0)) {
            change["from"] = json!(u.folder);
        }
        out
    };
    if kind == "read" {
        return with_revision(in_page("run", READ_LIMIT), state);
    }

    let _turn = match wait_turn(turn) {
        Some(t) => t,
        None => return fail("USER_BUSY", "Another change is still running or waiting for approval"),
    };
    if kind == "show" {
        let mut out = active(state, &session, pipe, USES_INPUT.contains(&page_tool.as_str()), || {
            let mut out = in_page("run", READ_LIMIT);
            if out["clip"].is_object() {
                let shot = json!({ "format": "png", "clip": out["clip"] });
                match pipe.call(Some(&session), "Page.captureScreenshot", shot, Duration::from_secs(15)) {
                    Ok(r) => out["image"] = r["data"].clone(),
                    Err(e) => return fail("BRIDGE_ERROR", e),
                }
            }
            out
        });
        if let Some(o) = out.as_object_mut() {
            o.shift_remove("clip");
        }
        return with_revision(out, state);
    }
    if kind == "pick" && state.lock().unwrap().gate.mode == Mode::Yolo {
        return fail("UNSUPPORTED", "The user turned questions off. Choose the best match yourself from query_geometry, and say what you chose.");
    }
    if kind == "pick" {
        let client = client_name(&call);
        let message: String = call["args"]["message"].as_str().unwrap_or("Select geometry").chars().take(200).collect();
        let asked = question(json!({ "kind": "pick", "client": client, "message": message }), state, pipe);
        return match asked {
            Some(a) if a.choice == "picked" => {
                let st = state.lock().unwrap();
                let now = current(&st);
                json!({ "ok": true, "selection": now["selection"], "note": a.note, "revision": st.revision })
            }
            Some(a) => fail("DENIED", format!("The user declined to pick. {}", a.note)),
            None => fail("DENIED", "The user did not answer in time"),
        };
    }
    let mut out = edit(&call, name, USES_INPUT.contains(&page_tool.as_str()), &session, state, pipe, &in_page);
    // Whatever failed before the change was sent, changed nothing.
    if out["error"].is_object() && out["error"]["applied"].is_null() {
        out["error"]["applied"] = json!(false);
    }
    out
}

fn client_name(call: &Value) -> String {
    call["client"].as_str().unwrap_or("An agent").chars().take(40).collect()
}

fn wait_turn(turn: &Mutex<()>) -> Option<MutexGuard<'_, ()>> {
    let end = Instant::now() + ANSWER_LIMIT;
    loop {
        match turn.try_lock() {
            Ok(g) => return Some(g),
            Err(TryLockError::Poisoned(g)) => return Some(g.into_inner()),
            Err(TryLockError::WouldBlock) if Instant::now() > end => return None,
            Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

/// The tools that still work Onshape's own controls with real keys and clicks, in page_ui.js.
const USES_INPUT: [&str; 4] = ["render_view", "write_featurescript", "open_tab", "manage_tab"];

/// Marks a tool as working. Only if it needs `input` may the page ask for keyboard and mouse input meanwhile, and
/// only then is the page laid out larger. For all others, the window stays as it is and the user can keep typing.
pub fn active<T>(state: &Mutex<State>, session: &str, pipe: &Pipe, input: bool, f: impl FnOnce() -> T) -> T {
    let limit = Duration::from_secs(5);
    let metrics = || pipe.call(Some(session), "Page.getLayoutMetrics", json!({}), limit).ok();
    let room = if input { metrics().and_then(|m| make_room(&m["cssLayoutViewport"])) } else { None };
    if let Some(size) = &room {
        let _ = pipe.call(Some(session), "Emulation.setDeviceMetricsOverride", size.clone(), limit);
        std::thread::sleep(Duration::from_millis(250));
    }
    let scale = room.as_ref().and_then(|r| r["scale"].as_f64()).unwrap_or(1.0);
    let mark = |active: Option<(String, f64)>| {
        let mut st = state.lock().unwrap();
        st.working = active.is_some();
        st.active = active.filter(|_| input);
        update_headers(&st, pipe);
    };
    mark(Some((session.to_string(), scale)));
    let out = f();
    mark(None);
    if room.is_some() {
        let _ = pipe.call(Some(session), "Emulation.clearDeviceMetricsOverride", json!({}), limit);
    }
    out
}

/// In a small window, Onshape's menus and dialogs do not fit. While a tool works, the page is laid
/// out larger and scaled down to the same space.
fn make_room(view: &Value) -> Option<Value> {
    let (w, h) = (view["clientWidth"].as_f64()?, view["clientHeight"].as_f64()?);
    let grow = (1200.0 / w).max(800.0 / h);
    (w > 0.0 && h > 0.0 && grow > 1.0).then(|| {
        json!({ "width": (w * grow).round(), "height": (h * grow).round(), "deviceScaleFactor": 0, "mobile": false, "scale": 1.0 / grow })
    })
}

fn with_revision(mut out: Value, state: &Mutex<State>) -> Value {
    if out.is_object() {
        out["revision"] = json!(state.lock().unwrap().revision);
    }
    out
}

fn edit(call: &Value, name: &str, input: bool, session: &str, state: &Mutex<State>, pipe: &Pipe, in_page: &dyn Fn(&str, Duration) -> Value) -> Value {
    let file_tool = crate::levels::handles(name);
    let stale = || {
        if file_tool {
            return None; // it does not touch the model, and the plan below is compared again
        }
        let now = state.lock().unwrap().revision;
        (call["args"]["revision"].as_u64() != Some(now)).then(|| {
            let mut e = fail("STALE_STATE", "The model or tab changed since you read it, or no revision was given. Read again, then reconsider.");
            e["error"]["current_revision"] = json!(now);
            e
        })
    };
    if let Some(e) = stale() {
        return e;
    }
    // The page checks the request and says exactly what would change. This changes nothing.
    let plan = in_page("plan", READ_LIMIT);
    if plan["ok"] != true {
        return with_revision(plan, state);
    }
    // The plan brought the page's latest state. Do not ask about a change that is already out of date.
    if let Some(e) = stale() {
        return e;
    }
    let texts = |v: &Value| -> Vec<String> { v.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_string)).collect() };
    let request = Request {
        tool: name.to_string(),
        subjects: if name == "undo_change" { vec![] } else { texts(&plan["subjects"]) },
        document: plan["document"].as_str().unwrap_or("").to_string(),
        always_ask: plan["always_ask"] == true && name != "undo_change",
    };
    let project = Rules { ask: texts(&call["project"]["ask"]), deny: texts(&call["project"]["deny"]), ..Rules::default() };
    let client = client_name(call);

    let decision = state.lock().unwrap().gate.decide(&request, &project);
    let preview = call["args"]["preview"] == true;
    let mut note = String::new();
    match decision {
        Decision::Deny(why) => return fail("DENIED", format!("Not run: {why}. Do not try another route to the same change.")),
        Decision::Preview => {
            return json!({ "ok": true, "applied": false, "plan": plan,
                "message": "Plan mode: nothing was changed. The user can change the mode in the Onshape header." })
        }
        Decision::Ask if !preview => match ask(&client, &request, &plan, state, pipe) {
            Err(e) => return e,
            Ok(n) => note = n,
        },
        _ => {}
    }
    // Approval covers this exact change, so check that nothing moved meanwhile.
    let again = in_page("plan", READ_LIMIT);
    if let Some(e) = stale() {
        return e;
    }
    if again["changes"] != plan["changes"] || again["document"] != plan["document"] {
        return fail("STALE_STATE", "The model changed while waiting. Nothing was edited. Read again, then ask again.");
    }
    let started = now_ms();
    let before = state.lock().unwrap().revision;
    let mut out = active(state, session, pipe, input, || in_page("apply", EDIT_LIMIT));
    out["took_ms"] = json!(now_ms() - started);
    // The page says whether anything was changed. No answer from the page means nobody knows.
    if out["ok"] != true && out["error"]["applied"].is_null() {
        out["error"]["applied"] = json!("unknown: read the model again before doing anything else");
    }
    // Calls that wait for their turn with the old revision must fail, even if Onshape announced no change.
    if !file_tool && out["applied"] != false && out["error"]["applied"] != false {
        let mut st = state.lock().unwrap();
        if st.revision == before {
            st.revision += 1;
        }
    }
    if !note.is_empty() {
        out["user_note"] = json!(note);
    }
    if out["ok"] == true && !preview {
        let mut st = state.lock().unwrap();
        st.changes += 1;
        let id = st.changes;
        out["change_id"] = json!(id);
        st.log.push(json!({ "id": id, "at": now_ms(), "client": client, "tool": request.tool, "document": request.document,
            "place": plan["place"], "changes": plan["changes"], "undo": out["undo"], "undone": false }));
        if name == "undo_change" {
            let undone = call["args"]["change_id"].clone();
            if let Some(e) = st.log.iter_mut().find(|e| e["id"] == undone) {
                e["undone"] = json!(true);
            }
        }
        if st.log.len() > LOG_SIZE {
            st.log.remove(0);
        }
        update_headers(&st, pipe);
    }
    if let Some(o) = out.as_object_mut() {
        o.shift_remove("undo");
    }
    with_revision(out, state)
}

/// Shows a card in the window and waits for a real click on it.
fn question(mut card: Value, state: &Mutex<State>, pipe: &Pipe) -> Option<Answer> {
    let card_text = format!("{} {}", card["client"].as_str().unwrap_or("An agent"), if card["kind"] == "pick" { "asks you to select something" } else { "wants to change the model" });
    let (tx, rx) = mpsc::channel();
    {
        let mut st = state.lock().unwrap();
        st.asks += 1;
        card["id"] = json!(st.asks);
        st.pending = Some((st.asks, tx, card));
        update_headers(&st, pipe);
    }
    notify(&card_text);
    let answer = rx.recv_timeout(ANSWER_LIMIT).ok();
    let mut st = state.lock().unwrap();
    st.pending = None;
    update_headers(&st, pipe);
    answer
}

/// A desktop notification. The window is never raised: that would take your focus and pointer.
fn notify(text: &str) {
    if std::env::var_os("VIBECAD_HEADLESS").is_none() {
        let quiet = std::process::Stdio::null;
        let note = crate::platform::notification(text)
            .stdin(quiet()).stdout(quiet()).stderr(quiet()).spawn();
        if let Ok(mut child) = note {
            std::thread::spawn(move || child.wait());
        }
    }
}

/// Asks you to approve a change.
fn ask(client: &str, r: &Request, plan: &Value, state: &Mutex<State>, pipe: &Pipe) -> Result<String, Value> {
    let rules = if r.always_ask { vec![] } else { Gate::rules_for(r) };
    let answer = question(json!({ "kind": "edit", "client": client, "tool": r.tool, "place": plan["place"], "changes": plan["changes"],
        "affects": plan["affects"], "rules": rules, "always_ask": r.always_ask }), state, pipe);
    let mut st = state.lock().unwrap();
    let out = match answer {
        None => Err(fail("DENIED", "The user did not answer in time, so nothing was changed. Do not repeat it unless they ask.")),
        Some(Answer { choice, note }) => match choice.as_str() {
            "once" => Ok(note),
            "session" if !r.always_ask => {
                st.gate.session.allow.extend(Gate::rules_for(r));
                Ok(note)
            }
            "always" if !r.always_ask => {
                let rules = Gate::rules_for(r);
                st.gate.user.allow.extend(rules);
                match st.gate.save() {
                    Ok(()) => Ok(note),
                    Err(e) => Ok(format!("{note} (the rule could not be saved: {e})")),
                }
            }
            _ => {
                let why = if note.is_empty() { String::new() } else { format!(" Their note: {note}") };
                Err(fail("DENIED", format!("The user denied this.{why} Do not try another route to the same change.")))
            }
        },
    };
    update_headers(&st, pipe);
    out
}

/// Clicks in the header arrive here as JSON. Page scripts cannot send them.
pub fn control(msg: &Value, st: &mut State) -> Result<(), String> {
    match msg["do"].as_str() {
        Some("answer") => {
            if let Some((id, tx, _)) = &st.pending {
                if msg["id"] == *id {
                    let text = |k: &str| msg[k].as_str().unwrap_or("").chars().take(500).collect();
                    let _ = tx.send(Answer { choice: text("choice"), note: text("note") });
                }
            }
            Ok(())
        }
        Some("mode") => {
            st.gate.mode = msg["mode"].as_str().and_then(Mode::parse).ok_or("unknown mode")?;
            st.gate.save()
        }
        Some("style") => crate::style::change(&mut st.style, msg),
        Some("forget_rule") => {
            let rule = msg["rule"].as_str().unwrap_or("");
            st.gate.user.allow.retain(|r| r != rule);
            st.gate.session.allow.retain(|r| r != rule);
            st.gate.save()
        }
        Some("confirm_rules") => {
            st.gate = Gate::confirm()?;
            Ok(())
        }
        _ => Err("unknown action".into()),
    }
}

/// Real keyboard and mouse input that a running tool asked for.
pub fn input(session: &str, scale: f64, payload: &Value, pipe: &Pipe) {
    let id = &payload["id"];
    let mut result = Ok(());
    for step in payload["steps"].as_array().into_iter().flatten() {
        result = one_input(session, scale, step, pipe);
        if result.is_err() {
            break;
        }
    }
    let error = result.err();
    pipe.send(Some(session), "Runtime.evaluate", json!({ "expression": format!("window.__osb.inputDone({id}, {})", json!(error)) }));
}

/// The header is this tall. Tools may never click it: that is where you approve things.
const HEADER_HEIGHT: f64 = 34.0;

fn one_input(session: &str, scale: f64, s: &Value, pipe: &Pipe) -> Result<(), String> {
    let limit = Duration::from_secs(5);
    let send = |method: &str, params: Value| pipe.call(Some(session), method, params, limit).map(|_| ());
    let mods = s["mods"].as_u64().unwrap_or(0);
    let mouse = |kind: &str, x: &Value, y: &Value, button: &str, count: u64| {
        let (Some(xx), Some(yy)) = (x.as_f64(), y.as_f64()) else { return Err("bad pointer position".to_string()) };
        if yy < HEADER_HEIGHT {
            return Err("tools cannot click the vibeCAD header".into());
        }
        let buttons = if kind == "mouseReleased" { 0 } else if button == "left" { 1 } else if button == "right" { 2 } else { 0 };
        send("Input.dispatchMouseEvent", json!({ "type": kind, "x": xx * scale, "y": yy * scale, "button": button, "buttons": buttons,
            "clickCount": count, "modifiers": mods }))
    };
    let (x, y) = (&s["x"], &s["y"]);
    let button = s["button"].as_str().unwrap_or("left");
    match s["k"].as_str().unwrap_or("") {
        "move" => mouse("mouseMoved", x, y, "none", 0),
        "down" => mouse("mousePressed", x, y, button, 1),
        "up" => mouse("mouseReleased", x, y, button, 1),
        "drag" => mouse("mouseMoved", x, y, "left", 0),
        "click" => {
            mouse("mouseMoved", x, y, "none", 0)?;
            for n in 1..=s["count"].as_u64().unwrap_or(1).min(3) {
                mouse("mousePressed", x, y, button, n)?;
                mouse("mouseReleased", x, y, button, n)?;
            }
            Ok(())
        }
        "text" => send("Input.insertText", json!({ "text": s["text"] })),
        "key" => {
            let key = s["key"].as_str().ok_or("no key")?;
            let (code, number, text) = match key {
                "Enter" => ("Enter".to_string(), 13, "\r".to_string()),
                "Tab" => ("Tab".into(), 9, String::new()),
                "Escape" => ("Escape".into(), 27, String::new()),
                "Backspace" => ("Backspace".into(), 8, String::new()),
                "Delete" => ("Delete".into(), 46, String::new()),
                "ArrowDown" => ("ArrowDown".into(), 40, String::new()),
                "ArrowUp" => ("ArrowUp".into(), 38, String::new()),
                "Home" => ("Home".into(), 36, String::new()),
                "End" => ("End".into(), 35, String::new()),
                k if k.len() == 1 && k.as_bytes()[0].is_ascii_alphanumeric() => {
                    let up = k.to_uppercase();
                    let code = if k.as_bytes()[0].is_ascii_digit() { format!("Digit{k}") } else { format!("Key{up}") };
                    (code, up.as_bytes()[0] as i64, if mods & 7 == 0 { k.to_string() } else { String::new() })
                }
                _ => return Err(format!("key {key} is not supported")),
            };
            let mut down = json!({ "type": if text.is_empty() { "rawKeyDown" } else { "keyDown" }, "key": key, "code": code,
                "windowsVirtualKeyCode": number, "modifiers": mods });
            if !text.is_empty() {
                down["text"] = json!(text);
            }
            if mods == 2 && key == "a" {
                down["commands"] = json!(["selectAll"]);
            }
            send("Input.dispatchKeyEvent", down)?;
            send("Input.dispatchKeyEvent", json!({ "type": "keyUp", "key": key, "code": code, "windowsVirtualKeyCode": number, "modifiers": mods }))
        }
        other => Err(format!("unknown input {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tool_is_defined_properly() {
        for t in every_tool().as_array().unwrap() {
            let name = t["name"].as_str().unwrap();
            assert!(matches!(t["x"].as_str().unwrap(), "read" | "show" | "pick" | "edit"), "{name}");
            assert!(t["args"].is_object() && t["description"].as_str().unwrap().len() > 20, "{name}");
        }
    }

    /// Context, not buttons: only the file that is being phased out may work Onshape's interface.
    #[test]
    fn tools_do_not_click_or_type() {
        let calls = ["press(", "click(", "input(", "choose(", "menu(", "dispatchEvent", "execCommand", "__osbInput", ".focus("];
        for (file, text) in [("page.js", include_str!("page.js")), ("page_assembly.js", include_str!("page_assembly.js")), ("page_tabs.js", include_str!("page_tabs.js")), ("page_import.js", include_str!("page_import.js")),
            ("page_features.js", include_str!("page_features.js")), ("page_sketch.js", include_str!("page_sketch.js"))] {
            for (n, line) in text.lines().enumerate() {
                let code = line.split(" // ").next().unwrap();
                // A whole name, so that onNodeSuppress( is not taken for press(.
                let whole = |c: &str, at: usize| !c.starts_with(char::is_alphabetic) || !code[..at].ends_with(char::is_alphanumeric);
                assert!(calls.iter().all(|c| !code.match_indices(c).any(|(at, _)| whole(c, at))), "{file}:{} works the interface: {}", n + 1, line.trim());
            }
        }
    }

    #[test]
    fn only_cad_files_can_be_uploaded() {
        let dir = std::env::temp_dir().join(format!("vibecad-upload-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = |name: &str, text: &str| {
            let p = dir.join(name);
            std::fs::write(&p, text).unwrap();
            p.to_str().unwrap().to_string()
        };
        let (step, key) = (file("Servo 1.STEP", "ISO-10303-21;"), file("id_rsa", "secret"));
        let u = Upload::find(&step).ok().unwrap();
        assert!(u.about["name"] == "Servo 1.STEP" && u.about["size"] == 13 && u.about.get("path").is_none());
        assert!(Upload::find(&key).is_err() && Upload::find("servo.step").is_err() && Upload::find(&file("empty.stl", "")).is_err());
        assert!(Upload::find(dir.join("gone.step").to_str().unwrap()).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&key, dir.join("link.step")).unwrap();
            assert!(Upload::find(dir.join("link.step").to_str().unwrap()).is_err());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn unchecked_tools_are_hidden() {
        let shown = definitions();
        assert!(!pending().is_empty());
        assert!(pending().iter().all(|p| shown.as_array().unwrap().iter().all(|t| t["name"] != p.as_str())));
        assert!(shown.as_array().unwrap().iter().any(|t| t["name"] == "edit_feature"));
    }

    #[test]
    fn small_windows_get_room_and_large_ones_do_not() {
        let room = make_room(&json!({ "clientWidth": 600, "clientHeight": 400 })).unwrap();
        assert!(room["width"].as_f64().unwrap() >= 1200.0 && room["height"].as_f64().unwrap() >= 800.0);
        assert!(make_room(&json!({ "clientWidth": 1600, "clientHeight": 900 })).is_none());
    }
}
