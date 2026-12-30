#!/usr/bin/env python3
"""End-to-end test: real Chromium (headless) against a mock Onshape page."""
import http.server, json, os, pathlib, subprocess, tempfile, threading, time

ROOT = pathlib.Path(__file__).resolve().parent.parent
BIN = ROOT / "target/release/vibecad"
PAGE = """<!doctype html><title>mock doc | Part Studio 1</title>
<nav class="navbar fixed-top"></nav><div class="element-measurement-area" style="height:20px"></div><script>
const subject=()=>{const f=new Set();return{subscribe(g){f.add(g);return{unsubscribe:()=>f.delete(g)}},fire(v){f.forEach(g=>g(v))}}};
const list={_listName:'selectionList',items:[],eventObservable:subject(),toArray(){return this.items}};
const model={numberOfDefaultFeaturesInPartStudio:4,regenErrors:{errors:[]},nodesChangedSubject:subject(),isOperationInProgressSubject:subject()};
window.btTs={selectionMgr:{getAllSelectionLists:()=>[list],getElementModelForUsage:()=>model,
 getFeatureAssociatedWithSelection:()=>({gbtmfeature:{name:'Extrude 1',featureId:'F1'}})}};
const edge={selectionId:'JH1',type:0,entityMetaData:{featureIds:['F1'],geometries:[{edgeType:3}],bodyMetaData:{name:'Part 1'}}};
const odd={selectionId:'JX9',type:0,entityMetaData:{geometries:[{surfaceType:77}]}};
const cmd=new EventSource('/cmd'); cmd.onmessage=e=>{
 if(e.data==='select'){list.items=[edge];list.eventObservable.fire();setTimeout(()=>document.querySelector('.element-measurement-area').innerText='Diameter:\\n0.655in',100)}
 if(e.data==='odd'){list.items=[odd];list.eventObservable.fire()}
 if(e.data==='change'){model.nodesChangedSubject.fire()}
 if(e.data==='reload')location.reload();
 if(e.data==='flaky')location.href='/flaky';
 if(e.data==='leave')location.href=location.href.replace('127.0.0.1','localhost').replace('/documents/','/signin/');
};</script>"""
commands = []
# Like Onshape: nothing shows until the main script loads. It fails 3 times, as after a network change.
FLAKY = '<!doctype html><title>x</title><input type="hidden"><div id="root"></div><script src="/app.js"></script>'
app_loads = []

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == "/app.js":
            app_loads.append(time.time())
            if len(app_loads) <= 3: self.close_connection = True; self.connection.close(); return
            self.send_response(200); self.end_headers()
            self.wfile.write(b"document.body.innerHTML='<nav class=\"navbar fixed-top\">app</nav>'"); return
        self.send_response(200)
        if self.path == "/cmd":
            self.send_header("Content-Type", "text/event-stream"); self.end_headers()
            q = []; commands.append(q)
            try:
                while True:
                    while q: self.wfile.write(f"data: {q.pop(0)}\n\n".encode()); self.wfile.flush()
                    time.sleep(0.005)
            except OSError: return
        self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write((FLAKY if self.path == '/flaky' else PAGE).encode())

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()
tmp = tempfile.TemporaryDirectory(prefix="osb-", ignore_cleanup_errors=True)
env = {**os.environ, "VIBECAD_TEST_HOST": "127.0.0.1", "VIBECAD_HEADLESS": "1", "VIBECAD_TERMINAL": "1",
       "VIBECAD_RUNTIME": tmp.name + "/run", "VIBECAD_PROFILE": tmp.name + "/profile", "VIBECAD_CONFIG": tmp.name + "/config"}
os.mkdir(tmp.name + "/run")
run = lambda *a, **k: subprocess.run([BIN, *a], env=env, capture_output=True, text=True, **k)
state = lambda: json.loads(run("status").stdout or "{}")
def until(f, what, limit=15):
    end = time.time() + limit
    while time.time() < end:
        s = state()
        if f(s): return s
        time.sleep(0.02)
    raise SystemExit(f"FAIL: {what}\nlast state: {json.dumps(state(), indent=1)}")
def tell(c): commands[-1].append(c)
def ok(name): print("ok  ", name)

assert run("context").stdout == "" and run("context").returncode == 0; ok("hook is silent when vibeCAD is off")
url = f"http://127.0.0.1:{srv.server_port}/documents/aaa/w/bbb/e/ccc"
daemon = subprocess.Popen([BIN, "start", url], env=env)
try:
    s = until(lambda s: s.get("available") and s["target"]["tab_type"], "page is reported", 60) # the first browser start on a fresh CI machine is slow
    assert s["target"]["document"] == "mock doc" and s["target"]["editable"] and s["selection"]["total"] == 0; ok("target and empty selection")
    t = time.time(); tell("select")
    s = until(lambda s: s["selection"]["total"] == 1, "selection arrives"); ms = (time.time() - t) * 1000
    assert s["measurement"]["state"] == "pending"; ok(f"selection visible to a client in {ms:.0f} ms, measurement marked pending")
    assert ms < 200, ms
    until(lambda s: s["measurement"].get("text") == "Diameter:; 0.655in" or s["measurement"].get("text") == "Diameter:0.655in" or s["measurement"]["state"] == "ready", "measurement settles")
    ctx = run("context").stdout; assert 'circular edge JH1, part "Part 1", from "Extrude 1"' in ctx, ctx; ok("prompt context"); print(ctx)
    tell("odd"); s = until(lambda s: s["selection"]["items"][0]["id"] == "JX9", "unknown surface")
    assert "code 77" in s["selection"]["items"][0]["kind"]; ok("unknown geometry is labelled, not guessed")
    r = s["revision"]; tell("change"); until(lambda s: s["revision"] > r and s["model_changed_at"], "model change"); ok("model change raises the revision")
    reqs = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"}, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "get_context", "arguments": {}}},
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "capabilities", "arguments": {}}}]
    out = [json.loads(l) for l in run("mcp", input="\n".join(map(json.dumps, reqs)) + "\n").stdout.splitlines()]
    assert [o["id"] for o in out] == [1, 2, 3, 4] and "JX9" in out[2]["result"]["content"][0]["text"]; ok("MCP")
    assert "available" in out[3]["result"]["content"][0]["text"]
    listed = {t["name"] for t in out[1]["result"]["tools"]}; assert "edit_feature" in listed and "write_featurescript" not in listed, listed
    r = json.loads(run("tool", "write_featurescript", "{}").stdout); assert r["error"]["code"] == "UNSUPPORTED" and "not been checked" in r["error"]["message"], r; ok("tools not checked in real Onshape are off")
    run("share", "off"); assert not state()["available"] and run("context").stdout == ""; run("share", "on"); ok("sharing off hides everything")
    until(lambda s: s.get("available"), "on again"); time.sleep(0.5)  # the switch acts on what it shows, so let it redraw
    run("test-press-text", "Share Onshape context with agents"); until(lambda s: "turned vibeCAD off" in s.get("reason", ""), "switch turns it off"); assert run("context").stdout == ""; ok("header switch turns vibeCAD off")
    assert os.path.exists(tmp.name + "/off"); ok("off is remembered")
    n = len(commands); tell("reload"); until(lambda s: len(commands) > n, "reloaded while off"); time.sleep(1.5)
    assert not state()["available"]; ok("stays off after a reload")
    run("test-press-text", "Share Onshape context with agents"); until(lambda s: s.get("available"), "switch turns it on"); ok("header switch turns it back on")
    n = len(commands); tell("reload"); until(lambda s: len(commands) > n and s.get("available") and (s["selection"] or {}).get("total") == 0, "recovers after reload"); ok("reload")
    n = len(commands); tell("flaky"); end = time.time() + 14
    while len(app_loads) < 4 and time.time() < end: time.sleep(0.1)
    time.sleep(3); assert len(app_loads) == 4, f"app script requested {len(app_loads)} times"; ok("white page retries until it loads, then stops")
    run("stop"); daemon.wait(10); n = len(commands); daemon = subprocess.Popen([BIN, "start", url], env=env)
    until(lambda s: len(commands) > n and s.get("available") and s["target"]["tab_type"], "restart"); time.sleep(0.5); ok("restart")
    tell("leave"); until(lambda s: not s["available"], "forgets the page after leaving Onshape"); ok("leaving Onshape stops reading")
finally:
    run("stop")
    try: daemon.wait(10); ok("clean shutdown")
    except subprocess.TimeoutExpired: daemon.kill(); raise SystemExit("FAIL: did not stop")
assert not os.path.exists(tmp.name + "/run/vibecad/daemon.sock"); ok("socket removed")
