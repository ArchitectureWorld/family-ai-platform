"""A per-channel verified role suffices for shared capabilities, not private identity."""
from dataclasses import dataclass
from hashlib import sha256
from family_policy import Actor, Binding, Context, IdentityRef, Policy

_DIRECT={"agentwechat":"private","native_hermes":"authenticated_console","discord":"private","feishu":"private"}

@dataclass(frozen=True)
class RoleEvidence:
    channel: str
    issuer: str
    local_subject: str
    family: str
    role: str
    event_id: str
    audience: str
    verified: bool
    event_kind: str
    expires_at: int

def from_verified_role(evidence, *, now, trusted_issuers):
    """Evidence must come from the current connector, not the model or an HTTP body."""
    if not isinstance(evidence,RoleEvidence):return None
    e=evidence
    if (e.verified is not True or e.event_kind!="direct_user" or e.role!="family_admin" or
        _DIRECT.get(e.channel)!=e.audience or trusted_issuers.get(e.channel)!=e.issuer or
        type(e.expires_at) is not int or not now<e.expires_at<=now+60):
        return None
    if any(not isinstance(s,str) or not 0<len(s)<=160 or "\0" in s for s in (e.issuer,e.local_subject,e.family,e.event_id)):
        return None
    ref=IdentityRef(e.channel,e.issuer,e.local_subject)
    # Local actor identity remains available for explicit consent/audit and is never
    # used for a personal record lookup or inferred to be another connector's user.
    actor_id="shared-role:"+sha256("\0".join((e.family,e.channel,e.issuer,e.local_subject)).encode()).hexdigest()
    return Context(ref,True,e.event_kind,e.audience,e.event_id),Actor(actor_id,e.family,e.role)

def policy_for_current_role(evidence, *, now, trusted_issuers, verified_groups):
    bound=from_verified_role(evidence,now=now,trusted_issuers=trusted_issuers)
    if bound is None:return None
    ctx,actor=bound
    # verified_groups(actor) uses independently trusted current memberships and
    # approved scopes; it never enrolls a family admin into arbitrary groups.
    groups=verified_groups(actor)
    return ctx,Policy({ctx.identity:Binding(actor.principal,actor.household)},{actor.principal:actor},groups)

def wechat_role_evidence(*, env,bound,event,people, bind_principal, trusted_family, gateway_issuer,now):
    p=bind_principal(env,bound,event,people)
    if p is None or p.scope!="household-shared" or p.role!="family_admin":return None
    return RoleEvidence("agentwechat",gateway_issuer,p.actor_id,trusted_family,p.role,
        getattr(event,"message_id",None),"private",True,"direct_user",now+20)
