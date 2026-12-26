"""Jarvis updater for macOS. Same rules as scripts/update.ps1 on Windows: it pulls new versions from the repo named in
the UPSTREAM file and never overwrites your own changes.

  Stock install (no local edits):  fast-forward to the latest upstream version.
  Customised install or a fork:    a file is updated only if you never changed it; yours are kept and listed.
  data/ (settings, logs, persona.md, word lists) is never touched.

  venv/bin/python scripts/update-mac.py               update now
  venv/bin/python scripts/update-mac.py --check-only  show what would change
  venv/bin/python scripts/update-mac.py --register    daily check (launchd): once a day, at or after 1 PM Pacific
  venv/bin/python scripts/update-mac.py --remove      stop the daily check
  ... --scheduled                                     used by that daily check

Results: data/update.log (history) and data/update-report.json (last run; the Jarvis window shows it).
"""
import datetime
import json
import os
import plistlib
import subprocess
import sys
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
STATE = os.path.join(DATA, "update-state.json")
LABEL = "com.jarvis.update-check"
PLIST = os.path.expanduser(f"~/Library/LaunchAgents/{LABEL}.plist")
DEP_FILES = {"package.json", "package-lock.json", "requirements.txt", "scripts/setup-mac.sh"}


def say(msg):
    print(msg, flush=True)
    os.makedirs(DATA, exist_ok=True)
    with open(os.path.join(DATA, "update.log"), "a", encoding="utf-8") as f:
        f.write(f"{datetime.datetime.now():%Y-%m-%d %H:%M:%S} {msg}\n")


def run_git(*args):
    return subprocess.run(["git", "-C", ROOT, *args], capture_output=True, text=True, encoding="utf-8",
                          stdin=subprocess.DEVNULL, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})


def git(*args):
    r = run_git(*args)
    if r.returncode:
        raise RuntimeError(f"git {' '.join(args)} failed (exit {r.returncode}): {r.stderr.strip()[-300:]}")
    return r.stdout.strip()


def git_ok(*args):
    return run_git(*args).returncode == 0


def lines(text):
    return [x for x in text.split("\n") if x]


def load_state():
    try:
        with open(STATE, encoding="utf-8-sig") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_json(path, value):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(value, f, indent=2)


def jarvis_running():
    exe = os.path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")
    return subprocess.run(["pgrep", "-f", exe], capture_output=True).returncode == 0


def unload():
    subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{LABEL}"], capture_output=True)


def register():
    unload()
    os.makedirs(os.path.dirname(PLIST), exist_ok=True)
    with open(PLIST, "wb") as f:
        plistlib.dump({
            "Label": LABEL,
            "ProgramArguments": [os.path.join(ROOT, "venv/bin/python"), os.path.abspath(__file__), "--scheduled"],
            "WorkingDirectory": ROOT,
            "StartInterval": 3600,
            "RunAtLoad": True,
            "ProcessType": "Background",
        }, f)
    r = subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", PLIST], capture_output=True, text=True)
    if r.returncode:
        say(f"The daily update check starts at the next login (launchctl: {r.stderr.strip()}).")
    else:
        say("Daily update check registered: 1 PM Pacific time.")


def core_only(base, up):
    """Update each file upstream changed, except the ones changed here."""
    applied, kept = [], []
    for line in lines(git("diff", "--name-status", "--no-renames", base, up)):
        status, path = line.split("\t", 1)
        full = os.path.join(ROOT, path)
        if status[0] == "A":  # new upstream: yours only if a different file already sits there
            mine = os.path.exists(full) and git("hash-object", "--", path) != git("rev-parse", f"{up}:{path}")
        else:
            mine = not git_ok("diff", "--quiet", base, "--", path)
        if mine:
            kept.append(path)
            continue
        if status[0] == "D":
            if git_ok("ls-files", "--error-unmatch", "--", path):
                git("rm", "-q", "--", path)
            elif os.path.exists(full):
                os.remove(full)
        else:
            git("checkout", up, "--", path)
        applied.append(path)
    if applied:
        msg = f"Jarvis core update to {up[:8]} ({len(applied)} files; kept yours: {len(kept)})"
        if not git_ok("-c", "user.name=Jarvis-Updater", "-c", "user.email=updater@jarvis.invalid",
                      "commit", "-q", "-m", msg, "--", *applied):
            say("Note: the update is applied but could not be committed; it stays as uncommitted changes.")
    return applied, kept


def update(check_only, scheduled):
    state = load_state()
    pacific = datetime.datetime.now(ZoneInfo("America/Los_Angeles"))
    today = f"{pacific:%Y-%m-%d}"
    if scheduled and (pacific.hour < 13 or state.get("lastCheckDay") == today):
        return
    with open(os.path.join(ROOT, "UPSTREAM"), encoding="utf-8") as f:
        url = f.readline().strip()
    if "jarvis-upstream" in lines(git("remote")):
        git("remote", "set-url", "jarvis-upstream", url)
    else:
        git("remote", "add", "jarvis-upstream", url)
    git("fetch", "--quiet", "--no-tags", "jarvis-upstream", "main")
    up, head = git("rev-parse", "jarvis-upstream/main"), git("rev-parse", "HEAD")
    base = state.get("lastSynced") or ""
    if not base or not git_ok("cat-file", "-e", base + "^{commit}"):
        base = git("merge-base", "HEAD", up)

    if up in (base, head):
        if not check_only:
            save_json(STATE, {**state, "lastSynced": up, "lastCheckDay": today})
        say(f"Up to date ({up[:8]}).")
        return

    subjects = lines(git("log", "--format=%s", f"{base}..{up}"))
    stock = not git("status", "--porcelain", "--untracked-files=no") and git_ok("merge-base", "--is-ancestor", "HEAD", up)
    if check_only:
        say(f"Update available: {len(subjects)} change(s) upstream, mode would be {'fast-forward' if stock else 'core-only'}.")
        for s in subjects:
            say(f"  - {s}")
        return

    applied, kept = lines(git("diff", "--name-only", "HEAD", up)) if stock else [], []
    if not stock or not git_ok("merge", "--ff-only", "--quiet", up):
        stock = False
        applied, kept = core_only(base, up)
    mode = "fast-forward" if stock else "core-only"
    save_json(STATE, {**state, "lastSynced": up, "lastCheckDay": today})
    save_json(os.path.join(DATA, "update-report.json"), {
        "when": datetime.datetime.now().astimezone().isoformat(), "from": base, "to": up, "mode": mode,
        "applied": applied, "kept": kept, "changes": subjects, "seen": False})
    say(f"Updated {base[:8]} -> {up[:8]} ({mode}): {len(applied)} file(s) updated, {len(kept)} kept as yours.")
    for k in kept:
        say(f"  kept yours: {k}")

    if DEP_FILES & set(applied):
        if jarvis_running():
            with open(os.path.join(DATA, "pending-setup"), "w") as f:
                f.write(today)
            say("Dependencies changed; they will install the next time Jarvis starts.")
        else:
            say("Dependencies changed; installing them now ...")
            subprocess.run(["/bin/bash", os.path.join(ROOT, "scripts/setup-mac.sh"), "--deps-only"], check=True)


if __name__ == "__main__":
    try:
        if "--register" in sys.argv:
            register()
        elif "--remove" in sys.argv:
            unload()
            if os.path.exists(PLIST):
                os.remove(PLIST)
            say("Daily update check removed.")
        else:
            update("--check-only" in sys.argv, "--scheduled" in sys.argv)
    except Exception as e:
        say(f"Update check failed: {e}")
        sys.exit(1)
