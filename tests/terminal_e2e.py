#!/usr/bin/env python3
"""End-to-end test of the terminal, the inline box and the style: real Chromium (headless), mock page, fake agent."""
import base64, http.server, json, os, pathlib, subprocess, sys, tempfile, threading, time
import portable
from portable import alive

ROOT = pathlib.Path(__file__).resolve().parent.parent
BIN = ROOT / "target/release/vibecad"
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
for d in ["run", "bin", "cfg", "claude"]: os.mkdir(f"{T}/{d}")
# A full-screen program in raw mode: logs what it gets, and shows its size.
FAKE = f"""import json, os, shutil, signal, sys, tty
log = open({T + '/log'!r}, "a", buffering=1); say = lambda **v: log.write(json.dumps(v) + "\\n")
say(pid=os.getpid(), args=sys.argv[1:], cwd=os.getcwd(), tty=os.isatty(0), leaked=[k for k in os.environ if k == "CLAUDECODE"])
def draw(*_):
    s = shutil.get_terminal_size(); say(size=list(s)); os.write(1, f"\\x1b[2J\\x1b[HFAKE {{s.columns}}x{{s.lines}}\\r\\n".encode())
signal.signal(signal.SIGWINCH, draw); tty.setraw(0); draw()
while data := os.read(0, 65536):
    say(got=data.decode())
    if data == b"m": os.write(1, b"\\r\\nAllow?\\r\\n\\xe2\\x9d\\xaf 1. Yes\\r\\n  2. No\\r\\n")
    elif data == b"c": draw()
    elif data == b"q": sys.exit(3)
    else: os.write(1, data.replace(b"\\x1b", b"^"))
"""
# The same program for Windows, where Python has no raw terminals.
NODE = """const fs = require("fs"), say = (v) => fs.appendFileSync(LOG, JSON.stringify(v) + "\\n");
say({ pid: process.pid, args: process.argv.slice(2), cwd: process.cwd(), tty: !!process.stdin.isTTY, leaked: Object.keys(process.env).filter((k) => k === "CLAUDECODE") });
const draw = () => { const s = [process.stdout.columns, process.stdout.rows]; say({ size: s }); process.stdout.write(`\\x1b[2J\\x1b[HFAKE ${s[0]}x${s[1]}\\r\\n`); };
process.stdout.on("resize", draw); process.stdin.setRawMode(true); draw();
process.stdin.on("data", (d) => {
  const t = d.toString(); say({ got: t });
  if (t === "m") process.stdout.write("\\r\\nAllow?\\r\\n\u276f 1. Yes\\r\\n  2. No\\r\\n");
  else if (t === "c") draw();
  else if (t === "q") process.exit(3);
  else process.stdout.write(t.replaceAll("\\x1b", "^"));
});
""".replace("LOG", json.dumps(T + "/log"))
AGENT = portable.install(f"{T}/bin", "fake", FAKE, NODE)
pathlib.Path(f"{T}/log").touch()
env = {**os.environ, "VIBECAD_TEST_HOST": "127.0.0.1", "VIBECAD_HEADLESS": "1", "VIBECAD_RUNTIME": f"{T}/run", "VIBECAD_CONFIG": f"{T}/cfg",
       "VIBECAD_PROFILE": f"{T}/data/profile", "VIBECAD_CLAUDE": AGENT, "VIBECAD_CODEX": AGENT, "CLAUDECODE": "1", "CLAUDE_CONFIG_DIR": f"{T}/claude"}
env.pop("HYPRLAND_INSTANCE_SIGNATURE", None)
url = f"http://127.0.0.1:{srv.server_port}/documents/aaa/w/bbb/e/ccc"
run = lambda *a: subprocess.run([BIN, *a], env=env, capture_output=True, text=True)
def ok(name): print("ok  ", name)

def cdp(method, **params):
    r = portable.daemon(BIN, env, f"{T}/run", method, params)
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
def until(f, what, limit=10):
    end = time.time() + limit
    while time.time() < end:
        try:
            if v := f(): return v
        except (RuntimeError, OSError, json.JSONDecodeError): pass
        time.sleep(0.05)
    shot("failure")
    raise SystemExit(f"FAIL: {what}\nlog: {log()[-6:]}")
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
log = lambda: [json.loads(l) for l in open(f"{T}/log", encoding="utf-8")]
got = lambda: "".join(e.get("got", "") for e in log())
starts = lambda: [e for e in log() if "pid" in e]
def screen(): return on(find("xterm-rows"), "return this.innerText") if find("xterm-rows") else ""
def right(sel): return page(f"innerWidth-document.querySelector('{sel}').getBoundingClientRect().right")
def css(sel, prop): return page(f"getComputedStyle(document.querySelector('{sel}')).{prop}")
def start():
    p = subprocess.Popen([BIN, "start", url], env=env)
    until(lambda: json.loads(run("status").stdout)["available"] and find(tag="button", text="Agent"), "bridge starts", 20); size(1280)
    return p

daemon = start()
try:
    # ---- the look
    until(lambda: right(".os-content-container") == 8, "Onshape is an inset card")
    assert page("document.querySelector('.os-content-container').getBoundingClientRect().left") == 8 and css(".os-content-container", "borderBottomLeftRadius") == "12px"; ok("Onshape is a rounded inset card")
    click("Style"); until(lambda: find("set"), "style panel")
    gap = next(n for n in tree() if n["localName"] == "input" and attrs(n).get("type") == "range" and attrs(n).get("max") == "32")
    on(gap, "this.focus()"); [key("ArrowRight", "ArrowRight", 39) for _ in range(4)]
    until(lambda: right(".os-content-container") == 12, "a slider moves the layout at once")
    until(lambda: json.loads(pathlib.Path(f"{T}/cfg/style.json").read_text())["gap"] == 12, "the style is saved"); ok("the Style panel changes and saves settings")
    click("Unimate"); until(lambda: json.loads(pathlib.Path(f"{T}/cfg/style.json").read_text())["accent"] == "#a24bff", "preset is saved")
    assert page("getComputedStyle(document.documentElement).backgroundColor") == "rgb(5, 5, 5)"; ok("a preset changes the colours")
    click("Reset"); until(lambda: right(".os-content-container") == 8, "reset"); click("Style"); ok("reset")

    page("document.body.dataset.osTheme='light'"); until(lambda: page("document.body.dataset.osTheme") == "dark", "matched"); page("document.body.dataset.osTheme='dark'"); time.sleep(0.2)
    click("Style"); until(lambda: find("set"), "style panel"); match = [n for n in tree() if n["localName"] == "input" and attrs(n).get("type") == "checkbox"][1]
    on(match, "this.focus()"); key(" ", "Space", 32, text=" "); time.sleep(0.4); assert page("document.body.dataset.osTheme") == "dark"
    page("document.body.dataset.osTheme='light'"); time.sleep(0.2); assert page("document.body.dataset.osTheme") == "light"; click("Reset"); click("Style"); ok("turning matching off gives Onshape its own theme back")

    # ---- the terminal
    click("Agent"); until(lambda: shown(find("side")), "terminal opens")
    until(lambda: right(".os-content-container") == 460 and right(".navbar") == 460, "Onshape makes room"); ok("Onshape makes room for the terminal")
    click("Claude Code"); until(lambda: "FAKE" in screen(), "the program shows"); s = starts()[0]
    assert s["tty"] and not s["leaked"] and s["cwd"].replace("\\", "/").endswith("/data/workspace") and "--mcp-config" in s["args"], s; ok("a real terminal, in its own folder, with vibeCAD's tools")
    cols = [e["size"] for e in log() if "size" in e][-1][0]; assert 45 < cols < 75, cols; shot("terminal")
    page("seen.length=0"); time.sleep(0.3); type_("hello world"); enter(); key("c", "KeyC", 67, 2)
    until(lambda: got().endswith("hello world\r\x03"), "keys arrive"); assert "hello world" in screen()
    leaked = page("JSON.stringify(seen)"); assert leaked in ("[]", "") or "h" not in [x.split(":")[1] for x in json.loads(leaked)], leaked; ok("typing reaches the program, and the page sees none of it")
    cdp("Input.insertText", text="ação"); until(lambda: got().endswith("ação"), "composed text arrives"); ok("accents arrive")
    n = len(got()); page("document.execCommand('insertText',false,'evil'); for(const t of ['keydown','keypress'])document.activeElement.dispatchEvent(new KeyboardEvent(t,{key:'x',keyCode:88,charCode:120,bubbles:true}))"); time.sleep(0.4)
    assert len(got()) == n, got()[n:]; ok("a page script cannot type into the terminal")
    # ---- typing while an agent works: Onshape moves the keyboard to the fields it opens
    on(find(tag="textarea", cls="xterm-helper-textarea"), "this.focus()"); page("window.thief=setInterval(()=>{const f=document.querySelector('#field');f.focus();f.select()},90);seen.length=0"); n = len(got())
    words = "the wheel should be larger and touch the ball"
    for c in words: type_(c); time.sleep(0.02)
    until(lambda: len(got()) - n >= len(words), "every key arrives"); assert got()[n:] == words and page("document.querySelector('#field').value") == "" and not [x for x in page("seen") if x.startswith("key")], (got()[n:], page("seen")[:9])
    cdp("Input.insertText", text="ção"); until(lambda: got().endswith("ção"), "accents"); page("clearInterval(thief)"); ok("what you type stays in the terminal while Onshape opens its own fields")
    page("document.activeElement.blur()"); n = len(got()); type_("x"); until(lambda: got()[n:] == "x", "blur"); ok("the page cannot take the keyboard away")
    r = page("(()=>{const r=document.querySelector('#field').getBoundingClientRect();return [r.x+9,r.y+9]})()"); mouse(*r); n = len(got()); type_("abc"); time.sleep(0.3)
    assert page("document.querySelector('#field').value") == "abc" and len(got()) == n; page("document.querySelector('#field').value=''"); ok("a click in Onshape gives the keyboard to Onshape")
    on(find(tag="textarea", cls="xterm-helper-textarea"), "this.focus()")
    page("let i=0;window.wild=()=>{if(i++<500){document.querySelector('#field').focus()}};document.querySelector('#field').addEventListener('blur',wild)"); page("wild()"); time.sleep(0.5); assert page("i") <= 60, page("i"); page("document.querySelector('#field').removeEventListener('blur',wild)"); ok("a field that insists does not hang the window")
    on(find(tag="textarea", cls="xterm-helper-textarea"), "this.focus()")

    # ---- images
    PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
    pic, text, bmp = [pathlib.Path(T, n) for n in ("my shot.png", "notes.txt", "old.bmp")]
    pic.write_bytes(PNG); text.write_text("no"); bmp.write_bytes(b"BM" + (58).to_bytes(4, "little") + bytes(4) + (54).to_bytes(4, "little") + (40).to_bytes(4, "little") + (1).to_bytes(4, "little") * 2 + (1).to_bytes(2, "little") + (24).to_bytes(2, "little") + bytes(24) + bytes([0, 120, 255, 0]))
    def given(n):
        """The images whose paths were pasted since then."""
        parts = got()[n:].split("\x1b[200~")[1:]
        return [pathlib.Path(p.split("\x1b[201~")[0].strip('"')) for p in parts if "\x1b[201~" in p]
    def drop(*files):
        r = on(find("screen"), "const r=this.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]")
        for t in ["dragEnter", "dragOver", "drop"]: cdp("Input.dispatchDragEvent", type=t, x=r[0], y=r[1], data={"items": [], "files": [str(f) for f in files], "dragOperationsMask": 1})
    page("seen.length=0;for(const t of ['dragover','drop'])for(const c of [true,false])window.addEventListener(t,e=>seen.push(t),c)")
    n = len(got()); drop(pic); until(lambda: len(given(n)) == 1, "a dropped image arrives"); p = given(n)[0]
    assert p.read_bytes() == PNG and p.suffix == ".png" and p.parent.name == "images" and "drop" not in page("JSON.stringify(seen)") and page("location.href") == url, p; ok("a dropped image is saved and its path pasted, unseen by the page")
    n = len(got()); cdp("DOM.setFileInputFiles", files=[str(pic), str(bmp)], nodeId=find(tag="input", label="Images for the agent")["nodeId"])
    until(lambda: len(given(n)) == 2, "chosen images arrive"); assert all(p.read_bytes()[:4] == b"\x89PNG" for p in given(n)); ok("several images can be chosen, and other formats become PNG")
    cdp("Browser.grantPermissions", permissions=["clipboardReadWrite", "clipboardSanitizedWrite"]); cdp("Page.bringToFront")
    copy = lambda kind, body: cdp("Runtime.evaluate", awaitPromise=True, returnByValue=True, expression=f"(async()=>{{const b=await(await fetch('data:{kind};base64,{base64.b64encode(body).decode()}')).blob();await navigator.clipboard.write([new ClipboardItem({{'{kind}':b}})]);return 'done'}})()")
    assert copy("image/png", PNG)["result"].get("value") == "done"
    paste = lambda: cdp("Input.dispatchKeyEvent", type="rawKeyDown", key="v", code="KeyV", windowsVirtualKeyCode=86, modifiers=2, commands=["paste"])
    on(find(tag="textarea", cls="xterm-helper-textarea"), "this.focus()"); n = len(got()); paste(); until(lambda: len(given(n)) == 1, "a pasted image arrives"); assert given(n)[0].read_bytes()[:4] == b"\x89PNG"; ok("Ctrl+V pastes an image")
    assert copy("text/plain", b"plain words")["result"].get("value") == "done"; n = len(got()); paste(); until(lambda: got()[n:].strip("\x1b[]~012") == "plain words", "pasted text arrives"); ok("Ctrl+V still pastes text")
    big = pathlib.Path(T, "big.png"); big.write_bytes(PNG + bytes(9_900_000)); n = len(got()); drop(big); until(lambda: len(given(n)) == 1, "a large image arrives"); assert given(n)[0].stat().st_size == big.stat().st_size
    big.write_bytes(PNG + bytes(10_000_000)); n = len(got()); drop(big); until(lambda: "larger than 10 MB" in (on(find("notice"), "return this.innerText") or ""), "too large is said"); assert len(got()) == n; ok("images up to 10 MB")
    n = len(got()); drop(text); until(lambda: "Only images" in (on(find("notice"), "return this.innerText") or ""), "other files are refused"); assert len(got()) == n
    page("document.documentElement.lastElementChild.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:(()=>{const d=new DataTransfer();d.items.add(new File(['x'],'x.png',{type:'image/png'}));return d})()}))"); time.sleep(0.4); assert len(got()) == n; ok("other files, and drops made by a page script, are refused"); shot("image")

    size(1000); until(lambda: [e["size"] for e in log() if "size" in e][-1][0] <= cols, "resize"); size(1280)

    # ---- the inline box
    page("document.querySelector('#canvas').focus(); pick('F1','F2')"); until(lambda: shown(find(tag="button", text="Ask")), "Ask shows with a selection")
    mouse(150, 200); key("i", "KeyI", 73, 2); until(lambda: shown(find("box")) and "2 planar faces" in on(find("box"), "return this.innerText"), "box opens"); shot("box")
    page("pick('F9')"); type_("make these thicker"); n = len(got()); enter()
    until(lambda: got()[n:].endswith("\x1b[201~\r"), "prompt arrives"); sent = got()[n:]
    assert sent.startswith("\x1b[200~make these thicker\n") and '"F1"' in sent and '"F2"' in sent and '"F9"' not in sent, sent; ok("Ctrl+I sends the prompt with the selection as it was")
    assert not shown(find("box")); assert page("document.activeElement.id") == "canvas"; ok("the keyboard goes back to Onshape")
    on(find(tag="textarea", cls="xterm-helper-textarea"), "this.focus()"); type_("m"); until(lambda: "1. Yes" in screen(), "menu")
    n = len(got()); click("Ask"); until(lambda: find("box") and "1 planar face" in on(find("box"), "return this.innerText"), "box"); type_("go on"); enter(); time.sleep(0.6)
    assert len(got()) == n and "waiting for an answer" in on(find("box"), "return this.innerText"); ok("a prompt never answers the agent's own question"); escape()
    on(find(tag="textarea", cls="xterm-helper-textarea"), "this.focus()"); type_("c"); until(lambda: "1. Yes" not in screen(), "menu gone")

    # ---- it outlives the page
    pid = s["pid"]; cdp("Page.reload"); time.sleep(0.5); until(lambda: "FAKE" in screen(), "the screen comes back"); assert alive(pid) and len(starts()) == 1; ok("the program and its screen survive a reload")
    click("Hide"); until(lambda: right(".os-content-container") == 8, "hidden"); assert alive(pid); click("Agent ●"); ok("hiding keeps it running")

    # ---- the switch
    page("pick('F1')"); until(lambda: shown(find(tag="button", text="Ask")), "Ask"); click("Ask"); until(lambda: "1 planar face" in on(find("box"), "return this.innerText"), "box")
    run("share", "off") if False else run("test-press-text", "Share Onshape context with agents"); type_("quiet"); time.sleep(0.4); on(find(tag="textarea", label="Ask about this selection"), "this.focus()"); type_("quiet"); n = len(got()); enter()
    until(lambda: got()[n:].endswith("\r"), "sent"); assert "F1" not in got()[n:], got()[n:]; run("test-press-text", "Share Onshape context with agents"); ok("with vibeCAD off, no context is sent")

    # ---- the end
    click("End"); until(lambda: not alive(pid) and find("welcome") and shown(find("welcome")), "End ends it"); ok("End ends the program")
    page("pick('F1')"); until(lambda: shown(find(tag="button", text="Ask")), "Ask"); click("Ask"); until(lambda: "1 planar face" in on(find("box"), "return this.innerText"), "box"); type_("start with this"); enter()
    until(lambda: len(starts()) == 2, "starts for a prompt"); a = starts()[1]["args"]; assert a[-2] == "--" and a[-1].startswith("start with this\n") and '"F1"' in a[-1], a; ok("a prompt starts the agent if none runs")
    until(lambda: "FAKE" in screen(), "shows"); on(find(tag="textarea", cls="xterm-helper-textarea"), "this.focus()"); type_("q"); until(lambda: "ended" in (on(find("welcome"), "return this.innerText") or ""), "exit is explained"); ok("a program that fails says so")
    click("Codex"); until(lambda: len(starts()) == 3, "codex"); assert any("mcp_servers.onshape.command" in x for x in starts()[2]["args"]); pid = starts()[2]["pid"]; ok("Codex gets vibeCAD's tools")
    until(lambda: "FAKE" in screen(), "shows"); run("stop"); daemon.wait(15); assert not alive(pid); ok("closing the window ends the program")
    daemon = start(); until(lambda: shown(find("side")), "stays open"); ok("the open terminal panel is remembered")
    click("Claude Code"); until(lambda: len(starts()) == 4, "starts"); daemon.kill(); daemon.wait(); until(lambda: not alive(starts()[3]["pid"]), "dies with vibeCAD"); ok("a killed bridge leaves no program behind")
finally:
    run("stop"); daemon.poll() is None and daemon.kill()
    if not portable.WINDOWS: subprocess.run(["pkill", "-f", f"user-data-dir={T}/data/profile"])
print("all passed")
