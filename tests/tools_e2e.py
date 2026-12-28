#!/usr/bin/env python3
"""The assembly, FeatureScript and tab tools, end to end: real Chromium, real input, the real gate and page code,
against a mock of Onshape. It cannot show that Onshape itself behaves like the mock."""
import http.server, json, os, pathlib, subprocess, tempfile, threading, time
ROOT = pathlib.Path(__file__).resolve().parent.parent
BIN, PAGE = ROOT / "target/release/onshape-bridge", (ROOT / "tests/onshape_mock.html").read_bytes()
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self): self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write(PAGE)
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()
tmp = tempfile.TemporaryDirectory(prefix="osb-", ignore_cleanup_errors=True); T = tmp.name
os.mkdir(T + "/run"); os.mkdir(T + "/config")
env = {**os.environ, "ONSHAPE_BRIDGE_TEST_HOST": "127.0.0.1", "ONSHAPE_BRIDGE_HEADLESS": "1", "ONSHAPE_BRIDGE_DEV": "1", "ONSHAPE_BRIDGE_RUNTIME": T + "/run",
       "ONSHAPE_BRIDGE_PROFILE": T + "/profile", "ONSHAPE_BRIDGE_CONFIG": T + "/config"}
def run(*a, stdin=None, **more): return json.loads(subprocess.run([BIN, *a], env={**env, **more}, input=stdin, capture_output=True, text=True, cwd=T).stdout or "{}")
def ok(name): print("ok  ", name, flush=True)
def js(code): return run("dev-eval", stdin=code).get("value")
def tool(tool_name, **a): return run("tool", tool_name, json.dumps(a))
def press(label):
    end = time.time() + 8
    while time.time() < end:
        if run("test-press-text", label).get("ok"): return
        time.sleep(0.1)
    raise SystemExit(f"FAIL: no button {label!r}")
def edit(tool_name, answer="Allow once", **a):
    out = {}; a["revision"] = run("status")["revision"]
    th = threading.Thread(target=lambda: out.update(tool(tool_name, **a))); th.start()
    if answer: press(answer)
    th.join(40); return out
def code(r): return (r.get("error") or {}).get("code")
daemon = subprocess.Popen([BIN, "start", f"http://127.0.0.1:{srv.server_port}/documents/aaa/w/bbb/e/a1"], env=env)
try:
    end = time.time() + 15
    while not run("status").get("available") and time.time() < end: time.sleep(0.1)

    # ---- reading ----
    a = tool("get_assembly"); assert a["ok"] and [i["name"] for i in a["instances"]] == ["Part 1 <1>", "Part 2 <1>"], a
    assert a["instances"][1]["position"]["origin"] == [50, 0, 0] and a["instances"][0]["fixed"] is False and a["mates"] == [], a; ok("instances with positions")
    g = tool("query_geometry", instance="Part 2 <1>", kind="face"); assert {i["id"] for i in g["items"]} == {"JLG", "JLH"} and all(i["instance"] == "I2" for i in g["items"]), g; ok("faces of one instance only")
    g = tool("query_geometry", instance="Part 1 <1>", facing="+Z", furthest="+Z"); assert [i["id"] for i in g["items"]] == ["JIK"], g; top = g["items"][0]
    assert code(tool("query_geometry", kind="face")) == "UNSUPPORTED"; ok("an assembly needs an instance for geometry")

    # ---- mates ----
    first, second = {"instance": "Part 1 <1>", "item": top}, {"instance": "I2", "item": "JLG"}
    for bad, want in [(dict(first=first, second={**second, "item": "JIK"}), "NOT_FOUND"), (dict(first=first, second=first), "INVALID_PARAMETER"), (dict(type="GLUED", first=first, second=second), "INVALID_PARAMETER"),
                      (dict(first=first, second=second, parameters={"limitZMax": "5"}), "INVALID_PARAMETER")]:
        r = edit("add_mate", answer=None, **bad); assert code(r) == want, (bad, r)
    ok("wrong mates are refused before asking")
    r = edit("add_mate", answer=None, preview=True, first=first, second=second); assert r["applied"] is False and r["preview"]["positions"][0]["position"]["origin"] == [50, 0, 30], r
    a = tool("get_assembly"); assert not a["mates"] and a["instances"][0]["position"]["origin"] == [0, 0, 0]; ok("a preview is cancelled and nothing moves")
    r = edit("add_mate", answer="Deny", first=first, second=second); assert code(r) == "DENIED" and not tool("get_assembly")["mates"]; ok("a denied mate changes nothing")
    r = edit("add_mate", type="REVOLUTE", first=first, second=second, parameters={"limitZMax": "5 mm"})
    assert r["ok"] and r["mate"]["mate_type"] == "REVOLUTE" and [c["name"] for c in r["mate"]["connects"]] == ["Part 1 <1>", "Part 2 <1>"], r; ok("a mate by reference, with its type and a limit")
    u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and not tool("get_assembly")["mates"], u; ok("undo removes the mate")
    r = edit("add_mate", first=first, second={**second, "item": "JLH"}); assert code(r) == "REGEN_ERROR" and js("!!document.querySelector('.feature-dialog-main')") is False, r; ok("a refused point closes the dialog")
    js("mock.failMates=true"); r = edit("add_mate", first=first, second=second); assert code(r) == "REGEN_ERROR" and "overdefined" in r["error"]["message"] and not tool("get_assembly")["mates"], r; ok("a mate that fails is cancelled")

    # ---- instances ----
    r = edit("insert_instance", part="Part 2"); assert r["ok"] and r["instance"]["name"] == "Part 2 <2>", r; copy = r
    a = tool("get_assembly"); assert a["instances"][1]["position"]["unknown"] and a["instances"][2]["position"]["unknown"], a; ok("insert works, and positions of copies become unknown")
    for part, want in [("Nope", "NOT_FOUND"), ("Twin", "AMBIGUOUS"), ("Needs setup", "BRIDGE_ERROR")]:
        r = edit("insert_instance", part=part); assert code(r) == want and not js("!!document.querySelector('#assembly-insert-dialog')"), (part, r)
    ok("a missing, ambiguous or configured part inserts nothing and closes the dialog")
    r = edit("organize_instances", action="fix", item="Part 2 <2>"); assert r["ok"] and r["instance"]["fixed"] is True, r
    u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and u["instance"]["fixed"] is False, u; ok("fix and undo")
    for act, key in [("suppress", "suppressed"), ("hide", "hidden")]:
        r = edit("organize_instances", action=act, item="I2"); assert r["ok"] and r["instance"][key] is True, r
    ok("suppress and hide")
    u = edit("undo_change", change_id=copy["change_id"]); assert u["ok"] and len(tool("get_assembly")["instances"]) == 2, u; ok("undo removes the inserted part")
    r = edit("organize_instances", action="delete", item="I2"); assert r["ok"] and len(tool("get_assembly")["instances"]) == 1, r; ok("delete asks, then deletes")

    assert js("mock.trusted") is True; ok("only real clicks were used")
finally:
    run("stop")
    try: daemon.wait(10)
    except subprocess.TimeoutExpired: daemon.kill()
