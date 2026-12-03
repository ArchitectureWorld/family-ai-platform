"""Outbound, fixed-operation blender-linux Blender worker. No remote command input."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import time
import urllib.parse
import urllib.request
import uuid

OPERATION = "blender.synthetic-cube.v1"
TASK = Path(__file__).with_name("task.py").resolve()

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def gateway(base, token, route, value, ca=None):
    parts = urllib.parse.urlsplit(base)
    local = parts.hostname in {"127.0.0.1", "::1"}
    if (parts.username is not None or parts.password is not None or not parts.hostname
        or parts.path not in {"", "/"} or parts.query or parts.fragment
        or (parts.scheme != "https" and not (parts.scheme == "http" and local))):
        raise ValueError("Use verified HTTPS or the isolated loopback Gateway")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43,128}", token):
        raise ValueError("Invalid scoped worker credential")
    context = ssl.create_default_context(cafile=ca)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect(),
                                          urllib.request.HTTPSHandler(context=context))
    req = urllib.request.Request(base.rstrip("/") + "/api/v1/dispatch-pilot/worker/" + route,
                                 data=json.dumps(value).encode(), method="POST", headers={
                                     "Authorization": "Bearer " + token,
                                     "Content-Type": "application/json"})
    with opener.open(req, timeout=10) as response:
        return json.loads(response.read(65_536))

def execute(executable: Path, root: Path, job_id: str) -> dict:
    if str(uuid.UUID(job_id)) != job_id:
        raise ValueError("Invalid job id")
    run = root / job_id
    run.mkdir(mode=0o700, exist_ok=False)
    config = run / "xdg"
    config.mkdir(mode=0o700)
    file = run / "acceptance.blend"
    env = {"PATH": "/usr/bin:/bin", "HOME": str(config), "XDG_CONFIG_HOME": str(config),
           "XDG_CACHE_HOME": str(config), "LANG": "C.UTF-8"}
    args = [str(executable), "-b", "--factory-startup", "--disable-autoexec",
            "--python-exit-code", "17", "--python", str(TASK), "--"]
    subprocess.run([*args, "create", str(file)], env=env, cwd=run,
                   check=True, timeout=40, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    checked = subprocess.run([*args, "verify", str(file)], env=env, cwd=run,
                             check=True, timeout=40, capture_output=True, text=True)
    mark = re.search(r"^FAMILY_BLENDER_VERIFIED:(\d+\.\d+\.\d+)$", checked.stdout, re.M)
    if not mark or not 0 < file.stat().st_size <= 10_000_000:
        raise ValueError("Invalid Blender verification receipt")
    return {"ok": True, "sha256": hashlib.sha256(file.read_bytes()).hexdigest(),
            "bytes": file.stat().st_size, "objects": 1, "version": mark[1]}

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--blender", required=True, type=Path)
    p.add_argument("--output", required=True, type=Path)
    p.add_argument("--once", action="store_true")
    a = p.parse_args()
    os.umask(0o077)
    executable, root = a.blender.resolve(strict=True), a.output.resolve(strict=True)
    if not executable.is_file() or not os.access(executable, os.X_OK):
        raise ValueError("Blender executable is unavailable")
    if not root.is_dir() or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        raise ValueError("Use an existing private output directory")
    base, token = os.environ["FAMILY_DISPATCH_URL"], os.environ["FAMILY_DISPATCH_WORKER_TOKEN"]
    def api(route, value):
        return gateway(base, token, route, value, os.environ.get("FAMILY_DISPATCH_CA"))
    while True:
        api("heartbeat", {"ready": True})
        j = api("claim", {})["job"]
        if j is not None:
            if j["operation"] != OPERATION or j["device"] != "blender-linux":
                raise ValueError("Unrecognized fixed Blender operation")
            try:
                result = execute(executable, root, j["id"])
            except (OSError, ValueError, subprocess.SubprocessError):
                result = {"ok": False}
            finish = {"id": j["id"], "lease": j["lease"], "result": result}
            for attempt in range(3):
                try:
                    api("finish", finish)
                    break
                except (TimeoutError, urllib.error.URLError):
                    if attempt == 2:
                        raise
                    time.sleep(1)
        if a.once:
            return
        time.sleep(2)

if __name__ == "__main__":
    main()
