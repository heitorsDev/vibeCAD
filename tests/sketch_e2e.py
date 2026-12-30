#!/usr/bin/env python3
"""edit_sketch end to end: real Chromium, the real gate and page code, against a stand-in for Onshape's own sketch
functions. It cannot show that Onshape itself behaves like the stand-in."""
import http.server, json, os, pathlib, subprocess, tempfile, threading, time
import portable
ROOT = pathlib.Path(__file__).resolve().parent.parent
BIN, PAGE = ROOT / "target/release/vibecad", (ROOT / "tests/sketch_mock.html").read_bytes()
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self): self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write(PAGE)
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()
tmp = tempfile.TemporaryDirectory(prefix="osb-", ignore_cleanup_errors=True); T = tmp.name
os.mkdir(T + "/run"); os.mkdir(T + "/config")
env = {**os.environ, "VIBECAD_TEST_HOST": "127.0.0.1", "VIBECAD_HEADLESS": "1", "VIBECAD_DEV": "1", "VIBECAD_RUNTIME": T + "/run",
       "VIBECAD_PROFILE": T + "/profile", "VIBECAD_CONFIG": T + "/config"}
def run(*a, stdin=None): return json.loads(subprocess.run([BIN, *a], env=env, input=stdin, capture_output=True, text=True, cwd=T).stdout or "{}")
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
    out = {}; a["revision"] = portable.settled(run)
    th = threading.Thread(target=lambda: out.update(tool(tool_name, **a))); th.start()
    if answer:
        try: press(answer)
        except SystemExit: th.join(5); raise SystemExit(f"FAIL: nothing was asked: {out}")
    th.join(60); return out
def code(r): return (r.get("error") or {}).get("code")
def features(): return [f["name"] for f in tool("get_model")["features"]]
def closed(): return js("!document.querySelector('.feature-dialog-main')") is True
daemon = subprocess.Popen([BIN, "start", f"http://127.0.0.1:{srv.server_port}/documents/aaa/w/bbb/e/a1"], env=env)
try:
    end = time.time() + 15
    while not run("status").get("available") and time.time() < end: time.sleep(0.1)
    portable.settled(run)
    plate = {"key": "plate", "shape": "rectangle", "corner": [0, 0], "width": "60 mm", "height": "40 mm"}
    hole = {"key": "hole", "shape": "circle", "center": [30, 20], "diameter": "12 mm"}

    # ---- refused before anyone is asked ----
    for bad, want in [(dict(draw=[plate]), "INVALID_PARAMETER"), (dict(plane="Top"), "INVALID_PARAMETER"), (dict(plane="Nope", draw=[plate]), "NOT_FOUND"), (dict(plane="JC1", draw=[plate]), "INVALID_PARAMETER"),
                      (dict(plane="Top", draw=[{**plate, "width": "60"}]), "INVALID_PARAMETER"), (dict(plane="Top", draw=[{**hole, "diameter": "0 mm"}]), "INVALID_PARAMETER"), (dict(plane="Top", draw=[plate, plate]), "INVALID_PARAMETER"),
                      (dict(plane="Top", draw=[plate], constraints=[{"type": "parallel", "items": ["plate.bottom", "lid.top"]}]), "NOT_FOUND"), (dict(plane="Top", draw=[plate], constraints=[{"type": "parallel", "items": ["plate.bottom"]}]), "INVALID_PARAMETER"),
                      (dict(plane="Top", draw=[{"key": "a", "shape": "arc", "from": [0, 0], "to": [10, 0], "through": [5, 0]}]), "INVALID_PARAMETER"), (dict(sketch="Top", draw=[plate]), "UNSUPPORTED")]:
        r = edit("edit_sketch", answer=None, **bad); assert code(r) == want, (bad, r)
    ok("wrong sketches are refused before asking")
    r = edit("edit_sketch", answer="Deny", plane="Top", draw=[plate]); assert code(r) == "DENIED" and closed() and len(features()) == 3, r; ok("a denied sketch changes nothing")

    # ---- the first milestone ----
    args = dict(plane="Top", name="Base", draw=[plate, hole], constraints=[{"type": "horizontal", "items": ["plate.bottom"]}, {"type": "coincident", "items": ["plate.bottom_left", "origin"]}],
                dimensions=[{"items": ["plate.left", "hole.center"], "value": "30 mm"}, {"items": ["plate.bottom_left", "hole.center"], "value": "20 mm", "direction": "vertical"}])
    r = edit("edit_sketch", answer=None, preview=True, **args)
    assert r["applied"] is False and len(r["preview"]["entities"]) == 5 and closed() and len(features()) == 3, r; ok("a preview is cancelled")
    r = edit("edit_sketch", **args); assert r["ok"] and r["applied"] and r["name"] == "Base" and "warning" not in r, r
    assert js("mock.plane") == ["PTOP"] and js("mock.closed") == 1 and [d["value"] for d in r["dimensions"]] == ["60 mm", "40 mm", "12 mm", "30 mm", "20 mm"], r
    assert r["fully_defined"] is True, r; base = r; ok("a dimensioned rectangle and circle in one call")
    s = tool("get_sketch", sketch="Base"); assert s["ok"], s; by = {e["id"]: e for e in s["entities"]}
    assert len(by) == 5 and set(r["entities"]) == set(by) and set(r["names"]) >= {"plate.bottom", "plate.top_right", "hole", "hole.center"}, s; ok("names map to the stored entities")
    assert js("mock.log.at(-1)") == ["COINCIDENT", ["S:" + r["names"]["plate.bottom_left"], "PORIGIN"]], js("mock.log"); ok("constraints get the right items, and the origin")

    # ---- change it ----
    size = next(d["id"] for d in r["dimensions"] if d["value"] == "12 mm")
    def stored(): return js(f"model_.get({json.dumps(base['feature_id'])}).constraints.find(c=>c.entityId==={json.dumps(size)}).parameters.at(-1).expression")
    r = edit("edit_sketch", sketch="Base", set=[{"dimension": size, "value": "14 mm"}]); assert r["ok"] and stored() == "14 mm", r
    s = tool("get_sketch", sketch="Base"); assert next(e for e in s["entities"] if e["type"] == "circle")["radius"] == 7 and s["fully_defined"] is True, s; ok("reading gives the solved size, not the drawn one")
    u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and stored() == "12 mm", u; ok("change a dimension and undo it")
    r = edit("edit_sketch", sketch="Base", draw=[{"key": "rib", "shape": "line", "from": [5, 5], "to": [25, 5], "length": "20 mm", "construction": True}, {"key": "a", "shape": "arc", "from": [40, 10], "to": [50, 10], "through": [45, 15]}, {"key": "p", "shape": "point", "at": [3, 4]}])
    s = tool("get_sketch", sketch="Base"); rib = next(e for e in s["entities"] if e["id"] == r["names"]["rib"])
    assert r["ok"] and len(s["entities"]) == 8 and rib["construction"] is True and sum(e["construction"] for e in s["entities"]) == 1, (r, s); ok("add a line, an arc and a point to an existing sketch")
    u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and len(tool("get_sketch", sketch="Base")["entities"]) == 5, u; ok("undo removes what was added")
    r = edit("edit_sketch", sketch="Base", delete=[base["names"]["hole"]]); assert r["ok"] and len(tool("get_sketch", sketch="Base")["entities"]) == 4 and "undo_note" in r, r; ok("delete an entity")

    # ---- failures leave nothing behind ----
    before = js("JSON.stringify([...model_])")
    for flag in ["refuseSize", "refuseConstraint", "unsolvable"]:
        js(f"mock.{flag}=true"); r = edit("edit_sketch", **{**args, "name": "Bad"}); js(f"mock.{flag}=false")
        assert code(r) == "REGEN_ERROR" and "Nothing was changed" in r["error"]["message"] and closed() and js("mock.closed") == 0 and js("JSON.stringify([...model_])") == before, (flag, r)
    ok("a refused size, constraint or solution cancels the whole sketch")
    r = edit("edit_sketch", plane="Top", draw=[{"key": "a", "shape": "arc", "from": [0, 0], "to": [0.1, 0], "through": [0.05, 0.05]}]); assert code(r) == "REGEN_ERROR" and "too close" in r["error"]["message"] and closed(), r; ok("an arc Onshape would ignore is refused")
    r = edit("edit_sketch", plane="Top", draw=[{**hole, "diameter": "0.1 mm"}]); assert r["ok"] and tool("get_sketch", sketch=r["feature_id"])["entities"][0]["radius"] == 0.05, r; ok("a tiny circle is drawn")
    # ---- building on what exists ----
    wall = {"key": "wall", "shape": "line", "from": [0, 0], "to": [0, 80]}; ball = {"key": "ball", "shape": "circle", "center": [45, 40], "diameter": "90 mm"}
    r = edit("edit_sketch", plane="Top", name="Shot", draw=[wall, ball], constraints=[{"type": "tangent", "items": ["ball", "wall"]}]); assert r["ok"], r; shot = r
    at = lambda item: {"sketch": "Shot", "item": shot["names"][item]}
    wheel = {"key": "wheel", "shape": "circle", "center": [115, 60], "rough_diameter": 50}
    js("mock.log=[];mock.directions=[]")
    r = edit("edit_sketch", plane="Top", name="Wheel", draw=[wheel, {"key": "path", "shape": "use", "of": at("wall"), "construction": True}],
             constraints=[{"type": "tangent", "items": ["wheel", at("ball")]}, {"type": "coincident", "items": ["path.start", "Front"]}],
             dimensions=[{"items": ["wheel.center", at("ball.center")], "value": "75 mm"}, {"items": ["wheel.center", at("ball.center")], "value": "70 mm", "direction": "horizontal"}, {"items": [at("ball.center"), "wheel.center"], "value": "20 mm", "direction": "vertical"}, {"items": ["wheel.center", "JV1"], "value": "35 mm", "direction": "aligned"}])
    assert r["ok"] and "warning" not in r and len(r["dimensions"]) == 4, r
    log = js("mock.log"); far = "X:" + shot["feature_id"] + "/"
    assert log == [["USE", far + shot["names"]["wall"]], ["TANGENT", ["S:" + r["names"]["wheel"], far + shot["names"]["ball"]]], ["COINCIDENT", ["S:" + r["names"]["path.start"], "PFRONT"]]], log
    assert js("mock.directions") == ["MINIMUM", "HORIZONTAL", "VERTICAL", "MINIMUM"], js("mock.directions"); ok("a second sketch is tied to the first, a plane and a part")
    ok("two points far apart get one straight distance, and x or y only when asked")
    assert any("of Shot" in x for x in r["linked_to"]) and "Front" in r["linked_to"] and "not_attached" not in r, r
    assert len(r["placed_by_x_and_y"]) == 1, r
    loose = {"key": "peg", "shape": "circle", "center": [80, 60], "diameter": "5 mm"}
    r = edit("edit_sketch", preview=True, answer=None, plane="Top", draw=[loose]); assert r["preview"]["linked_to"] == [] and r["preview"]["not_attached"][0]["same_place_as"]["id"] == "JV1", r
    r = edit("edit_sketch", preview=True, answer=None, plane="Top", draw=[loose], constraints=[{"type": "coincident", "items": ["peg.center", "JV1"]}]); assert "not_attached" not in r["preview"], r; ok("a point that only matches by number is reported, an attached one is not")
    for bad, want in [(dict(plane="Top", draw=[wheel], constraints=[{"type": "tangent", "items": [at("ball"), at("wall")]}]), "INVALID_PARAMETER"), (dict(plane="Top", draw=[wheel], constraints=[{"type": "tangent", "items": ["wheel", {"sketch": "Shot", "item": "nope"}]}]), "NOT_FOUND"),
                      (dict(plane="Top", draw=[wheel], constraints=[{"type": "tangent", "items": ["wheel", "Shot"]}]), "INVALID_PARAMETER"), (dict(sketch="Base", draw=[wheel], constraints=[{"type": "tangent", "items": ["wheel", at("ball")]}]), "INVALID_PARAMETER"),
                      (dict(plane="Top", draw=[{"key": "c", "shape": "circle", "center": [0, 0]}]), "INVALID_PARAMETER"), (dict(plane="Top", draw=[{"key": "c", "shape": "use", "of": "nope"}]), "NOT_FOUND")]:
        r = edit("edit_sketch", answer=None, **bad); assert code(r) == want, (bad, r)
    ok("wrong outside references are refused before asking")
    js("mock.hidden=true"); r = edit("edit_sketch", plane="Top", draw=[wheel], constraints=[{"type": "tangent", "items": ["wheel", at("ball")]}]); js("mock.hidden=false")
    assert code(r) == "UNAVAILABLE" and "Nothing was changed" in r["error"]["message"] and closed(), r; ok("a sketch that is not shown is named, not guessed")

    js("mock.openMeasure()"); r = edit("edit_sketch", plane="Top", draw=[wheel]); assert r["ok"] and js("mock.measuring") is False and closed(), r; ok("an open Measure panel does not stop an edit")
    js("document.querySelector('#app').innerHTML='<div class=\"feature-dialog-main\"><span class=\"ns-dialog-title\">Extrude</span></div>'")
    r = edit("edit_sketch", answer=None, plane="Top", draw=[wheel]); assert code(r) == "USER_BUSY", r; js("document.querySelector('#app').innerHTML=''"); ok("a feature the user is editing still does")
    assert js("mock.input") == 0; ok("no click or key reached the page")
finally:
    run("stop")
    try: daemon.wait(10)
    except subprocess.TimeoutExpired: daemon.kill()
