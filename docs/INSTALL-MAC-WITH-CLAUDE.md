# Installing Jarvis on a Mac with Claude Code (instructions for Claude)

You are Claude Code, installing Jarvis on the user's Mac. The user wants a hands-off install: **do not ask
questions**. Use the defaults below, fix problems yourself, and finish with a short report. The only things the user
does are clicking **Install / Allow / OK** in macOS windows and, once Jarvis opens, telling it their name. Say
beforehand which window is about to appear.

## Rules

- Needs an Apple Silicon Mac (M1 or newer) and macOS 14 or newer. Check first (`uname -m` says `arm64`,
  `sw_vers -productVersion`). On an Intel Mac or older macOS, stop and say so: there is no workaround.
- Install into `~/Jarvis`. If that already holds a clone of this repo, run `~/Jarvis/venv/bin/python
  ~/Jarvis/scripts/update-mac.py` instead of cloning again. Do not put it in Desktop, Documents or iCloud Drive.
- No Homebrew and no `sudo` are needed. Never ask for the user's password.
- **Do not edit tracked files.** Personal settings go in `data/` (git-ignored, never touched by updates). If a tracked
  file truly has to change for this Mac, commit it locally with a message starting `local:`; the updater then keeps it.
- Do not fork the repo or change the `UPSTREAM` file.

## Steps

1. **Command Line Tools** (git and the compiler). If `xcode-select -p` fails, run `xcode-select --install`, tell the
   user to click **Install** and then **Agree**, and wait until `xcode-select -p` succeeds (5-15 minutes).

2. **Clone**
   ```bash
   git clone https://github.com/michaelkuhlman/jarvis.git ~/Jarvis
   ```

3. **Set up** (10-20 minutes: about 1 GB of downloads). Run it in the background and wait for it to finish:
   ```bash
   bash ~/Jarvis/scripts/setup-mac.sh --test
   ```
   It downloads its own Node.js, uv, Python 3.13, the packages, the Jarvis voice and the speech models (SHA-256
   checked), builds whisper.cpp, creates **Jarvis** in `~/Applications` with a link on the desktop, registers the
   daily update check and runs the offline voice test. Running it again is safe; finished steps are skipped. If macOS
   asks to let the terminal access the Desktop folder, the user can click either answer.

4. **Verify**
   - The voice test printed `15/15 passed`. On a busy Mac a check can time out: close heavy apps and run
     `~/Jarvis/venv/bin/python ~/Jarvis/tests/test_engine.py` again.
   - `launchctl print gui/$(id -u)/com.jarvis.update-check` finds the update check.

5. **Launch** with `open ~/Applications/Jarvis.app` (always this way, not by running Electron from the terminal:
   otherwise macOS gives the microphone permission to the terminal). Tell the user to expect:
   - "Electron" would like to access the microphone: **Allow** (Electron is the program Jarvis runs in).
   - Accept incoming network connections: **Allow** (only the phone companion needs it).

   Within a minute `~/Jarvis/data/jarvis.log` should contain `microphone access: granted` and `phone server on`, and
   `~/Jarvis/data/engine.log` should show `tts engine piper-high ready` and a `mic:` line. **Leave the window open**:
   Jarvis asks for the user's name, and Claude Code starts in it once they answer.

6. **Report**, short and in plain words:
   - Open Jarvis from the desktop, Spotlight or `~/Applications`. The Dock shows it as "Electron".
   - Say "Jarvis" and then the request, or press Ctrl+Option+J. Esc cancels. Copy and paste are Cmd+C / Cmd+V.
   - Phone: click **PHONE** in the title bar and scan the QR code (same Wi-Fi).
   - Jarvis runs Claude Code with `--dangerously-skip-permissions`: Claude acts without asking first. To make it ask,
     quit Jarvis, set `"claudeArgs": []` in `~/Jarvis/data/settings.json`, and open Jarvis again.
   - It updates itself daily from the repo. To turn that off:
     `~/Jarvis/venv/bin/python ~/Jarvis/scripts/update-mac.py --remove`.
   - Anything that failed or was skipped.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Microphone blocked` or Jarvis never hears anything | System Settings > Privacy & Security > Microphone: turn on **Electron**, then restart Jarvis. If it is not listed: `tccutil reset Microphone com.github.Electron` and open Jarvis again |
| The Claude panel says `posix_spawnp failed` | run setup again (it restores a missing file permission) |
| `whisper.cpp did not build` | read `data/whisper-build.log`; usually the Command Line Tools need `xcode-select --install` or a macOS software update |
| "Electron" cannot be opened / is damaged | `xattr -dr com.apple.quarantine ~/Jarvis/node_modules/electron/dist/Electron.app` |
| Port 8765 in use | set `"remotePort": 8766` in `data/settings.json` and restart Jarvis |
| Claude in Jarvis asks to log in | the user signs in once, in the Jarvis window |
| No sound | check the output device in System Settings > Sound. Never change the volume yourself |
| Python packages fail to install | delete `venv/` and run setup again |

## Uninstall

`~/Jarvis/venv/bin/python ~/Jarvis/scripts/update-mac.py --remove`, then delete `~/Jarvis`,
`~/Applications/Jarvis.app` and the desktop link.
