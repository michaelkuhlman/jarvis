"""Jarvis voice engine: wake word, command capture, speech-to-text and text-to-speech.

Runs as a child process of the Electron app and talks JSON lines:
  stdin  <- {"cmd": "...", ...}     (config, speak, stop, ptt, cancel, mic, preview, quit)
  stdout -> {"ev": "...", ...}      (ready, level, wake, state, transcript, speak_start, ...)

Pieces:
  * openWakeWord "hey_jarvis" + Silero VAD (both ONNX, tiny, always on while the app is open)
  * whisper.cpp (whisper-cli) launched per utterance, so speech-to-text holds no memory when idle
  * Piper (the Jarvis voice) or Kokoro (int8 ONNX), played sentence by sentence through the default output device
  * Phone companion: "transcribe_file" turns an uploaded WAV into text, "synth_file" renders a reply to a WAV file

Test mode (no microphone, no speakers):  engine.py --test
  then send {"cmd":"feed","path":"clip.wav"}; speech is written to data/test-out/*.wav instead of played.
"""

import os

# One BLAS thread: numpy/scipy otherwise reserve ~32 MB per CPU thread each (~500 MB here).
for _var in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ.setdefault(_var, "1")

import collections
import json
import math
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import wave

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DATA = os.environ.get("JARVIS_DATA_DIR") or os.path.join(ROOT, "data")
MODELS = os.path.join(ROOT, "models")
TMP = os.path.join(DATA, "tmp")
os.makedirs(TMP, exist_ok=True)
LOG_PATH = os.path.join(DATA, "engine.log")
TEST = "--test" in sys.argv

SR = 16000
FRAME = 1280  # 80 ms, what openWakeWord expects
FRAME_S = FRAME / SR

CONFIG = {
    "wake_threshold": 0.5,
    # "Jarvis, <request>" in one breath only scores 0.1-0.5 on the hey_jarvis model (it wants "Hey" or a pause).
    # A score between this and wake_threshold starts a "name check" recording: it is only sent if the
    # transcript itself starts with "Jarvis". 0 turns this off.
    "soft_wake_threshold": 0.08,
    # Text-to-speech engine: "piper" (the Jarvis voice) or "kokoro". Piper falls back to Kokoro if it fails to load.
    "tts_engine": os.environ.get("JARVIS_TTS_ENGINE", "piper"),
    "piper_quality": os.environ.get("JARVIS_PIPER_QUALITY", "high"),  # high | medium
    # None = the voice's own default (jarvis-high: length 1.15, noise 0.667, noise_w 0.8).
    # If piper_length_scale is None, the shared "speed" setting is applied: length = default / speed.
    "piper_length_scale": None,
    "piper_noise_scale": None,
    "piper_noise_w": None,
    "voice": "bm_george",  # Kokoro voice
    "speed": 1.0,
    "fx": os.environ.get("JARVIS_VOICE_FX", "1") not in ("0", "false", "off"),  # the scipy voice effect
    "endpoint_silence": 1.6,  # seconds of quiet that end a command (was 1.0: it cut people off mid-thought)
    "mic_gain": 1.0,  # software mic boost for speech detection + recording (the wake word always hears the raw mic)
    "no_speech_timeout": 6.0,  # give up if nothing is said after the wake word
    "max_command": 45.0,
    "stt_model": "base.en",  # base.en (fast) | small.en (accurate)
    "stt_threads": 4,
    "mic": True,
    # Words whisper should expect. Extra words: data/vocab.txt (comma separated).
    "vocab": "Jarvis. Claude Code, git, GitHub, npm, Python, JavaScript, localhost, deploy, commit, pull request.",
    # Misheard phrase -> what was meant. Extra pairs: data/replacements.txt ("wrong = right" per line).
    "replacements": {
        "claw code": "Claude Code", "clod code": "Claude Code", "cloud code": "Claude Code",
        "claude codes": "Claude Code's",
    },
}
STT_MODELS = {
    "base.en": os.path.join(MODELS, "ggml-base.en.bin"),
    "small.en": os.path.join(MODELS, "ggml-small.en-q5_1.bin"),
}
WHISPER_CLI = os.path.join(ROOT, "whispercpp", "Release", "whisper-cli" + (".exe" if os.name == "nt" else ""))
KOKORO_MODEL = os.path.join(MODELS, "kokoro-v1.0.int8.onnx")
KOKORO_VOICES = os.path.join(MODELS, "voices-v1.0.bin")
PIPER_DIR = os.path.join(MODELS, "piper")
PIPER_MODELS = {q: os.path.join(PIPER_DIR, f"jarvis-{q}.onnx") for q in ("high", "medium")}
TTS_KEYS = ("tts_engine", "piper_quality")
PRON_FILE = os.path.join(DATA, "pronunciations.txt")
VOCAB_FILE = os.path.join(DATA, "vocab.txt")
REPL_FILE = os.path.join(DATA, "replacements.txt")
PRON_DEFAULT = """# How Jarvis should say a word:  written word = how to spell it so it sounds right
# Whole words, capitals ignored. Lines starting with # are ignored. Restart Jarvis after editing.
npm = N P M
JSON = jason
SQL = sequel
localhost = local host
GitHub = git hub
README = read me
CLI = C L I
UI = U I
URL = U R L
"""

# ---------------------------------------------------------------- plumbing

_out_lock = threading.Lock()
_log_lock = threading.Lock()


def emit(ev, **kw):
    line = json.dumps({"ev": ev, **kw}, ensure_ascii=False)
    with _out_lock:
        try:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        except Exception:
            os._exit(0)  # parent is gone


def log(msg):
    with _log_lock:
        try:
            with open(LOG_PATH, "a", encoding="utf-8") as f:
                f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n")
        except Exception:
            pass


def trim_log():
    try:
        if os.path.getsize(LOG_PATH) > 2_000_000:
            with open(LOG_PATH, "rb") as f:
                f.seek(-500_000, 2)
                tail = f.read()
            with open(LOG_PATH, "wb") as f:
                f.write(tail)
    except Exception:
        pass


def frame_db(x_int16):
    rms = float(np.sqrt(np.mean(np.square(x_int16.astype(np.float32))))) / 32768.0
    return 20 * math.log10(rms + 1e-9)


def level_from(x_int16):
    return max(0.0, min(1.0, (frame_db(x_int16) + 58) / 46))


def boost(x_int16, gain):
    if not gain or abs(gain - 1.0) < 1e-3:
        return x_int16
    return np.clip(x_int16.astype(np.float32) * gain, -32768, 32767).astype(np.int16)


def normalize_level(audio_int16, target=24000, max_gain=6.0):
    """Bring a quiet recording up to a normal level before speech-to-text (quiet laptop mics)."""
    if audio_int16 is None or len(audio_int16) == 0:
        return audio_int16, 1.0
    peak = float(np.percentile(np.abs(audio_int16.astype(np.float32)), 99.9))
    if peak < 50 or peak >= target:  # digital silence, or already loud enough
        return audio_int16, 1.0
    g = min(max_gain, target / peak)
    return boost(audio_int16, g), g


# ---------------------------------------------------------------- text helpers

NAME_WORD = re.compile(r"\b(?:jarvis|jarvi|javis|jervis|jarvas|jarves|jarvus|jarviss)\b", re.I)
WAKE_PREFIX = re.compile(
    r"^\s*(?:(?:hey|hi|hay|a|okay|ok|yo)[\s,.!-]*)?(?:jarvis|jarvi|javis|jervis|jarvas|jarvis's)\b[\s,.!?:;-]*",
    re.I)
NOISE_TAGS = re.compile(r"\[[^\]]*\]|\([^)]*\)|\*[^*]*\*")
HALLUCINATIONS = {"you", "thanks for watching", "thank you for watching", "bye bye",
                  "subtitles by the amaraorg community", "please subscribe"}


def clean_transcript(text):
    t = NOISE_TAGS.sub(" ", text)
    t = re.sub(r"\s+", " ", t).strip()
    for _ in range(3):
        t2 = WAKE_PREFIX.sub("", t)
        if t2 == t:
            break
        t = t2
    t = t.lstrip(" ,.-").rstrip(" ,-")
    for wrong, right in CONFIG.get("replacements", {}).items():
        t = re.sub(r"\b" + re.escape(wrong) + r"\b", right, t, flags=re.I)
    if re.sub(r"[^a-z ]", "", t.lower()).strip() in HALLUCINATIONS:
        return ""
    if t and t[0].islower():
        t = t[0].upper() + t[1:]
    return t


def load_pronunciations():
    if not os.path.exists(PRON_FILE):
        with open(PRON_FILE, "w", encoding="utf-8") as f:
            f.write(PRON_DEFAULT)
    pairs = []
    with open(PRON_FILE, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            a, b = (s.strip() for s in line.split("=", 1))
            if a and b:
                pairs.append((re.compile(r"\b" + re.escape(a) + r"\b", re.I), b))
    return pairs


PRON = load_pronunciations()


def load_user_words():
    """Optional per-user speech-recognition hints (data/ is never touched by updates)."""
    try:
        if os.path.exists(VOCAB_FILE):
            with open(VOCAB_FILE, encoding="utf-8") as f:
                extra = " ".join(l.strip() for l in f if l.strip() and not l.lstrip().startswith("#"))
            if extra:
                CONFIG["vocab"] = CONFIG["vocab"].rstrip(".") + ", " + extra.strip(" ,.") + "."
        if os.path.exists(REPL_FILE):
            with open(REPL_FILE, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        a, b = (x.strip() for x in line.split("=", 1))
                        if a and b:
                            CONFIG["replacements"][a.lower()] = b
    except Exception:
        pass


load_user_words()


def speakable(text):
    t = re.sub(r"https?://\S+", "the link", text)
    t = re.sub(r"`([^`]*)`", r"\1", t)
    t = re.sub(r"[*_#>|~]+", "", t)
    t = re.sub(r"[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F]", "", t)  # emoji
    t = re.sub(r"\s+", " ", t).strip()
    for rx, say in PRON:
        t = rx.sub(say, t)
    return t


def split_sentences(text):
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'])", text)
    out = []
    for p in parts:
        p = p.strip()
        if not p:
            continue
        if out and len(out[-1]) < 18:  # glue tiny fragments ("Done, sir.") to the next one
            out[-1] = out[-1] + " " + p
        else:
            out.append(p)
    return out


# ---------------------------------------------------------------- voice effect

def jarvis_fx(x, sr=24000):
    """Subtle 'AI over comms' colour: clean low end, a touch of presence, a small room, a faint double."""
    from scipy.signal import butter, sosfilt, fftconvolve

    x = x.astype(np.float32)
    hp = butter(2, 110, "highpass", fs=sr, output="sos")
    y = sosfilt(hp, x)
    pres = butter(2, 3200, "highpass", fs=sr, output="sos")
    y = y + 0.22 * sosfilt(pres, y)
    # small bright room: early reflections + a short smooth tail
    n = int(0.28 * sr)
    ir = np.zeros(n, dtype=np.float32)
    ir[0] = 1.0
    for ms, g in ((7, 0.16), (13, 0.11), (21, 0.08), (31, 0.05)):
        ir[int(ms * sr / 1000)] += g
    rng = np.random.default_rng(3)
    tail = rng.normal(0, 1, n).astype(np.float32) * np.exp(-np.arange(n) / (0.055 * sr)).astype(np.float32)
    lp = butter(1, 5000, "lowpass", fs=sr, output="sos")
    ir += 0.035 * sosfilt(lp, tail).astype(np.float32)
    y = fftconvolve(y, ir)[: len(y) + int(0.12 * sr)]
    d = int(0.011 * sr)
    dbl = np.zeros_like(y)
    dbl[d:] = y[:-d]
    y = y + 0.10 * dbl
    peak = float(np.max(np.abs(y))) or 1.0
    return (y / peak * 0.89).astype(np.float32)


# ---------------------------------------------------------------- speech-to-text

class Transcriber:
    def available(self):
        model = STT_MODELS.get(CONFIG["stt_model"], STT_MODELS["base.en"])
        return os.path.exists(WHISPER_CLI) and os.path.exists(model)

    def transcribe(self, audio_int16):
        model = STT_MODELS.get(CONFIG["stt_model"], STT_MODELS["base.en"])
        dur = len(audio_int16) / SR
        fd, path = tempfile.mkstemp(suffix=".wav", dir=TMP)
        os.close(fd)
        try:
            with wave.open(path, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(SR)
                w.writeframes(audio_int16.tobytes())
            # A shorter audio context makes short clips ~2x faster; 50 encoder frames per second of audio.
            ac = min(1500, max(384, int(math.ceil(dur * 50)) + 96))
            args = [WHISPER_CLI, "-m", model, "-f", path, "-l", "en", "-t", str(CONFIG["stt_threads"]),
                    "-nt", "-np", "-bs", "1", "-bo", "1", "-ac", str(ac), "--prompt", CONFIG["vocab"]]
            t0 = time.time()
            r = subprocess.run(args, capture_output=True, timeout=90,
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            text = r.stdout.decode("utf-8", "replace").strip()
            if r.returncode != 0:
                log(f"whisper-cli exit {r.returncode}: {r.stderr.decode('utf-8', 'replace')[-400:]}")
            log(f"stt {dur:.1f}s audio in {time.time() - t0:.2f}s -> {text!r}")
            return re.sub(r"\s+", " ", text), time.time() - t0
        finally:
            try:
                os.remove(path)
            except OSError:
                pass


# ---------------------------------------------------------------- text-to-speech

def _ort_options():
    """CPU session without the memory arena: ~250 MB less held between replies, slightly slower."""
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.enable_cpu_mem_arena = False
    so.enable_mem_pattern = False
    so.intra_op_num_threads = 4
    return so


class KokoroBackend:
    """Kokoro int8: one sentence in, float32 mono out at 24 kHz."""

    name = "kokoro"
    sample_rate = 24000

    def __init__(self):
        import onnxruntime as ort
        from kokoro_onnx import Kokoro

        sess = ort.InferenceSession(KOKORO_MODEL, _ort_options(), providers=["CPUExecutionProvider"])
        self.k = Kokoro.from_session(sess, KOKORO_VOICES)
        self.label = "kokoro"

    def key(self):
        return ("kokoro", CONFIG["voice"], CONFIG["speed"])

    def synth(self, text):
        voice = CONFIG["voice"]
        lang = "en-gb" if voice.startswith("b") else "en-us"
        s, _sr = self.k.create(text, voice=voice, speed=float(CONFIG["speed"]), lang=lang)
        return np.asarray(s, dtype=np.float32)


class PiperBackend:
    """Piper (jgkawell/jarvis voice): one sentence in, float32 mono out at the voice's rate (22.05 kHz)."""

    name = "piper"

    def __init__(self, quality):
        import onnxruntime as ort
        from piper import PiperVoice
        from piper.config import PiperConfig

        path = PIPER_MODELS.get(quality)
        if not path or not os.path.exists(path):
            raise FileNotFoundError(f"Piper voice '{quality}' not found in {PIPER_DIR}")
        with open(path + ".json", encoding="utf-8") as f:
            cfg = json.load(f)
        sess = ort.InferenceSession(path, _ort_options(), providers=["CPUExecutionProvider"])
        self.voice = PiperVoice(config=PiperConfig.from_dict(cfg), session=sess)
        self.sample_rate = int(self.voice.config.sample_rate)
        self.quality = quality
        self.label = f"piper-{quality}"
        inf = cfg.get("inference", {})
        self.default_length = float(inf.get("length_scale", 1.0))

    def _params(self):
        length = CONFIG.get("piper_length_scale")
        if length is None:
            length = self.default_length / max(0.5, float(CONFIG.get("speed") or 1.0))
        return float(length), CONFIG.get("piper_noise_scale"), CONFIG.get("piper_noise_w")

    def key(self):
        return ("piper", self.quality) + self._params()

    def synth(self, text):
        from piper.config import SynthesisConfig

        length, noise, noise_w = self._params()
        sc = SynthesisConfig(length_scale=length, noise_scale=noise, noise_w_scale=noise_w)
        parts = [c.audio_float_array for c in self.voice.synthesize(text, syn_config=sc)]
        return np.concatenate(parts).astype(np.float32) if parts else np.zeros(0, np.float32)


def load_backend(engine_name, quality):
    return PiperBackend(quality) if engine_name == "piper" else KokoroBackend()


class Speaker(threading.Thread):
    def __init__(self, on_finished):
        super().__init__(daemon=True)
        self.q = queue.Queue()
        self.backend = None
        self._failed = set()  # (engine, quality) combos that failed to load; not retried until config changes
        self.ready = False
        self.speaking = False
        self.level = 0.0
        self._stop = threading.Event()
        self._buf = collections.deque()
        self._buf_lock = threading.Lock()
        self._cache = {}
        self.on_finished = on_finished
        self.test_count = 0
        threading.Thread(target=self._ticker, daemon=True).start()

    def _ticker(self):
        """Stream the playback loudness so the HUD can pulse with the voice."""
        while True:
            if self.speaking:
                emit("tts_level", v=round(self.level, 3))
                time.sleep(0.05)
            else:
                time.sleep(0.1)

    # public -------------------------------------------------------------
    def say(self, text, sid="", kind="reply", followup=0):
        self.q.put({"text": text, "id": sid, "kind": kind, "followup": followup})

    def synth_to_file(self, text, path, sid=""):
        """Render text to a WAV file (for the phone) without playing it."""
        self.q.put({"_file": path, "text": text, "id": sid})

    def stop(self, reason="stop"):
        drained = 0
        keep = []
        while True:
            try:
                item = self.q.get_nowait()
            except queue.Empty:
                break
            if item and (item.get("_file") or item.get("_reload")):
                keep.append(item)  # phone audio and engine reloads are not speech to cancel
            else:
                drained += 1
        for item in keep:
            self.q.put(item)
        if self.speaking or drained:
            self._stop.set()
            log(f"tts stop ({reason})")

    def reload(self):
        """Ask the speaker thread to (re)load the configured TTS engine, e.g. after a settings change."""
        self._failed.clear()
        self.q.put({"_reload": True})

    # internals ----------------------------------------------------------
    def _wanted(self):
        eng = "piper" if str(CONFIG.get("tts_engine", "piper")).lower() == "piper" else "kokoro"
        quality = str(CONFIG.get("piper_quality", "high")).lower()
        return eng, quality if eng == "piper" else ""

    def _ensure_backend(self):
        """Load the configured engine if it isn't the one loaded. Piper failures fall back to Kokoro."""
        eng, quality = self._wanted()
        cur = self.backend
        if cur and cur.name == eng and getattr(cur, "quality", "") == quality:
            return
        if (eng, quality) in self._failed and cur and cur.name == "kokoro":
            return
        first = cur is None
        for name, q in ((eng, quality), ("kokoro", "")):
            if name == "kokoro" and cur and cur.name == "kokoro":
                self.backend = cur  # already the fallback
                break
            if (name, q) in self._failed:
                continue
            try:
                t0 = time.time()
                self.backend = None
                cur = None  # drop the old model before loading the next (memory)
                b = load_backend(name, q)
                b.synth("Ready.")  # warm-up
                self.backend = b
                self._cache.clear()
                log(f"tts engine {b.label} ready in {time.time() - t0:.1f}s ({b.sample_rate} Hz)")
                break
            except Exception:
                self._failed.add((name, q))
                log(f"tts engine {name}{'-' + q if q else ''} failed to load; "
                    f"{'falling back to kokoro' if name != 'kokoro' else 'no voice available'}: "
                    + traceback.format_exc())
        if self.backend is None:
            raise RuntimeError("no text-to-speech engine could be loaded")
        if first:
            self.ready = True
            emit("tts_ready")

    def synth(self, text):
        b = self.backend
        key = (text, CONFIG["fx"]) + b.key()
        if key in self._cache:
            return self._cache[key]
        s = b.synth(text)
        if CONFIG["fx"] and len(s):
            s = jarvis_fx(s, b.sample_rate)
        if len(text) < 60:
            if len(self._cache) > 60:
                self._cache.clear()
            self._cache[key] = s
        return s

    def _callback(self, outdata, frames, time_info, status):
        out = outdata[:, 0]
        filled = 0
        with self._buf_lock:
            while filled < frames and self._buf:
                chunk = self._buf[0]
                take = min(len(chunk), frames - filled)
                out[filled:filled + take] = chunk[:take]
                if take == len(chunk):
                    self._buf.popleft()
                else:
                    self._buf[0] = chunk[take:]
                filled += take
        if filled < frames:
            out[filled:] = 0
        seg = out[:filled] if filled else out
        rms = float(np.sqrt(np.mean(np.square(seg)))) if filled else 0.0
        self.level = max(0.0, min(1.0, rms * 4.0))

    def _play_stream(self, sd, sentences, rate, t0):
        """Stream sentence by sentence through PortAudio. PortAudio keeps the device list it saw at start-up, so when the
        output device changes (headphones in or out, a Bluetooth headset) opening or starting the stream fails with
        "There is no driver installed" / PaErrorCode -9999, or the old device stops pulling audio. Then the rest of the
        reply plays through the system's current default device (winsound, or afplay on a Mac) instead of being lost."""
        with self._buf_lock:
            self._buf.clear()
        done = []  # synthesized sentences, kept for the fallback
        stream = None
        started = False
        fallback = None
        try:
            try:
                stream = sd.OutputStream(samplerate=rate, channels=1, dtype="float32", blocksize=1024,
                                         callback=self._callback)
            except Exception as e:
                fallback = f"open failed: {e}"
            for i, s in enumerate(sentences):
                if self._stop.is_set():
                    break
                audio = self.synth(s)
                done.append(audio)
                if i == 0:
                    log(f"tts first sentence ready in {time.time() - t0:.2f}s")
                if fallback:
                    continue
                with self._buf_lock:
                    for k in range(0, len(audio), 4096):
                        self._buf.append(audio[k:k + 4096])
                if not started:
                    try:
                        stream.start()
                        started = True
                    except Exception as e:
                        fallback = f"start failed: {e}"
            if not fallback:
                # drain, with a stall guard: a device that vanished mid-reply stops calling back and would hang here
                last, since = self._buffered(), time.time()
                while not self._stop.is_set():
                    left = self._buffered()
                    if left <= 0:
                        break
                    if left != last:
                        last, since = left, time.time()
                    elif time.time() - since > 2.0:
                        fallback = "output device stopped pulling audio"
                        break
                    time.sleep(0.03)
                if not fallback and not self._stop.is_set():
                    time.sleep(0.12)  # let the device drain
        finally:
            with self._buf_lock:
                left = list(self._buf)
                self._buf.clear()
            try:
                if stream is not None:
                    if started:
                        stream.stop()
                    stream.close()
            except Exception:
                pass
        if fallback and not self._stop.is_set():
            # what did not play yet: everything when the stream never started, else the unplayed tail
            rest = np.concatenate(done) if not started and done else (np.concatenate(left) if left else None)
            log(f"tts audio device problem ({fallback}); playing through the system default device")
            if rest is not None and len(rest):
                self._play_default(rest, rate)
        return self._stop.is_set()

    def _play_default(self, audio, rate):
        """Play float32 mono audio through the current default output device (works after a device change)."""
        winsound = player = None
        if os.name == "nt":
            import winsound

        fd, path = tempfile.mkstemp(prefix="jarvis-say-", suffix=".wav")
        os.close(fd)
        try:
            pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2")
            with wave.open(path, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(rate)
                w.writeframes(pcm.tobytes())
            if winsound:
                winsound.PlaySound(path, winsound.SND_FILENAME | winsound.SND_ASYNC | winsound.SND_NODEFAULT)
            else:
                player = subprocess.Popen(["/usr/bin/afplay", path])
            hop = max(1, int(rate * 0.05))
            t_start = time.time()
            dur = len(audio) / rate
            while not self._stop.is_set():
                el = time.time() - t_start
                if el >= dur + 0.15:
                    break
                k = int(el * rate)
                seg = audio[k:k + hop]
                self.level = max(0.0, min(1.0, float(np.sqrt(np.mean(np.square(seg)))) * 4.0)) if len(seg) else 0.0
                time.sleep(0.03)
            if player and not self._stop.is_set():
                try:
                    player.wait(timeout=3)  # afplay takes a moment to start, so it ends a little late
                except subprocess.TimeoutExpired:
                    pass
            if self._stop.is_set() and winsound:
                winsound.PlaySound(None, 0)
        except Exception:
            log("default device fallback error: " + traceback.format_exc())
        finally:
            self.level = 0.0
            if player and player.poll() is None:
                player.kill()
            try:
                os.remove(path)
            except OSError:
                pass

    def _buffered(self):
        with self._buf_lock:
            return sum(len(c) for c in self._buf)

    def run(self):
        try:
            self._ensure_backend()
        except Exception as e:
            log("tts load failed: " + traceback.format_exc())
            emit("error", where="tts", message=f"Voice failed to load: {e}")
            return
        while True:
            item = self.q.get()
            if item is None:
                return
            try:
                if item.get("_reload"):
                    self._ensure_backend()
                    continue
                if item.get("_file"):
                    self._ensure_backend()
                    self._synth_file(item)
                    continue
                self._ensure_backend()
                self._speak(item)
            except Exception as e:
                log("tts error: " + traceback.format_exc())
                emit("error", where="tts", message=str(e))
                self.speaking = False

    def _synth_file(self, item):
        import soundfile as sf

        ok = False
        try:
            text = speakable(item["text"])
            parts = [self.synth(s) for s in split_sentences(text)] if text else []
            if parts:
                gap = np.zeros(int(0.12 * self.backend.sample_rate), np.float32)
                audio = np.concatenate([x for p in parts for x in (p, gap)])
                os.makedirs(os.path.dirname(item["_file"]), exist_ok=True)
                sf.write(item["_file"], audio, self.backend.sample_rate, subtype="PCM_16")
                ok = True
        except Exception:
            log("synth_file error: " + traceback.format_exc())
        emit("synth_done", id=item.get("id", ""), path=item["_file"], ok=ok)

    def _speak(self, item):
        import sounddevice as sd

        text = speakable(item["text"])
        if not text:
            return
        self._stop.clear()
        self.speaking = True
        emit("speak_start", id=item["id"], kind=item["kind"], text=item["text"])
        t0 = time.time()
        sentences = split_sentences(text)
        interrupted = False
        rate = self.backend.sample_rate  # Kokoro 24000, Piper 22050: the stream is opened at the engine's rate
        if TEST:
            parts = []
            for s in sentences:
                parts.append(self.synth(s))
            audio = np.concatenate(parts) if parts else np.zeros(1, np.float32)
            self.test_count += 1
            out = os.path.join(DATA, "test-out")
            os.makedirs(out, exist_ok=True)
            import soundfile as sf
            sf.write(os.path.join(out, f"{self.test_count:02d}-{item['kind']}-{self.backend.label}.wav"), audio, rate)
            end = time.time() + len(audio) / rate / 4  # pretend playback (4x speed)
            while time.time() < end and not self._stop.is_set():
                self.level = 0.5
                time.sleep(0.05)
            interrupted = self._stop.is_set()
        else:
            try:
                interrupted = self._play_stream(sd, sentences, rate, t0)
            except Exception:
                interrupted = self._stop.is_set()
                log("tts playback error: " + traceback.format_exc())
        self.speaking = False
        self.level = 0.0
        emit("speak_end", id=item["id"], kind=item["kind"], interrupted=interrupted)
        if not interrupted:
            self.on_finished(item)


# ---------------------------------------------------------------- listening

class Listener(threading.Thread):
    def __init__(self, frames_q, speaker):
        super().__init__(daemon=True)
        self.q = frames_q
        self.speaker = speaker
        self.stt = Transcriber()
        self.state = "idle"
        self.ring = collections.deque(maxlen=int(2.0 / FRAME_S))
        self.last_wake = 0.0
        self.followup_deadline = 0.0
        self.onset = 0
        self.rec = []
        self.n = 0
        self.lock = threading.Lock()
        self.pending = None  # deferred state change requested from other threads
        self.soft = False  # current recording came from a low wake score: keep it only if "Jarvis" is in it
        self.noise_db = -55.0  # running estimate of the room's background level (boosted mic)

    def load(self):
        from openwakeword.model import Model
        from openwakeword.vad import VAD

        self.oww = Model(wakeword_models=["hey_jarvis"], inference_framework="onnx")
        self.vad = VAD()
        emit("wake_ready", model="hey_jarvis")

    def set_state(self, s, **kw):
        if s != self.state:
            self.state = s
            emit("state", state=s, **kw)

    # called from other threads; applied on the audio thread
    def request(self, what, **kw):
        with self.lock:
            self.pending = (what, kw)

    def _apply_pending(self, now):
        with self.lock:
            p, self.pending = self.pending, None
        if not p:
            return
        what, kw = p
        if what == "ptt":
            self.speaker.stop("ptt")
            self._begin(now, "ptt", preroll=0)
        elif what == "cancel":
            if self.state in ("listening", "followup"):
                self.set_state("idle", reason="cancelled")
        elif what == "followup":
            secs = float(kw.get("seconds", 0))
            if secs > 0 and self.state == "idle" and CONFIG["mic"]:
                self.followup_deadline = now + secs
                self.onset = 0
                self.set_state("followup", seconds=secs)

    def _begin(self, now, source, preroll):
        self.rec = list(self.ring)[-preroll:] if preroll else []
        self.cap_start = now
        self.ignore_until = now + (0.35 if source == "wake" else 0.0)
        self.speech_seen = source == "followup"
        self.speech_frames = 0
        self.silence = 0
        self.source = source
        self.soft = False
        self.set_state("listening", source=source)

    def run(self):
        while True:
            frame = self.q.get()
            if frame is None:
                return
            try:
                self._process(frame)
            except Exception:
                log("listener error: " + traceback.format_exc())

    def _process(self, x):
        now = time.monotonic()
        self._apply_pending(now)
        pred = self.oww.predict(x)  # raw mic: the wake word threshold was tuned on it
        score = float(max(pred.values())) if pred else 0.0
        x = boost(x, float(CONFIG.get("mic_gain") or 1.0))
        self.ring.append(x)
        vad = float(self.vad.predict(x, frame_size=640))
        self.n += 1
        db = frame_db(x)
        if self.state == "idle" and vad < 0.2:
            self.noise_db = 0.97 * self.noise_db + 0.03 * db
        emit("level", mic=round(level_from(x), 3), wake=round(score, 3), vad=round(vad, 2))

        if not CONFIG["mic"]:
            if self.state in ("listening", "followup"):
                self.set_state("idle", reason="mic off")
            return

        if self.state in ("idle", "followup") and score >= CONFIG["wake_threshold"] and now - self.last_wake > 1.5:
            self.last_wake = now
            log(f"wake {score:.2f} (state {self.state}, speaking={self.speaker.speaking})")
            if self.speaker.speaking:
                self.speaker.stop("barge-in")
            self.oww.reset()
            emit("wake", score=round(score, 3))
            self._begin(now, "wake", preroll=10)
            return

        soft = float(CONFIG.get("soft_wake_threshold") or 0)
        if (soft and self.state == "idle" and score >= soft and not self.speaker.speaking
                and now - self.last_wake > 1.5):
            # Maybe a plain "Jarvis, ..." Record from 2 s back (so the name is in the audio) and let the
            # transcript decide. No window summon or chime until it is confirmed.
            self.last_wake = now
            log(f"soft wake {score:.2f}: name check")
            # no oww.reset() here: a rising "Hey Jarvis" must still reach wake_threshold and confirm at once
            self._begin(now, "wake", preroll=len(self.ring))
            self.soft = True
            self.ignore_until = now
            return
        if self.state == "listening" and self.soft and score >= CONFIG["wake_threshold"]:
            self.soft = False  # the full wake word came through after all
            self.oww.reset()
            log(f"wake {score:.2f} confirms the name check")
            emit("wake", score=round(score, 3))

        if self.state == "listening":
            self._capture(x, vad, now)
        elif self.state == "followup":
            if self.speaker.speaking:
                return
            if now > self.followup_deadline:
                self.set_state("idle", reason="followup timeout")
            elif vad >= 0.6:
                self.onset += 1
                if self.onset >= 3:  # ~240 ms of real speech
                    log("follow-up speech")
                    self._begin(now, "followup", preroll=7)
            else:
                self.onset = 0

    def _capture(self, x, vad, now):
        self.rec.append(x)
        speech = vad >= 0.5
        if speech and now >= self.ignore_until:
            self.speech_frames += 1
            if self.speech_frames >= 2:
                self.speech_seen = True
        # Once someone is talking, keep listening through soft syllables and trailing words:
        # a weaker speech score, or a frame clearly louder than the room that still sounds a bit like speech.
        hold = self.speech_seen and (vad >= 0.3 or (vad >= 0.1 and frame_db(x) >= self.noise_db + 12))
        if speech or hold:
            self.silence = 0
        else:
            self.silence += 1
        dur = now - self.cap_start
        if self.speech_seen and self.silence * FRAME_S >= CONFIG["endpoint_silence"]:
            self._finish()
        elif not self.speech_seen and dur >= CONFIG["no_speech_timeout"]:
            emit("heard_nothing", source=self.source)
            self.set_state("idle", reason="no speech")
        elif dur >= CONFIG["max_command"]:
            self._finish()

    def _finish(self):
        audio = np.concatenate(self.rec) if self.rec else np.zeros(1, np.int16)
        # drop the trailing silence, keep 0.3 s of it
        keep = len(audio) - max(0, int((self.silence * FRAME_S - 0.3) * SR))
        audio = audio[:max(keep, SR // 2)]
        self.rec = []
        source = self.source
        soft, self.soft = self.soft, False
        self.set_state("transcribing", source=source)
        threading.Thread(target=self._transcribe, args=(audio, source, soft), daemon=True).start()

    def _transcribe(self, audio, source, soft=False):
        try:
            audio, g = normalize_level(audio)
            if g > 1.0:
                log(f"quiet recording, level x{g:.1f} before stt")
            raw, secs = self.stt.transcribe(audio)
            if soft:
                # The name has to be among the first few words, or this was not meant for Jarvis.
                head = NOISE_TAGS.sub(" ", raw)
                m = NAME_WORD.search(head)
                if not m or len(head[:m.start()].split()) > 3:
                    log(f"name check failed, dropped: {raw!r}")
                    return
                raw = head[m.start():]
                log(f"name check ok: {raw!r}")
                emit("wake", score=0, soft=True)
            text = clean_transcript(raw)
            if text:
                emit("transcript", text=text, raw=raw, source=source, seconds=round(secs, 2))
            else:
                emit("heard_nothing", source=source, raw=raw)
        except Exception as e:
            log("stt error: " + traceback.format_exc())
            emit("error", where="stt", message=str(e))
        finally:
            if self.state == "transcribing":
                self.set_state("idle")


# ---------------------------------------------------------------- audio sources

class MicSource:
    def __init__(self, q):
        self.q = q
        self.stream = None
        self.name = ""

    def start(self):
        import sounddevice as sd

        def cb(indata, frames, t, status):
            self.q.put(indata[:, 0].copy())

        while True:
            try:
                dev = sd.query_devices(kind="input")
                self.name = dev.get("name", "")
                self.stream = sd.InputStream(samplerate=SR, channels=1, dtype="int16", blocksize=FRAME, callback=cb)
                self.stream.start()
                emit("mic_ready", device=self.name)
                log(f"mic: {self.name}")
                return
            except Exception as e:
                log(f"mic open failed: {e}")
                emit("error", where="mic", message=f"Microphone unavailable: {e}")
                time.sleep(5)

    def watchdog(self):
        """Reopen the stream if the device disappears (headset unplugged, etc.)."""
        while True:
            time.sleep(3)
            try:
                if self.stream is not None and not self.stream.active:
                    log("mic stream died; reopening")
                    try:
                        self.stream.close()
                    except Exception:
                        pass
                    self.start()
            except Exception:
                pass


class TestSource:
    """Feeds WAV files at real-time pace, with silence in between, like a microphone would."""

    def __init__(self, q):
        self.q = q
        self.files = queue.Queue()

    def feed(self, path):
        self.files.put(path)

    def start(self):
        threading.Thread(target=self._run, daemon=True).start()
        emit("mic_ready", device="test source")

    def _run(self):
        import soundfile as sf

        silence = np.zeros(FRAME, dtype=np.int16)
        nxt = time.monotonic()
        while True:
            try:
                path = self.files.get_nowait()
                a, sr = sf.read(path, dtype="int16")
                if a.ndim > 1:
                    a = a[:, 0]
                emit("test_feeding", path=path, seconds=round(len(a) / SR, 2))
                for i in range(0, len(a) - FRAME + 1, FRAME):
                    nxt += FRAME_S
                    time.sleep(max(0, nxt - time.monotonic()))
                    self.q.put(a[i:i + FRAME].copy())
                emit("test_fed", path=path)
            except queue.Empty:
                nxt += FRAME_S
                time.sleep(max(0, nxt - time.monotonic()))
                self.q.put(silence)

    def watchdog(self):
        pass


# ---------------------------------------------------------------- main

def parent_watch():
    pid = int(os.environ.get("JARVIS_PARENT_PID", "0") or 0)
    if not pid:
        return
    if os.name != "nt":
        while os.getppid() == pid:  # an orphan is handed to launchd, so its parent changes
            time.sleep(1)
        log("parent exited; engine quitting")
        os._exit(0)
    import ctypes

    k32 = ctypes.windll.kernel32
    SYNCHRONIZE = 0x00100000
    h = k32.OpenProcess(SYNCHRONIZE, False, pid)
    if not h:
        return
    k32.WaitForSingleObject(h, 0xFFFFFFFF)
    log("parent exited; engine quitting")
    os._exit(0)


def transcribe_file(stt, path, sid):
    """Phone audio: a WAV made in the browser (16 kHz mono) -> cleaned text."""
    import soundfile as sf

    try:
        a, sr = sf.read(path, dtype="float32")
        if a.ndim > 1:
            a = a.mean(axis=1)
        if sr != SR and len(a):
            from scipy.signal import resample_poly
            g = math.gcd(int(sr), SR)
            a = resample_poly(a, SR // g, int(sr) // g)
        audio = (np.clip(a, -1, 1) * 32767).astype(np.int16)
        if len(audio) < SR // 4:
            emit("file_transcript", id=sid, text="", raw="")
            return
        audio, _g = normalize_level(audio)
        raw, secs = stt.transcribe(audio)
        emit("file_transcript", id=sid, text=clean_transcript(raw), raw=raw, seconds=round(secs, 2))
    except Exception as e:
        log("transcribe_file error: " + traceback.format_exc())
        emit("file_transcript", id=sid, text="", raw="", error=str(e))
    finally:
        if os.path.dirname(os.path.abspath(path)) == os.path.abspath(TMP):  # only our own temp uploads
            try:
                os.remove(path)
            except OSError:
                pass


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    except Exception:
        pass
    trim_log()
    log(f"engine start (test={TEST})")
    threading.Thread(target=parent_watch, daemon=True).start()

    frames = queue.Queue(maxsize=200)

    def on_spoken(item):
        if item.get("followup"):
            listener.request("followup", seconds=item["followup"])

    speaker = Speaker(on_spoken)
    listener = Listener(frames, speaker)
    source = TestSource(frames) if TEST else MicSource(frames)

    try:
        listener.load()
    except Exception as e:
        log("wake load failed: " + traceback.format_exc())
        emit("error", where="wake", message=f"Wake word failed to load: {e}")
        raise
    listener.start()
    speaker.start()
    source.start()
    threading.Thread(target=source.watchdog, daemon=True).start()
    stt_ok = listener.stt.available()
    emit("stt_ready" if stt_ok else "error", where="stt", backend="whisper.cpp cpu",
         model=CONFIG["stt_model"], message="" if stt_ok else "whisper.cpp or its model is missing")
    emit("ready")

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        cmd = msg.get("cmd")
        try:
            if cmd == "config":
                before = tuple(CONFIG.get(k) for k in TTS_KEYS)
                for k, v in msg.items():
                    if k != "cmd" and k in CONFIG:
                        CONFIG[k] = v
                if speaker.ready and tuple(CONFIG.get(k) for k in TTS_KEYS) != before:
                    speaker.reload()
                log(f"config {json.dumps({k: v for k, v in msg.items() if k not in ('cmd', 'vocab', 'replacements')})}")
            elif cmd == "speak":
                speaker.say(msg.get("text", ""), msg.get("id", ""), msg.get("kind", "reply"),
                            float(msg.get("followup", 0) or 0))
            elif cmd == "stop":
                speaker.stop(msg.get("reason", "stop"))
            elif cmd == "ptt":
                listener.request("ptt")
            elif cmd == "cancel":
                listener.request("cancel")
            elif cmd == "mic":
                CONFIG["mic"] = bool(msg.get("on", True))
                emit("mic_state", on=CONFIG["mic"])
            elif cmd == "synth_file":
                speaker.synth_to_file(msg.get("text", ""), msg["path"], msg.get("id", ""))
            elif cmd == "transcribe_file":
                threading.Thread(target=transcribe_file, args=(listener.stt, msg["path"], msg.get("id", "")),
                                 daemon=True).start()
            elif cmd == "feed" and TEST:
                source.feed(msg["path"])
            elif cmd == "quit":
                break
        except Exception as e:
            log(f"cmd {cmd} failed: " + traceback.format_exc())
            emit("error", where="cmd", message=str(e))
    log("engine exit (stdin closed)")
    os._exit(0)


if __name__ == "__main__":
    main()
