"""Offline end-to-end test of engine.py in --test mode (no mic, no speakers).

Scenario:
  1. noise only            -> no wake
  2. "Hey Jarvis." pause "What's the weather..."   -> wake, transcript
  3. app answers with a spoken reply + follow-up window -> speak_start/end, state followup
  4. follow-up question without the wake word        -> transcript (source=followup)
  5. "Hey Jarvis, check whether ..." in one breath     -> wake, transcript
  6. a 1.25 s mid-sentence pause, then quieter words   -> still ONE transcript (no early cut-off)
  7. the same with a 2.5 s pause                       -> the command ends at the pause
"""
import json
import os
import queue
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CLIPS = os.path.join(HERE, "clips")
PY = os.path.join(ROOT, "venv", *(("Scripts", "python.exe") if os.name == "nt" else ("bin", "python")))

p = subprocess.Popen([PY, "-u", os.path.join(ROOT, "engine", "engine.py"), "--test"], stdin=subprocess.PIPE,
                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", cwd=ROOT)
events = queue.Queue()
t_start = time.time()


def reader():
    for line in p.stdout:
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            print("RAW", line.rstrip())
            continue
        if ev["ev"] != "level":
            print(f"[{time.time() - t_start:6.2f}] {ev}", flush=True)
        events.put(ev)


threading.Thread(target=reader, daemon=True).start()
threading.Thread(target=lambda: [print("ERR", l.rstrip()) for l in p.stderr], daemon=True).start()


def send(**cmd):
    p.stdin.write(json.dumps(cmd) + "\n")
    p.stdin.flush()


def wait_for(name, timeout, pred=lambda e: True):
    end = time.time() + timeout
    seen = []
    while time.time() < end:
        try:
            ev = events.get(timeout=0.2)
        except queue.Empty:
            continue
        seen.append(ev["ev"])
        if ev["ev"] == name and pred(ev):
            return ev
    return None


results = []


def check(label, ok, detail=""):
    results.append((label, bool(ok)))
    print(("PASS " if ok else "FAIL ") + label + (f"  ({detail})" if detail else ""), flush=True)


assert wait_for("ready", 60), "engine never became ready"
wait_for("tts_ready", 60)

send(cmd="feed", path=os.path.join(CLIPS, "noise_only.wav"))
check("noise does not wake", wait_for("wake", 7) is None)

send(cmd="feed", path=os.path.join(CLIPS, "pause.wav"))
w = wait_for("wake", 10)
check("wake on 'Hey Jarvis.' (pause)", w, w and f"score {w['score']}")
tr = wait_for("transcript", 20)
check("transcript after pause", tr and "weather" in tr["text"].lower(), tr and tr["text"])

send(cmd="speak", text="Seventy-two and sunny, sir. Shall I keep an eye on it?", id="r1", kind="reply", followup=4)
check("reply spoken", wait_for("speak_end", 30))
check("follow-up window opens", wait_for("state", 5, lambda e: e["state"] == "followup"))
send(cmd="feed", path=os.path.join(CLIPS, "followup.wav"))
fu = wait_for("transcript", 20)
check("follow-up transcript (no wake word)", fu and fu["source"] == "followup" and "files" in fu["text"].lower(),
      fu and fu["text"])

send(cmd="feed", path=os.path.join(CLIPS, "continuous.wav"))
w2 = wait_for("wake", 12)
check("wake on 'Hey Jarvis, check ...' (continuous)", w2, w2 and f"score {w2['score']}")
tr2 = wait_for("transcript", 25)
check("continuous transcript keeps the command", tr2 and tr2["text"].lower().startswith("check"), tr2 and tr2["text"])

# A mid-sentence pause (1.25 s, longer than the old 1.0 s endpoint) followed by QUIETER speech (30 % level,
# like a weak laptop mic) must stay one command instead of being cut off at the pause.
import numpy as np
import soundfile as sf

a1, sr1 = sf.read(os.path.join(CLIPS, "continuous.wav"), dtype="int16")
a2, sr2 = sf.read(os.path.join(CLIPS, "followup.wav"), dtype="int16")
a1 = a1[:, 0] if a1.ndim > 1 else a1
a2 = a2[:, 0] if a2.ndim > 1 else a2


def voiced_span(a, sr):
    """First/last sample of the clip that is louder than its silent padding (the clips carry long silent tails)."""
    fr = int(0.02 * sr)
    loud = [i for i in range(0, len(a) - fr, fr) if np.sqrt(np.mean(np.square(a[i:i + fr].astype(np.float32)))) > 200]
    return (loud[0], loud[-1] + fr) if loud else (0, len(a))


s1, e1 = voiced_span(a1, sr1)
s2, e2 = voiced_span(a2, sr2)
lead = np.zeros(int(0.5 * sr1), np.int16)
tail = np.zeros(int(3.0 * sr1), np.int16)


def clip_with_pause(seconds, name):
    a = np.concatenate([lead, a1[s1:e1], np.zeros(int(seconds * sr1), np.int16),
                        (a2[s2:e2].astype(np.float32) * 0.3).astype(np.int16), tail])
    path = os.path.join(ROOT, "data", "test-out", name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    sf.write(path, a, sr1)
    return path


send(cmd="feed", path=clip_with_pause(1.25, "mid-pause.wav"))
w3 = wait_for("wake", 12)
check("wake before a mid-sentence pause", w3, w3 and f"score {w3['score']}")
tr3 = wait_for("transcript", 30)
txt3 = (tr3 or {}).get("text", "").lower()
check("1.25 s pause + quiet words stay ONE command", tr3 and "check" in txt3 and "files" in txt3, tr3 and tr3["text"])
extra = wait_for("transcript", 5)
check("no second transcript split off", extra is None, extra and extra.get("text"))

# ...but a clear 2.5 s pause still ends the command (it must not wait forever)
send(cmd="feed", path=clip_with_pause(2.5, "long-pause.wav"))
wait_for("wake", 12)
tr4 = wait_for("transcript", 30)
txt4 = (tr4 or {}).get("text", "").lower()
check("2.5 s pause ends the command", tr4 and "check" in txt4 and "files" not in txt4, tr4 and tr4["text"])
wait_for("state", 15, lambda e: e["state"] == "idle")

send(cmd="speak", text="Right away, sir.", id="a1", kind="ack")
check("ack spoken", wait_for("speak_end", 20))

# phone companion: an uploaded clip -> text, and a reply rendered to a WAV file
send(cmd="transcribe_file", path=os.path.join(CLIPS, "files.wav"), id="t1")
ft = wait_for("file_transcript", 30)
check("phone clip transcribed", ft and len(ft.get("text", "")) > 3, ft and ft.get("text"))
out = os.path.join(ROOT, "data", "test-out", "phone-reply.wav")
if os.path.exists(out):
    os.remove(out)
send(cmd="synth_file", text="Phone reply test, sir. All systems nominal.", path=out, id="s1")
sd = wait_for("synth_done", 60)
check("phone reply rendered to a file", sd and sd.get("ok") and os.path.getsize(out) > 10000, out)

send(cmd="quit")
time.sleep(0.5)
p.kill()
passed = sum(ok for _, ok in results)
print(f"\n{passed}/{len(results)} passed")
sys.exit(0 if passed == len(results) else 1)
