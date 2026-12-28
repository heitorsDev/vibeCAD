//! Launches Chromium and talks to it over a private pipe (no open port).
use serde_json::{json, Value};
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::collections::HashMap;
use std::sync::{mpsc, Mutex};
use std::time::Duration;

pub struct Pipe {
    out: Mutex<File>,
    next_id: AtomicU64,
    /// Calls waiting for the browser's answer.
    waiting: Mutex<HashMap<u64, mpsc::Sender<Value>>>,
}

impl Pipe {
    pub fn send(&self, session: Option<&str>, method: &str, params: Value) {
        self.write(self.next_id.fetch_add(1, Ordering::Relaxed), session, method, params);
    }

    /// Sends and waits for the answer. Never call this from the thread that reads messages.
    pub fn call(&self, session: Option<&str>, method: &str, params: Value, limit: Duration) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.waiting.lock().unwrap().insert(id, tx);
        self.write(id, session, method, params);
        let answer = rx.recv_timeout(limit);
        self.waiting.lock().unwrap().remove(&id);
        let answer = answer.map_err(|_| format!("{method}: no answer within {} s", limit.as_secs()))?;
        match answer["error"]["message"].as_str() {
            Some(e) => Err(format!("{method}: {e}")),
            None => Ok(answer["result"].clone()),
        }
    }

    /// Runs a script in the page, waits for its promise and returns its value.
    pub fn eval(&self, session: &str, context: Option<i64>, expression: &str, limit: Duration) -> Result<Value, String> {
        let mut params = json!({ "expression": expression, "awaitPromise": true, "returnByValue": true });
        if let Some(c) = context {
            params["contextId"] = json!(c);
        }
        let r = self.call(Some(session), "Runtime.evaluate", params, limit)?;
        match r.get("exceptionDetails") {
            Some(e) => Err(e["exception"]["description"].as_str().or(e["text"].as_str()).unwrap_or("script failed").to_string()),
            None => Ok(r["result"]["value"].clone()),
        }
    }

    /// Hands an answer to the call waiting for it. False if this is an event.
    pub fn resolve(&self, msg: &Value) -> bool {
        let Some(id) = msg["id"].as_u64() else { return false };
        if let Some(tx) = self.waiting.lock().unwrap().remove(&id) {
            let _ = tx.send(msg.clone());
        }
        true
    }

    fn write(&self, id: u64, session: Option<&str>, method: &str, params: Value) {
        let mut msg = json!({ "id": id, "method": method, "params": params });
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        let mut bytes = msg.to_string().into_bytes();
        bytes.push(0);
        // A failed write means the browser is gone; the reader sees that too.
        let _ = self.out.lock().unwrap().write_all(&bytes);
    }
}

pub struct Messages(BufReader<File>);

impl Iterator for Messages {
    type Item = Value;
    fn next(&mut self) -> Option<Value> {
        loop {
            let mut buf = Vec::new();
            if self.0.read_until(0, &mut buf).ok()? == 0 {
                return None;
            }
            buf.pop();
            if let Ok(v) = serde_json::from_slice(&buf) {
                return Some(v);
            }
        }
    }
}

/// A pipe whose descriptors are above 10, so placing them on 3 and 4 cannot clash.
fn pipe() -> std::io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0; 2];
    let high = |fd: i32| unsafe {
        let n = libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 10);
        let err = std::io::Error::last_os_error();
        libc::close(fd);
        if n < 0 { Err(err) } else { Ok(OwnedFd::from_raw_fd(n)) }
    };
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((high(fds[0])?, high(fds[1])?))
}

/// Chromium's "Continue where you left off": it keeps its own sign-in session between runs.
/// The bridge never sees that session.
fn keep_session(profile: &Path) -> std::io::Result<()> {
    let file = profile.join("Default/Preferences");
    let mut prefs: Value = match std::fs::read(&file) {
        // Unreadable preferences are Chromium's to repair, not ours to replace.
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(v @ Value::Object(_)) => v,
            _ => return Ok(()),
        },
        Err(_) => json!({}),
    };
    if prefs["session"]["restore_on_startup"] == 1 {
        return Ok(());
    }
    prefs["session"]["restore_on_startup"] = json!(1);
    std::fs::create_dir_all(file.parent().unwrap())?;
    let new = file.with_extension("bridge-new");
    std::fs::write(&new, prefs.to_string())?;
    std::fs::rename(new, file)
}

/// Opens one more window in the browser that is already running, so all windows share one sign-in.
pub fn open_window(profile: &Path, url: &str) -> std::io::Result<()> {
    let program = std::env::var("ONSHAPE_BRIDGE_CHROMIUM").unwrap_or_else(|_| "chromium".into());
    let mut cmd = Command::new(program);
    cmd.arg(format!("--user-data-dir={}", profile.display())).arg(format!("--app={url}"));
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|_| ())
}

pub fn launch(profile: &Path, url: &str) -> std::io::Result<(Child, Pipe, Messages)> {
    keep_session(profile)?;
    let (child_in, ours_out) = pipe()?;
    let (ours_in, child_out) = pipe()?;
    let (r, w) = (child_in.as_raw_fd(), child_out.as_raw_fd());

    let program = std::env::var("ONSHAPE_BRIDGE_CHROMIUM").unwrap_or_else(|_| "chromium".into());
    let mut cmd = Command::new(program);
    cmd.arg(format!("--user-data-dir={}", profile.display()))
        .arg(format!("--app={url}"))
        .args([
            "--class=onshape-bridge",
            "--remote-debugging-pipe",
            "--no-first-run",
            "--no-default-browser-check",
            // Keep context current while you are typing in another window.
            "--disable-background-timer-throttling",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            // Otherwise Wayland stops drawing a hidden window, and it then ignores all input.
            "--disable-frame-rate-limit",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if std::env::var_os("ONSHAPE_BRIDGE_HEADLESS").is_some() {
        cmd.arg("--headless=new");
    }
    unsafe {
        cmd.pre_exec(move || {
            if libc::dup2(r, 3) < 0 || libc::dup2(w, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = cmd.spawn()?;
    Ok((
        child,
        Pipe { out: Mutex::new(File::from(ours_out)), next_id: AtomicU64::new(1), waiting: Mutex::default() },
        Messages(BufReader::new(File::from(ours_in))),
    ))
}
