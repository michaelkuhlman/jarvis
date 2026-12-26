"""Test TTS engine selection: a broken Piper voice falls back to Kokoro; config switches engines live."""
import json
import os
import queue
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, "data", "test-out")
env = {**os.environ, "JARVIS_PIPER_QUALITY": "missing-on-purpose"}
p = subprocess.Popen([os.path.join(ROOT, "venv", *(("Scripts", "python.exe") if os.name == "nt" else ("bin", "python"))), "-u", os.path.join(ROOT, "engine", "engine.py"), "--test"],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8", cwd=ROOT, env=env)
events = queue.Queue()
threading.Thread(target=lambda: [events.put(json.loads(l)) for l in p.stdout], daemon=True).start()


def send(**c):
    p.stdin.write(json.dumps(c) + "\n")
    p.stdin.flush()


def wait(name, timeout=60):
    end = time.time() + timeout
    while time.time() < end:
        try:
            e = events.get(timeout=0.2)
        except queue.Empty:
            continue
        if e["ev"] == name:
            return e
        if e["ev"] == "error":
            print("ERROR EVENT", e)
    return None


def newest_wav():
    files = sorted((os.path.join(OUT, f) for f in os.listdir(OUT)), key=os.path.getmtime)
    return os.path.basename(files[-1]) if files else ""


results = []
ok = wait("tts_ready")
results.append(("starts despite a missing Piper voice", bool(ok)))
send(cmd="speak", text="Fallback check, sir.", id="1", kind="reply")
wait("speak_end")
results.append(("fell back to kokoro", newest_wav().endswith("-kokoro.wav")))

send(cmd="config", tts_engine="piper", piper_quality="medium")
send(cmd="speak", text="Medium quality check, sir.", id="2", kind="reply")
wait("speak_end")
results.append(("switched live to piper-medium", newest_wav().endswith("-piper-medium.wav")))

send(cmd="config", tts_engine="kokoro")
send(cmd="speak", text="Back to Kokoro, sir.", id="3", kind="reply")
wait("speak_end")
results.append(("switched live back to kokoro", newest_wav().endswith("-kokoro.wav")))

send(cmd="quit")
time.sleep(0.5)
p.kill()
for label, good in results:
    print(("PASS " if good else "FAIL ") + label)
print(f"{sum(g for _, g in results)}/{len(results)} passed")
sys.exit(0 if all(g for _, g in results) else 1)
