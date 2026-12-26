# Jarvis

A voice interface for [Claude Code](https://claude.com/claude-code) on Windows and Mac, with a phone companion.

Say **"Jarvis"** (or "Hey Jarvis") and then your request. Jarvis shows what it heard and sends it after 2 seconds (Esc or
"cancel" stops it). It types the text into a real Claude Code session that runs inside the window, then speaks back
a short summary in a calm British butler voice. The full answer stays on screen. After a spoken reply, Jarvis
listens for 8 seconds for a follow-up with no wake word needed.

On first start, Jarvis asks your name and how to address you ("sir", "ma'am" or your name), and remembers it.

Everything that hears or speaks runs **offline on your PC**: the wake word (openWakeWord), speech-to-text
(whisper.cpp) and the voice (Piper, with Kokoro as the fallback). Only Claude Code itself talks to the internet.

## Install (Windows 10/11)

Easiest: paste the install prompt into Claude Code (see [docs/INSTALL-WITH-CLAUDE.md](docs/INSTALL-WITH-CLAUDE.md)).
Or by hand, in PowerShell:

```powershell
git clone https://github.com/michaelkuhlman/jarvis.git "$env:USERPROFILE\Jarvis"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Jarvis\scripts\setup.ps1" -Test
```

`setup.ps1` installs what is missing (Git, Node.js LTS and uv through winget, then Python 3.13, the npm and Python
packages and about 650 MB of models, each checked against its SHA-256). It also adds the **Jarvis** desktop and
Start-menu shortcuts, a firewall rule for the phone companion (Windows asks once: click Yes), and the daily update
check. Running it again is safe.

You need a Claude Code account. Jarvis uses the `claude` already installed on the PC (and installs the official
build if there is none).

## Install (Mac: Apple Silicon, macOS 14 or newer)

Easiest: ask Claude Code to follow [docs/INSTALL-MAC-WITH-CLAUDE.md](docs/INSTALL-MAC-WITH-CLAUDE.md). Or by hand:

```bash
git clone https://github.com/michaelkuhlman/jarvis.git ~/Jarvis
bash ~/Jarvis/scripts/setup-mac.sh --test
open ~/Applications/Jarvis.app
```

No Homebrew or password needed. Click **Allow** when macOS asks for the microphone (it calls Jarvis "Electron"). The
rest of this page is written for Windows. On a Mac, read Alt as Option, use Cmd+C / Cmd+V, and use
`scripts/setup-mac.sh` and `scripts/update-mac.py` in place of the `.ps1` scripts. Intel Macs are not supported.

## Controls

| | |
|---|---|
| "Jarvis" or "Hey Jarvis" | wake word (only while the app is open). A plain "Jarvis" is double-checked against the transcript |
| Ctrl+Alt+J | talk without the wake word (works from any app) |
| Esc | cancel listening, cancel a pending send, or stop Jarvis talking |
| Enter (during the countdown) | send now. Click the text to edit it first |
| "Jarvis, stop" / "cancel" | interrupt and discard |
| Shift+Enter | new line in the Claude prompt |
| Right-click | copy the selection, or paste |
| MUTE (Ctrl+Alt+M) | big button under the reactor: stop / start listening. Turns red while muted |
| STOP (Ctrl+Alt+S) | big button under the reactor: silence Jarvis, drop a recording or pending send, and interrupt Claude's current task (like Esc in Claude Code) |
| NEW / RESUME | fresh session / resume the last Jarvis session |
| MIC / VOICE chips | wake word on/off (same as MUTE), spoken replies on/off |
| PHONE | pair a phone (QR code) |
| ⚙ | your name, working folder, voice, speed, wake sensitivity, countdown, follow-up window, pause before it stops listening (default 1.6 s), mic boost for quiet mics, speech model |

Jarvis keeps listening through short pauses and soft words once you have started talking, and quiet recordings are
raised to a normal level before speech-to-text. If it still cuts you off, raise "Pause before I stop listening".

"slash compact" (or any "slash ...") is sent as `/compact`.

Jarvis answers a few things itself, instantly, without asking Claude: "what time is it", "what's the date" and
"status report" (systems, memory, what Claude is doing). When a task runs past two minutes, Jarvis says once that
it is still working on it (⚙ Check-ins turns that off).

## Phone companion

Click **PHONE** in the title bar and scan the QR code with the phone camera (same Wi-Fi as the PC). Then add it to
the home screen (iPhone: **Share → Add to Home Screen**, Android: **⋮ → Add to Home screen**) and it opens like an
app:

- **CHAT**: type or dictate a request (the microphone key on the phone keyboard works everywhere). Replies show up
  with the spoken line on top, and the phone plays the voice reply.
- **SCREEN**: the live Claude Code terminal, with Esc / arrows / Enter / 1-2-3 keys for answering its menus.
- **⋯**: new or resumed session, voice replies on/off.

Jarvis must be running on the PC, and the PC awake. The link contains a secret key: **anyone with it can control
Claude Code on your PC**, so keep it to yourself. **NEW LINK** in the PHONE panel makes a new one and retires the old.

**Away from home / in-app microphone:** install [Tailscale](https://tailscale.com) on the PC and the phone (free,
sign in with the same account). The PHONE panel then also shows a Tailscale link that works from anywhere. For the
in-app mic button (browsers only allow microphones on https), run once on the PC:
`tailscale serve --bg 8765`, then open `https://<pc-name>.<tailnet>.ts.net/r/<key>/` (the key is the part after
`/r/` in your pairing link).

## Making it yours (safe from updates)

Everything personal lives in `data\` (git-ignored, never touched by updates):

| File | What |
|---|---|
| `data\settings.json` | all settings. `cwd` = folder Claude works in, `claudeArgs` = flags for `claude` (add `"--chrome"` for Claude in Chrome), `remotePort` = phone port |
| `data\persona.md` | optional: your own copy of `app\persona.md` (how Jarvis talks). `{{NAME}}` and `{{ADDRESS}}` are filled in |
| `data\pronunciations.txt` | how Jarvis says tricky words (`npm = N P M`) |
| `data\vocab.txt` | words speech recognition should expect (names, projects), comma separated |
| `data\replacements.txt` | fix words it keeps mishearing: `cloud code = Claude Code` |
| `data\jarvis.log`, `data\engine.log`, `data\update.log` | logs: check these first |

## Updates

A Task Scheduler job (**Jarvis Update Check**) checks this repo once a day at **1 PM Pacific time** (catching up
at the next hourly wake-up if the PC was off). `scripts\update.ps1`:

- **Unchanged install:** fast-forwards to the latest version.
- **You changed files, or you forked:** "core-only" mode. A file is updated only if you never changed it; your
  changed files are kept and listed. Upstream stays this repo (the `UPSTREAM` file), even in a fork.
- New npm/Python dependencies install right away, or on the next Jarvis start if it is open.
- The Jarvis window tells you what changed. History: `data\update.log`.

Run it by hand: `powershell -ExecutionPolicy Bypass -File scripts\update.ps1` (add `-CheckOnly` to just look).
Remove the task: `scripts\register-update-task.ps1 -Remove`.

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\Jarvis\scripts\register-update-task.ps1" -Remove
Get-NetFirewallRule -DisplayName 'Jarvis phone access' | Remove-NetFirewallRule   # as administrator
```

Then delete the Jarvis folder and the two **Jarvis** shortcuts (desktop, Start menu).

## How it works

- `app/main.js`: Electron main process. Runs Claude Code in a pseudo-terminal (node-pty + xterm.js), starts the
  voice engine, receives Claude Code hook events on `127.0.0.1` (`hooks/jarvis-hook.mjs`, loaded only for Jarvis
  sessions through `--settings`), and serves the phone companion (`app/remote-server.js`, `app/remote/`).
- `app/persona.md`: added with `--append-system-prompt-file`. Claude ends each reply with a `🔊` line, which
  Jarvis speaks.
- `engine/engine.py`: the Python voice engine (JSON lines over stdin/stdout): openWakeWord `hey_jarvis` + Silero
  VAD, whisper.cpp (`whispercpp/Release/whisper-cli.exe`, launched per utterance so it holds no memory when idle),
  Piper / Kokoro voices.
- Tuned for low memory: one BLAS thread, no ONNX arena, one voice model loaded at a time. About 1 GB in total.

## Tests

```powershell
venv\Scripts\python.exe tests\test_engine.py       # wake word, speech-to-text, follow-up, phone audio (offline)
venv\Scripts\python.exe tests\test_tts_switch.py   # Piper -> Kokoro fallback + live engine switch
venv\Scripts\python.exe tests\test_playback.py     # real microphone + speakers
```

Whole app without a microphone: start `node_modules\electron\dist\electron.exe .` with `JARVIS_ENGINE_TEST=1`
(plus `JARVIS_DATA_DIR` / `JARVIS_USER_DATA` pointing at a scratch folder to keep your settings apart).

## Credits

[Claude Code](https://claude.com/claude-code) · [openWakeWord](https://github.com/dscripka/openWakeWord) ·
[whisper.cpp](https://github.com/ggml-org/whisper.cpp) · [Piper](https://github.com/OHF-Voice/piper1-gpl) and the
community [jgkawell/jarvis](https://huggingface.co/jgkawell/jarvis) voice (downloaded at install, not part of this
repo; personal use) · [Kokoro](https://github.com/thewh1teagle/kokoro-onnx) · Electron, xterm.js, node-pty.
