#!/usr/bin/env python3
"""Bounded stdin bridge from Family Agent Broker to the installed Hermes API."""

from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
from uuid import uuid4
from urllib.request import Request, urlopen
from typing import Any


MAX_FRAME_BYTES = 128 * 1024
MAX_QUERY_CHARS = 12_000
ALLOWED_PROFILES = frozenset({"default", "profile_a", "profile_b"})
SESSION_ID = re.compile(r"^[a-z0-9][a-z0-9_-]{1,99}$")


def _fail() -> int:
    print("bridge_error:unavailable", file=sys.stderr)
    return 1


def _read_frame() -> dict[str, Any] | None:
    # runControlledProcess closes stdin after its one request.  Read through
    # EOF within the byte bound so trailing frames cannot be ignored before
    # any configuration, session, or provider access.
    raw = sys.stdin.buffer.read(MAX_FRAME_BYTES + 1)
    if not raw or len(raw) > MAX_FRAME_BYTES:
        return None
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(value, dict):
        return None
    expected = {"protocolVersion", "profile", "query"}
    if "nativeScope" in value:
        expected.add("nativeScope")
        scope = value["nativeScope"]
        if not isinstance(scope, dict) or set(scope) != {"actorContextRef", "product", "agentRef", "localSessionRef"} or not all(isinstance(item, str) for item in scope.values()):
            return None
    if "nativeRuntimeRoot" in value:
        expected.add("nativeRuntimeRoot")
        root = value["nativeRuntimeRoot"]
        if "nativeScope" not in value or not isinstance(root, str) or not root.startswith("/") or "\x00" in root:
            return None
    if "nativeDelivery" in value:
        expected.add("nativeDelivery")
        if "nativeScope" not in value or not isinstance(value["nativeDelivery"], dict):
            return None
    if "nativeAudit" in value:
        expected.add("nativeAudit")
        audit = value["nativeAudit"]
        if "nativeScope" not in value or not isinstance(audit, dict) or set(audit) != {"invocationRef", "correlationRef"} or not all(isinstance(item, str) for item in audit.values()):
            return None
    if "nativeOperation" in value:
        expected.add("nativeOperation")
        if "nativeScope" not in value or value["nativeOperation"] not in {"describe", "checkpoint", "restore"}:
            return None
        for key in ("historySha256", "checkpointRef"):
            if key in value:
                expected.add(key)
    if "resume" in value:
        expected.add("resume")
    if "traceId" in value:
        expected.add("traceId")
        if not isinstance(value["traceId"], str) or re.fullmatch(r"trace:[a-f0-9]{32}", value["traceId"]) is None:
            return None
    if set(value) != expected or value.get("protocolVersion") != 1:
        return None
    profile = value.get("profile")
    query = value.get("query")
    resume = value.get("resume")
    if profile not in ALLOWED_PROFILES:
        return None
    if (
        not isinstance(query, str)
        or not query.strip()
        or len(query) > MAX_QUERY_CHARS
    ):
        return None
    if resume is not None and (
        not isinstance(resume, str) or SESSION_ID.fullmatch(resume) is None
    ):
        return None
    return value


def _scope_home(profile: str) -> bool:
    home_value = os.environ.get("HERMES_HOME")
    if not home_value:
        return False
    home = Path(home_value)
    if not home.is_absolute():
        return False
    if profile != "default":
        home = home / "profiles" / profile
    if not home.is_dir():
        return False
    os.environ["HERMES_HOME"] = str(home)
    return True


def _direct_config() -> tuple[str, str, str] | None:
    """Read the explicitly configured local OpenAI-compatible endpoint.

    Hermes' full startup probes several Ollama-style metadata endpoints. The
    LAN Antigravity gateway intentionally implements only the OpenAI surface,
    so the Broker uses this narrow chat path when explicitly enabled.
    """
    path = Path(os.environ["HERMES_HOME"]) / "config.yaml"
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return None
    if os.environ.get("HERMES_BROKER_DIRECT") != "1" and re.search(r"^\s*direct_openai_compat:\s*true\s*$", text, re.MULTILINE) is None:
        return None
    model = re.search(r"^  default:\s*(\S+)\s*$", text, re.MULTILINE)
    base = re.search(r"^  base_url:\s*(\S+)\s*$", text, re.MULTILINE)
    key = re.search(r"^  api_key:\s*(\S+)\s*$", text, re.MULTILINE)
    if not model or not base or not key:
        return None
    return model.group(1), base.group(1).rstrip("/"), key.group(1)


def _direct_chat(frame: dict[str, Any], config: tuple[str, str, str]) -> int:
    model, base_url, api_key = config
    profile = str(frame["profile"])
    session_id = str(frame.get("resume") or f"direct-{profile}-{uuid4().hex[:16]}")
    if not SESSION_ID.fullmatch(session_id):
        return _fail()
    store = Path(os.environ["HERMES_HOME"]) / "broker-sessions"
    try:
        store.mkdir(mode=0o700, parents=True, exist_ok=True)
        metadata = store.lstat()
        if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or stat.S_IMODE(metadata.st_mode) != 0o700:
            return _fail()
        history_path = store / f"{session_id}.json"
        history: list[dict[str, str]] = []
        if frame.get("resume"):
            if not history_path.exists():
                return _fail()
            fd = os.open(history_path, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, "rb") as source:
                metadata = os.fstat(source.fileno())
                if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid() or stat.S_IMODE(metadata.st_mode) != 0o600 or metadata.st_size > MAX_FRAME_BYTES:
                    return _fail()
                loaded = json.loads(source.read(MAX_FRAME_BYTES + 1).decode("utf-8"))
            if not isinstance(loaded, list) or not loaded or len(loaded) > 198 or len(loaded) % 2:
                return _fail()
            for index, item in enumerate(loaded):
                if not isinstance(item, dict) or set(item) != {"role", "content"} or item["role"] != ("user" if index % 2 == 0 else "assistant") or not isinstance(item["content"], str) or not item["content"].strip() or len(item["content"]) > MAX_QUERY_CHARS:
                    return _fail()
            history = loaded
        history.append({"role": "user", "content": str(frame["query"])})
        if len(json.dumps(history, ensure_ascii=False).encode("utf-8")) > 100 * 1024:
            return _fail()
        body = json.dumps({"model": model, "messages": history, "stream": False}).encode()
        request = Request(
            f"{base_url}/chat/completions",
            data=body,
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            method="POST",
        )
        with urlopen(request, timeout=45) as response:
            payload = json.loads(response.read(256 * 1024).decode("utf-8"))
        output = payload["choices"][0]["message"]["content"]
        if not isinstance(output, str) or not output.strip() or len(output) > MAX_QUERY_CHARS:
            return _fail()
        history.append({"role": "assistant", "content": output})
        if len(history) > 200 or len(json.dumps(history, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > MAX_FRAME_BYTES - 4096:
            return _fail()
        temporary = history_path.with_suffix(f".{os.getpid()}.tmp")
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as destination:
            json.dump(history, destination, ensure_ascii=False)
            destination.flush()
            os.fsync(destination.fileno())
        temporary.replace(history_path)
        directory_fd = os.open(store, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
        print(output.strip())
        print(f"session_id: {session_id}", file=sys.stderr)
        return 0
    except Exception:
        return _fail()


def _phase(frame: dict[str, Any], started: float, phase: str) -> None:
    trace = frame.get("traceId")
    if trace is None:
        return  # Backwards-compatible with previously accepted local stdin frames.
    try:
        print("broker_phase:" + json.dumps({"traceId": trace, "phase": phase,
              "elapsedMs": max(0, int((time.monotonic() - started) * 1000))}), file=sys.stderr, flush=True)
    except Exception:
        pass  # Diagnostic failures never alter the private invocation.


def main() -> int:
    started = time.monotonic()
    frame = _read_frame()
    if frame is None:
        return _fail()
    _phase(frame, started, "frame_validated")
    if not _scope_home(frame["profile"]):
        return _fail()
    _phase(frame, started, "profile_scoped")
    if "nativeScope" in frame and ("nativeOperation" in frame or "nativeDelivery" in frame or _direct_config() is None):
        runtime = None
        try:
            from hermes_native_runtime import NativeRuntime
            runtime = NativeRuntime(Path(os.environ["HERMES_HOME"]), frame["nativeScope"], runtime_root=frame.get("nativeRuntimeRoot"))
            operation = frame.get("nativeOperation")
            if operation:
                if operation == "describe":
                    result = runtime.describe(frame.get("resume"))
                elif operation == "checkpoint":
                    result = runtime.checkpoint(frame.get("resume"), frame.get("historySha256"))
                else:
                    result = runtime.restore(frame.get("checkpointRef"), frame.get("historySha256"))
                print(json.dumps(result, ensure_ascii=False))
            else:
                # Keep incidental terminal/tool output out of the public completion body.
                with open(os.devnull, "w") as quiet, contextlib.redirect_stdout(quiet):
                    session_id, output = runtime.invoke(frame["query"], frame.get("resume"), audit=frame.get("nativeAudit"), delivery=frame.get("nativeDelivery"))
                print(output.strip())
                print(f"session_id: {session_id}", file=sys.stderr)
            return 0
        except Exception as error:
            if "nativeOperation" in frame:
                code = str(error) if re.fullmatch(r"CHECKPOINT_[A-Z_]+", str(error)) else "CHECKPOINT_NOT_FOUND" if isinstance(error, FileNotFoundError) else "CHECKPOINT_UNAVAILABLE"
                print(json.dumps({"error": {"code": code}}))
                return 0
            return _fail()
        finally:
            if runtime is not None:
                runtime.close()
    direct = _direct_config()
    if direct is not None:
        _phase(frame, started, "direct_chat_started")
        result = _direct_chat(frame, direct)
        _phase(frame, started, "direct_chat_completed")
        return result
    os.environ["HERMES_SESSION_SOURCE"] = "tool"
    try:
        _phase(frame, started, "cli_import_started")
        import cli
        _phase(frame, started, "cli_import_ready")
        _phase(frame, started, "cli_started")
        cli.main(
            query=frame["query"],
            resume=frame.get("resume"),
            quiet=True,
            # The Broker exposes chat only.  Avoid initializing Hermes' full
            # interactive tool registry (which probes local model metadata and
            # unrelated MCP/tool backends before the first chat request).
            toolsets=["hermes-cli"],
        )
        _phase(frame, started, "cli_completed")
        return 0
    except SystemExit as error:
        code = error.code
        return code if isinstance(code, int) else 1
    except BaseException:
        return _fail()


if __name__ == "__main__":
    raise SystemExit(main())
