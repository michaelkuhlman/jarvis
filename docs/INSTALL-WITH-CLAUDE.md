# Installing Jarvis with Claude Code (instructions for Claude)

You are Claude Code, installing Jarvis on the user's Windows 10/11 PC. The user wants a hands-off install: **do not
ask questions**. Use the defaults below, fix problems yourself, and finish with a short report. The only things
the user does themselves are clicking **Yes** on Windows permission (UAC) prompts and, once Jarvis opens,
answering its "what should I call you?" question.

## Rules

- Install into `%USERPROFILE%\Jarvis` (the default). If that folder already holds a clone of this repo, update it
  (`scripts\update.ps1`) instead of cloning again.
- **Do not edit tracked files** in the repo. Personal settings go in `data\` (git-ignored, never touched by
  updates). If a tracked file truly has to change for this PC, commit it locally with a message starting `local:`;
  the updater will then keep that file as the user's version.
- Do not fork the repo on GitHub or change the `UPSTREAM` file. Updates always come from the URL in `UPSTREAM`.
- Leave other voice/dictation apps alone (Wispr Flow and the like). Jarvis has its own offline speech recognition
  (whisper.cpp) and does not use them. Its hotkey is Ctrl+Alt+J.
- Use PowerShell for the scripts. Run them with `-ExecutionPolicy Bypass`; never change the machine-wide policy.

## Steps

1. **Clone**
   ```powershell
   git clone https://github.com/michaelkuhlman/jarvis.git "$env:USERPROFILE\Jarvis"
   ```
   If `git` is missing, install it first: `winget install --id Git.Git -e --silent --accept-package-agreements --accept-source-agreements`,
   then use `"C:\Program Files\Git\cmd\git.exe"`.

2. **Set up** (10-20 minutes the first time: about 1 GB of downloads)
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Jarvis\scripts\setup.ps1" -Test
   ```
   It installs Node.js LTS and uv with winget if missing, creates `venv` (Python 3.13 via uv), runs `npm ci`,
   downloads and SHA-256-checks the models, adds the **Jarvis** desktop + Start-menu shortcuts, adds the firewall
   rule for the phone companion (one UAC prompt: tell the user to click Yes), registers the daily update task, and
   runs the offline engine test. Re-running it is safe; it skips finished steps.
   Run it in the background with a long timeout and wait for it, rather than polling.

3. **Verify** (all must hold; fix and re-run setup if not)
   - `tests\test_engine.py` printed `11/11 passed`. On a busy or slow PC the follow-up checks can time out
     because speech-to-text is slow; close heavy apps and run
     `& "$env:USERPROFILE\Jarvis\venv\Scripts\python.exe" "$env:USERPROFILE\Jarvis\tests\test_engine.py"` again.
   - `Get-ScheduledTask -TaskName 'Jarvis Update Check'` exists. If not:
     `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Jarvis\scripts\register-update-task.ps1"`.
     It wakes hourly; `update.ps1 -Scheduled` only does the real check once a day at or after **1 PM Pacific**,
     whatever this PC's time zone is.
   - `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Jarvis\scripts\update.ps1" -CheckOnly`
     prints `Up to date`.
   - The desktop shortcut `Jarvis.lnk` exists (`[Environment]::GetFolderPath('Desktop')`).

4. **Launch once**
   ```powershell
   Start-Process "$env:USERPROFILE\Jarvis\node_modules\electron\dist\electron.exe" -ArgumentList "`"$env:USERPROFILE\Jarvis`""
   ```
   After about 15 seconds, `data\jarvis.log` should contain `phone server on 0.0.0.0:8765`, and
   `data\engine.log` should show `tts engine piper-high ready`. Jarvis greets the user and asks their name
   (it suggests the Windows account name), so **leave the window open for the user**. Claude Code starts in it
   once they answer.

5. **Report to the user** in plain words, short:
   - Jarvis is installed; open it from the **Jarvis** icon on the desktop.
   - First time: tell Jarvis your name (type it or say it after the chime) and pick sir / ma'am / your name.
   - Talk: say "Hey Jarvis" and then the request, or press Ctrl+Alt+J. Esc cancels.
   - Phone: click **PHONE** in the Jarvis title bar, scan the QR code (same Wi-Fi), then Add to Home Screen.
   - It updates itself daily at 1 PM Pacific, without touching their own changes.
   - Anything that failed or was skipped, and what they need to do about it.

## Troubleshooting

| Problem | Fix |
|---|---|
| `winget` missing | Install "App Installer" from the Microsoft Store, or install Node.js LTS / uv from their websites, then re-run setup |
| `npm ci` fails with `Unknown command: "pm"` | an old copy of setup.ps1 called `npm` through PowerShell's npm.ps1 shim; use `npm.cmd` |
| `node_modules\electron\dist\electron.exe` missing | `node node_modules\electron\install.js` in the Jarvis folder |
| UAC prompt declined | the firewall rule is skipped; re-run setup and click Yes (only the phone companion needs it) |
| Port 8765 in use | set `"remotePort": 8766` in `data\settings.json`, re-run setup (the firewall rule uses 8765: add one for the new port) |
| `Microphone unavailable` in the Jarvis window | Windows Settings > Privacy & security > Microphone: allow desktop apps; plug in / choose a default mic |
| No sound | Jarvis plays through the default output device; check the Windows volume mixer. Never change the volume yourself |
| `claude` not found | `irm https://claude.ai/install.ps1 \| iex`, then the user signs in once by running `claude` |
| Python package install fails | delete `venv\` and re-run setup |
