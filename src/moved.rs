//! The app was once called onshape-bridge. Its folders move to the new name once, so the sign-in,
//! settings and rules are kept.
use std::fs;
use std::os::unix::net::UnixStream;
use std::path::Path;

const OLD: &str = "onshape-bridge";
const NEW: &str = "vibecad";

pub fn adopt() -> Result<(), String> {
    let Some(home) = std::env::var_os("HOME") else { return Ok(()) };
    let running = std::env::var_os("XDG_RUNTIME_DIR").is_some_and(|d| UnixStream::connect(Path::new(&d).join(OLD).join("daemon.sock")).is_ok());
    move_all(Path::new(&home), running)
}

fn move_all(home: &Path, running: bool) -> Result<(), String> {
    for parent in [".config", ".local/share"].map(|p| home.join(p)) {
        let (old, new) = (parent.join(OLD), parent.join(NEW));
        if !old.is_dir() || new.exists() {
            continue;
        }
        if running {
            return Err("The app is still running under its old name, Onshape Bridge. Close its windows first.".into());
        }
        fs::rename(&old, &new).map_err(|e| format!("cannot move {} to {}: {e}", old.display(), new.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_move_once_and_never_while_the_old_app_runs() {
        let home = std::env::temp_dir().join(format!("vibecad-moved-{}", std::process::id()));
        let old = home.join(".config").join(OLD);
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("style.json"), "1").unwrap();
        assert!(move_all(&home, true).is_err() && old.exists());
        move_all(&home, false).unwrap();
        assert!(!old.exists() && home.join(".config").join(NEW).join("style.json").exists());
        fs::create_dir_all(&old).unwrap();
        move_all(&home, false).unwrap();
        assert!(old.exists(), "existing new settings are never replaced");
        fs::remove_dir_all(&home).unwrap();
    }
}
