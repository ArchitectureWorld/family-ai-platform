"""Scoped generated image result delivery; caller passes the current trusted inbound event."""
from hashlib import sha256
import re
import struct
import time

_PNG=b"\x89PNG\r\n\x1a\n"
_TOKEN=re.compile(r"[A-Za-z0-9_.@+=:-]{1,180}")
_MAX=8_000_000
_PROMPT=re.compile(r"(?:请\s*|帮我\s*)?(?:生成(?:一张)?图(?:片)?|给我画(?:一张)?图|生图)\s*[:：]\s*(.{1,1300})$",re.S)

_COURTESY=r"(?:朱宁[，、：,：\s]*)?(?:(?:请你|麻烦你|能不能|能帮我|可以|请|麻烦|帮我|给我|我想让你)\s*){0,3}"
_IMAGE_ASK=re.compile(r"^"+_COURTESY+r"(?P<verb>生成|制作|做|绘制|画|设计|给|来|出)(?:给我)?\s*(?:(?:一|1)\s*(?:张|幅)|幅|张)?\s*(?P<body>.+)$",re.S)
_VISUAL=re.compile(r"图(?:片|像)?|画|海报|插画|效果图|壁纸|头像|封面|视觉|场景|渲染|概念设计|摄影")
_NON_IMAGE=re.compile(r"^(?:表格|电子表格|Excel|PPT|幻灯片|文档|报告|图表|统计图|流程图|SVG|代码|二维码)",re.I)
_NEGATION=re.compile(r"不要(?:生成|画|做|绘制)|别(?:生成|画|做|绘制)|还不能|(?:能不能|是否可以)生图[？?。！!\s]*$")
_EXTERNAL_PREVIEW=re.compile(r"https?://(?:image\.)?pollinations\.ai/(?:prompt/|image/)",re.I)

def describe_intent(text):
    if not isinstance(text,str):return None
    text=text.strip()
    if not 1<=len(text)<=1300 or _NEGATION.search(text):return None
    m=_PROMPT.fullmatch(text)
    if m:return m.group(1).strip() or None
    if len(text.splitlines())!=1:return None
    m=_IMAGE_ASK.fullmatch(text)
    if not m:return None
    body=m.group('body').strip(' ：:，,。！!？?')
    if not body or _NON_IMAGE.match(body) or body in {'图','图片','一张图','一幅图','什么图','不出来图怎么办'}:
        return None
    if m.group('verb') not in {'画','绘制'} and not _VISUAL.search(body):return None
    return body

def suppress_image_preview(text):
    return isinstance(text,str) and _EXTERNAL_PREVIEW.search(text) is not None

def requested_image(event, checked_owner, seen_at, activated_at, now=None):
    now=time.time() if now is None else now
    if (not isinstance(checked_owner,str) or not _TOKEN.fullmatch(checked_owner) or
        event.chat_kind!="dm" or event.kind!="text" or event.chat!=event.sender or
        event.sender!=checked_owner or not isinstance(event.id,str) or not 0<len(event.id)<=256 or
        not max(now-900,activated_at)<seen_at<=now+30 or not isinstance(event.text,str)):
        return
    return describe_intent(event.text)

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
