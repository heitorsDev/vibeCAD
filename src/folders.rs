//! Where the prompt hook speaks. It runs in every Claude Code session, but only adds Onshape's
//! state in folders the user chose, and in vibeCAD's own terminal.
use crate::gate::config_dir;
use std::fs;
use std::path::{Path, PathBuf};

/// Set for agents started in vibeCAD's terminal.
pub const TERMINAL_VAR: &str = "VIBECAD_TERMINAL";

fn file() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("folders"))
}

/// One folder per line. Lines starting with # are comments.
fn parse(text: &str, home: &Path) -> Vec<PathBuf> {
    text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| match l.strip_prefix('~') {
            Some(rest) if rest.is_empty() || rest.starts_with(std::path::is_separator) => home.join(rest.trim_start_matches(std::path::is_separator)),
            _ => PathBuf::from(l),
        })
        .filter(|p| p.is_absolute()).collect()
}

fn listed() -> Vec<PathBuf> {
    let home = crate::platform::home().unwrap_or_default();
    file().and_then(|f| fs::read_to_string(f).map_err(|e| e.to_string())).map(|t| parse(&t, &home)).unwrap_or_default()
}

fn covers(folders: &[PathBuf], here: &Path) -> bool {
    let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let here = real(here);
    folders.iter().any(|f| here.starts_with(real(f)))
}

pub fn active(here: Option<&Path>) -> bool {
    std::env::var_os(TERMINAL_VAR).is_some() || here.is_some_and(|h| covers(&listed(), h))
}

/// Turns the current folder on or off, and says which folders are on.
pub fn change(on: Option<bool>) -> Result<(), String> {
    if std::env::var_os("VIBECAD_CONFIG").is_none() {
        crate::moved::adopt()?;
    }
    let here = std::env::current_dir().map_err(|e| e.to_string())?;
    if let Some(on) = on {
        let path = file()?;
        let mut lines: Vec<String> = fs::read_to_string(&path).unwrap_or_default().lines().map(str::to_string).collect();
        let home = crate::platform::home().unwrap_or_default();
        lines.retain(|l| !parse(l, &home).contains(&here));
        if on {
            lines.push(here.display().to_string());
        }
        fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::write(&path, lines.join("\n") + "\n").map_err(|e| format!("cannot save {}: {e}", path.display()))?;
    }
    let all = listed();
    println!("This folder: {}", if covers(&all, &here) { "on" } else { "off" });
    if on == Some(false) && covers(&all, &here) {
        println!("It is inside a folder that is on.");
    }
    all.iter().for_each(|f| println!("  {}", f.display()));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_chosen_folders_and_what_is_inside_them() {
        // A path is only absolute on Windows with its drive.
        let at = |p: &str| if cfg!(windows) { format!("C:{p}") } else { p.to_string() };
        let list = parse(&format!("# mine\n{}\n~/cad\nrelative\n", at("/work/robot")), Path::new(&at("/home/me")));
        assert_eq!(list, [PathBuf::from(at("/work/robot")), PathBuf::from(at("/home/me/cad"))]);
        for (path, want) in [("/work/robot", true), ("/work/robot/arm", true), ("/work/robot-2", false), ("/work", false), ("/home/me/cad/x", true)] {
            assert_eq!(covers(&list, Path::new(&at(path))), want, "{path}");
        }
    }
}
