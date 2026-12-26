"""Real-device check: mic opens, levels flow, one short line plays through the default output."""
import json
import os
import subprocess
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
p = subprocess.Popen([os.path.join(ROOT, "venv", *(("Scripts", "python.exe") if os.name == "nt" else ("bin", "python"))), "-u", os.path.join(ROOT, "engine", "engine.py")],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8", cwd=ROOT)
seen = {}
levels = {"mic": [], "tts": []}
t0 = time.time()


def reader():
    for line in p.stdout:
        ev = json.loads(line)
        name = ev["ev"]
        if name == "level":
            levels["mic"].append(ev["mic"])
            continue
        if name == "tts_level":
            levels["tts"].append(ev["v"])
            continue
        seen.setdefault(name, time.time() - t0)
        print(f"[{time.time() - t0:5.2f}] {ev}", flush=True)


threading.Thread(target=reader, daemon=True).start()
while "tts_ready" not in seen and time.time() - t0 < 40:
    time.sleep(0.1)
ts = time.time()
p.stdin.write(json.dumps({"cmd": "speak", "text": "Systems check complete, sir. Voice output is online.", "id": "t", "kind": "reply"}) + "\n")
p.stdin.flush()
while "speak_end" not in seen and time.time() - t0 < 40:
    time.sleep(0.05)
print(f"speak_start after {seen.get('speak_start', 0) - (ts - t0):.2f}s, total {time.time() - ts:.2f}s")
print(f"mic level frames: {len(levels['mic'])}, median {sorted(levels['mic'])[len(levels['mic']) // 2] if levels['mic'] else None}")
print(f"tts level frames: {len(levels['tts'])}, max {max(levels['tts']) if levels['tts'] else None}")
p.stdin.write('{"cmd":"quit"}\n')
p.stdin.flush()
time.sleep(0.5)
p.kill()
