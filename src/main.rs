mod browser;
mod context;
mod daemon;
mod folders;
mod gate;
mod levels;
mod mcp;
mod moved;
mod platform;
mod style;
mod terminal;
mod tools;
mod update;

use std::process::ExitCode;

const USAGE: &str = "vibecad: live Onshape context for agents

  start [URL]     open the Onshape window and run vibeCAD; again: one more window
  stop            close the window and vibeCAD
  status          show the current state as JSON
  share on|off    same as the switch in the window: off stops all reading
  here on|off     add Onshape's state to prompts in this folder and those inside it
  tool NAME JSON  run one tool, with the same permissions as an agent
  mcp             MCP server over stdio (used by agents)
  context         short context for a prompt hook; silent if unavailable";

fn main() -> ExitCode {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    // Opened from the desktop rather than typed: there is nobody to read a console.
    let clicked = args.first().is_none_or(|a| a == "start") && platform::leave_own_console();
    if clicked && args.is_empty() {
        args.push("start".into());
    }
    let result = match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["start"] => daemon::start(None),
        ["start", url] => daemon::start(Some(url)),
        ["stop"] => print(daemon::request("stop")),
        ["status"] => print(daemon::request("state")),
        ["share", "on"] => print(daemon::request("share_on")),
        ["share", "off"] => print(daemon::request("share_off")),
        ["test-press", x, y] => print(daemon::request(&format!("test_press {x} {y}"))),
        ["test-press-text", label] => print(daemon::request_within(&format!("test_press_text {label}"), std::time::Duration::from_secs(8))),
        ["test-cdp", call] => print(daemon::request_within(&format!("test_cdp {call}"), std::time::Duration::from_secs(15))),
        ["tool", name, args] => match args.parse() {
            Ok(args) => print(mcp::call_tool(name, args, "Command line")),
            Err(e) => Err(format!("arguments must be JSON: {e}")),
        },
        ["dev-eval"] => {
            let script = std::io::read_to_string(std::io::stdin()).unwrap_or_default();
            let line = format!("dev_eval {}", serde_json::json!(script));
            print(daemon::request_within(&line, std::time::Duration::from_secs(55)))
        }
        ["here"] => folders::change(None),
        ["here", "on"] => folders::change(Some(true)),
        ["here", "off"] => folders::change(Some(false)),
        ["mcp"] => mcp::serve(),
        ["context"] => {
            // A prompt hook must never get in the way, so failures stay silent.
            let input = context::hook_input();
            let here = input["cwd"].as_str().map(Into::into).or_else(|| std::env::current_dir().ok());
            if folders::active(here.as_deref()) {
                if let Some(text) = daemon::request("context").ok().and_then(|state| context::for_prompt(&state, &input)) {
                    println!("{text}");
                }
            }
            Ok(())
        }
        // The conversation was shortened, so the next prompt gets the user's rules in full again.
        ["context-reset"] => {
            context::forget();
            Ok(())
        }
        _ => Err(USAGE.to_string()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            if clicked {
                platform::alert(&e);
            } else {
                eprintln!("{e}");
            }
            ExitCode::FAILURE
        }
    }
}

fn print(r: Result<serde_json::Value, String>) -> Result<(), String> {
    println!("{}", serde_json::to_string_pretty(&r?).unwrap());
    Ok(())
}
