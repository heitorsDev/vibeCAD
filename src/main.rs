mod browser;
mod context;
mod daemon;
mod gate;
mod levels;
mod mcp;
mod style;
mod terminal;
mod tools;

use std::process::ExitCode;

const USAGE: &str = "onshape-bridge: live Onshape context for agents

  start [URL]     open the Onshape window and run the bridge; again: one more window
  stop            close the window and the bridge
  status          show the current state as JSON
  share on|off    same as the switch in the window: off stops all reading
  tool NAME JSON  run one tool, with the same permissions as an agent
  mcp             MCP server over stdio (used by agents)
  context         short context for a prompt hook; silent if unavailable";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["start"] => daemon::start(None),
        ["start", url] => daemon::start(Some(url)),
        ["stop"] => print(daemon::request("stop")),
        ["status"] => print(daemon::request("state")),
        ["share", "on"] => print(daemon::request("share_on")),
        ["share", "off"] => print(daemon::request("share_off")),
        ["test-press", x, y] => print(daemon::request(&format!("test_press {x} {y}"))),
        ["test-press-text", label] => print(daemon::request_within(&format!("test_press_text {label}"), std::time::Duration::from_secs(8))),
        ["tool", name, args] => match args.parse() {
            Ok(args) => print(mcp::call_tool(name, args, "Command line")),
            Err(e) => Err(format!("arguments must be JSON: {e}")),
        },
        ["dev-eval"] => {
            let script = std::io::read_to_string(std::io::stdin()).unwrap_or_default();
            let line = format!("dev_eval {}", serde_json::json!(script));
            print(daemon::request_within(&line, std::time::Duration::from_secs(55)))
        }
        ["mcp"] => mcp::serve(),
        ["context"] => {
            // A prompt hook must never get in the way, so failures stay silent.
            if let Ok(state) = daemon::request("context") {
                if let Some(text) = context::for_prompt(&state) {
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
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

fn print(r: Result<serde_json::Value, String>) -> Result<(), String> {
    println!("{}", serde_json::to_string_pretty(&r?).unwrap());
    Ok(())
}
