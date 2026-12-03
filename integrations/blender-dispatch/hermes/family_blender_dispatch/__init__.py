"""Hermes tool adapter; dispatch policy is evaluated per submission at Gateway."""
import json
import os
import re
import ssl
import stat
import urllib.parse
import urllib.request
import uuid

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def _settings():
    # Only a deliberate loopback fixture can use process-wide credentials.
    test_mode = os.environ.get("FAMILY_DISPATCH_TEST_MODE") == "isolated-loopback"
    if test_mode:
        raw = {"url": os.environ["FAMILY_DISPATCH_URL"], "token": os.environ["FAMILY_DISPATCH_HERMES_TOKEN"]}
    else:
        from hermes_constants import get_hermes_home
        # Uses the current Hermes conversation scope, not the tool arguments.
        path = get_hermes_home() / "family-blender-dispatch.json"
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or not 0 < info.st_size <= 4096:
                raise ValueError("Invalid scope credential file")
            raw = json.loads(stream.read(4097))
    if not isinstance(raw, dict) or not {"url", "token"} <= set(raw) <= {"url", "token", "ca"}:
        raise ValueError("Invalid dispatch settings")
    if (not all(isinstance(raw[k], str) for k in raw) or not re.fullmatch(r"[A-Za-z0-9_-]{43,128}", raw["token"])):
        raise ValueError("Invalid scoped credential")
    base = raw["url"].rstrip("/")
    parts = urllib.parse.urlsplit(base)
    if (not parts.hostname or parts.username is not None or parts.password is not None
        or parts.path or parts.query or parts.fragment
        or (test_mode and (parts.scheme != "http" or parts.hostname not in {"127.0.0.1", "::1"}))
        or (not test_mode and parts.scheme != "https")):
        raise ValueError("Gateway endpoint is not permitted")
    return base, raw["token"], raw.get("ca")

def _call(route, body=None):
    base, token, ca = _settings()
    tls = ssl.create_default_context(cafile=ca)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect(),
                                         urllib.request.HTTPSHandler(context=tls))
    req = urllib.request.Request(base + "/api/v1/dispatch-pilot/" + route,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    with opener.open(req, timeout=10) as response:
        return json.dumps(json.loads(response.read(65_536)), ensure_ascii=False)

def submit(args, **kwargs):
    if set(args) != {"request_id"} or not re.fullmatch(r"[a-z0-9][a-z0-9-]{7,63}", str(args["request_id"])):
        return '{"error":"invalid_request_id"}'
    try:
        return _call("submit", {"requestId": args["request_id"]})
    except (ImportError, KeyError, ValueError, OSError):
        return '{"error":"dispatch_unavailable"}'

def status(args, **kwargs):
    try:
        if set(args) != {"job_id"} or str(uuid.UUID(args["job_id"])) != args["job_id"]:
            raise ValueError("invalid id")
        return _call("jobs/" + args["job_id"])
    except (ImportError, KeyError, ValueError, TypeError, OSError):
        return '{"error":"dispatch_status_unavailable"}'

def register(ctx):
    tools = [
        ("family_blender_submit", "Submit only an explicitly requested synthetic Blender acceptance run. Derive a stable request ID once per request and reuse it on transport retry. Never reinterpret a waiting result as an instruction to use a different machine.", "request_id", submit),
        ("family_blender_status", "Check an existing fixed Blender acceptance job. A queued result is not completion.", "job_id", status),
    ]
    for name, description, field, handler in tools:
        ctx.register_tool(name=name, toolset="family_blender_dispatch", handler=handler,
                          schema={"name": name, "description": description, "parameters": {
                              "type": "object", "properties": {field: {"type": "string"}},
                              "required": [field], "additionalProperties": False}})
