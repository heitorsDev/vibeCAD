#!/usr/bin/env python3
"""Updates: real Chromium (headless), a stand-in for GitHub, and the real installer of this build.
On Windows it installs vibeCAD for this user, so there it only runs on a CI machine. Add a folder for a screenshot."""
import base64, hashlib, http.server, json, os, pathlib, subprocess, sys, tarfile, tempfile, threading, time
import portable
from portable import WINDOWS

if WINDOWS and not os.environ.get("CI"): print("skip  on Windows this installs vibeCAD, so it only runs in CI"); sys.exit()
ROOT = pathlib.Path(__file__).resolve().parent.parent
BIN = ROOT / "target/release" / ("vibecad.exe" if WINDOWS else "vibecad")
NAME = "vibecad-setup-x86_64.exe" if WINDOWS else "vibecad-linux-x86_64.tar.gz"
tmp = tempfile.TemporaryDirectory(prefix="osb-", ignore_cleanup_errors=True); T = pathlib.Path(tmp.name)
for d in ["run", "bin", "home", "config"]: (T / d).mkdir()
def ok(name): print("ok  ", name, flush=True)

if WINDOWS:
    package = ROOT / "dist" / NAME
    installed = pathlib.Path(os.environ["LOCALAPPDATA"], "Programs/vibeCAD/vibecad.exe")
else:
    package = T / NAME; installed = T / "home/.local/bin/vibecad"
    with tarfile.open(package, "w:gz") as t:
        for f, to in [(BIN, "vibecad"), *((ROOT / f, f) for f in ["install.sh", ".claude-plugin", "plugin", "assets/icon.svg"])]: t.add(f, f"vibecad/{to}")
    # Never the real Claude Code: the installer adds the plugin to it.
    fake = T / "bin/claude"; fake.write_text(f"#!/bin/sh\necho \"$@\" >> {T}/claude.log\n"); fake.chmod(0o755)
data = package.read_bytes(); digest = hashlib.sha256(data).hexdigest()

hits, releases = [], []
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        hits.append(self.path)
        body = json.dumps(releases).encode() if self.path == "/releases" else data if self.path.startswith("/download/") else b"<!doctype html><title>doc</title><nav class='navbar fixed-top'>x</nav>"
        self.send_response(200); self.send_header("Content-Type", "text/html"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{srv.server_port}"
def release(tag, candidate, sha=digest):
    return {"tag_name": tag, "prerelease": candidate, "draft": False, "assets": [{"name": NAME, "digest": f"sha256:{sha}", "browser_download_url": f"{base}/download/{tag}/{NAME}"}]}

env = {**os.environ, "VIBECAD_TEST_HOST": "127.0.0.1", "VIBECAD_HEADLESS": "1", "VIBECAD_UPDATE_URL": base,
       "VIBECAD_RUNTIME": str(T / "run"), "VIBECAD_PROFILE": str(T / "profile"), "VIBECAD_CONFIG": str(T / "config")}
if not WINDOWS: env.update(HOME=str(T / "home"), PATH=f"{T / 'bin'}{os.pathsep}{env['PATH']}")
run = lambda *a: subprocess.run([BIN, *a], env=env, capture_output=True, text=True, encoding="utf-8")
def until(f, what, limit=20):
    end = time.time() + limit
    while time.time() < end:
        if f(): return
        time.sleep(0.2)
    raise SystemExit(f"FAIL: {what}\nrequests: {hits}\nmock releases: {[r['tag_name'] for r in releases]}")
# Finding a button and pressing it are one step, so waiting for it is pressing it.
def press(label, limit=20): until(lambda: json.loads(run("test-press-text", label).stdout or "{}").get("ok"), f"no button: {label}", limit)
checks = lambda: hits.count("/releases")
downloads = lambda: [h for h in hits if h.startswith("/download/")]
saved = lambda: json.loads((T / "config/update.json").read_text())

if WINDOWS:
    subprocess.run([package, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"], check=True, timeout=120)
    assert installed.is_file() and (installed.parent / "claude/plugin/.claude-plugin/plugin.json").is_file()
    import winreg
    path = lambda: winreg.QueryValueEx(winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment"), "Path")[0]
    assert path().lower().split(";").count(str(installed.parent).lower()) == 1, path()
    assert pathlib.Path(os.environ["APPDATA"], "Microsoft/Windows/Start Menu/Programs/vibeCAD.lnk").is_file(); ok("the installer adds the program, PATH, plugin files and shortcut")

releases[:] = [release("99.1.0-rc.1", True), release("v0.0.0", False)]
first = subprocess.Popen([installed if WINDOWS else BIN, "start", f"{base}/documents"], env=env)
try:
    until(lambda: checks() == 1, "checks by itself at the start"); ok("checks at the start")
    press("Settings"); time.sleep(1)
    assert not json.loads(run("test-press-text", "Install update").stdout)["ok"]; ok("an older release and a candidate are not offered")
    press("Include release candidates"); until(lambda: checks() == 2, "checks again with candidates"); assert saved() == {"automatic": True, "candidates": True}
    press("Update 99.1.0-rc.1"); ok("candidates are offered once they are switched on")
    press("Include release candidates"); until(lambda: checks() == 3 and not saved()["candidates"], "candidates off")

    stamp = lambda: installed.exists() and installed.stat().st_mtime_ns
    before = stamp(); releases[:] = [release("v99.0.0", False, "0" * 64)]
    press("Check now"); press("Install update"); until(lambda: len(downloads()) == 1, "downloads"); time.sleep(2)
    assert before == stamp() and not (T / "update").exists(); ok("a download with the wrong checksum is not installed")

    releases[:] = [release("v99.0.0", False)]
    press("Check now"); until(lambda: checks() == 5, "checks again"); time.sleep(0.5)
    if len(sys.argv) > 1:
        shot = portable.daemon(BIN, env, T / "run", "Page.captureScreenshot", {"format": "png"})
        pathlib.Path(sys.argv[1], "settings.png").write_bytes(base64.b64decode(shot["result"]["data"]))
    press("Install update"); press("Restart to update", 120)
    assert installed.is_file() and first.poll() is None; ok("installs while vibeCAD keeps running")
    if WINDOWS: assert list(installed.parent.glob("vibecad-old-*.exe")) and path().lower().split(";").count(str(installed.parent).lower()) == 1; ok("the running program was moved aside, PATH has it once")
    else: assert "plugin install vibecad@vibecad" in (T / "claude.log").read_text(); ok("the plugin is updated too")
    n = len(hits)
    # It may close before it can answer that the button was pressed.
    until(lambda: first.poll() is not None or run("test-press-text", "Restart now") and False, "closes to restart"); assert first.returncode == 0
    until(lambda: len(hits) > n and "error" not in json.loads(run("status").stdout or '{"error":1}'), "the new version opens"); ok("restarts into the installed version")
    if not WINDOWS:
        pids = [p for p in pathlib.Path("/proc").iterdir() if p.name.isdigit() and os.path.exists(p / "exe") and os.path.realpath(p / "exe") == str(installed.resolve())]
        assert pids; ok("it is the installed file that runs")
finally:
    run("stop"); time.sleep(2)
    if first.poll() is None: first.kill()
if WINDOWS:
    subprocess.run([installed.parent / "unins000.exe", "/VERYSILENT", "/SUPPRESSMSGBOXES"], check=True, timeout=60)
    until(lambda: not installed.exists() and str(installed.parent).lower() not in path().lower(), "uninstalls", 30); ok("the uninstaller removes the program and its PATH entry")
