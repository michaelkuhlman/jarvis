"""Offline check of the audio-device fallback in Speaker._play_stream (no speakers needed).

PortAudio keeps the device list it saw at start-up. After headphones are plugged in or out, opening or starting the
output stream fails ("There is no driver installed", PaErrorCode -9999), or the old device stops pulling audio. The
reply must then play through the system default device instead of being lost, and speak_end must still come.

Cases (fake sounddevice, fake synth, the default-device fallback recorded instead of played):
  1. OutputStream() raises        -> every sentence goes to the fallback, in order
  2. stream.start() raises        -> the same
  3. the device never pulls audio -> the stall guard hands the unplayed audio to the fallback within ~2 s
  4. a working device             -> no fallback, the buffer drains
  5. the real fallback (winsound / afplay) plays a near-silent clip without errors
"""
import os
import sys
import threading
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "engine"))
import engine  # noqa: E402

RATE = 22050
fails = 0


def check(cond, label, detail=""):
    global fails
    print(("PASS " if cond else "FAIL ") + label + (f" - {detail}" if detail else ""), flush=True)
    if not cond:
        fails += 1


class FakeStream:
    def __init__(self, mode, callback):
        self.mode, self.cb, self.alive = mode, callback, False

    def start(self):
        if self.mode == "start":
            raise RuntimeError("Error starting stream: There is no driver installed on your system. [MME error 6]")
        self.alive = True
        if self.mode == "ok":
            threading.Thread(target=self._pull, daemon=True).start()

    def _pull(self):
        out = np.zeros((1024, 1), np.float32)
        while self.alive:
            self.cb(out, 1024, None, None)
            time.sleep(0.005)

    def stop(self):
        self.alive = False

    def close(self):
        self.alive = False


class FakeSd:
    def __init__(self, mode):
        self.mode = mode

    def OutputStream(self, **kw):
        if self.mode == "open":
            raise RuntimeError("Error opening OutputStream: Unanticipated host error [PaErrorCode -9999]")
        return FakeStream(self.mode, kw["callback"])


def speaker():
    sp = engine.Speaker(lambda item: None)
    sp.played = []
    sp.synth = lambda text: np.full(int(RATE * 0.2), float(len(text)) / 1000.0, np.float32)
    sp._play_default = lambda audio, rate: sp.played.append(len(audio))
    return sp


sentences = ["One.", "Two two.", "Three three three."]
total = sum(int(RATE * 0.2) for _ in sentences)
for mode, label in (("open", "1 OutputStream() fails"), ("start", "2 start() fails")):
    sp = speaker()
    interrupted = sp._play_stream(FakeSd(mode), sentences, RATE, time.time())
    check(sp.played == [total] and not interrupted, f"{label}: the whole reply goes to the default device", f"{sp.played}")

sp = speaker()
t = time.time()
interrupted = sp._play_stream(FakeSd("dead"), sentences, RATE, time.time())
took = time.time() - t
check(sp.played == [total] and 1.8 < took < 4.0, "3 a device that never pulls audio: the stall guard falls back",
      f"{sp.played}, {took:.1f}s")

sp = speaker()
t = time.time()
interrupted = sp._play_stream(FakeSd("ok"), sentences, RATE, time.time())
check(sp.played == [] and not interrupted and sp._buffered() == 0, "4 a working device: no fallback, drained",
      f"{sp.played}, {time.time() - t:.2f}s")

sp = engine.Speaker(lambda item: None)
t = time.time()
sp._play_default(np.full(int(RATE * 0.3), 1e-5, np.float32), RATE)  # inaudible
check(0.25 < time.time() - t < 4.0 and sp.level == 0.0, "5 the default-device player plays a clip and returns", f"{time.time() - t:.2f}s")

print("all checks passed" if not fails else f"{fails} check(s) FAILED")
sys.exit(1 if fails else 0)
