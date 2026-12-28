#!/usr/bin/env python3
"""The assembly, FeatureScript and tab tools, end to end: real Chromium, real input, the real gate and page code,
against a mock of Onshape. It cannot show that Onshape itself behaves like the mock."""
import http.server, json, os, pathlib, subprocess, tempfile, threading, time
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
holds, moved = [False], []
def tool(tool_name, **a):
    r = raw_tool(tool_name, **a)
    # Nobody touches the page between calls, so the revision in a reply must still be right a moment later.
    if holds[0] and "revision" in r:
        time.sleep(0.7); now = run("status")["revision"]
        if now != r["revision"]: moved.append((tool_name, code(r), r["revision"], now))
    return r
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

    # ---- tabs ----
    holds[0] = True
    t = tool("list_tabs"); assert [(x["name"], x["type"], x["open"]) for x in t["tabs"]][0] == ("Assembly 1", "Assembly", True), t
    r = edit("manage_tab", action="rename", tab="Assembly 1", name="Gearbox"); assert r["ok"] and r["tab"]["name"] == "Gearbox", r; ok("rename a tab")
    r = edit("manage_tab", action="duplicate", tab="Part Studio 1"); assert r["ok"] and r["tab"]["name"] == "Part Studio 1 - Copy", r; ok("duplicate a tab")

    # ---- part studio ----
    assert tool("open_tab", tab="c1")["ok"]
    m = tool("get_model"); assert m["ok"], m
    assert [f["name"] for f in m["features"]] == ["Extrude 1"] and m["parts"][0]["name"] == "Part 1", m
    depth = lambda f="Extrude 1": [p["value"] for p in tool("get_feature", feature=f)["parameters"]][0]
    r = edit("edit_feature", answer=None, preview=True, feature="Extrude 1", parameters={"depth": "30 mm"}); assert r["applied"] is False and depth() == "25 mm", r; ok("a feature preview is cancelled")
    r = edit("edit_feature", feature="Extrude 1", parameters={"depth": "13 mm"}); assert code(r) == "REGEN_ERROR" and "did not regenerate" in r["error"]["message"] and depth() == "25 mm", r; ok("a change that fails to build is cancelled")
    r = edit("edit_feature", feature="Extrude 1", parameters={"depth": "30 mm"}); assert r["ok"] and r["after"] == {"depth": "30 mm"} and depth() == "30 mm", r
    u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and depth() == "25 mm", u; ok("edit a feature and undo it")
    r = edit("add_feature", type="extrude", parameters={"depth": "8 mm"}, name="Boss"); assert r["ok"] and r["name"] == "Boss" and depth("Boss") == "8 mm", r; boss = r
    s = edit("organize_features", action="suppress", feature="Boss"); assert s["ok"] and s["features"][1]["suppressed"], s
    u = edit("undo_change", change_id=s["change_id"]); assert u["ok"] and not u["features"][1]["suppressed"], u
    n = edit("organize_features", action="rename", feature="Boss", name="Post"); assert n["ok"], n; ok("add, suppress and rename a feature")
    u = edit("undo_change", change_id=boss["change_id"]); assert u["ok"] and len(tool("get_model")["features"]) == 1, u; ok("undo removes the added feature")
    r = tool("render_view", view="top"); assert r["ok"] and r["image"] and js("mock.keys.join()") == "shift+5,f", (r.get("error"), js("mock.keys.join()")); ok("a picture from the top")
    s = tool("highlight", items=["JIK"]); assert s["selected"] == ["JIK"], s
    r = tool("open_tab", tab="Feature Studio 1"); assert r["ok"] and r["opened"]["open"], r; ok("open a tab")
    assert code(tool("get_assembly")) == "UNSUPPORTED"

    holds[0] = False; assert not moved, moved; ok("the revision in a reply is the current one")

    # ---- FeatureScript ----
    c = tool("get_featurescript"); assert "boss = 1" in c["code"] and c["uncommitted"] is False and c["notices"]["unknown"], c; ok("read code")
    r = edit("write_featurescript", replace=[{"old": "boss = 1", "new": "boss = oops()"}]); assert code(r) == "REGEN_ERROR" and r["error"]["notices"] == [{"message": "Function oops not found", "level": "warning", "at": [{"tab": "Feature Studio 1", "line": 4, "column": 9}]}], r
    c = tool("get_featurescript"); assert "boss = 1" in c["code"] and c["uncommitted"] is False, c; ok("code with errors is put back, with the line returned")
    r = edit("write_featurescript", replace=[{"old": "boss = 1", "new": "boss = 2"}]); assert r["ok"] and r["committed"], r
    assert "boss = 2" in tool("get_featurescript")["code"]; ok("clean code is committed")
    u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and "boss = 1" in tool("get_featurescript")["code"], u; ok("undo restores the old code")
    r = edit("write_featurescript", answer=None, replace=[{"old": "e", "new": "f"}]); assert code(r) == "AMBIGUOUS", r
    js("mock.mangle=true"); r = edit("write_featurescript", replace=[{"old": "boss = 1", "new": "addme = 1"}]); assert code(r) == "BRIDGE_ERROR" and "put back" in r["error"]["message"] and "boss = 1" in tool("get_featurescript")["code"], r; ok("a changed insertion is noticed and put back")
    js("const t=document.querySelector('.ace_editor textarea');t.value+='// mine';t.oninput()"); r = edit("write_featurescript", answer=None, replace=[{"old": "boss = 1", "new": "boss = 3"}]); assert code(r) == "USER_BUSY", r; ok("your uncommitted code is never overwritten")

    p = tool("list_panels"); assert p["panels"] == [{"id": "abc123", "name": "Part Inserter"}], p; ok("sidebar apps are listed")
    assert js("mock.trusted") is True; ok("only real clicks were used")
finally:
    run("stop")
    try: daemon.wait(10)
    except subprocess.TimeoutExpired: daemon.kill()
