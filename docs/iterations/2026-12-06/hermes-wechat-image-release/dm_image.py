"""Scoped generated image result delivery; caller passes the current trusted inbound event."""
from hashlib import sha256
import re
import struct
import time

_PNG=b"\x89PNG\r\n\x1a\n"
_TOKEN=re.compile(r"[A-Za-z0-9_.@+=:-]{1,180}")
_MAX=8_000_000
_PROMPT=re.compile(r"(?:请\s*|帮我\s*)?(?:生成(?:一张)?图(?:片)?|给我画(?:一张)?图|生图)\s*[:：]\s*(.{1,1300})$",re.S)

def requested_image(event, checked_owner, seen_at, activated_at, now=None):
    now=time.time() if now is None else now
    if (not isinstance(checked_owner,str) or not _TOKEN.fullmatch(checked_owner) or
        event.chat_kind!="dm" or event.kind!="text" or event.chat!=event.sender or
        event.sender!=checked_owner or not isinstance(event.id,str) or not 0<len(event.id)<=256 or
        not max(now-900,activated_at)<seen_at<=now+30 or not isinstance(event.text,str)):
        return
    m=_PROMPT.fullmatch(event.text.strip())
    return m.group(1).strip() if m and m.group(1).strip() else None

def check_png(raw):
    if type(raw) is not bytes or not 36<=len(raw)<=_MAX or raw[:8]!=_PNG or raw[12:16]!=b"IHDR":
        raise ValueError("invalid generated PNG")
    w,h=struct.unpack(">II",raw[16:24])
    if (w,h)!=(1024,1024) or not raw.endswith(b"IEND\xaeB\x60\x82"):
        raise ValueError("image format outside expected output")

def deliver_image(*, event, checked_owner, seen_at, activated_at, claim, generate, upload, send, recheck, now=None):
    prompt=requested_image(event,checked_owner,seen_at,activated_at,now)
    if prompt is None:return "not_requested"
    key="zhuning-image-"+sha256((event.sender+"\0"+event.id).encode()).hexdigest()
    # claim is persistent and shared across restarts. Uncertain work is never paid or sent again automatically.
    if not claim(key):return "already_handled"
    try:
        raw=generate(prompt)
        check_png(raw)
    except (OSError,ValueError,KeyError,TimeoutError):
        return "generation_unverified"
    # Ownership/role can change during generation. Check again before revealing anything.
    if recheck()!=checked_owner:return "owner_changed"
    try:
        src=upload(raw,"generated-image.png","image/png")
        if not isinstance(src,str) or not _TOKEN.fullmatch(src) or src in {".",".."}:
            return "upload_unverified"
        if recheck()!=checked_owner:return "owner_changed"
        response=send({"threadId":checked_owner,"kind":"image","sourceId":src},key)
        if not isinstance(response,dict) or response.get("errorCode") or response.get("state") in {"failed","rejected"}:
            return "send_unverified"
        if response.get("state") in {"accepted","sent","completed"} and response.get("serverId"):
            return "accepted"
        return "submitted_unverified"
    except (OSError,ValueError,KeyError,TimeoutError):
        return "send_unverified"

def approved_owner_from_contacts(people):
    owner=people.get("owner",{})
    contact=owner.get("contact_id")
    if (owner.get("verified_by_owner") is not True or not isinstance(contact,str) or not _TOKEN.fullmatch(contact)
       or any(isinstance(v,dict) and v.get("contact_id")==contact for k,v in people.items() if k!="owner")):
        return None
    return contact
