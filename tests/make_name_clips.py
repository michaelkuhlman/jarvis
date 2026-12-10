"""Builds the clips for test_name_only.py with Kokoro (run once)."""
import os, numpy as np, soundfile as sf
from scipy.signal import resample_poly
from kokoro_onnx import Kokoro
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
k = Kokoro(os.path.join(ROOT, "models", "kokoro-v1.0.int8.onnx"), os.path.join(ROOT, "models", "voices-v1.0.bin"))
for name, text, voice in [("name_runon.wav", "Jarvis, what time is it in London right now?", "am_adam"),
                          ("name_pause.wav", "Jarvis.", "bm_george"),
                          ("name_jam.wav", "Jars of jam are on the shelf by the door.", "bm_lewis")]:
    s, sr = k.create(text, voice=voice, speed=1.0, lang="en-us")
    if name == "name_pause.wav":
        s2, _ = k.create("Open the project folder please.", voice=voice, speed=1.0, lang="en-us")
        s = np.concatenate([s, np.zeros(int(sr * 0.9)), s2])
    a = resample_poly(s, 16000, sr)
    a = np.concatenate([np.zeros(8000), a, np.zeros(16000)])
    sf.write(os.path.join(ROOT, "tests", "clips", name), (np.clip(a, -1, 1) * 32767 * 0.7).astype(np.int16), 16000)
    print("wrote", name)
