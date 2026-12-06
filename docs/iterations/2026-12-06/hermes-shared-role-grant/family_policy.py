"""Outcome-only, channel-neutral household policy. No transport, shell or host IO.

Proof-bearing records are supplied by trusted gateway adapters and stores, never
from model JSON. This module is a policy kernel, not a signature verifier.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
from hmac import compare_digest
from json import dumps
from types import MappingProxyType
from typing import Mapping

ACTION_IDS = frozenset({
    "group.history.read", "group.reminders.read", "group.reminders.write",
    "group.schedule.read", "group.schedule.create", "group.schedule.edit",
    "group.schedule.pause", "group.schedule.resume", "group.schedule.cancel",
    "group.schedule.run", "group.message.send",
})
EXTERNAL = frozenset({
    "group.schedule.create", "group.schedule.edit", "group.schedule.resume",
    "group.schedule.run", "group.message.send",
})
MUTATIONS = frozenset({
    "group.reminders.write", "group.schedule.pause", "group.schedule.cancel",
})
PATHS = frozenset({"agentwechat", "native_hermes", "discord", "feishu"})
DIRECT = frozenset({"private", "authenticated_console"})
PUBLIC = frozenset({"group", "channel", "topic"})


@dataclass(frozen=True)
class IdentityRef:
    transport: str
    issuer: str
    subject: str


@dataclass(frozen=True)
class Binding:
    principal: str
    household: str
    active: bool = True


@dataclass(frozen=True)
class Context:
    identity: IdentityRef
    authenticated: bool
    event_kind: str  # direct_user, never quote/forward/tool/workflow
    audience: str
    event_id: str
    # Authoritative destination binding, not a user-controlled group display label.
    inbound_group: str | None = None


@dataclass(frozen=True)
class Actor:
    principal: str
    household: str
    role: str
    active: bool = True


@dataclass(frozen=True)
class Group:
    household: str
    group_id: str
    channel_binding: str  # canonical transport/issuer/target reference
    approved: bool
    members: frozenset[str]
    capabilities: frozenset[str]
    membership_expires_at: int


@dataclass(frozen=True)
class Request:
    action: str
    household: str
    group_id: str
    # Only canonical typed data fields which the operation adapter has validated.
    normalized: Mapping[str, object]
    # Exact active registered resource revision (or absence for create).
    revision: str | None = None


@dataclass(frozen=True)
class Consent:
    """Verified, private, user-origin receipt from the existing confirmation layer."""
    principal: str
    household: str
    digest: str
    proposal_id: str
    expires_at: int
    verified: bool
    revoked: bool = False


@dataclass(frozen=True)
class Decision:
    outcome: str  # allow, deny, needs_confirmation
    reason: str
    principal: str | None = None
    digest: str | None = None
    proposal_id: str | None = None


def digest_for(req: Request, group: Group) -> str:
    raw = dumps({
        "action": req.action, "household": req.household, "group": req.group_id,
        "destination": group.channel_binding, "revision": req.revision,
        "params": dict(req.normalized),
    }, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return sha256(raw.encode("utf-8")).hexdigest()


class Policy:
    def __init__(self, bindings, actors, groups):
        self.bindings = MappingProxyType(dict(bindings))
        self.actors = MappingProxyType(dict(actors))
        self.groups = MappingProxyType(dict(groups))

    def decide(self, ctx: Context, req: Request, now: int,
               consent: Consent | None = None) -> Decision:
        def deny(code: str) -> Decision:
            return Decision("deny", code)

        if not (ctx.authenticated and ctx.event_kind == "direct_user" and ctx.event_id):
            return deny("not_verified_user_event")
        if ctx.identity.transport not in PATHS:
            return deny("unknown_transport")
        if (ctx.audience == "authenticated_console") != (ctx.identity.transport == "native_hermes"):
            return deny("invalid_audience")
        grant = self.bindings.get(ctx.identity)
        if grant is None or not grant.active:
            return deny("identity_not_linked")
        actor = self.actors.get(grant.principal)
        if (actor is None or not actor.active or actor.household != grant.household
                or actor.household != req.household):
            return deny("wrong_household_or_inactive")
        if actor.role != "family_admin" or req.action not in ACTION_IDS:
            return deny("capability_not_granted")
        group = self.groups.get((req.household, req.group_id))
        if (group is None or group.household != req.household
                or group.group_id != req.group_id or not group.approved
                or req.action not in group.capabilities):
            return deny("group_not_approved_for_action")
        if (actor.principal not in group.members or group.membership_expires_at <= now):
            return deny("membership_unverified")
        if ctx.audience in PUBLIC:
            # Public turns can acknowledge safe status in their own room only.
            if ctx.inbound_group != req.group_id or req.action not in {
                "group.schedule.read", "group.reminders.read"
            }:
                return deny("operation_requires_private_context")
        elif ctx.audience not in DIRECT or ctx.inbound_group is not None:
            return deny("invalid_audience")

        if req.action in EXTERNAL or req.action in MUTATIONS:
            try:
                digest = digest_for(req, group)
            except (TypeError, ValueError):
                return deny("invalid_action_details")
        else:
            return Decision("allow", "role_and_membership_match", actor.principal)
        if req.action in EXTERNAL or req.action in MUTATIONS:
            if (consent is None or not consent.verified or consent.revoked
                    or consent.principal != actor.principal or consent.household != actor.household
                    or consent.expires_at <= now or not consent.proposal_id
                    or not compare_digest(consent.digest, digest)):
                return Decision("needs_confirmation", "exact_external_effect" if req.action in EXTERNAL else "exact_state_change", actor.principal, digest)
            return Decision("allow", "exact_effect_confirmed", actor.principal, digest, consent.proposal_id)
        return deny("unclassified_action")
