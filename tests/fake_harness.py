#!/usr/bin/env python3
"""Stands in for Claude Code and Codex: same output format, no model. The message chooses what it does."""
import json, os, pathlib, subprocess, sys, time

args = sys.argv[1:]
codex = pathlib.Path(sys.argv[0]).name == "codex"
if args == ["features", "list"]:
    print("\n".join(f"{f}  stable  true" for f in ["shell_tool", "unified_exec", "apps", "plugins", "hooks", "multi_agent", "code_mode_host"]))
    sys.exit()
prompt = sys.stdin.read()
said = prompt.split("The user's message:\n")[-1]
resume = args[args.index("resume" if codex else "--resume") + 1] if ("resume" if codex else "--resume") in args else None
with open(os.environ["FAKE_LOG"], "a") as f:
    f.write(json.dumps({"codex": codex, "args": args, "prompt": prompt, "resume": resume, "cwd": os.getcwd(), "pid": os.getpid()}) + "\n")

def out(**v): print(json.dumps(v), flush=True)
def bridge(tool):
    """Calls the bridge the way a harness does: with the MCP server it was given."""
    if codex: return "unused"
    s = json.loads(args[args.index("--mcp-config") + 1])["mcpServers"]["onshape"]
    call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": {}}}
    r = subprocess.run([s["command"], *s["args"]], env={**os.environ, **s["env"]}, input=json.dumps(call) + "\n", capture_output=True, text=True)
    return json.loads(r.stdout)["result"]["content"][0]["text"]

if codex:
    out(type="thread.started", thread_id="codex-1")
    if "shell" in said: out(type="item.started", item={"id": "i0", "type": "command_execution", "command": "id"}); time.sleep(60)
    out(type="item.completed", item={"id": "i1", "type": "agent_message", "text": "codex says hi"})
    out(type="turn.completed", usage={})
    sys.exit()

tools = ["mcp__onshape__get_context"] + (["Bash"] if "extra tool" in said else [])
out(type="system", subtype="init", session_id="claude-1", tools=tools, mcp_servers=[{"name": "onshape", "status": "connected"}])
if "extra tool" in said: time.sleep(60)
def delta(t): out(type="stream_event", event={"type": "content_block_delta", "delta": {"type": "text_delta", "text": t}})
def message(*content): out(type="assistant", message={"content": list(content)})
if "crash" in said:
    delta("half an ans"); print("boom: out of cheese", file=sys.stderr); sys.exit(3)
if "sign in" in said:
    out(type="result", subtype="success", is_error=True, result="Not logged in"); sys.exit(1)
if "wait" in said:
    child = subprocess.Popen(["sleep", "300"])
    with open(os.environ["FAKE_LOG"] + ".child", "w") as f: f.write(str(child.pid))
    if "stubborn" in said:
        import signal; signal.signal(signal.SIGTERM, signal.SIG_IGN)
    delta("waiting now"); time.sleep(300)
if "hostile" in said:
    text = "<img src=x onerror=\"document.title='HACKED'\"><script>document.title='HACKED'</script> **bold** `code`"
    delta(text); message({"type": "text", "text": text})
elif "tool" in said:
    message({"type": "tool_use", "id": "t1", "name": "mcp__onshape__get_context", "input": {}})
    answer = bridge("get_context")
    out(type="user", message={"content": [{"type": "tool_result", "tool_use_id": "t1", "content": answer, "is_error": False}]})
    message({"type": "text", "text": f"the tool said {answer}"})
else:
    for word in ["one ", "two ", "three"]: delta(word); time.sleep(0.4)
    message({"type": "text", "text": "one two three"})
out(type="result", subtype="success", is_error=False, result="")
