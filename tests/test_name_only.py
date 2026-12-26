"""Plain "Jarvis" (no "Hey") wakes Jarvis; other speech that only sounds a bit like it is dropped.

  1. "Jarvis, what time is it ..." in one breath  -> transcript without the name
  2. "Jarvis." pause "Open the project folder"   -> wake, transcript
  3. "Jars of jam are on the shelf ..."            -> no transcript
Clips come from tests/make_name_clips.py.
"""
import json, os, queue, subprocess, threading, time
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CLIPS = os.path.join(HERE, "clips")
PY = os.path.join(ROOT, "venv", *(("Scripts", "python.exe") if os.name == "nt" else ("bin", "python")))
p = subprocess.Popen([PY, "-u", os.path.join(ROOT, "engine", "engine.py"), "--test"], stdin=subprocess.PIPE,
                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding="utf-8", cwd=ROOT)
events = queue.Queue()
t0 = time.time()
def reader():
    for line in p.stdout:
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if ev["ev"] != "level":
            print(f"[{time.time() - t0:6.2f}] {ev}", flush=True)
        events.put(ev)
threading.Thread(target=reader, daemon=True).start()
def send(**c):
    p.stdin.write(json.dumps(c) + "\n"); p.stdin.flush()
def wait_for(name, timeout, pred=lambda e: True):
    end = time.time() + timeout
    while time.time() < end:
        try:
            ev = events.get(timeout=0.2)
        except queue.Empty:
            continue
        if ev["ev"] == name and pred(ev):
            return ev
    return None
def idle(timeout):
    return wait_for("state", timeout, lambda e: e.get("state") == "idle")
results = []
def check(label, ok, detail=""):
    results.append(bool(ok)); print(("PASS " if ok else "FAIL ") + label + (f"  ({detail})" if detail else ""), flush=True)

assert wait_for("ready", 90), "engine never became ready"
wait_for("tts_ready", 90)
send(cmd="feed", path=os.path.join(CLIPS, "name_runon.wav"))
t = wait_for("transcript", 120)
check("'Jarvis, what time ...' in one breath", t and "time" in t["text"].lower() and "jarvis" not in t["text"].lower(), t and t["text"])
idle(30)
send(cmd="feed", path=os.path.join(CLIPS, "name_pause.wav"))
t = wait_for("transcript", 120)
check("'Jarvis.' pause request", t and "project" in t["text"].lower(), t and t["text"])
idle(30)
send(cmd="feed", path=os.path.join(CLIPS, "name_jam.wav"))
t = wait_for("transcript", 60)
check("'Jars of jam ...' is not a request", t is None, t and t["text"])
p.kill()
print(f"{sum(results)}/{len(results)} passed")
raise SystemExit(0 if all(results) else 1)
