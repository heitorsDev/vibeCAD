//! Linux: Unix sockets, descriptors 3 and 4 for the browser, and a kernel pseudo-terminal.
use serde_json::Value;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub use std::os::unix::net::{UnixListener as Listener, UnixStream as Stream};

pub fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// Holds the socket. Cleared when you sign out.
pub fn runtime_base() -> Result<PathBuf, String> {
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).ok_or("XDG_RUNTIME_DIR is not set".into())
}

pub fn data_dir() -> Result<PathBuf, String> {
    Ok(home().ok_or("HOME is not set")?.join(".local/share/vibecad"))
}

pub fn private_dir(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

pub fn private_socket(path: &Path) -> io::Result<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
}

pub fn wallpapers() -> Vec<PathBuf> {
    [".local/state/omarchy/current/background", ".config/omarchy/current/background"].iter().filter_map(|p| Some(home()?.join(p))).collect()
}

/// Asks Hyprland over its own socket. None on other desktops.
pub fn hyprland(question: &str) -> Option<Value> {
    let dir = PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR")?).join("hypr").join(std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE")?);
    let mut s = Stream::connect(dir.join(".socket.sock")).ok()?;
    s.set_read_timeout(Some(Duration::from_millis(500))).ok()?;
    s.write_all(question.as_bytes()).ok()?;
    let mut text = String::new();
    s.read_to_string(&mut text).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn notification(text: &str) -> Command {
    let mut c = Command::new("notify-send");
    c.args(["--app-name=vibeCAD", "vibeCAD", text]);
    c
}

/// Only Windows opens a console for a program started from the desktop.
pub fn leave_own_console() -> bool {
    false
}

pub fn alert(_: &str) {}

/// Distributions name it differently. Chrome works the same way.
pub fn browser() -> PathBuf {
    let names = ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"];
    let path = std::env::var_os("PATH").unwrap_or_default();
    names.iter().find(|n| std::env::split_paths(&path).any(|d| runnable(&d.join(n)))).unwrap_or(&names[0]).into()
}

/// A pipe whose descriptors are above 10, so placing them on 3 and 4 cannot clash.
fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0; 2];
    let high = |fd: i32| unsafe {
        let n = libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 10);
        let err = io::Error::last_os_error();
        libc::close(fd);
        if n < 0 { Err(err) } else { Ok(OwnedFd::from_raw_fd(n)) }
    };
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((high(fds[0])?, high(fds[1])?))
}

/// Starts the browser with its debugging pipe: what we write to, and what we read from.
pub fn spawn_browser(mut cmd: Command) -> io::Result<(Child, File, File)> {
    let (child_in, ours_out) = pipe()?;
    let (ours_in, child_out) = pipe()?;
    let (r, w) = (child_in.as_raw_fd(), child_out.as_raw_fd());
    unsafe {
        cmd.pre_exec(move || {
            if libc::dup2(r, 3) < 0 || libc::dup2(w, 4) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok((cmd.spawn()?, File::from(ours_out), File::from(ours_in)))
}

pub fn runnable(p: &Path) -> bool {
    p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Where a program can be in a folder.
pub fn program_files(dir: &Path, name: &str) -> Vec<PathBuf> {
    vec![dir.join(name)]
}

/// Folders an app launcher often leaves out of PATH.
pub fn usual_folders() -> Vec<PathBuf> {
    let at_home = [".local/bin", ".local/share/mise/shims", ".bun/bin", ".npm-global/bin"];
    at_home.iter().filter_map(|d| Some(home()?.join(d))).chain([PathBuf::from("/usr/local/bin")]).collect()
}

pub fn command(program: &Path) -> Result<Command, String> {
    Ok(Command::new(program))
}

/// What a release has for this system.
pub const PACKAGE: &str = "vibecad-linux-x86_64.tar.gz";

pub fn curl() -> Command {
    Command::new("curl")
}

/// Where install.sh puts the program.
pub fn installed() -> Option<PathBuf> {
    Some(home()?.join(".local/bin/vibecad")).filter(|p| runnable(p))
}

/// Installs a downloaded release with its own installer. The running program keeps its old file.
pub fn install(package: &Path, dir: &Path) -> Result<(), String> {
    crate::update::run(Command::new("tar").arg("-xzf").arg(package).arg("-C").arg(dir))?;
    crate::update::run(Command::new("bash").arg(dir.join("vibecad/install.sh"))).map(|_| ())
}

/// Lets the program outlive the terminal that vibeCAD was started from.
pub fn detach(cmd: &mut Command) {
    cmd.process_group(0);
}

/// A program in a pseudo-terminal.
pub struct Pty {
    /// Also the process group.
    pid: i32,
    screen: File,
    child: Mutex<Child>,
}

fn open_pty() -> io::Result<(File, File)> {
    let (mut ours, mut theirs) = (0, 0);
    let none = std::ptr::null_mut();
    if unsafe { libc::openpty(&mut ours, &mut theirs, none, none as *mut _, none as *mut _) } < 0 {
        return Err(io::Error::last_os_error());
    }
    unsafe {
        libc::fcntl(ours, libc::F_SETFD, libc::FD_CLOEXEC);
        libc::fcntl(theirs, libc::F_SETFD, libc::FD_CLOEXEC);
        Ok((File::from_raw_fd(ours), File::from_raw_fd(theirs)))
    }
}

fn set_size(screen: &File, (cols, rows): (u16, u16)) {
    let size = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
    unsafe { libc::ioctl(screen.as_raw_fd(), libc::TIOCSWINSZ, &size) };
}

impl Pty {
    /// Also returns the keyboard to write to and the output to read.
    /// The kernel ends the program if the thread that started it ends, so that thread must stay.
    pub fn start(mut cmd: Command, size: (u16, u16)) -> io::Result<(Arc<Pty>, File, File)> {
        let (screen, theirs) = open_pty()?;
        set_size(&screen, size);
        let side = || theirs.try_clone().map(Stdio::from);
        cmd.stdin(side()?).stdout(side()?).stderr(side()?);
        let parent = std::process::id() as i32;
        unsafe {
            cmd.pre_exec(move || {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGHUP);
                if libc::getppid() != parent {
                    return Err(io::Error::other("vibeCAD closed"));
                }
                if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let (keyboard, output) = (screen.try_clone()?, screen.try_clone()?);
        // Our copies of the program's side close here, so the output ends when the program does.
        let child = cmd.spawn()?;
        Ok((Arc::new(Pty { pid: child.id() as i32, screen, child: Mutex::new(child) }), keyboard, output))
    }

    pub fn id(&self) -> u32 {
        self.pid as u32
    }

    pub fn resize(&self, size: (u16, u16)) {
        set_size(&self.screen, size);
    }

    /// Asks the program to end, as closing a terminal window does.
    pub fn hang_up(&self) {
        unsafe { libc::kill(-self.pid, libc::SIGHUP) };
    }

    pub fn kill(&self) {
        unsafe { libc::kill(-self.pid, libc::SIGKILL) };
    }

    /// Waits without reaping, so the process group number cannot be reused before the last signal.
    pub fn wait(&self) {
        unsafe {
            let mut info = std::mem::zeroed();
            libc::waitid(libc::P_PID, self.pid as u32, &mut info, libc::WEXITED | libc::WNOWAIT);
        }
    }

    /// Ends anything the program left behind. Nothing may signal it after this.
    pub fn finish(&self) -> io::Result<ExitStatus> {
        self.kill();
        self.child.lock().unwrap().wait()
    }
}
