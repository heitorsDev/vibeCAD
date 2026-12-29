"""What the end-to-end tests need to do differently on Windows."""
import ctypes, json, os, pathlib, socket, subprocess, sys, time

WINDOWS = os.name == "nt"

def install(folder, name, python, node):
    """A fake agent. On Windows it is installed as npm does it, which also tests how vibeCAD starts those."""
    path = pathlib.Path(folder, name)
    if not WINDOWS:
        path.write_text("#!/usr/bin/env python3\n" + python); path.chmod(0o755)
        return str(path)
    pathlib.Path(folder, name + ".js").write_text(node, encoding="utf-8")
    shim = path.with_suffix(".cmd"); shim.write_text(f'@ECHO off\nnode.exe "%dp0%\\{name}.js" %*\n')
    return str(shim)

def daemon(binary, env, runtime, method, params):
    """One call to the browser. Python has no Unix sockets on Windows, so there it goes through the command line."""
    call = json.dumps({"method": method, "params": params})
    if WINDOWS:
        return json.loads(subprocess.run([binary, "test-cdp", call], env=env, capture_output=True, text=True, encoding="utf-8").stdout)
    s = socket.socket(socket.AF_UNIX); s.settimeout(15); s.connect(f"{runtime}/vibecad/daemon.sock")
    s.sendall(f"test_cdp {call}\n".encode()); return json.loads(s.makefile().readline())

def alive(pid):
    if not WINDOWS:
        try: return pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
        except OSError: return False
    k = ctypes.windll.kernel32; k.OpenProcess.restype = ctypes.c_void_p
    h = k.OpenProcess(0x100000, False, pid)  # SYNCHRONIZE
    if not h: return False
    waiting = k.WaitForSingleObject(ctypes.c_void_p(h), 0) == 0x102; k.CloseHandle(ctypes.c_void_p(h))
    return waiting

def settled(run):
    """The revision, once news of the last change has arrived. The page looks for changes every 500 ms.
    Its first report can come before it has a title, so this also belongs after a start."""
    now, since = run("status").get("revision"), time.time()
    while time.time() - since < 0.7:
        time.sleep(0.1); new = run("status").get("revision")
        if new != now: now, since = new, time.time()
    return now

def part(*names):
    """The part of a suite this process runs. Without one, runs them all at once, each with its own window."""
    if len(sys.argv) > 1:
        if sys.argv[1] not in names: raise SystemExit(f"no part {sys.argv[1]!r}, only {', '.join(names)}")
        return sys.argv[1]
    running = [subprocess.Popen([sys.executable, sys.argv[0], n]) for n in names]
    sys.exit(max([abs(r.wait()) for r in running]))
