"""Private immutable transport evidence; no provider imports or replay."""
import hashlib
import json
import os
import stat
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

LIMIT = 128 * 1024


def directory(path):
    meta = path.lstat()
    if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid() or stat.S_IMODE(meta.st_mode) != 0o700:
        raise ValueError("unsafe delivery directory")


def commit(intent, scope, audit, session_id, output, *, worker_proof):
    if worker_proof != "tool-free-v1":
        raise ValueError("unqualified delivery result")
    path = Path(intent["directory"])
    directory(path.parent)
    directory(path)
    fd = os.open(path / "intent.json", os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as source:
        meta = os.fstat(source.fileno())
        if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or stat.S_IMODE(meta.st_mode) != 0o600 or meta.st_size > LIMIT or meta.st_nlink != 1:
            raise ValueError("unsafe delivery intent")
        original = json.loads(source.read(LIMIT + 1))
    if original != intent or intent["format"] != "broker-delivery-v1" or intent["ownerUid"] != os.getuid() or any(intent[k] != v for k, v in {**scope, **audit}.items()):
        raise ValueError("delivery mismatch")
    if not isinstance(output, str) or not output.strip() or len(output.strip()) > 12000:
        raise ValueError("invalid delivery result")
    completed = datetime.now(timezone.utc)
    if completed.timestamp() * 1000 > intent["notAfter"]:
        raise ValueError("delivery expired")
    external = "external-session:" + scope["agentRef"].removeprefix("agent:") + "-" + session_id
    if intent.get("externalSessionRef", external) != external:
        raise ValueError("delivery session mismatch")
    result = {"protocolVersion": 1, **audit, "status": "succeeded", "output": output.strip(), "externalSessionRef": external, "completedAt": completed.isoformat(timespec="milliseconds").replace("+00:00", "Z")}
    receipt = {"format": "broker-success-v1", "workerProof": worker_proof, "intent": original, "result": result, "workerPid": os.getpid(), "resultSha256": hashlib.sha256(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()}
    data = json.dumps(receipt, ensure_ascii=False, separators=(",", ":")).encode()
    if len(data) > LIMIT:
        raise ValueError("delivery limit")
    temporary = path / (uuid4().hex + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as target:
        target.write(data)
        target.flush()
        os.fsync(target.fileno())
    try:
        os.link(temporary, path / "success.json", follow_symlinks=False)
    finally:
        temporary.unlink()
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
