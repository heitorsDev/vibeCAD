//! Decides whether an agent's change may run: allow, ask you, or refuse.
//! Deny beats ask, and ask beats allow. No agent-facing tool can change these rules.
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;

#[derive(Clone, Copy, PartialEq, Debug, Default)]
pub enum Mode {
    Plan,
    #[default]
    Ask,
    AcceptEdits,
    /// Never asks, not even before deleting. Only deny rules still stop a change.
    Yolo,
}

impl Mode {
    pub fn parse(s: &str) -> Option<Mode> {
        Some(match s {
            "plan" => Mode::Plan,
            "ask" => Mode::Ask,
            "accept-edits" => Mode::AcceptEdits,
            "yolo" => Mode::Yolo,
            _ => return None,
        })
    }
    pub fn name(self) -> &'static str {
        match self {
            Mode::Plan => "plan",
            Mode::Ask => "ask",
            Mode::AcceptEdits => "accept-edits",
            Mode::Yolo => "yolo",
        }
    }
}

#[derive(Clone, Default, Debug, PartialEq)]
pub struct Rules {
    pub allow: Vec<String>,
    pub ask: Vec<String>,
    pub deny: Vec<String>,
}

/// One change an agent wants to make.
#[derive(Clone, Default, Debug)]
pub struct Request {
    pub tool: String,
    /// What it touches, such as "extrude.depth". Every one must be allowed for the change to run.
    pub subjects: Vec<String>,
    pub document: String,
    /// Deleting, versions, exporting and similar: always asks, and can only be allowed once.
    pub always_ask: bool,
}

#[derive(PartialEq, Debug)]
pub enum Decision {
    Allow,
    Ask,
    Deny(String),
    /// Plan mode: show what would happen, change nothing.
    Preview,
}

#[derive(Default)]
pub struct Gate {
    pub mode: Mode,
    pub user: Rules,
    pub session: Rules,
    /// The rules file changed outside vibeCAD, so its rules wait for you to confirm them.
    pub unconfirmed: bool,
}

fn glob(pattern: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pattern.to_lowercase().chars().collect(), text.to_lowercase().chars().collect());
    let (mut i, mut j, mut star, mut mark) = (0, 0, None, 0);
    while j < t.len() {
        if i < p.len() && p[i] == '*' {
            star = Some(i);
            mark = j;
            i += 1;
        } else if i < p.len() && p[i] == t[j] {
            i += 1;
            j += 1;
        } else if let Some(s) = star {
            i = s + 1;
            mark += 1;
            j = mark;
        } else {
            return false;
        }
    }
    p[i..].iter().all(|c| *c == '*')
}

fn split(rule: &str) -> (&str, Option<&str>) {
    match rule.trim().strip_suffix(')').and_then(|r| r.split_once('(')) {
        Some((tool, target)) => (tool, Some(target)),
        None => (rule.trim(), None),
    }
}

/// Does the rule cover this subject of the request?
fn covers(rule: &str, r: &Request, subject: &str) -> bool {
    let (tool, target) = split(rule);
    glob(tool, &r.tool)
        && match target {
            None => true,
            Some(t) => match t.strip_prefix("document:") {
                Some(d) => glob(d, &r.document),
                None => glob(t, subject),
            },
        }
}

fn hits<'a>(rules: &'a [String], r: &Request) -> Option<&'a String> {
    rules.iter().find(|rule| covers(rule, r, "") || r.subjects.iter().any(|s| covers(rule, r, s)))
}

fn all_covered(rules: &[&[String]], r: &Request) -> bool {
    let ok = |s: &str| rules.iter().any(|set| set.iter().any(|rule| covers(rule, r, s)));
    if r.subjects.is_empty() { ok("") } else { r.subjects.iter().all(|s| ok(s)) }
}

impl Gate {
    /// `project` holds rules from the folder's .onshape.toml. They can only tighten.
    pub fn decide(&self, r: &Request, project: &Rules) -> Decision {
        for rules in [&self.user, &self.session, project] {
            if let Some(rule) = hits(&rules.deny, r) {
                return Decision::Deny(format!("a rule denies it: {rule}"));
            }
        }
        if self.mode == Mode::Plan {
            return Decision::Preview;
        }
        if self.mode == Mode::Yolo {
            return Decision::Allow;
        }
        if r.always_ask || [&self.user, &self.session, project].iter().any(|s| hits(&s.ask, r).is_some()) {
            return Decision::Ask;
        }
        if all_covered(&[&self.user.allow, &self.session.allow], r) || self.mode == Mode::AcceptEdits {
            return Decision::Allow;
        }
        Decision::Ask
    }

    /// The rules that "always allow" would add.
    pub fn rules_for(r: &Request) -> Vec<String> {
        if r.subjects.is_empty() {
            return vec![r.tool.clone()];
        }
        // '*' in a name would widen the rule, and ')' would break it.
        let safe = |s: &String| !s.contains(['*', '(', ')']);
        r.subjects.iter().filter(|s| safe(s)).map(|s| format!("{}({s})", r.tool)).collect()
    }

    pub fn load() -> Result<Gate, String> {
        let text = fs::read_to_string(rules_file()?).unwrap_or_default();
        let accepted = fs::read_to_string(accepted_file()?).unwrap_or_default();
        let (mode, user) = parse(&text)?;
        if text != accepted && !text.trim().is_empty() {
            // Only the tightening half applies until you confirm.
            return Ok(Gate { user: Rules { allow: vec![], ..user }, unconfirmed: true, ..Gate::default() });
        }
        Ok(Gate { mode, user, ..Gate::default() })
    }

    pub fn save(&self) -> Result<(), String> {
        if self.unconfirmed {
            return Err("The rules file changed outside vibeCAD. Confirm it in the header first.".into());
        }
        let list = |l: &[String]| toml::Value::Array(l.iter().map(|s| toml::Value::String(s.clone())).collect());
        let mut p = toml::Table::new();
        p.insert("mode".into(), self.mode.name().into());
        p.insert("allow".into(), list(&self.user.allow));
        p.insert("ask".into(), list(&self.user.ask));
        p.insert("deny".into(), list(&self.user.deny));
        let mut root = toml::Table::new();
        root.insert("permissions".into(), p.into());
        let text = toml::to_string(&root).map_err(|e| e.to_string())?;
        for file in [rules_file()?, accepted_file()?] {
            let dir = file.parent().unwrap();
            fs::create_dir_all(dir).and_then(|_| fs::write(&file, &text)).map_err(|e| format!("{}: {e}", file.display()))?;
        }
        Ok(())
    }

    /// You confirmed the edited rules file.
    pub fn confirm() -> Result<Gate, String> {
        let text = fs::read_to_string(rules_file()?).map_err(|e| e.to_string())?;
        parse(&text)?;
        fs::write(accepted_file()?, text).map_err(|e| e.to_string())?;
        Gate::load()
    }

    pub fn describe(&self) -> Value {
        json!({ "mode": self.mode.name(), "unconfirmed": self.unconfirmed,
            "allow": self.user.allow, "ask": self.user.ask, "deny": self.user.deny, "session_allow": self.session.allow })
    }
}

pub fn parse(text: &str) -> Result<(Mode, Rules), String> {
    let root: toml::Table = text.parse().map_err(|e| format!("rules file is not valid: {e}"))?;
    let Some(p) = root.get("permissions") else { return Ok(Default::default()) };
    let list = |k: &str| -> Result<Vec<String>, String> {
        match p.get(k) {
            None => Ok(vec![]),
            Some(v) => v.as_array().and_then(|a| a.iter().map(|s| s.as_str().map(str::to_string)).collect())
                .ok_or(format!("permissions.{k} must be a list of texts")),
        }
    };
    let mode = match p.get("mode") {
        None => Mode::Ask,
        Some(m) => m.as_str().and_then(Mode::parse).ok_or("permissions.mode must be plan, ask, accept-edits or yolo")?,
    };
    Ok((mode, Rules { allow: list("allow")?, ask: list("ask")?, deny: list("deny")? }))
}

pub fn config_dir() -> Result<PathBuf, String> {
    if let Some(d) = std::env::var_os("VIBECAD_CONFIG") {
        return Ok(d.into());
    }
    let home = std::env::var_os("HOME").ok_or("HOME is not set")?;
    Ok(PathBuf::from(home).join(".config/vibecad"))
}

fn rules_file() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("permissions.toml"))
}

fn accepted_file() -> Result<PathBuf, String> {
    Ok(config_dir()?.join(".permissions.accepted"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(tool: &str, subjects: &[&str]) -> Request {
        Request { tool: tool.into(), subjects: subjects.iter().map(|s| s.to_string()).collect(), document: "throwaway".into(), always_ask: false }
    }
    fn list(l: &[&str]) -> Vec<String> {
        l.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn deny_beats_ask_beats_allow() {
        let mut g = Gate { user: Rules { allow: list(&["edit_feature"]), ..Rules::default() }, ..Gate::default() };
        let r = req("edit_feature", &["extrude.depth"]);
        assert_eq!(g.decide(&r, &Rules::default()), Decision::Allow);
        g.user.ask = list(&["edit_feature(extrude.*)"]);
        assert_eq!(g.decide(&r, &Rules::default()), Decision::Ask);
        g.user.deny = list(&["*(document:Throw*)"]);
        assert!(matches!(g.decide(&r, &Rules::default()), Decision::Deny(_)));
    }

    #[test]
    fn every_subject_must_be_allowed() {
        let g = Gate { user: Rules { allow: list(&["edit_feature(extrude.depth)"]), ..Rules::default() }, ..Gate::default() };
        assert_eq!(g.decide(&req("edit_feature", &["extrude.depth"]), &Rules::default()), Decision::Allow);
        assert_eq!(g.decide(&req("edit_feature", &["extrude.depth", "extrude.draft"]), &Rules::default()), Decision::Ask);
    }

    #[test]
    fn always_ask_survives_every_mode_and_rule_but_yolo() {
        let g = Gate { mode: Mode::AcceptEdits, user: Rules { allow: list(&["*"]), ..Rules::default() }, ..Gate::default() };
        assert_eq!(g.decide(&Request { always_ask: true, ..req("manage_tab", &["delete"]) }, &Rules::default()), Decision::Ask);
        assert_eq!(g.decide(&req("edit_feature", &["extrude.depth"]), &Rules::default()), Decision::Allow);
    }

    #[test]
    fn yolo_never_asks_but_deny_still_holds() {
        let g = Gate { mode: Mode::Yolo, user: Rules { ask: list(&["*"]), deny: list(&["*(document:Robot)"]), ..Rules::default() }, ..Gate::default() };
        let delete = Request { always_ask: true, document: "Doc".into(), ..req("organize_features", &["delete"]) };
        assert_eq!(g.decide(&delete, &Rules { ask: list(&["*"]), ..Rules::default() }), Decision::Allow);
        assert!(matches!(g.decide(&Request { document: "Robot".into(), ..delete }, &Rules::default()), Decision::Deny(_)));
    }

    #[test]
    fn project_rules_only_tighten() {
        let project = Rules { allow: list(&["*"]), ..Rules::default() };
        assert_eq!(Gate::default().decide(&req("edit_feature", &["a.b"]), &project), Decision::Ask);
        let project = Rules { deny: list(&["edit_feature"]), ..Rules::default() };
        let open = Gate { mode: Mode::AcceptEdits, ..Gate::default() };
        assert!(matches!(open.decide(&req("edit_feature", &["a.b"]), &project), Decision::Deny(_)));
    }

    #[test]
    fn plan_mode_never_changes_anything() {
        let g = Gate { mode: Mode::Plan, user: Rules { allow: list(&["*"]), ..Rules::default() }, ..Gate::default() };
        assert_eq!(g.decide(&req("edit_feature", &["a.b"]), &Rules::default()), Decision::Preview);
    }

    #[test]
    fn names_cannot_widen_an_always_rule() {
        assert!(Gate::rules_for(&req("edit_feature", &["x*"])).is_empty());
        assert_eq!(Gate::rules_for(&req("edit_feature", &["extrude.depth"])), ["edit_feature(extrude.depth)"]);
    }

    #[test]
    fn bad_rules_are_errors() {
        assert!(parse("[permissions]\nmode = \"anything\"").is_err());
        assert!(parse("[permissions]\ndeny = \"x\"").is_err());
    }
}
