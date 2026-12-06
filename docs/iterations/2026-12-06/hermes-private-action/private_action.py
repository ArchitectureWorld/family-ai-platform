"""Typed private service port. No raw commands, filenames, models, or send targets."""
from dataclasses import dataclass
import hashlib, hmac, json, secrets, sqlite3
from types import MappingProxyType

PHASES=frozenset({"read","configure","execute"})
PATHS=frozenset({"family_entry","agentwechat"})

def canon(obj):
    return json.dumps(obj,sort_keys=True,ensure_ascii=True,separators=(",",":"),allow_nan=False).encode()

def sign(body,key):
    return hmac.new(key,b"hermes-private-household-action-v1\0"+canon(body),hashlib.sha256).hexdigest()

@dataclass(frozen=True)
class Actor:
    family: str
    person: str
    event: str
    is_active_adult: bool

@dataclass(frozen=True)
class Operation:
    phase: str
    approval: str
    # Only an internal provider callable; no tool name comes from the request.
    validate: object
    handler: object

def bind_digest(actor, action, args):
    return hashlib.sha256(canon({"household":actor.family,"person":actor.person,"action":action,"args":args})).hexdigest()

class Service:
    def __init__(self, db, keys, attest, authorize, consume_confirmation, operations):
        if (set(keys)!=PATHS or any(type(k) is not bytes or len(k)!=32 for k in keys.values())
                or len(set(keys.values()))!=2 or any(o.phase not in PHASES for o in operations.values())):
            raise ValueError("invalid private service configuration")
        self.db=db
        self.keys=MappingProxyType(dict(keys))
        self.attest=attest
        self.authorize=authorize
        self.consume_confirmation=consume_confirmation
        self.operations=MappingProxyType(dict(operations))
        db.execute("CREATE TABLE IF NOT EXISTS dispatched(source TEXT, nonce TEXT, expires INT, PRIMARY KEY(source,nonce))")
        db.commit()

    def run(self, frame, now):
        deny=lambda reason: {"status":"denied","reason":reason}
        if type(frame) is not dict or set(frame)!={"body","tag"} or type(frame["body"]) is not dict:
            return deny("invalid_frame")
        b=frame["body"]
        if set(b)!={"source","subject","event","nonce","issued","expires","action","args","confirmation"}:
            return deny("invalid_claims")
        if not all(type(b[n]) is str and 0<len(b[n])<=160 for n in ("source","subject","event","nonce","action")) or b["source"] not in self.keys:
            return deny("invalid_subject")
        if (type(b["issued"]) is not int or type(b["expires"]) is not int or
                not b["issued"]<=now<b["expires"]<=b["issued"]+20):
            return deny("stale_proof")
        try:
            if len(canon(b))>2048 or type(frame["tag"]) is not str or len(frame["tag"])!=64:
                return deny("invalid_proof")
            if not hmac.compare_digest(frame["tag"],sign(b,self.keys[b["source"]])):
                return deny("invalid_proof")
        except (TypeError,ValueError,RecursionError):
            return deny("invalid_proof")
        op=self.operations.get(b["action"])
        if op is None:return deny("unsupported_action")
        try:
            actor=self.attest(b["source"], b["subject"], b["event"], now)
            if not isinstance(actor,Actor) or not actor.is_active_adult or actor.event!=b["event"]:
                return deny("unverified_current_subject")
            args=op.validate(b["args"])
            if not self.authorize(actor,b["action"],args):
                return deny("outside_household_scope")
        except (ValueError,PermissionError):
            return deny("invalid_action")
        request_digest=bind_digest(actor,b["action"],args)
        with self.db:
            self.db.execute("DELETE FROM dispatched WHERE expires<=?",(now,))
            if self.db.execute("INSERT OR IGNORE INTO dispatched VALUES(?,?,?)",
                               (b["source"],b["nonce"],b["expires"])).rowcount!=1:
                return deny("duplicate_proof")
        if op.approval!="none":
            # In production this callback must verify exact actor, effect, active resource
            # revision and single-use approval via the privileged confirmation service.
            if not self.consume_confirmation(actor,request_digest,b["confirmation"],now):
                return {"status":"confirmation_required","approval":op.approval}
        try:
            result=op.handler(actor,args)
        except Exception:
            return {"status":"unverified","reason":"check_effect_before_retry"}
        return {"status":"done","result":result}
