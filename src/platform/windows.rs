//! Windows: sockets in the user's own folder, inherited pipe handles for the browser, and ConPTY.
use serde_json::Value;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus};
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex};
use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT};
use windows_sys::Win32::System::Console::{ClosePseudoConsole, CreatePseudoConsole, FreeConsole, GetConsoleProcessList, ResizePseudoConsole, COORD, HPCON};
use windows_sys::Win32::System::JobObjects::*;
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::*;
use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR};

pub use uds_windows::{UnixListener as Listener, UnixStream as Stream};

pub fn home() -> Option<PathBuf> {
    std::env::home_dir()
}

fn local() -> Result<PathBuf, String> {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from).ok_or("LOCALAPPDATA is not set".into())
}

pub fn runtime_base() -> Result<PathBuf, String> {
    local()
}

pub fn data_dir() -> Result<PathBuf, String> {
    Ok(local()?.join("vibecad"))
}

/// Folders inside the user's profile are already closed to other users.
pub fn private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)
}

pub fn private_socket(_: &Path) -> io::Result<()> {
    Ok(())
}

pub fn wallpapers() -> Vec<PathBuf> {
    std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join(r"Microsoft\Windows\Themes\TranscodedWallpaper")).into_iter().collect()
}

pub fn hyprland(_: &str) -> Option<Value> {
    None
}

/// The text goes through a variable, so nothing in it is read as a script.
pub fn notification(text: &str) -> Command {
    const SCRIPT: &str = "$t = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]; \
        $x = $t::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); $n = $x.GetElementsByTagName('text'); \
        $null = $n.Item(0).AppendChild($x.CreateTextNode('vibeCAD')); $null = $n.Item(1).AppendChild($x.CreateTextNode($env:VIBECAD_NOTE)); \
        $t::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))";
    let mut c = Command::new("powershell.exe");
    c.args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT]).env("VIBECAD_NOTE", text).creation_flags(CREATE_NO_WINDOW);
    c
}

/// Opened from Explorer or a shortcut, the program gets a console of its own, which only shows
/// an empty window. Lets go of it, and says whether there was one.
pub fn leave_own_console() -> bool {
    let mut ids = [0u32; 2];
    unsafe { GetConsoleProcessList(ids.as_mut_ptr(), 2) == 1 && FreeConsole() != 0 }
}

/// For errors when there is no console to print them on.
pub fn alert(text: &str) {
    let (text, title) = (wide(OsStr::new(text)), wide(OsStr::new("vibeCAD")));
    unsafe { MessageBoxW(null_mut(), text.as_ptr(), title.as_ptr(), MB_ICONERROR) };
}

/// Chrome, or Edge, which every Windows has.
pub fn browser() -> PathBuf {
    let roots = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"].map(std::env::var_os);
    let places = [r"Chromium\Application\chrome.exe", r"Google\Chrome\Application\chrome.exe", r"Microsoft\Edge\Application\msedge.exe"];
    places.iter().flat_map(|p| roots.iter().flatten().map(move |r| Path::new(r).join(p))).find(|p| p.is_file()).unwrap_or_else(|| "chrome.exe".into())
}

fn check(ok: i32) -> io::Result<()> {
    if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

/// The reading and the writing end. Neither is inherited.
fn pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let (mut r, mut w) = (null_mut(), null_mut());
    unsafe {
        check(CreatePipe(&mut r, &mut w, null(), 0))?;
        Ok((OwnedHandle::from_raw_handle(r), OwnedHandle::from_raw_handle(w)))
    }
}

/// Starts the browser with its debugging pipe: what we write to, and what we read from.
pub fn spawn_browser(mut cmd: Command) -> io::Result<(Child, File, File)> {
    let (child_in, ours_out) = pipe()?;
    let (ours_in, child_out) = pipe()?;
    for h in [&child_in, &child_out] {
        check(unsafe { SetHandleInformation(h.as_raw_handle(), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) })?;
    }
    cmd.arg(format!("--remote-debugging-io-pipes={},{}", child_in.as_raw_handle() as usize, child_out.as_raw_handle() as usize));
    // Otherwise Edge can stay in the background after its window closes.
    cmd.arg("--disable-background-mode");
    // Windows guards the "Continue where you left off" preference against changes from outside, so ask here.
    cmd.arg("--restore-last-session");
    Ok((cmd.spawn()?, File::from(ours_out), File::from(ours_in)))
}

pub fn runnable(p: &Path) -> bool {
    p.is_file()
}

/// Where a program can be in a folder. npm installs a .cmd file.
pub fn program_files(dir: &Path, name: &str) -> Vec<PathBuf> {
    ["exe", "cmd"].map(|e| dir.join(name).with_extension(e)).to_vec()
}

/// Folders a shortcut often leaves out of PATH.
pub fn usual_folders() -> Vec<PathBuf> {
    let at_home = [r".local\bin", r".bun\bin", r"AppData\Roaming\npm", r"AppData\Local\Programs\OpenAI\Codex\bin"];
    at_home.iter().filter_map(|d| Some(home()?.join(d))).collect()
}

/// A .cmd file is never run: cmd.exe would read parts of a prompt as commands. npm's files only
/// name a program or a script for Node, so that is started instead.
pub fn command(program: &Path) -> Result<Command, String> {
    if !program.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat")) {
        return Ok(Command::new(program));
    }
    let unknown = || format!("{} is not a file made by npm, so vibeCAD cannot start it safely.", program.display());
    let dir = program.parent().ok_or_else(unknown)?;
    let text = fs::read_to_string(program).map_err(|e| format!("{}: {e}", program.display()))?;
    let target = shim_target(&text).map(|t| dir.join(t)).filter(|t| t.is_file()).ok_or_else(unknown)?;
    if target.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")) {
        return Ok(Command::new(target));
    }
    let beside = dir.join("node.exe");
    let mut c = Command::new(if beside.is_file() { beside } else { "node.exe".into() });
    c.arg(target);
    Ok(c)
}

/// The last file that an npm .cmd file names next to itself, on the line that passes the arguments on.
fn shim_target(text: &str) -> Option<&str> {
    let line = text.lines().rev().find(|l| l.contains("%*"))?;
    let inside = line.split('"').filter_map(|s| s.strip_prefix(r"%dp0%\").or(s.strip_prefix(r"%~dp0\"))).last()?;
    [".exe", ".js", ".cjs", ".mjs"].iter().any(|e| inside.to_ascii_lowercase().ends_with(e)).then_some(inside)
}

/// What a release has for this system.
pub const PACKAGE: &str = "vibecad-setup-x86_64.exe";

/// Part of Windows since 2018.
pub fn curl() -> Command {
    let system = std::env::var_os("SystemRoot").map(|r| PathBuf::from(r).join(r"System32\curl.exe"));
    let mut c = Command::new(system.unwrap_or_else(|| "curl.exe".into()));
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

/// Where the installer puts the program.
pub fn installed() -> Option<PathBuf> {
    Some(local().ok()?.join(r"Programs\vibeCAD\vibecad.exe")).filter(|p| p.is_file())
}

/// Runs the downloaded installer without a window. It moves the running program's file aside.
pub fn install(package: &Path, _: &Path) -> Result<(), String> {
    crate::update::run(Command::new(package).args(["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"])).map(|_| ())
}

/// No console, or one would show.
pub fn detach(cmd: &mut Command) {
    cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
}

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain([0]).collect()
}

/// Quotes one argument the way Windows programs take their command line apart.
fn quote(out: &mut Vec<u16>, arg: &OsStr) {
    const QUOTE: u16 = b'"' as u16;
    const SLASH: u16 = b'\\' as u16;
    out.push(QUOTE);
    let mut slashes = 0;
    for c in arg.encode_wide() {
        match c {
            SLASH => slashes += 1,
            QUOTE => {
                out.extend(std::iter::repeat_n(SLASH, slashes + 1));
                slashes = 0;
            }
            _ => slashes = 0,
        }
        out.push(c);
    }
    out.extend(std::iter::repeat_n(SLASH, slashes));
    out.push(QUOTE);
}

fn command_line(cmd: &Command) -> io::Result<Vec<u16>> {
    let mut line = vec![];
    for (i, a) in std::iter::once(cmd.get_program()).chain(cmd.get_args()).enumerate() {
        if a.encode_wide().any(|c| c == 0) {
            return Err(io::Error::other("an argument contains a null character"));
        }
        if i > 0 {
            line.push(b' ' as u16);
        }
        quote(&mut line, a);
    }
    line.push(0);
    Ok(line)
}

/// Our variables with the command's changes. Windows ignores the case of their names.
fn environment(cmd: &Command) -> Vec<u16> {
    let mut all: Vec<(OsString, OsString)> = std::env::vars_os().collect();
    for (k, v) in cmd.get_envs() {
        all.retain(|(name, _)| !name.eq_ignore_ascii_case(k));
        all.extend(v.map(|v| (k.to_os_string(), v.to_os_string())));
    }
    all.sort_by_key(|(k, _)| k.to_ascii_uppercase());
    let mut block = vec![];
    for (k, v) in all {
        block.extend(k.encode_wide().chain([b'=' as u16]).chain(v.encode_wide()).chain([0]));
    }
    block.push(0);
    block
}

/// A program in a pseudo-console. It and everything it starts are in one job, which ends with vibeCAD.
pub struct Pty {
    id: u32,
    process: OwnedHandle,
    job: OwnedHandle,
    console: Mutex<Option<HPCON>>,
}

fn coord((cols, rows): (u16, u16)) -> COORD {
    COORD { X: cols as i16, Y: rows as i16 }
}

fn new_job() -> io::Result<OwnedHandle> {
    unsafe {
        let job = CreateJobObjectW(null(), null());
        check((!job.is_null()) as i32)?;
        let job = OwnedHandle::from_raw_handle(job);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let size = size_of_val(&limits) as u32;
        check(SetInformationJobObject(job.as_raw_handle(), JobObjectExtendedLimitInformation, (&raw const limits).cast(), size))?;
        Ok(job)
    }
}

/// Starts the program in the console, and in the job before it can start anything itself.
fn spawn_in(console: HPCON, job: HANDLE, cmd: &Command) -> io::Result<(u32, OwnedHandle)> {
    let mut line = command_line(cmd)?;
    let env = environment(cmd);
    let dir = cmd.get_current_dir().map(|d| wide(d.as_os_str()));
    unsafe {
        let mut size = 0;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        let mut list = vec![0usize; size.div_ceil(size_of::<usize>())];
        let mut info: STARTUPINFOEXW = std::mem::zeroed();
        info.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        // Empty handles: otherwise the program could get ours instead of the console's.
        info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        info.lpAttributeList = list.as_mut_ptr().cast();
        check(InitializeProcThreadAttributeList(info.lpAttributeList, 1, 0, &mut size))?;
        let set = check(UpdateProcThreadAttribute(info.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize, console as *const _, size_of::<HPCON>(), null_mut(), null()));
        let mut p: PROCESS_INFORMATION = std::mem::zeroed();
        let flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED;
        let made = set.and_then(|_| {
            check(CreateProcessW(null(), line.as_mut_ptr(), null(), null(), 0, flags, env.as_ptr().cast(), dir.as_ref().map_or(null(), |d| d.as_ptr()), &info.StartupInfo, &mut p))
        });
        DeleteProcThreadAttributeList(info.lpAttributeList);
        made?;
        let (process, thread) = (OwnedHandle::from_raw_handle(p.hProcess), OwnedHandle::from_raw_handle(p.hThread));
        if let Err(e) = check(AssignProcessToJobObject(job, p.hProcess)) {
            TerminateProcess(p.hProcess, 1);
            return Err(e);
        }
        ResumeThread(thread.as_raw_handle());
        Ok((p.dwProcessId, process))
    }
}

impl Pty {
    /// Also returns the keyboard to write to and the output to read.
    pub fn start(cmd: Command, size: (u16, u16)) -> io::Result<(Arc<Pty>, File, File)> {
        let (their_input, keyboard) = pipe()?;
        let (output, their_output) = pipe()?;
        let job = new_job()?;
        let mut console: HPCON = 0;
        let r = unsafe { CreatePseudoConsole(coord(size), their_input.as_raw_handle(), their_output.as_raw_handle(), 0, &mut console) };
        if r < 0 {
            return Err(io::Error::from_raw_os_error(r));
        }
        // The console has its own copies. Ours must close, or the output never ends.
        drop((their_input, their_output));
        let (id, process) = match spawn_in(console, job.as_raw_handle(), &cmd) {
            Ok(p) => p,
            Err(e) => {
                drop(output); // closing waits for the output to be read, or gone
                unsafe { ClosePseudoConsole(console) };
                return Err(e);
            }
        };
        let pty = Arc::new(Pty { id, process, job, console: Mutex::new(Some(console)) });
        // The console outlives the program, so the output only ends once the console is closed.
        let me = pty.clone();
        std::thread::spawn(move || {
            me.wait();
            me.kill();
            me.close();
        });
        Ok((pty, File::from(keyboard), File::from(output)))
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn resize(&self, size: (u16, u16)) {
        if let Some(c) = *self.console.lock().unwrap() {
            unsafe { ResizePseudoConsole(c, coord(size)) };
        }
    }

    fn close(&self) {
        let console = self.console.lock().unwrap().take();
        if let Some(c) = console {
            unsafe { ClosePseudoConsole(c) };
        }
    }

    /// Asks the program to end, as closing a terminal window does.
    pub fn hang_up(self: &Arc<Self>) {
        let me = self.clone();
        // Closing waits until the last output is read, so the caller must not.
        std::thread::spawn(move || me.close());
    }

    pub fn kill(&self) {
        unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) };
    }

    pub fn wait(&self) {
        unsafe { WaitForSingleObject(self.process.as_raw_handle(), INFINITE) };
    }

    /// Ends anything the program left behind.
    pub fn finish(&self) -> io::Result<ExitStatus> {
        self.kill();
        let mut code = 0;
        check(unsafe { GetExitCodeProcess(self.process.as_raw_handle(), &mut code) })?;
        Ok(ExitStatus::from_raw(code))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn arguments_arrive_as_they_were() {
        let mut c = Command::new("a b.exe");
        c.args([r#"{"x":"y"}"#, r"C:\end\", r#"\""#, "", "two\nlines & more %PATH%"]);
        let line = String::from_utf16(&command_line(&c).unwrap()).unwrap();
        assert_eq!(line, "\"a b.exe\" \"{\\\"x\\\":\\\"y\\\"}\" \"C:\\end\\\\\" \"\\\\\\\"\" \"\" \"two\nlines & more %PATH%\"\0");
    }

    #[test]
    fn npm_files_name_their_program() {
        let node = "@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\x\\cli.js\" %*\r\n";
        assert_eq!(shim_target(node), Some(r"node_modules\x\cli.js"));
        assert_eq!(shim_target("\"%dp0%\\node_modules\\x\\bin\\claude.exe\"   %*\r\n"), Some(r"node_modules\x\bin\claude.exe"));
        assert_eq!(shim_target("echo hello %*"), None);
        assert_eq!(shim_target("\"%~dp0\\other.bat\" %*"), None);
    }

    #[test]
    fn a_program_runs_in_a_console_until_it_ends() {
        let mut c = Command::new("cmd.exe");
        c.env("VIBECAD_WORD", "marker").args(["/d", "/q"]);
        let (pty, mut keyboard, mut output) = Pty::start(c, (80, 25)).unwrap();
        keyboard.write_all(b"echo [%VIBECAD_WORD%]\r").unwrap();
        keyboard.write_all(b"exit 3\r").unwrap();
        let mut text = vec![];
        output.read_to_end(&mut text).unwrap();
        pty.wait();
        assert_eq!(pty.finish().unwrap().code(), Some(3));
        assert!(String::from_utf8_lossy(&text).contains("[marker]"));
    }

    #[test]
    fn hanging_up_and_then_killing_always_ends_it() {
        let mut c = Command::new("cmd.exe");
        c.args(["/d", "/q"]);
        let (pty, _keyboard, mut output) = Pty::start(c, (80, 25)).unwrap();
        // A program that is still starting may miss that its console closed, so vibeCAD kills it a moment later.
        pty.hang_up();
        let late = pty.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(500));
            late.kill();
        });
        output.read_to_end(&mut vec![]).unwrap();
        pty.wait();
    }
}
