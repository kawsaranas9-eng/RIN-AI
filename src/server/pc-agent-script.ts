export function buildPythonDesktopAgentScript(serverUrl: string): string {
  const safeBase = serverUrl.replace(/\/+$/, '');
  return `#!/usr/bin/env python3
"""
RIN Authorized Desktop Agent
Connects your local PC securely to your RIN assistant.

Install requirements:
  pip install requests psutil

Run:
  RIN_AGENT_TOKEN="your_device_token" python rin_agent.py

Security protections built in:
  - Only polls actions explicitly approved by you in RIN.
  - Blocks sensitive credential paths (.ssh, .env, keychains, browser passwords).
  - Blocks destructive shell commands and asks local terminal confirmation for high-risk actions.
  - Reports real CPU, RAM, storage, and optional GPU telemetry.
"""

import os
import platform
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List

import psutil
import requests

SERVER_URL = os.environ.get("RIN_SERVER_URL", "${safeBase}").rstrip("/")
AGENT_TOKEN = os.environ.get("RIN_AGENT_TOKEN", "").strip()
AGENT_VERSION = "1.0.0"
POLL_INTERVAL = 4

BLOCKED_PATH_MARKERS = [
    ".ssh",
    ".env",
    ".gnupg",
    "keychain",
    "credentials",
    "cookies",
    "login data",
    "passwords",
    "id_rsa",
    "id_ed25519",
]

SAFE_APPS = {
    "notepad": {"Windows": ["notepad.exe"], "Darwin": ["open", "-a", "TextEdit"], "Linux": ["gedit"]},
    "calculator": {"Windows": ["calc.exe"], "Darwin": ["open", "-a", "Calculator"], "Linux": ["gnome-calculator"]},
    "vscode": {"Windows": ["code"], "Darwin": ["open", "-a", "Visual Studio Code"], "Linux": ["code"]},
    "browser": {"Windows": ["cmd", "/c", "start", "https://"], "Darwin": ["open", "-a", "Safari"], "Linux": ["xdg-open", "https://"]},
    "explorer": {"Windows": ["explorer.exe"], "Darwin": ["open", str(Path.home())], "Linux": ["xdg-open", str(Path.home())]},
    "terminal": {"Windows": ["wt.exe"], "Darwin": ["open", "-a", "Terminal"], "Linux": ["x-terminal-emulator"]},
}

def is_safe_path(target_path: str) -> bool:
    lower = target_path.lower()
    if any(marker in lower for marker in BLOCKED_PATH_MARKERS):
        return False
    resolved = Path(target_path).expanduser().resolve()
    home = Path.home().resolve()
    return str(resolved).startswith(str(home))

def collect_specs() -> Dict[str, Any]:
    mem = psutil.virtual_memory()
    disk = psutil.disk_usage(str(Path.home()))
    specs: Dict[str, Any] = {
        "os": f"{platform.system()} {platform.release()}",
        "hostname": platform.node(),
        "cpuName": platform.processor() or platform.machine(),
        "cpuCores": psutil.cpu_count(logical=True),
        "cpuPercent": round(psutil.cpu_percent(interval=0.4), 1),
        "ramUsedGb": round(mem.used / (1024 ** 3), 2),
        "ramTotalGb": round(mem.total / (1024 ** 3), 2),
        "ramPercent": round(mem.percent, 1),
        "storageUsedGb": round(disk.used / (1024 ** 3), 1),
        "storageTotalGb": round(disk.total / (1024 ** 3), 1),
        "storagePercent": round(disk.percent, 1),
    }
    return specs

def execute_action(action: Dict[str, Any]) -> tuple[str, str]:
    action_type = str(action.get("actionType", ""))
    target = str(action.get("target", "")).strip()
    system = platform.system()

    if action_type == "system_monitor":
        specs = collect_specs()
        return "executed", f"CPU {specs['cpuPercent']}% | RAM {specs['ramUsedGb']}/{specs['ramTotalGb']} GB ({specs['ramPercent']}%) | Storage {specs['storageUsedGb']}/{specs['storageTotalGb']} GB"

    if action_type == "open_app":
        key = target.lower().strip()
        if key in SAFE_APPS and system in SAFE_APPS[key]:
            subprocess.Popen(SAFE_APPS[key][system])
            return "executed", f"Launched {target}."
        return "failed", f"App '{target}' is not in SAFE_APPS allowlist. Add it locally in rin_agent.py to permit."

    if action_type == "open_folder":
        if not is_safe_path(target):
            return "failed", "Blocked: folder must be inside your home directory and cannot reference credential folders."
        path = Path(target).expanduser().resolve()
        if not path.exists():
            return "failed", f"Folder not found: {path}"
        if system == "Windows":
            os.startfile(str(path))  # type: ignore[attr-defined]
        elif system == "Darwin":
            subprocess.Popen(["open", str(path)])
        else:
            subprocess.Popen(["xdg-open", str(path)])
        return "executed", f"Opened folder {path}."

    if action_type == "search_files":
        home = Path.home()
        matches: List[str] = []
        needle = target.lower()
        for root, dirs, files in os.walk(home):
            dirs[:] = [d for d in dirs if not d.startswith(".") and d.lower() not in {"node_modules", "appdata", "library"}]
            for fname in files:
                if needle in fname.lower():
                    full = os.path.join(root, fname)
                    if is_safe_path(full):
                        matches.append(full)
                        if len(matches) >= 15:
                            break
            if len(matches) >= 15:
                break
        return "executed", ("Matches:\\n" + "\\n".join(matches)) if matches else f"No matching files found for '{target}'."

    if action_type == "read_document":
        if not is_safe_path(target):
            return "failed", "Blocked: path is outside home directory or references sensitive files."
        path = Path(target).expanduser().resolve()
        if not path.is_file() or path.suffix.lower() not in {".txt", ".md", ".csv", ".json", ".log"}:
            return "failed", "Only .txt, .md, .csv, .json, and .log files inside home directory can be read."
        text = path.read_text(encoding="utf-8", errors="replace")[:3500]
        return "executed", text

    # High-risk actions always require local console confirmation on the user's PC.
    print(f"\\n[RIN APPROVAL] Action '{action_type}' requested for target: {target}")
    answer = input("Approve execution on this PC? [y/N]: ").strip().lower()
    if answer != "y":
        return "failed", "Declined locally at the desktop terminal."

    if action_type == "troubleshoot":
        specs = collect_specs()
        return "executed", f"Diagnostics collected on {specs['hostname']} ({specs['os']}): CPU {specs['cpuPercent']}%, RAM {specs['ramPercent']}%, Disk {specs['storagePercent']}%."

    if action_type == "capture_screen":
        # Never secretly captures or saves screenshots to disk; sends one in-memory frame only after local confirmation.
        try:
            import base64
            import io
            from PIL import ImageGrab  # pip install pillow
        except ImportError:
            return "failed", "Install pillow ('pip install pillow') to allow approved desktop screen captures."
        img = ImageGrab.grab()
        img.thumbnail((1280, 720))
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=72)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        resp = requests.post(
            f"{SERVER_URL}/api/pc/agent/screen",
            json={"imageBase64": b64, "mimeType": "image/jpeg"},
            headers={"Authorization": f"Bearer {AGENT_TOKEN}", "Content-Type": "application/json"},
            timeout=20,
        )
        if resp.status_code == 200:
            data = resp.json().get("analysis", {})
            return "executed", f"{data.get('title', 'Screen analyzed')}: {data.get('explanation', '')}"
        return "failed", f"Vision analysis returned HTTP {resp.status_code}."

    return "failed", f"Action type '{action_type}' requires manual execution in your local agent configuration."

def main() -> None:
    if not AGENT_TOKEN:
        print("Error: Set RIN_AGENT_TOKEN environment variable from RIN -> PC Control.")
        sys.exit(1)

    headers = {"Authorization": f"Bearer {AGENT_TOKEN}", "Content-Type": "application/json"}
    print(f"RIN Desktop Agent connected to {SERVER_URL}. Press Ctrl+C to stop.")

    while True:
        try:
            specs = collect_specs()
            requests.post(f"{SERVER_URL}/api/pc/agent/heartbeat", json={"specs": specs}, headers=headers, timeout=10)

            poll = requests.get(f"{SERVER_URL}/api/pc/agent/poll", headers=headers, timeout=10)
            if poll.status_code == 200:
                actions = poll.json().get("actions", [])
                for action in actions:
                    status, result = execute_action(action)
                    requests.post(
                        f"{SERVER_URL}/api/pc/agent/result",
                        json={"actionId": action["id"], "status": status, "result": result},
                        headers=headers,
                        timeout=10,
                    )
        except KeyboardInterrupt:
            print("\\nRIN Desktop Agent stopped.")
            break
        except Exception as exc:
            print(f"Sync warning: {exc}")
        time.sleep(POLL_INTERVAL)

if __name__ == "__main__":
    main()
`;
}
