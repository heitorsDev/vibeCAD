#!/usr/bin/env python3
"""A session cookie (no expiry) must survive restarting the bridge window, without extra windows."""
import http.server, os, pathlib, subprocess, tempfile, threading, time
BIN = pathlib.Path(__file__).resolve().parent.parent / "target/release/onshape-bridge"
seen = []
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if not self.path.startswith("/documents"): self.send_response(404); self.end_headers(); return
        seen.append("sid=1" in (self.headers.get("Cookie") or ""))
        self.send_response(200); self.send_header("Content-Type", "text/html")
        if not seen[-1]: self.send_header("Set-Cookie", "sid=1; Path=/; HttpOnly")
        self.end_headers(); self.wfile.write(b"<title>x</title><nav class='navbar fixed-top'>x</nav>")
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory(prefix="osb-", ignore_cleanup_errors=True) as tmp:
    os.mkdir(tmp + "/run")
    env = {**os.environ, "ONSHAPE_BRIDGE_TEST_HOST": "127.0.0.1", "ONSHAPE_BRIDGE_HEADLESS": "1",
           "ONSHAPE_BRIDGE_RUNTIME": tmp + "/run", "ONSHAPE_BRIDGE_PROFILE": tmp + "/profile", "ONSHAPE_BRIDGE_CONFIG": tmp + "/config"}
    for n in range(3):
        before = len(seen)
        p = subprocess.Popen([BIN, "start", f"http://127.0.0.1:{srv.server_port}/documents"], env=env)
        end = time.time() + 15
        while len(seen) == before and time.time() < end: time.sleep(0.1)
        time.sleep(2)
        subprocess.run([BIN, "stop"], env=env, capture_output=True); p.wait(10)
        print(f"run {n + 1}: page loads {len(seen) - before}, session kept: {seen[before:]}")
        assert len(seen) - before == 1, "expected exactly one page"
        assert seen[-1] == (n > 0), "session was lost"
print("ok   session survives restarts")
