#!/usr/bin/env python3
"""Runs every end-to-end test, several at a time: all_e2e.py [how many]. Prints each one's output when it ends."""
import concurrent.futures, os, pathlib, subprocess, sys, time

HERE = pathlib.Path(__file__).resolve().parent
ALONE = ["mock"]  # it measures how fast a selection arrives, so nothing else may run beside it
# The longest first, so that none of them is left running alone at the end.
TOGETHER = ["features values", "features turns", "tools instances", "tools mates", "sketch refusals", "sketch drawing", "tools tabs", "terminal", "gate", "session"]
LIMIT = 300

def run(job):
    name, *part = job.split()
    begin = time.time()
    try:
        p = subprocess.run([sys.executable, HERE / f"{name}_e2e.py", *part], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", timeout=LIMIT)
        code, out = p.returncode, p.stdout
    except subprocess.TimeoutExpired as e:
        code, out = 1, (e.stdout or b"").decode("utf-8", "replace") + f"\nFAIL: not done after {LIMIT} s"
    return job, code, out, time.time() - begin

def show(result):
    job, code, out, took = result
    github = "GITHUB_ACTIONS" in os.environ
    print(f"{'::group::' if github else '== '}{job}: {'ok' if code == 0 else 'FAILED'} in {took:.0f} s")
    print(out.rstrip())
    if github: print("::endgroup::")
    if github and code: print(f"::error::{job} failed")
    sys.stdout.flush()
    return job if code else None

workers = int(sys.argv[1]) if len(sys.argv) > 1 else 4
begin = time.time()
failed = [show(run(j)) for j in ALONE]
with concurrent.futures.ThreadPoolExecutor(workers) as pool:
    failed += [show(f.result()) for f in concurrent.futures.as_completed([pool.submit(run, j) for j in TOGETHER])]
failed = [j for j in failed if j]
print(f"{'FAILED: ' + ', '.join(failed) if failed else 'all passed'}, in {time.time() - begin:.0f} s")
sys.exit(bool(failed))
