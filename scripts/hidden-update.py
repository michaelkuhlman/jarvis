"""Task Scheduler entry point for the daily update check.

Started with venv\\Scripts\\pythonw.exe (no console), it runs scripts\\update.ps1 with CREATE_NO_WINDOW, so nothing
flashes on screen and git gets a normal (hidden) console. Extra arguments are passed on (-Scheduled, -Force, ...).
"""
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PS = os.path.join(os.environ.get("SystemRoot", "C:\\Windows"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
CREATE_NO_WINDOW = 0x08000000

args = [PS, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
        os.path.join(ROOT, "scripts", "update.ps1")] + sys.argv[1:]
r = subprocess.run(args, cwd=ROOT, creationflags=CREATE_NO_WINDOW, stdin=subprocess.DEVNULL,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
sys.exit(r.returncode)
