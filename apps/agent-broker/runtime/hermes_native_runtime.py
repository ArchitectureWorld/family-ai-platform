"""Broker-owned Hermes completed-turn state. Never opens a profile's state.db.

Tool transcript/session metadata are portable; external processes and uncompleted
turns are intentionally not checkpointable. Credentials exist only in memory.
"""
from __future__ import annotations
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
from uuid import uuid4

LIMIT = 4 * 1024 * 1024
SESSION = re.compile(r"^hermes-native-[a-f0-9]{32}$")
CHECKPOINT = re.compile(r"^checkpoint:[a-f0-9-]{36}$")


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def directory(path, create=False):
    if create:
        try:
            path.mkdir(mode=0o700)
        except FileExistsError:
            pass
    meta = path.lstat()
    if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid() or stat.S_IMODE(meta.st_mode) != 0o700:
        raise ValueError("CHECKPOINT_UNSAFE_PATH")


def read(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as source:
        meta = os.fstat(source.fileno())
        if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or stat.S_IMODE(meta.st_mode) != 0o600 or meta.st_size > LIMIT:
            raise ValueError("CHECKPOINT_UNSAFE_FILE")
        return json.loads(source.read(LIMIT + 1))


def write(path, value):
    data = canonical(value).encode()
    if len(data) > LIMIT:
        raise ValueError("CHECKPOINT_HISTORY_TOO_LARGE")
    temporary = path.with_name(path.name + "." + uuid4().hex + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as target:
        target.write(data)
        target.flush()
        os.fsync(target.fileno())
    temporary.replace(path)
    sync(path.parent)


def sync(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def provider(source):
    # Existing dependencies of installed Hermes, not new application dependencies.
    import yaml
    from dotenv import dotenv_values
    with open(source / "config.yaml", encoding="utf-8") as config_file:
        config = yaml.safe_load(config_file) or {}
    model_config = config.get("model") or {}
    model = model_config.get("default")
    name = model_config.get("provider", "auto")
    short_name = str(name).removeprefix("custom:")
    candidates = config.get("custom_providers") or []
    selected = next((item for item in candidates if isinstance(item, dict) and item.get("name") == short_name), {})
    selected = (config.get("providers") or {}).get(short_name, selected)
    if name not in {"auto", "custom"} and not selected:
        raise ValueError("CHECKPOINT_UNSUPPORTED")
    # Hermes named-custom resolution gives the selected entry priority over a
    # stale model.base_url. Preserve that routing instead of silently overriding it.
    base = selected.get("base_url") or selected.get("url") or model_config.get("base_url")
    key_env = selected.get("key_env") or selected.get("api_key_env") or model_config.get("key_env")
    if not all(isinstance(value, str) and value for value in (model, name, base, key_env)) or not re.fullmatch(r"[A-Z][A-Z0-9_]{1,99}", key_env):
        raise ValueError("CHECKPOINT_UNSUPPORTED")
    values = {}
    # Match profile layering without copying any .env or key into runtime files.
    if source.parent.name == "profiles":
        values.update(dotenv_values(source.parent.parent / ".env"))
    values.update(dotenv_values(source / ".env"))
    key = os.environ.get(key_env) or values.get(key_env)
    if not isinstance(key, str) or not key:
        raise ValueError("CHECKPOINT_UNSUPPORTED")
    descriptor = {"model": model, "provider": name, "base_url": base.rstrip("/"), "key_env": key_env, "api_mode": selected.get("api_mode") or selected.get("transport") or model_config.get("api_mode") or "chat_completions"}
    return descriptor, key


def runtime_policy(source, key):
    import yaml
    with open(source / "config.yaml", encoding="utf-8") as source_file:
        config = yaml.safe_load(source_file) or {}
    fields = {"agent", "tools", "toolsets", "platform_toolsets", "approvals", "security", "terminal", "sudo", "mcp_servers", "mcp"}
    policy = {field: config[field] for field in fields if field in config}
    def safe(value):
        if isinstance(value, dict):
            for name, item in value.items():
                if re.search(r"api[_-]?key|token|password|secret|credential|authorization", str(name), re.IGNORECASE) and not str(name).endswith("_env") and item:
                    raise ValueError("CHECKPOINT_POLICY_UNSUPPORTED")
                safe(item)
        elif isinstance(value, list):
            for item in value:
                safe(item)
        elif isinstance(value, str) and key and key in value:
            raise ValueError("CHECKPOINT_POLICY_UNSUPPORTED")
    safe(policy)
    enabled = (config.get("platform_toolsets") or {}).get("cli", ["hermes-cli"])
    disabled = (config.get("agent") or {}).get("disabled_toolsets") or []
    if not isinstance(enabled, list) or not all(isinstance(item, str) for item in enabled) or not isinstance(disabled, list) or not all(isinstance(item, str) for item in disabled):
        raise ValueError("CHECKPOINT_POLICY_UNSUPPORTED")
    return policy, enabled, disabled


def logical_history(messages):
    if not isinstance(messages, list) or not messages or len(messages) > 1000:
        raise ValueError("CHECKPOINT_HISTORY_INVALID")
    normalized = []
    pending = set()
    for row in messages:
        if not isinstance(row, dict) or row.get("role") not in {"system", "user", "assistant", "tool"}:
            raise ValueError("CHECKPOINT_HISTORY_INVALID")
        if row.get("is_active", 1) != 1:
            raise ValueError("CHECKPOINT_HISTORY_INVALID")
        value = {key: item for key, item in row.items() if key not in {"id", "session_id", "timestamp"}}
        tool_calls = value.get("tool_calls")
        if isinstance(tool_calls, str):
            tool_calls = json.loads(tool_calls)
            value["tool_calls"] = tool_calls
        if tool_calls:
            for call in tool_calls:
                call_id = call.get("id")
                if not isinstance(call_id, str) or call_id in pending:
                    raise ValueError("CHECKPOINT_HISTORY_INVALID")
                pending.add(call_id)
        if value["role"] == "tool":
            call_id = value.get("tool_call_id")
            if call_id not in pending:
                raise ValueError("CHECKPOINT_HISTORY_INVALID")
            pending.remove(call_id)
        normalized.append(value)
    if pending or normalized[-1]["role"] != "assistant" or normalized[-1].get("tool_calls"):
        raise ValueError("CHECKPOINT_BUSY")
    if len(canonical(normalized).encode()) > LIMIT - 64 * 1024:
        raise ValueError("CHECKPOINT_HISTORY_TOO_LARGE")
    return normalized


def has_unportable_tool_state(messages):
    for message in messages:
        for call in message.get("tool_calls") or []:
            function = call.get("function") or {}
            name = str(function.get("name") or "")
            if re.search(r"browser|desktop|computer|process|delegate|memory|todo|cron|schedule", name, re.IGNORECASE):
                return True
            if name == "terminal":
                try:
                    args = json.loads(function.get("arguments") or "{}")
                except (TypeError, ValueError):
                    return True
                if args.get("background") or args.get("pty") or re.search(r"(?<![&>])&(?!&)|\b(?:nohup|setsid|disown|systemd-run)\b", str(args.get("command") or "")):
                    return True
        if message.get("role") == "tool" and re.search(r'"(?:session_id|yielded_session_id|browser_session_id)"\s*:\s*"[^"\s]+"', str(message.get("content") or "")):
            return True
    return False


class NativeRuntime:
    def __init__(self, source, scope, runtime_root=None):
        if set(scope) != {"actorContextRef", "product", "agentRef", "localSessionRef"} or not all(isinstance(value, str) for value in scope.values()):
            raise ValueError("CHECKPOINT_SCOPE_MISMATCH")
        os.umask(0o077)
        self.scope = scope
        self.provider, self.key = provider(source)
        self.policy, self.toolsets, self.disabled_toolsets = runtime_policy(source, self.key)
        self.provider_hash = digest({"provider": self.provider, "policy": self.policy, "toolsets": self.toolsets, "disabled_toolsets": self.disabled_toolsets})
        self.root = Path(runtime_root) if runtime_root is not None else source / "broker-native-sessions"
        if not self.root.is_absolute():
            raise ValueError("CHECKPOINT_UNSAFE_PATH")
        directory(self.root, True)
        self.bound = self.root / digest(scope)
        directory(self.bound, True)
        for name in ("sessions", "checkpoints", "workspace", "abandoned-turns", "recoveries"):
            directory(self.bound / name, True)
        self.lock = os.open(self.bound / "control.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(self.lock)
            raise ValueError("CHECKPOINT_BUSY")

    def close(self):
        os.close(self.lock)

    def session_path(self, session_id):
        if not isinstance(session_id, str) or SESSION.fullmatch(session_id) is None:
            raise ValueError("CHECKPOINT_UNSUPPORTED")
        return self.bound / "sessions" / session_id

    def activate(self, path, read_only=False):
        # Set before importing any Hermes module: no original Home config/memory/DB.
        os.environ["HERMES_HOME"] = str(path)
        os.environ["HERMES_SESSION_SOURCE"] = "family-broker"
        os.environ["TERMINAL_CWD"] = str(self.bound / "workspace")
        os.chdir(self.bound / "workspace")
        state_path = path / "state.db"
        if state_path.exists() or state_path.is_symlink():
            metadata = state_path.lstat()
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid() or stat.S_IMODE(metadata.st_mode) != 0o600:
                raise ValueError("CHECKPOINT_UNSAFE_FILE")
        import hermes_state
        hermes_state.DEFAULT_DB_PATH = path / "state.db"
        return hermes_state.SessionDB(path / "state.db", read_only=read_only)

    def make_home(self, session_id):
        path = self.session_path(session_id)
        directory(path, True)
        # JSON is valid YAML; only public routing and an environment-variable NAME.
        config = {"model": {"default": self.provider["model"], "provider": self.provider["provider"], "base_url": self.provider["base_url"]}, "custom_providers": [{"name": self.provider["provider"].removeprefix("custom:"), "base_url": self.provider["base_url"], "key_env": self.provider["key_env"], "api_mode": self.provider["api_mode"]}], "compression": {"enabled": False}, "memory": {"memory_enabled": False}, "terminal": {"cwd": str(self.bound / "workspace")}}
        config = {**self.policy, **config, "agent": self.policy.get("agent") or {}, "terminal": {**(self.policy.get("terminal") or {}), "cwd": str(self.bound / "workspace")}}
        config["auxiliary"] = {"title_generation": {"enabled": False}}
        write(path / "config.yaml", config)
        return path

    def finish_recovery(self, session_id, journal):
        before = journal["before"]
        if before.get("scope") != self.scope or before.get("providerSha256") != self.provider_hash or before.get("fullStateSha256") != digest({key: value for key, value in before.items() if key != "fullStateSha256"}):
            raise ValueError("CHECKPOINT_STATE_MISMATCH")
        previous, exported = before["manifest"], before["exported"]
        path = self.session_path(session_id)
        abandoned = self.bound / "abandoned-turns" / journal["abandonedRef"]
        if not abandoned.exists():
            directory(path)
            path.rename(abandoned)
            sync(path.parent)
        path = self.make_home(session_id)
        db = self.activate(path)
        try:
            if not db.get_session(session_id):
                outcome = db.import_sessions([{**exported, "id": session_id, "parent_session_id": None}])
                if not outcome.get("ok"):
                    raise ValueError("CHECKPOINT_STATE_MISMATCH")
            if digest(logical_history(db.get_messages(session_id, include_inactive=True))) != previous["historySha256"]:
                raise ValueError("CHECKPOINT_STATE_MISMATCH")
        finally:
            db.close()
        restored = {**previous, "abandonedTurnRef": abandoned.name, "externalState": previous.get("externalState", False) or journal["uncertainEffects"]}
        write(path / "broker-state.json", restored)
        recovery_path = self.bound / "recoveries" / (session_id + ".json")
        recovery_path.unlink()
        sync(recovery_path.parent)
        return restored

    def recover_interrupted(self, session_id, path, manifest):
        start_path = path / "broker-turn-start.json"
        if not start_path.exists():
            raise ValueError("CHECKPOINT_BUSY")
        before = read(start_path)
        db = self.activate(path, read_only=True)
        try:
            partial = db.get_messages(session_id, include_inactive=True)
        finally:
            db.close()
        # Attempted tools are kept in an abandoned DB, never replayed by recovery.
        uncertain = any(row.get("tool_calls") or row.get("role") == "tool" for row in partial[len(before["exported"]["messages"]):])
        journal = {"before": before, "abandonedRef": session_id + "-" + uuid4().hex, "uncertainEffects": uncertain}
        write(self.bound / "recoveries" / (session_id + ".json"), journal)
        return self.finish_recovery(session_id, journal)

    def export(self, session_id, portable=True):
        path = self.session_path(session_id)
        recovery_path = self.bound / "recoveries" / (session_id + ".json")
        if recovery_path.exists():
            self.finish_recovery(session_id, read(recovery_path))
        directory(path)
        manifest = read(path / "broker-state.json")
        if manifest.get("scope") != self.scope or manifest.get("providerSha256") != self.provider_hash:
            raise ValueError("CHECKPOINT_SCOPE_MISMATCH")
        if not manifest.get("completed"):
            manifest = self.recover_interrupted(session_id, path, manifest)
        db = self.activate(path, read_only=True)
        try:
            exported = db.export_session(session_id)
            if not exported or exported.get("parent_session_id"):
                raise ValueError("CHECKPOINT_HISTORY_INVALID")
            # Reject hidden rewinds/compaction, rather than export a shortened history.
            all_messages = db.get_messages(session_id, include_inactive=True)
            messages = logical_history(all_messages)
            if len(all_messages) != len(exported["messages"]) or digest(messages) != manifest["historySha256"]:
                raise ValueError("CHECKPOINT_HISTORY_MISMATCH")
            if portable and (manifest.get("externalState") or has_unportable_tool_state(messages)):
                raise ValueError("CHECKPOINT_EXTERNAL_STATE_UNSUPPORTED")
            exported["messages"] = all_messages
            return exported, manifest, messages
        finally:
            db.close()

    def describe(self, session_id):
        _, manifest, messages = self.export(session_id)
        return {"protocolVersion": 1, "format": "hermes-state-v1", "supported": True, "sessionId": session_id, "historySha256": digest(messages), "messageCount": len(messages), **manifest["audit"]}

    def checkpoint(self, session_id, expected):
        checkpoint_id = "checkpoint:" + str(__import__("uuid").UUID(digest([self.scope, session_id, expected])[:32]))
        snapshot_path = self.bound / "checkpoints" / (checkpoint_id[11:] + ".json")
        if snapshot_path.exists():
            snapshot = read(snapshot_path)
            if snapshot.get("restoredSessionId"):
                raise ValueError("CHECKPOINT_ALREADY_RESTORED")
        else:
            exported, manifest, messages = self.export(session_id)
            if digest(messages) != expected:
                raise ValueError("CHECKPOINT_HISTORY_MISMATCH")
            snapshot = {"protocolVersion": 1, "format": "hermes-state-v1", "scope": self.scope, "providerSha256": self.provider_hash, "sessionId": session_id, "historySha256": expected, "messageCount": len(messages), "exported": exported, "manifest": manifest, "checkpointRef": checkpoint_id}
            snapshot["fullStateSha256"] = digest(snapshot)
            write(snapshot_path, snapshot)
        self.validate_snapshot(snapshot, expected)
        path = self.session_path(session_id)
        if path.exists():
            directory(path)
            shutil.rmtree(path)
            sync(path.parent)
        return self.receipt(snapshot, session_id, "hibernated")

    def validate_snapshot(self, snapshot, expected):
        if snapshot.get("fullStateSha256") != digest({key: value for key, value in snapshot.items() if key != "fullStateSha256"}):
            raise ValueError("CHECKPOINT_STATE_MISMATCH")
        if snapshot.get("scope") != self.scope:
            raise ValueError("CHECKPOINT_SCOPE_MISMATCH")
        if snapshot.get("providerSha256") != self.provider_hash:
            raise ValueError("CHECKPOINT_PROVIDER_CHANGED")
        messages = logical_history(snapshot["exported"]["messages"])
        if snapshot["manifest"].get("externalState") or has_unportable_tool_state(messages):
            raise ValueError("CHECKPOINT_EXTERNAL_STATE_UNSUPPORTED")
        if digest(messages) != expected or snapshot.get("historySha256") != expected or snapshot.get("messageCount") != len(messages):
            raise ValueError("CHECKPOINT_HISTORY_MISMATCH")

    def receipt(self, snapshot, session_id, state):
        return {"protocolVersion": 1, "format": "hermes-state-v1", "checkpointRef": snapshot["checkpointRef"], "historySha256": snapshot["historySha256"], "messageCount": snapshot["messageCount"], "sessionId": session_id, "state": state, **snapshot["manifest"]["audit"]}

    def restore(self, checkpoint_id, expected):
        if not isinstance(checkpoint_id, str) or CHECKPOINT.fullmatch(checkpoint_id) is None:
            raise ValueError("CHECKPOINT_INVALID")
        snapshot_path = self.bound / "checkpoints" / (checkpoint_id[11:] + ".json")
        snapshot = read(snapshot_path)
        self.validate_snapshot(snapshot, expected)
        session_id = snapshot.get("restoredSessionId") or "hermes-native-" + uuid4().hex
        if not snapshot.get("restoredSessionId"):
            snapshot["restoredSessionId"] = session_id
            snapshot["fullStateSha256"] = digest({key: value for key, value in snapshot.items() if key != "fullStateSha256"})
            write(snapshot_path, snapshot)
        path = self.session_path(session_id)
        if (path / "broker-state.json").exists():
            _, _, messages = self.export(session_id)
            if digest(messages) != expected:
                raise ValueError("CHECKPOINT_ALREADY_RESUMED")
        else:
            path = self.make_home(session_id)
            db = self.activate(path)
            try:
                existing = db.export_session(session_id)
                if existing and digest(logical_history(db.get_messages(session_id, include_inactive=True))) != expected:
                    raise ValueError("CHECKPOINT_ALREADY_RESUMED")
                if not existing:
                    payload = {**snapshot["exported"], "id": session_id, "parent_session_id": None}
                    db.import_sessions([payload])
                loaded = logical_history(db.get_messages(session_id, include_inactive=True))
                if digest(loaded) != expected:
                    raise ValueError("CHECKPOINT_HISTORY_MISMATCH")
            finally:
                db.close()
            write(path / "broker-state.json", {**snapshot["manifest"], "sessionId": session_id, "restoredFrom": checkpoint_id})
        return self.receipt(snapshot, session_id, "restored")

    def invoke(self, query, resume=None, agent_factory=None, audit=None, delivery=None):
        if not isinstance(audit, dict) or set(audit) != {"invocationRef", "correlationRef"} or not all(isinstance(value, str) for value in audit.values()):
            raise ValueError("CHECKPOINT_AUDIT_INVALID")
        if resume:
            previous_export, manifest, _ = self.export(resume, portable=False)
            session_id, path = resume, self.session_path(resume)
        else:
            session_id = "hermes-native-" + uuid4().hex
            path = self.make_home(session_id)
        db = self.activate(path)
        agent = None
        delivery_eligible = False
        try:
            history = db.get_messages_as_conversation(session_id) if resume else []
            prior_messages = logical_history(previous_export["messages"]) if resume else []
            if resume:
                before = {"scope": self.scope, "providerSha256": self.provider_hash, "exported": previous_export, "manifest": manifest}
                before["fullStateSha256"] = digest(before)
                write(path / "broker-turn-start.json", before)
            write(path / "broker-state.json", {"scope": self.scope, "providerSha256": self.provider_hash, "sessionId": session_id, "completed": False})
            if agent_factory is None:
                from run_agent import AIAgent
                agent_factory = AIAgent
            agent = agent_factory(model=self.provider["model"], provider=self.provider["provider"], base_url=self.provider["base_url"], api_key=self.key, api_mode=self.provider["api_mode"], enabled_toolsets=self.toolsets, disabled_toolsets=self.disabled_toolsets, max_iterations=(self.policy.get("agent") or {}).get("max_turns", (self.policy.get("agent") or {}).get("max_iterations", 60)), session_db=db, session_id=session_id, quiet_mode=True, tool_progress_mode="off", skip_context_files=True, load_soul_identity=False, skip_memory=True, skip_background_review=True)
            result = agent.run_conversation(user_message=query, conversation_history=history)
            if not result.get("completed") or result.get("failed") or not isinstance(result.get("final_response"), str) or not result["final_response"].strip():
                raise ValueError("PROVIDER_RESPONSE_INVALID")
            exported = db.export_session(session_id)
            if not exported:
                raise ValueError("PROVIDER_RESPONSE_INVALID")
            messages = logical_history(db.get_messages(session_id, include_inactive=True))
            if messages[-1].get("content", "").strip() != result["final_response"].strip():
                raise ValueError("CHECKPOINT_HISTORY_MISMATCH")
            registry = sys.modules.get("tools.process_registry")
            external_state = bool(registry and registry.process_registry.has_any_active()) or has_unportable_tool_state(messages) or (bool(manifest.get("externalState")) if resume else False)
            # Receipt-only recovery does not infer that tool descendants were released.
            # A resumed turn must preserve the exact prior prefix before it is eligible.
            prefix_unchanged = digest(messages[:len(prior_messages)]) == digest(prior_messages)
            current_messages = messages[len(prior_messages):]
            receipt_candidate = prefix_unchanged and bool(current_messages) and not external_state and not any(row.get("tool_calls") or row.get("role") == "tool" for row in current_messages)
            write(path / "broker-state.json", {"scope": self.scope, "providerSha256": self.provider_hash, "sessionId": session_id, "completed": True, "externalState": external_state, "historySha256": digest(messages), "messageCount": len(messages), "audit": {"lastInvocationRef": audit["invocationRef"], "lastTurnPromptSha256": hashlib.sha256(query.encode()).hexdigest(), "lastTurnResponseSha256": hashlib.sha256(result["final_response"].strip().encode()).hexdigest()}})
            delivery_eligible = receipt_candidate
            return session_id, result["final_response"]
        finally:
            if agent is not None and hasattr(agent, "close"):
                agent.close()
            db.close()
            if delivery is not None and delivery_eligible:
                registry = sys.modules.get("tools.process_registry")
                if not (registry and registry.process_registry.has_any_active()):
                    from native_delivery import commit
                    commit(delivery, self.scope, audit, session_id, result["final_response"], worker_proof="tool-free-v1")
