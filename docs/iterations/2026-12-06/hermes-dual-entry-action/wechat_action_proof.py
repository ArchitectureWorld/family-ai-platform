"""Call only from the trusted current Hermes event adapter, never with raw model identity claims."""
import re
from secrets import token_hex
from private_action import canon, sign

_REF = re.compile(r"[!-~]{1,160}")
_ACTION = re.compile(r"[a-z][a-z0-9_.-]{0,64}")

def _params(value, depth=0):
    if depth>10: return False
    if value is None or type(value) in (str,bool): return True
    if type(value) is int: return abs(value)<=9007199254740991
    if type(value) is list: return all(_params(x,depth+1) for x in value)
    return type(value) is dict and all(type(k) is str and _ACTION.fullmatch(k) and _params(v,depth+1) for k,v in value.items())

def current_wechat_action_proof(*, key, env, bound, event, people, bind_principal, command, now):
    principal=bind_principal(env,bound,event,people)
    actor=getattr(principal,"actor_id",None)
    event_id=getattr(event,"message_id",None)
    if (principal is None or principal.scope!="household-shared" or principal.role!="family_admin"
        or env("CHAT_TYPE")!="dm" or env("PLATFORM")!="agentwechat" or env("CRON_SESSION")
        or not all(isinstance(x,str) and _REF.fullmatch(x) for x in (actor,event_id))):
        raise PermissionError("unverified private turn")
    roles=[r for r in ("owner","spouse") if people.get(r,{}).get("verified_by_owner") is True and people[r].get("contact_id")==actor]
    if len(roles)!=1: raise PermissionError("ambiguous household identity")
    if type(key) is not bytes or len(key)!=32 or type(now) is not int or not isinstance(command,dict) or set(command)!={"action","args","confirmation"}:
        raise ValueError("invalid private action")
    action,args,confirm=command["action"],command["args"],command["confirmation"]
    if (not isinstance(action,str) or not _ACTION.fullmatch(action) or type(args) is not dict or not _params(args)
        or (confirm is not None and (not isinstance(confirm,str) or not _REF.fullmatch(confirm)))):
        raise ValueError("invalid private action")
    body=dict(source="agentwechat",subject=actor,event=event_id,nonce=token_hex(16),issued=now,expires=now+20,action=action,args=args,confirmation=confirm)
    if len(canon(body))>2048: raise ValueError("private action too large")
    return {"body":body,"tag":sign(body,key)}
