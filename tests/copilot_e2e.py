#!/usr/bin/env python3
"""End-to-end test of the side copilot: real Chromium (headless), mock Onshape page, fake harness."""
import base64, http.server, json, os, pathlib, shutil, signal, socket, subprocess, sys, tempfile, threading, time

ROOT = pathlib.Path(__file__).resolve().parent.parent
BIN = ROOT / "target/release/onshape-bridge"
PAGE = """<!doctype html><title>mock doc | Part Studio 1</title><style>body{margin:0}
.navbar{position:fixed;left:0;right:0;top:0;height:40px;background:#dde}.os-content-container{position:fixed;left:0;right:0;top:40px;bottom:0;background:#eef}</style>
<nav class="navbar fixed-top"></nav><div class="os-content-container"><input id="field"><div id="canvas" tabindex="0" style="width:300px;height:200px;background:#cde"></div></div><script>
const subject=()=>{const f=new Set();return{subscribe(g){f.add(g);return{unsubscribe:()=>f.delete(g)}},fire(v){f.forEach(g=>g(v))}}};
const list={_listName:'selectionList',items:[],eventObservable:subject(),toArray(){return this.items}};
const model={numberOfDefaultFeaturesInPartStudio:4,regenErrors:{errors:[]},nodesChangedSubject:subject(),isOperationInProgressSubject:subject()};
window.btTs={selectionMgr:{getAllSelectionLists:()=>[list],getElementModelForUsage:()=>model,
 getFeatureAssociatedWithSelection:()=>({gbtmfeature:{name:'Extrude 1',featureId:'F1'}})}};
const face=id=>({selectionId:id,type:0,entityMetaData:{geometries:[{surfaceType:0}],bodyMetaData:{name:'<b>Part</b>'}}});
const point=id=>({selectionId:id,type:0,entityMetaData:{geometries:[{}]}});
window.pick=(...ids)=>{list.items=ids.map(i=>i[0]==='V'?point(i):face(i));list.eventObservable.fire()};
window.seen=[];
for(const t of ['keydown','keypress','keyup','beforeinput','input','paste'])for(const c of [true,false])
 for(const o of [window,document])o.addEventListener(t,e=>seen.push(t+':'+(e.key||e.data||'')),c);
</script>"""

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write(PAGE.encode())

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()
tmp = tempfile.TemporaryDirectory(prefix="osb-", ignore_cleanup_errors=True); T = tmp.name
for d in ["run", "bin"]: os.mkdir(f"{T}/{d}")
for name in ["claude", "codex"]: shutil.copy(ROOT / "tests/fake_harness.py", f"{T}/bin/{name}")
env = {**os.environ, "ONSHAPE_BRIDGE_TEST_HOST": "127.0.0.1", "ONSHAPE_BRIDGE_HEADLESS": "1", "FAKE_LOG": f"{T}/log",
       "ONSHAPE_BRIDGE_RUNTIME": f"{T}/run", "ONSHAPE_BRIDGE_PROFILE": f"{T}/profile",
       "ONSHAPE_BRIDGE_CLAUDE": f"{T}/bin/claude", "ONSHAPE_BRIDGE_CODEX": f"{T}/bin/codex", "CLAUDE_CODE_PLUGIN_DIRS": "/nowhere"}
url = f"http://127.0.0.1:{srv.server_port}/documents/aaa/w/bbb/e/ccc"
run = lambda *a: subprocess.run([BIN, *a], env=env, capture_output=True, text=True)
def ok(name): print("ok  ", name)

def raw(line):
    s = socket.socket(socket.AF_UNIX); s.settimeout(15); s.connect(f"{T}/run/onshape-bridge/daemon.sock")
    s.sendall(line.encode() + b"\n"); return json.loads(s.makefile().readline())
def cdp(method, **params):
    r = raw("test_cdp " + json.dumps({"method": method, "params": params}))
    if "error" in r: raise RuntimeError(r["error"])
    return r["result"]
def page(js):
    r = cdp("Runtime.evaluate", expression=js, returnByValue=True)
    assert "exceptionDetails" not in r, r
    return r["result"].get("value")

def tree():
    """The closed shadow roots, which only the debugging pipe can see."""
    out = []
    def walk(n, inside):
        if inside: out.append(n)
        for c in n.get("children", []): walk(c, inside)
        for c in n.get("shadowRoots", []): walk(c, inside or c["shadowRootType"] == "closed")
    walk(cdp("DOM.getDocument", depth=-1, pierce=True)["root"], False)
    return out
def on(node, body):
    obj = cdp("DOM.resolveNode", nodeId=node["nodeId"])["object"]["objectId"]
    return cdp("Runtime.callFunctionOn", objectId=obj, returnByValue=True, functionDeclaration="function(){" + body + "}")["result"].get("value")
def attrs(n): a = n.get("attributes", []); return dict(zip(a[::2], a[1::2]))
def find(cls=None, tag=None, text=None, label=None, which=0):
    hits = [n for n in tree() if n["nodeType"] == 1 and (cls is None or cls in attrs(n).get("class", "").split()) and (tag is None or n["localName"] == tag)
            and (label is None or attrs(n).get("aria-label") == label)]
    hits = [n for n in hits if text is None or on(n, "return this.textContent") == text]
    return hits[which] if hits else None
shown = lambda n: bool(n) and on(n, "return this.getClientRects().length>0")
def read(cls):
    try: n = find(cls); return on(n, "return this.innerText") if shown(n) else None
    except RuntimeError: return None  # redrawn meanwhile
def until(f, what, limit=10):
    end = time.time() + limit
    while time.time() < end:
        try:
            if v := f(): return v
        except (RuntimeError, OSError, json.JSONDecodeError): pass
        time.sleep(0.05)
    shot("failure")
    raise SystemExit(f"FAIL: {what}\npanel: {read('log')}\nbox: {read('box')}")
def mouse(x, y):
    for t in ["mouseMoved", "mousePressed", "mouseReleased"]:
        cdp("Input.dispatchMouseEvent", type=t, x=x, y=y, **({} if t == "mouseMoved" else {"button": "left", "clickCount": 1}))
def click(text, box=None):
    def go():
        for n in [n for n in tree() if n["nodeType"] == 1 and n["localName"] in ("button", "select")]:
            r = on(n, "const r=this.getBoundingClientRect();return [this.textContent,r.width>0&&!this.disabled,r.x+r.width/2,r.y+r.height/2,!!this.closest('.box')]")
            if r[0] == text and r[1] and (box is None or r[4] == box): mouse(r[2], r[3]); return True
    until(go, f"button {text!r} can be pressed")
def key(k, code, vk, mod=0, text=""):
    cdp("Input.dispatchKeyEvent", type="keyDown", key=k, code=code, windowsVirtualKeyCode=vk, modifiers=mod, **({"text": text} if text else {}))
    cdp("Input.dispatchKeyEvent", type="keyUp", key=k, code=code, windowsVirtualKeyCode=vk, modifiers=mod)
def type_(s):
    for c in s: key(c, "Space" if c == " " else "Key" + c.upper(), ord(c.upper()), text=c)
enter = lambda: key("Enter", "Enter", 13, text="\r"); escape = lambda: key("Escape", "Escape", 27); shortcut = lambda: key("i", "KeyI", 73, 2)
def shot(name):
    if len(sys.argv) > 1: pathlib.Path(sys.argv[1], name + ".png").write_bytes(base64.b64decode(cdp("Page.captureScreenshot")["data"]))
def size(w, h=720): cdp("Emulation.setDeviceMetricsOverride", width=w, height=h, deviceScaleFactor=1, mobile=False); time.sleep(0.3)
calls = lambda: [json.loads(l) for l in open(f"{T}/log")] if os.path.exists(f"{T}/log") else []
def alive(pid):
    try: return pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError: return False
idle = lambda: shown(find("main", text="Send")) or None
def panel_input(): on(find(tag="textarea", label="Ask about your model"), "this.focus()")
def say(text): panel_input(); type_(text); enter()
def start():
    p = subprocess.Popen([BIN, "start", url], env=env)
    until(lambda: json.loads(run("status").stdout)["available"] and find(tag="button", text="Agent"), "bridge starts", 20); size(1280)
    return p

daemon = start()
try:
    assert not shown(find("copilot")); before = page("document.querySelector('.os-content-container').getBoundingClientRect().width")
    click("Agent"); until(lambda: shown(find("copilot")), "panel opens")
    until(lambda: page("innerWidth-document.querySelector('.os-content-container').getBoundingClientRect().right") == 340, "Onshape makes room")
    assert page("innerWidth-document.querySelector('.navbar').getBoundingClientRect().right") == 340 and before == 1280; ok("panel opens and Onshape makes room")

    page("pick('JF1','JF2')"); until(lambda: "2 items selected" in (read("chip") or ""), "chip shows the context")
    say("stream it"); until(lambda: "one two" in (read("agent") or "") and "three" not in read("agent"), "text streams in"); ok("text streams in")
    until(lambda: read("agent") == "one two three" and idle(), "turn ends")
    c = calls()[-1]; a = c["args"]
    assert "JF1" in c["prompt"] and c["prompt"].endswith("stream it") and c["resume"] is None; ok("message carries the live context")
    assert a[a.index("--tools") + 1] == "" and "--strict-mcp-config" in a and not any("dangerous" in x or "bypass" in x for x in a)
    assert "stream it" not in " ".join(a); ok("started with limits, and the message is not in the process list")
    assert page("seen.length") == 0, page("seen"); ok("typing in the panel does not reach the page")

    say("use a tool"); until(lambda: "the tool said" in (read("log") or "") and idle(), "tool turn")
    assert "✓ get_context" in read("log") and '"JF1"' in read("log") and calls()[-1]["resume"] == "claude-1"; ok("tool activity, bridge tools and continued conversation")
    say("hostile"); until(lambda: "<img src=x" in read("log") and idle(), "hostile text shown")
    assert page("document.title").startswith("mock doc") and not [n for n in tree() if n.get("localName") in ("img", "script")]; ok("hostile output stays text")
    shot("wide"); size(600); shot("narrow"); assert page("innerWidth-document.querySelector('.os-content-container').getBoundingClientRect().right") == 300; size(1280); ok("narrow window keeps half for Onshape")

    say("wait here"); until(lambda: "waiting now" in read("log"), "turn runs")
    n = len(calls()); page("location.reload()"); time.sleep(0.5)
    until(lambda: "waiting now" in (read("log") or "") and "one two three" in read("log"), "conversation returns after a reload"); ok("conversation and running turn survive a reload")
    child, pid = int(open(f"{T}/log.child").read()), calls()[-1]["pid"]; assert alive(child) and alive(pid) and len(calls()) == n
    click("Stop"); until(lambda: "Stopped" in read("log") and idle(), "stop"); assert not alive(pid) and not alive(child); ok("stop ends the harness and its children")
    say("wait stubborn"); until(lambda: read("log").count("waiting now") == 2, "turn runs"); pid = calls()[-1]["pid"]
    click("Stop"); until(idle, "stubborn harness is killed"); assert not alive(pid); ok("a harness that ignores stop is killed")
    say("crash"); until(lambda: "out of cheese" in read("log") and idle(), "crash is reported"); assert "half an ans" in read("log"); ok("crash is reported and the text so far is kept")
    say("sign in"); until(lambda: "Not logged in" in read("log") and idle(), "sign-in problem"); ok("sign-in problem is reported")

    # Inline box
    page("pick('JF1','JF2','V1')"); page("document.getElementById('canvas').focus()"); until(lambda: shown(find(tag="button", text="Ask")), "Ask button appears")
    click("Agent"); until(lambda: not shown(find("copilot")), "panel closes"); page("seen.length=0")
    cdp("Input.dispatchMouseEvent", type="mouseMoved", x=200, y=180)
    cdp("Input.dispatchKeyEvent", type="keyDown", key="Control", code="ControlLeft", windowsVirtualKeyCode=17, modifiers=2); shortcut()
    label = "2 planar faces, 1 item of unknown kind from Extrude 1"
    until(lambda: label in (read("box") or ""), "shortcut opens the box with the selection")
    cdp("Input.dispatchKeyEvent", type="keyUp", key="Control", code="ControlLeft", windowsVirtualKeyCode=17)
    r = on(find("box"), "const r=this.getBoundingClientRect();return [r.left,r.top]"); assert r == [228, 208], r; ok("shortcut opens the box beside the pointer, with the panel closed")
    page("pick('JZ9')"); time.sleep(0.3); assert label in read("box"); type_("sif"); escape(); assert read("box") is None
    assert page("document.activeElement.id") == "canvas" and page("list.items.length") == 1; ok("Escape returns the focus and leaves the selection alone")
    got = set(page("seen")); assert got == {"keydown:Control", "keyup:Control"}, got; ok("only the Control key itself reaches the page, pressed and released")
    page("pick('JF1','JF2','V1')"); time.sleep(0.2); shortcut(); until(lambda: label in (read("box") or ""), "opens again"); page("pick('JZ9')"); time.sleep(0.3); shot("inline-ask")
    type_("why"); enter(); until(lambda: "one two" in (read("reply") or ""), "reply streams inline"); shot("inline")
    p = calls()[-1]["prompt"]; assert all(f'"id":"{i}"' in p for i in ["JF1", "JF2", "V1"]) and "JZ9" not in p and '"id":"V1","kind":null' in p; ok("the selection is frozen when the box opens, with every ID")
    until(lambda: shown(find("main", text="Send", which=1)), "inline turn ends"); assert calls()[-1]["resume"] == "claude-1"
    type_("and"); enter(); until(lambda: calls()[-1]["prompt"].endswith("and") and "one two three" in (read("reply") or ""), "follow-up"); assert "JF1" in calls()[-1]["prompt"]; ok("follow-up keeps the same selection")
    until(lambda: shown(find("main", text="Send", which=1)), "follow-up ends"); type_("wait"); enter(); until(lambda: "waiting now" in read("reply"), "inline turn"); click("Stop", box=True); until(lambda: "Stopped" in read("reply"), "inline stop"); ok("inline stop")
    click("Open in panel"); until(lambda: shown(find("copilot")) and read("box") is None and "why" in read("log"), "opens in panel"); ok("inline conversation continues in the panel")
    click("Ask"); until(lambda: "1 planar face from Extrude 1" in (read("box") or ""), "header button"); escape(); ok("header button opens the box")
    page("pick()"); until(lambda: not shown(find(tag="button", text="Ask")), "Ask button hides"); page("document.getElementById('canvas').focus()"); shortcut()
    until(lambda: "Nothing is selected" in (read("box") or ""), "empty selection"); escape(); ok("nothing selected is said")
    page("document.getElementById('field').focus();seen.length=0"); shortcut(); time.sleep(0.3); assert read("box") is None and "keydown:i" in page("seen"); ok("no shortcut while typing in an Onshape field")

    # Page scripts
    page("document.getElementById('canvas').focus()"); n = len(calls())
    page("for(const t of [document,window,...document.documentElement.children])t.dispatchEvent(new KeyboardEvent('keydown',{key:'i',code:'KeyI',ctrlKey:true,bubbles:true}))")
    time.sleep(0.3); assert read("box") is None and page("typeof __osbControl+typeof __osbCopilot") == "undefinedundefined"
    panel_input(); type_("ab"); page("document.execCommand('insertText',false,'EVIL')"); assert on(find(tag="textarea", label="Ask about your model"), "return this.value") == "ab"
    page("for(const e of document.documentElement.children)e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))"); time.sleep(0.3)
    assert len(calls()) == n and raw('copilot {"do":"send","text":"x"}') == {"error": "unknown command"}; ok("page scripts and the socket cannot open, type or send")
    for _ in "ab": key("Backspace", "Backspace", 8)

    # Bridge off, also between opening the box and sending
    page("pick('JF1')"); page("document.getElementById('canvas').focus()"); time.sleep(0.2); shortcut(); until(lambda: "1 planar face" in (read("box") or ""), "box"); run("share", "off")
    type_("late"); enter(); until(lambda: calls()[-1]["prompt"] == "late", "sent without context"); until(lambda: shown(find("main", text="Send", which=1)), "ends"); escape()
    page("document.getElementById('canvas').focus()"); shortcut(); until(lambda: "The bridge is off" in (read("box") or ""), "box says the bridge is off"); escape()
    assert "Bridge off" in read("chip"); say("off"); until(lambda: calls()[-1]["prompt"] == "off", "message has no context"); until(idle, "ends")
    say("tool"); until(lambda: "turned the bridge off" in read("log") and idle(), "tool refuses"); ok("bridge off: no context, and the tool says so"); run("share", "on")

    # Harness choice and limits
    click("New"); until(lambda: read("empty"), "new conversation"); picker = find(tag="select"); on(picker, "this.focus()"); key("ArrowDown", "ArrowDown", 40); enter()
    until(lambda: on(find(tag="select"), "return this.value") == "codex", "codex chosen"); say("hi"); until(lambda: read("agent") == "codex says hi" and idle(), "codex answers")
    c = calls()[-1]; assert c["codex"] and c["resume"] is None and "shell_tool" in c["args"] and "read-only" in c["args"]; say("more"); until(lambda: calls()[-1]["resume"] == "codex-1" and idle(), "codex continues"); ok("second harness, new conversation")
    say("shell"); until(lambda: "more than the bridge's tools: command_execution" in read("log"), "codex shell use is stopped"); assert not alive(calls()[-1]["pid"])
    click("New"); until(lambda: read("empty") and on(find(tag="select"), "return this.value") == "claude", "falls back"); say("extra tool")
    until(lambda: "more than the bridge's tools: Bash" in read("log"), "extra tool is refused"); assert not alive(calls()[-1]["pid"]); ok("a harness with any other tool is killed and blocked")

    # Closing, and no harness
    run("stop"); daemon.wait(10); os.remove(f"{T}/bin/claude"); os.remove(f"{T}/bin/codex"); daemon = start()
    until(lambda: "No coding agent was found" in (read("empty") or ""), "missing harness explained"); shot("missing"); ok("panel stays open after a restart and explains a missing harness")
    shutil.copy(ROOT / "tests/fake_harness.py", f"{T}/bin/claude"); click("Check again"); until(lambda: "Ask about what is open" in (read("empty") or ""), "found again"); ok("check again finds it")
    say("wait"); until(lambda: "waiting now" in read("log"), "turn runs"); pid, child = calls()[-1]["pid"], int(open(f"{T}/log.child").read())
    run("stop"); daemon.wait(10); assert not alive(pid) and not alive(child); ok("closing the bridge ends the harness")
    daemon = start(); say("wait"); until(lambda: "waiting now" in read("log"), "turn runs"); pid = calls()[-1]["pid"]
    daemon.send_signal(signal.SIGKILL); daemon.wait(); time.sleep(0.5); assert not alive(pid); ok("a killed bridge leaves no harness")
    os.kill(int(open(f"{T}/log.child").read()), signal.SIGKILL)  # the fake's own helper; real harnesses' MCP servers end when their input closes
finally:
    if daemon.poll() is None:
        run("stop")
        try: daemon.wait(10)
        except subprocess.TimeoutExpired: daemon.kill()
