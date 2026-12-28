#!/usr/bin/env python3
"""Feature edits end to end: real Chromium, the real gate and page code, against a stand-in for Onshape's own feature
functions. It cannot show that Onshape itself behaves like the stand-in."""
import http.server, json, os, pathlib, socket, subprocess, sys, tempfile, threading, time
if len(sys.argv) == 1:  # both halves at once, each with its own window
    halves = [subprocess.Popen([sys.executable, __file__, x]) for x in ("values", "turns")]
    sys.exit(max(abs(h.wait()) for h in halves))
ROOT = pathlib.Path(__file__).resolve().parent.parent
BIN, PAGE = ROOT / "target/release/vibecad", (ROOT / "tests/onshape_mock.html").read_bytes()
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self): self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write(PAGE)
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()
tmp = tempfile.TemporaryDirectory(prefix="osb-", ignore_cleanup_errors=True); T = tmp.name
os.mkdir(T + "/run"); os.mkdir(T + "/config")
env = {**os.environ, "VIBECAD_TEST_HOST": "127.0.0.1", "VIBECAD_HEADLESS": "1", "VIBECAD_DEV": "1", "VIBECAD_RUNTIME": T + "/run",
       "VIBECAD_PROFILE": T + "/profile", "VIBECAD_CONFIG": T + "/config"}
def run(*a, stdin=None, **more): return json.loads(subprocess.run([BIN, *a], env={**env, **more}, input=stdin, capture_output=True, text=True, cwd=T).stdout or "{}")
def ok(name): print("ok  ", name, flush=True)
def js(code): return run("dev-eval", stdin=code).get("value")
def raw_tool(tool_name, **a): return run("tool", tool_name, json.dumps(a))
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
holds, moved = [True], []
def tool(tool_name, **a):
    r = raw_tool(tool_name, **a)
    # Nobody touches the page between calls, so the revision in a reply must still be right a moment later.
    if holds[0] and "revision" in r and "revision" in a or tool_name == "open_tab":
        time.sleep(0.7); now = run("status")["revision"]
        if now != r["revision"]: moved.append((tool_name, code(r), r["revision"], now))
    return r
def code(r): return (r.get("error") or {}).get("code")
# ---- a terminal with the keyboard in it ----
os.mkdir(T + "/claude"); fake = pathlib.Path(T + "/fake"); typed = pathlib.Path(T + "/typed"); typed.touch()
fake.write_text(f"""#!/usr/bin/env python3
import os, tty
tty.setraw(0); os.write(1, b"READY")
while data := os.read(0, 4096): open({str(typed)!r}, "ab").write(data)
"""); fake.chmod(0o755)
env.update(VIBECAD_CLAUDE=str(fake), CLAUDE_CONFIG_DIR=T + "/claude")
def cdp(method, **params):
    s = socket.socket(socket.AF_UNIX); s.settimeout(15); s.connect(T + "/run/vibecad/daemon.sock")
    s.sendall(("test_cdp " + json.dumps({"method": method, "params": params})).encode() + b"\n"); return json.loads(s.makefile().readline())["result"]
def key(k): [cdp("Input.dispatchKeyEvent", type=t, key=k, code="Key" + k.upper(), windowsVirtualKeyCode=ord(k.upper()), **({"text": k} if t == "keyDown" else {})) for t in ("keyDown", "keyUp")]
def click_button(text):
    """Presses a button in vibeCAD's closed panels, which only the debugging pipe can see."""
    found = []
    def walk(n):
        if n.get("localName") == "button" and any(c.get("nodeValue") == text for c in n.get("children", [])): found.append(n["nodeId"])
        for c in n.get("children", []) + n.get("shadowRoots", []): walk(c)
    end = time.time() + 8
    while time.time() < end:
        found.clear(); walk(cdp("DOM.getDocument", depth=-1, pierce=True)["root"])
        for n in found:
            try: q = cdp("DOM.getBoxModel", nodeId=n)["model"]["content"]
            except KeyError: continue  # not shown
            for kind in ("mousePressed", "mouseReleased"): cdp("Input.dispatchMouseEvent", type=kind, x=(q[0] + q[4]) / 2, y=(q[1] + q[5]) / 2, button="left", clickCount=1)
            return
        time.sleep(0.1)
    raise SystemExit(f"FAIL: no button {text!r}")
def keyboard_in_terminal():
    n = len(typed.read_bytes()); key("k"); time.sleep(0.3); return len(typed.read_bytes()) == n + 1
daemon = subprocess.Popen([BIN, "start", f"http://127.0.0.1:{srv.server_port}/documents/aaa/w/bbb/e/c1"], env=env)
try:
    end = time.time() + 15
    while not run("status").get("available") and time.time() < end: time.sleep(0.1)

    m = tool("get_model"); assert m["ok"], m
    names = lambda: [f["name"] for f in tool("get_model")["features"]]
    assert names() == ["Extrude 1", "Sketch 1"] and m["parts"][0]["name"] == "Part 1" and m["rolled_back_to_end"], m
    now = lambda key="depth", f="Extrude 1": next(p["value"] for p in tool("get_feature", feature=f)["parameters"] if p["id"] == key)
    if sys.argv[1] == "values":
        r = edit("edit_feature", answer=None, preview=True, feature="Extrude 1", parameters={"depth": "30 mm"}); assert r["applied"] is False and r["preview"]["parts"] and now() == "25 mm", r; ok("a feature preview is cancelled, and the old value is back before the answer")
        r = edit("edit_feature", feature="Extrude 1", parameters={"depth": "13 mm"}); assert code(r) == "REGEN_ERROR" and "did not regenerate" in r["error"]["message"] and "could not confirm" not in r["error"]["message"] and now() == "25 mm", r; ok("a change that fails to build is cancelled")
        r = edit("edit_feature", feature="Extrude 1", parameters={"depth": "7 mm"}); assert code(r) == "REGEN_ERROR" and "without keeping" in r["error"]["message"] and now() == "25 mm", r; ok("an accept that Onshape turns into a cancel is noticed")
        r = edit("edit_feature", feature="Extrude 1", parameters={"operation": "BROKEN", "depth": "30 mm"}); assert code(r) == "INVALID_PARAMETER" and "operation" in r["error"]["message"] and r["error"]["stored"] == "NEW" and now() == "25 mm", r; ok("an option that Onshape ignores is noticed, and nothing else is kept")
        r = edit("edit_feature", feature="Extrude 1", parameters={"faces": ["JIK", "JIC"]}); assert code(r) == "INVALID_PARAMETER" and now("faces") == [], r; ok("geometry that Onshape does not take is noticed")
        r = edit("edit_feature", feature="Extrude 1", parameters={"depth": "30 mm", "operation": "ADD", "flip": True, "note": "hi", "faces": ["JIK"]})
        assert r["ok"] and "warning" not in r and r["after"] == {"depth": "30 mm", "operation": "ADD", "flip": True, "note": "hi", "faces": ["JIK"]}, r; ok("every kind of value in one edit")
        one = edit("edit_feature", feature="Extrude 1", parameters={"faces": ["JIL"]}); assert one["ok"] and one["after"] == {"faces": ["JIL"]}, one; ok("one face replaced by another")
        u = edit("undo_change", change_id=one["change_id"]); assert u["ok"] and now("faces")[0]["ids"] == ["JIK"], u
        u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and [now(k) for k in ("depth", "operation", "flip", "note", "faces")] == ["25 mm", "NEW", False, "", []], u; ok("undo restores every value")
        r = edit("add_feature", answer=None, preview=True, type="extrude", parameters={"depth": "8 mm"}); assert r["applied"] is False and names() == ["Extrude 1", "Sketch 1"], r; ok("a cancelled new feature leaves nothing")
        r = edit("add_feature", type="extrude", parameters={"depth": "8 mm", "faces": ["Sketch 1"]}, name="Boss"); assert r["ok"] and r["name"] == "Boss" and "warning" not in r and now(f="Boss") == "8 mm" and js("mock.created") == ["extrude", ""], r; boss = r
        s = edit("organize_features", action="suppress", feature="Boss"); assert s["ok"] and s["features"][2]["suppressed"], s
        u = edit("undo_change", change_id=s["change_id"]); assert u["ok"] and not u["features"][2]["suppressed"], u
        n = edit("organize_features", action="rename", feature="Boss", name="Post"); assert n["ok"] and names()[2] == "Post", n
        u = edit("undo_change", change_id=n["change_id"]); assert u["ok"] and names()[2] == "Boss", u; ok("add from a sketch, suppress, rename, and undo")
        a = edit("organize_features", action="roll_to_here", feature="Sketch 1"); assert a["ok"] and a["features"][2]["rolled_back"], a
        b = edit("organize_features", action="roll_to_here", feature="Extrude 1"); assert b["ok"] and b["features"][1]["rolled_back"], b
        u = edit("undo_change", change_id=b["change_id"]); assert u["ok"] and "rolled_back" not in u["features"][1] and u["features"][2]["rolled_back"], u
        u = edit("undo_change", change_id=a["change_id"]); assert u["ok"] and u["rolled_back_to_end"], u; ok("the rollback bar moves, and undo puts it where it was")
        u = edit("undo_change", change_id=boss["change_id"]); assert u["ok"] and names() == ["Extrude 1", "Sketch 1"], u; ok("undo removes the added feature")
        r = edit("add_feature", type="e1::m1::extrude"); assert r["ok"] and js("mock.created") == ["extrude", "e1::m1"], r
        u = edit("undo_change", change_id=r["change_id"]); assert u["ok"], u; ok("a custom feature is made with its namespace")
    else:
        # ---- comparing a sketch with what Onshape stored ----
        r = edit("add_feature", type="extrude", parameters={"faces": ["S1"]}); assert r["ok"] and "warning" not in r, r; by_id = r
        r = edit("edit_feature", answer=None, feature=by_id["feature_id"], parameters={"faces": ["Sketch 1"]}); assert code(r) == "INVALID_PARAMETER" and "already" in r["error"]["message"], r
        one = edit("edit_feature", feature=by_id["feature_id"], parameters={"faces": ["JIK"]}); assert one["ok"], one
        u = edit("undo_change", change_id=one["change_id"]); assert u["ok"] and "warning" not in u and now("faces", by_id["feature_id"])[0]["feature_id"] == "S1", u
        u = edit("undo_change", change_id=by_id["change_id"]); assert u["ok"], u; ok("a sketch given by ID is recognised in what Onshape stored, and undo can choose it again")
        js("mock.wrongSketch=true"); r = edit("add_feature", type="extrude", parameters={"faces": ["Sketch 1"]}); js("mock.wrongSketch=false")
        assert code(r) == "INVALID_PARAMETER" and r["error"]["applied"] is False and len(names()) == 2, r; ok("another sketch than the one asked for is noticed")

        # ---- did it change anything? ----
        r = edit("edit_feature", answer=None, feature="Nope", parameters={}); assert r["error"]["applied"] is False, r
        r = edit("edit_feature", answer="Deny", feature="Extrude 1", parameters={"depth": "30 mm"}); assert code(r) == "DENIED" and r["error"]["applied"] is False, r
        r = edit("edit_feature", feature="Extrude 1", parameters={"depth": "13 mm"}); assert code(r) == "REGEN_ERROR" and r["error"]["applied"] is False, r
        js("mock.deaf=true"); r = edit("organize_features", action="rename", feature="Extrude 1", name="Late"); js("mock.deaf=false")
        assert code(r) == "BRIDGE_ERROR" and r["error"]["applied"].startswith("unknown"), r; ok("a failure says that nothing changed, but only when that is certain")

        # ---- several edits at once, all with the same revision ----
        for quiet in (False, True):
            js(f"mock.quiet={json.dumps(quiet)}")  # quiet: Onshape announces no change at all
            rev, out = run("status")["revision"], []
            calls = [("edit_feature", dict(feature="Extrude 1", parameters={"depth": "31 mm"})), ("edit_feature", dict(feature="Extrude 1", parameters={"note": "x"})), ("add_feature", dict(type="extrude"))]
            many = [threading.Thread(target=lambda c=c: out.append(raw_tool(c[0], **c[1], revision=rev))) for c in calls]
            [x.start() for x in many]; press("Allow once"); [x.join(60) for x in many]
            done = [r for r in out if r["ok"]]; refused = [r for r in out if code(r) == "STALE_STATE"]
            assert len(done) == 1 and len(refused) == 2 and all(r["error"]["applied"] is False for r in refused) and done[0]["revision"] > rev, out
            u = edit("undo_change", change_id=done[0]["change_id"]); assert u["ok"], u
        js("mock.quiet=false"); assert now() == "25 mm" and now("note") == "" and len(names()) == 2; ok("of several edits with one revision, only the first runs, even if Onshape announces no change")

        # ---- the keyboard is in the terminal ----
        holds[0] = False
        r = edit("edit_feature", answer="Allow for this session", feature="Extrude 1", parameters={"depth": "32 mm"}); assert r["ok"], r
        r = edit("add_feature", answer="Allow for this session", type="extrude", name="A"); assert r["ok"], r
        r = edit("organize_features", answer="Allow for this session", action="rename", feature="A", name="B"); assert r["ok"], r
        press("Agent"); click_button("Claude Code"); time.sleep(1); assert keyboard_in_terminal(), "the terminal has no focus"
        before = typed.read_bytes()
        r = edit("edit_feature", answer=None, feature="Extrude 1", parameters={"depth": "33 mm"}); assert r["ok"] and now() == "33 mm", r
        r = edit("add_feature", answer=None, type="extrude", name="C"); assert r["ok"] and names()[-1] == "C", r
        r = edit("organize_features", answer=None, action="rename", feature="C", name="D"); assert r["ok"] and names()[-1] == "D", r
        assert typed.read_bytes() == before and keyboard_in_terminal(); ok("add, edit and organize work while you type in the terminal, and nothing is typed into it")
    assert js("mock.keys.length") == 0 and js("mock.pressed") == 0, "a feature edit sent input"; ok("no feature edit sent a click or a key")
    assert not moved, moved; ok("the revision in each reply is the current one")
finally:
    run("stop")
    try: daemon.wait(10)
    except subprocess.TimeoutExpired: daemon.kill()
