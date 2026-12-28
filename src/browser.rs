//! Launches Chromium and talks to it over a private pipe (no open port).
use serde_json::{json, Value};
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

pub struct Pipe {
    out: Mutex<File>,
    next_id: AtomicU64,
}

impl Pipe {
    pub fn send(&self, session: Option<&str>, method: &str, params: Value) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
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

pub fn launch(profile: &Path, url: &str) -> std::io::Result<(Child, Pipe, Messages)> {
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
        Pipe { out: Mutex::new(File::from(ours_out)), next_id: AtomicU64::new(1) },
        Messages(BufReader::new(File::from(ours_in))),
    ))
}
