#!/usr/bin/env python3
"""The assembly, FeatureScript and tab tools, end to end: real Chromium, real input, the real gate and page code,
against a mock of Onshape. It cannot show that Onshape itself behaves like the mock."""
import http.server, json, os, pathlib, subprocess, tempfile, threading, time
import portable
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
    out = {}; a["revision"] = portable.settled(run)
    th = threading.Thread(target=lambda: out.update(tool(tool_name, **a))); th.start()
    if answer: press(answer)
    th.join(40); return out
holds, moved = [False], []
def tool(tool_name, **a):
    r = raw_tool(tool_name, **a)
    # Nobody touches the page between calls, so the revision in a reply must still be right a moment later.
    if holds[0] and "revision" in r and "revision" in a or tool_name == "open_tab":
        time.sleep(0.7); now = run("status")["revision"]
        if now != r["revision"]: moved.append((tool_name, code(r), r["revision"], now))
    return r
def code(r): return (r.get("error") or {}).get("code")
daemon = subprocess.Popen([BIN, "start", f"http://127.0.0.1:{srv.server_port}/documents/aaa/w/bbb/e/a1"], env=env)
try:
    end = time.time() + 15
    while not run("status").get("available") and time.time() < end: time.sleep(0.1)
    portable.settled(run)

    # ---- reading ----
    a = tool("get_assembly"); assert a["ok"] and [i["name"] for i in a["instances"]] == ["Part 1 <1>", "Part 2 <1>"], a
    assert a["instances"][1]["position"]["origin"] == [50, 0, 0] and a["instances"][0]["fixed"] is False and a["mates"] == [], a; ok("instances with positions")
    g = tool("query_geometry", instance="Part 2 <1>", kind="face"); assert {i["id"] for i in g["items"]} == {"JLG", "JLH"} and all(i["instance"] == "I2" for i in g["items"]), g; ok("faces of one instance only")
    g = tool("query_geometry", instance="Part 1 <1>", facing="+Z", furthest="+Z"); assert [i["id"] for i in g["items"]] == ["JIK"] and g["items"][0]["in_assembly"]["centre"] == [10, 10, 25], g; top = g["items"][0]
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
    r = edit("add_mate", first=first, second={**second, "item": "JLH"}); assert code(r) == "REGEN_ERROR" and r["error"]["applied"] is False and js("!!document.querySelector('.feature-dialog-main')") is False, r; ok("a refused point closes the dialog")
    js("mock.failMates=true"); r = edit("add_mate", first=first, second=second); assert code(r) == "REGEN_ERROR" and "overdefined" in r["error"]["message"] and not tool("get_assembly")["mates"], r; ok("a mate that fails is cancelled")

    # ---- instances ----
    js("mock.failMates=false")
    r = edit("insert_instance", part="Part 2", count=3); assert r["ok"] and [i["name"] for i in r["instances"]] == ["Part 2 <2>", "Part 2 <3>", "Part 2 <4>"], r; copies = r
    a = tool("get_assembly"); assert a["instances"][1]["position"]["origin"] == [50, 0, 0] and a["instances"][2]["position"]["origin"] == [0, 0, 0], a; ok("several copies in one step, each with its own position")
    for c in copies["instances"][:2]:
        m = edit("add_mate", first={"instance": c["id"], "item": "JLG"}, second=dict(instance="Part 1 <1>", item=top)); assert m["ok"] and m["instances"][0]["after"]["origin"] == [50, 0, 30] and m["instances"][0]["box"] == {"min": [50, 0, 30], "max": [70, 20, 50]} and m["mate"]["connects"][0]["id"] == c["id"], m
    hole = tool("query_geometry", instance="I1", kind="edge", shape="circle", radius_mm=3)["items"]; assert [(e["id"], e["in_assembly"]["centre"]) for e in hole] == [("JHE", [60, 10, 55])], hole
    m = edit("add_mate", first={"instance": copies["instances"][2]["id"], "item": "JLE", "at": "circle_centre"}, second={"instance": "I1", "item": hole[0], "at": "circle_centre"}); assert m["ok"] and js("mock.point") == 3, m
    u = edit("undo_change", change_id=m["change_id"]); assert u["ok"], u; ok("a copy is fastened to a hole edge found by its radius")
    a = tool("get_assembly"); assert len(a["mates"]) == 2 and a["instances"][3]["position"]["origin"] == [50, 0, 30]; ok("each copy gets its own mate, and only that copy moves")
    r = edit("organize_instances", action="rename", items=[a["mates"][0]["id"]], name="Screw 1"); assert r["ok"] and r["mates"][0]["name"] == "Screw 1", r
    r = edit("organize_instances", action="suppress", items=["Screw 1"]); assert r["ok"] and r["mates"][0]["suppressed"] is True, r; ok("a mate is renamed and suppressed")
    r = edit("organize_instances", action="delete", items=[m["id"] for m in a["mates"]]); assert r["ok"] and not tool("get_assembly")["mates"], r; ok("several mates are deleted at once")
    r = edit("insert_instance", part="Part 1"); assert code(r) == "AMBIGUOUS" and {"part": "Part 1", "tab": "Part Studio 2", "tab_id": "c2"} in r["error"]["candidates"], r
    r = edit("insert_instance", part="Part 1", tab="c1"); assert r["ok"], r; u = edit("undo_change", change_id=r["change_id"]); assert u["ok"], u; ok("the tab chooses between parts of one name")
    for part, want in [("Nope", "NOT_FOUND"), ("Twin", "AMBIGUOUS"), ("Bracket", "INVALID_PARAMETER")]:
        r = edit("insert_instance", part=part); assert code(r) == want and r["error"]["applied"] is False and not js("!!btTs.injector.AssemblyService.currentOpenAssemblyDialog"), (part, r)
    js("mock.failInsert=2"); r = edit("insert_instance", part="Part 2", count=3); assert code(r) == "BRIDGE_ERROR" and "no room" in r["error"]["message"] and r["error"]["applied"] is False, r
    assert len(tool("get_assembly")["instances"]) == 5; ok("a missing, ambiguous, configured or failed part inserts nothing and closes the panel")

    # ---- configurations ----
    assert r["error"]["applied"] is False
    for setup, want in [({"Size": "Huge"}, "INVALID_PARAMETER"), ({"Colour": "Red"}, "NOT_FOUND"), ({"Gap": "2"}, "UNSUPPORTED")]:
        r = edit("insert_instance", part="Bracket", configuration=setup); assert code(r) == want and r["error"]["applied"] is False, (setup, r)
    r = edit("insert_instance", part="Part 2", configuration={"Size": "Large"}); assert code(r) == "INVALID_PARAMETER", r; ok("a wrong configuration inserts nothing")
    large = edit("insert_instance", part="Bracket", configuration={"Size": "Large"}); assert large["ok"] and large["instances"][0]["configuration"] == {"List_1": "Large"}, large
    small = edit("insert_instance", part="Bracket", configuration={}); assert small["ok"] and small["instances"][0]["configuration"] == {"List_1": "d"}, small
    tops = [[e["centre"][2] for e in tool("query_geometry", instance=x["instances"][0]["id"], ids=["JLG"])["items"]] for x in (large, small)]; assert tops == [[60], [30]], tops; ok("two configurations of one part have their own geometry")
    for x in (small, large): u = edit("undo_change", change_id=x["change_id"]); assert u["ok"], u

    # ---- subassemblies ----
    js("mock.addSub('A1');mock.addSub('A2')"); a = tool("get_assembly"); inner = [(i["id"], i["inside"], i["position"]["origin"][0]) for i in a["instances"] if "inside" in i]
    assert inner == [("A1.K1", "A1", 100), ("A2.K1", "A2", 200)] and [i["kind"] for i in a["instances"] if i["id"] == "A1"] == ["assembly"], a; ok("the parts inside two copies of a subassembly are told apart")
    g = tool("query_geometry", instance="A2.K1", ids=["JLG"]); assert g["items"][0]["in_assembly"]["centre"] == [210, 10, 30], g
    g = tool("query_geometry", instance="A1"); assert code(g) == "INVALID_PARAMETER" and g["error"]["parts"] == [{"id": "A1.K1", "name": "Part 2 <1>"}], g
    r = edit("organize_instances", answer=None, action="fix", items=["A1.K1"]); assert code(r) == "UNSUPPORTED", r; ok("a part inside is read, but not changed from outside")
    assert tool("query_geometry", instance="Part 2 <1>", ids=["JLG"])["items"][0]["instance"] == "I2"
    r = edit("organize_instances", action="delete", items=["A1", "A2"]); assert r["ok"], r

    # ---- standard content ----
    assert tool("find_standard_part")["standards"] == ["DIN", "ISO"] and tool("find_standard_part", standard="iso")["categories"] == ["Bolts & screws", "Nuts"]
    f = tool("find_standard_part", standard="ISO", category="Bolts & screws"); assert f["groups"] == [{"group": "Hex head", "parts": ["Other"]}, {"group": "Socket head", "parts": ["Cap screw"]}], f
    screw = dict(standard="ISO", category="Bolts & screws", group="Socket head", part="Cap screw")
    f = tool("find_standard_part", **screw, options={"Size": "M3"}); assert [(o["name"], o["value"], o["choices"]) for o in f["options"]] == [("Size", "M3", ["M3", "M4"]), ("Length", "12", ["8", "12"]), ("Material", "Steel", ["Steel", "Brass"])], f; ok("standard content is looked up step by step")
    for bad, want in [(dict(options={"Size": "M3"}), "INVALID_PARAMETER"), (dict(options={"Size": "M3", "Length": "16"}), "INVALID_PARAMETER"), (dict(options={"Head": "1"}), "NOT_FOUND"), (dict(part="Rivet", options={}), "NOT_FOUND")]:
        r = edit("insert_standard_part", answer=None, **{**screw, **bad}); assert code(r) == want, (bad, r)
    ok("a missing or impossible size is refused before asking")
    r = edit("insert_standard_part", answer="Deny", **screw, options={"Size": "M3", "Length": "12"}); assert code(r) == "DENIED", r
    r = edit("insert_standard_part", **screw, options={"Length": "12", "Size": "M3"}, count=2); assert r["ok"] and [i["name"] for i in r["instances"]][0].startswith("Cap screw M3 x 12") and len(r["instances"]) == 2 and r["instances"][0]["standard_content"], r
    u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and len(tool("get_assembly")["instances"]) == 5 and not js("!!btTs.injector.AssemblyService.currentOpenAssemblyDialog"), u; ok("screws of a chosen size are inserted, and undone")
    js("mock.shelfDown=true"); assert code(tool("find_standard_part")) == "BRIDGE_ERROR"; js("mock.shelfDown=false")
    js("mock.blind=true"); a = tool("get_assembly"); assert a["instances"][0]["position"]["unknown"], a; js("mock.blind=false"); ok("a position that is not loaded is unknown, not the origin")

    r = edit("organize_instances", action="fix", items=["Part 2 <2>", "I2"]); assert r["ok"] and all(i["fixed"] is True for i in r["instances"]), r
    u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and not any(i["fixed"] for i in u["instances"]), u; ok("fix several and undo")
    r = edit("organize_instances", action="suppress", items=["I2"]); assert r["ok"] and r["instances"][0]["suppressed"] is True, r
    r = edit("organize_instances", action="hide", items=["I2"]); assert r["ok"] and r["instances"][0]["hidden"] is True, r
    u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and u["instances"][0]["hidden"] is False, u; ok("suppress, hide and show")
    u = edit("undo_change", change_id=copies["change_id"]); assert u["ok"] and len(tool("get_assembly")["instances"]) == 2, u; ok("undo removes every inserted copy")
    r = edit("organize_instances", action="delete", items=["I2"]); assert r["ok"] and len(tool("get_assembly")["instances"]) == 1, r; ok("delete asks, then deletes")

    # ---- tabs ----
    holds[0] = True
    t = tool("list_tabs"); assert [(x["name"], x["type"], x["open"]) for x in t["tabs"]][0] == ("Assembly 1", "Assembly", True), t
    r = edit("manage_tab", action="rename", tab="Assembly 1", name="Gearbox"); assert r["ok"] and r["tab"]["name"] == "Gearbox", r; ok("rename a tab")
    r = edit("manage_tab", action="duplicate", tab="Part Studio 1"); assert r["ok"] and r["tab"]["name"] == "Part Studio 1 - Copy", r; ok("duplicate a tab")

    # ---- other documents ----
    link = "https://cad.onshape.com/documents/da5fe16b33cc63bf8b9e7e78/"
    for bad, want in [(dict(document="https://example.com/documents/da5fe16b33cc63bf8b9e7e78"), "INVALID_PARAMETER"), (dict(document="f" * 24), "NOT_FOUND"), (dict(document="0" * 24), "NOT_FOUND"), (dict(document=link + "v/" + "a" * 24), "NOT_FOUND")]:
        r = edit("insert_instance", answer=None, part="Servo V2", **bad); assert code(r) == want, (bad, r)
    ok("documents that are missing, private or without a version are said before asking")
    r = edit("insert_instance", part="Servo V2", document=link + "w/" + "b" * 24 + "/e/5b44a050e0b24df3e47c76dc"); assert r["ok"] and r["instances"][0]["name"].startswith("Servo V2") and js("mock.version") == "V2", r; edit("undo_change", change_id=r["change_id"])
    r = edit("insert_instance", part="Servo V1", tab="Servos", document=link + "v/dc1a15dae669d740ea2d5551"); assert r["ok"] and js("mock.version") == "V1", r; edit("undo_change", change_id=r["change_id"]); ok("a part of another document, in its latest or a given version")
    r = edit("insert_instance", part="Part 1", tab="c1"); assert r["ok"], r; edit("undo_change", change_id=r["change_id"]); ok("this document is offered again afterwards")

    # ---- part studio ----
    assert tool("open_tab", tab="c1")["ok"]
    r = tool("render_view", view="top"); assert r["ok"] and r["image"] and js("mock.keys.join()") == "shift+5,f", (r.get("error"), js("mock.keys.join()")); ok("a picture from the top")
    s = tool("highlight", items=["JIK"]); assert s["selected"] == ["JIK"], s
    feats = lambda: [f["name"] for f in tool("get_model")["features"]]; had = feats()
    r = edit("derive_part", answer=None, preview=True, part="Part 2"); assert r["applied"] is False and [p["name"] for p in r["preview"]["new_parts"]] == ["Servo"] and feats() == had, r; ok("bringing a part into a Part Studio can be tried first")
    r = edit("derive_part", part="Part 2", name="Servo body"); assert r["ok"] and js("mock.derived") == "Part 2" and r["name"] == "Servo body" and [p["name"] for p in r["new_parts"]] == ["Servo"], r
    u = edit("undo_change", change_id=r["change_id"]); assert u["ok"] and feats() == had, u; js("extra=false"); ok("a part is brought into a Part Studio, named, and undone")
    r = edit("derive_part", part="Servo V2", document=link); assert r["ok"] and js("mock.derived") == "Servo V2", r; edit("undo_change", change_id=r["change_id"]); js("extra=false"); ok("also from another document")
    r = edit("derive_part", part="Nope"); assert code(r) == "NOT_FOUND" and r["error"]["applied"] is False and feats() == had, r
    js("mock.refuseDerive=true"); r = edit("derive_part", part="Part 2"); js("mock.refuseDerive=false"); assert code(r) == "REGEN_ERROR" and r["error"]["applied"] is False and feats() == had, r; ok("a part that is missing or refused leaves nothing behind")
    r = tool("open_tab", tab="Feature Studio 1"); assert r["ok"] and r["opened"]["open"], r; ok("open a tab")
    assert code(tool("get_assembly")) == "UNSUPPORTED"

    # ---- import ----
    part = pathlib.Path(T, "2004-0025 servo.step"); part.write_text("ISO-10303-21;"); other = pathlib.Path(T, "notes.txt"); other.write_text("private"); iges = pathlib.Path(T, "a.iges"); iges.write_text("x")
    for bad, want in [(dict(path=str(other)), "UNSUPPORTED"), (dict(path="servo.step"), "INVALID_PARAMETER"), (dict(path=T + "/gone.step"), "NOT_FOUND"), (dict(path=str(iges)), "UNSUPPORTED"), (dict(path=str(other), file={"name": "x.step", "size": 1}), "UNSUPPORTED")]:
        r = edit("import_file", answer=None, **bad); assert code(r) == want, (bad, r)
    ok("only CAD files that exist and Onshape can read are offered")
    r = edit("import_file", answer="Deny", path=str(part)); assert code(r) == "DENIED" and js("mock.upload") is None, r; ok("nothing is uploaded without your yes")
    r = edit("import_file", path=str(part), flatten=True); assert r["ok"] and r["applied"] and [(t["name"], t["type"]) for t in r["tabs"]] == [(part.name, "file"), (part.stem, "Part Studio")] and "next" in r, r
    assert js("mock.upload") == {"name": part.name, "text": "ISO-10303-21;", "flat": True}, js("mock.upload"); ok("a STEP file is uploaded and its new tabs are returned")
    js("mock.failUpload=true"); r = edit("import_file", path=str(part)); js("mock.failUpload=false"); assert code(r) == "REGEN_ERROR" and "could not upload" in r["error"]["message"], r; ok("a failed upload is said")
    out = {}; rev = portable.settled(run); th = threading.Thread(target=lambda: out.update(raw_tool("import_file", revision=rev, path=str(part)))); th.start(); time.sleep(1); js("mock.upload=null"); part.write_text("ISO-10303-21; swapped"); press("Allow once"); th.join(40)
    assert code(out) == "STALE_STATE" and js("mock.upload") is None, out; ok("a file that changed after the question is not uploaded")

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
