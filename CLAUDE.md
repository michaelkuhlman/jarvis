# Jarvis: notes for Claude Code sessions in this repo

Jarvis is an Electron app for Windows and Mac (Apple Silicon) that wraps Claude Code with a voice interface and a phone companion. Read
`README.md` first; installing on a new PC is `docs/INSTALL-WITH-CLAUDE.md`, on a Mac
`docs/INSTALL-MAC-WITH-CLAUDE.md`.

## Upstream

`UPSTREAM` names the canonical repo (github.com/michaelkuhlman/jarvis). Installs pull from it once a day at 1 PM
Pacific, so commit and push finished changes there; anything pushed reaches every install within a day.

## Layout

- `app/main.js`: Electron main process (pty, hook server, engine, phone server wiring, updates notice).
- `app/remote-server.js` + `app/remote/`: the phone web app, served under `/r/<token>/`.
- `app/renderer/`: the desktop HUD. `app/persona.md`: the spoken-line instructions (`{{NAME}}`, `{{ADDRESS}}`).
- `engine/engine.py`: wake word, speech-to-text, voices (JSON lines over stdio).
- `scripts/setup.ps1`, `scripts/update.ps1`, `scripts/register-update-task.ps1`: install, update, scheduler.
  Mac: `scripts/setup-mac.sh` (bash 3.2) and `scripts/update-mac.py`; keep versions, models and update rules in step.
- `.github/workflows/mac.yml`: installs and tests Jarvis on a clean Mac. Check it after every push.
- `tests/`: offline engine tests with generated clips.
- `data/`: per-user state, git-ignored. **Never commit it, never write user-specific values into tracked files.**

## Rules

- Everything personal belongs in `data/` (settings.json, persona.md, vocab.txt, replacements.txt,
  pronunciations.txt). Tracked defaults must work for any user on any supported PC or Mac: no absolute paths, no names.
- The updater is file-level: a file the user changed is never updated again. Keep shared logic in few files and
  prefer data-driven settings over edits users would make to code.
- PowerShell scripts must run on Windows PowerShell 5.1, ASCII only. Call `npm.cmd`, not `npm` (npm.ps1 breaks
  inside script blocks).
- Low memory matters: one BLAS thread, no ONNX memory arena, whisper.cpp launched per utterance.
- Test before pushing: `venv\Scripts\python.exe tests\test_engine.py` and a test launch with
  `JARVIS_ENGINE_TEST=1`, `JARVIS_DATA_DIR` and `JARVIS_USER_DATA` set to a scratch folder.
- If you change `package.json`, `package-lock.json` or `requirements.txt`, installs pick it up through setup.ps1
  (the updater runs it). New model downloads go in setup.ps1 with a SHA-256.
- Bump `version` in package.json for user-visible changes.
