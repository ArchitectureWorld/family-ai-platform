"""Compare matched user sessions by action, not by availability of raw tools."""
from dataclasses import dataclass
from typing import Mapping

PHASES = frozenset({"read", "configure", "execute"})


@dataclass(frozen=True)
class Capability:
    phase: str
    allowed: bool
    confirmation: str
    handler: str
    delivery_ready: bool


@dataclass(frozen=True)
class Sample:
    verified_individual: bool
    principal_ref: str
    household_ref: str
    proof_fresh: bool
    capabilities: Mapping[str, Capability]


def discrepancies(direct: Sample, im: Sample, required: Mapping[str, str]) -> dict[str, str]:
    if (not direct.verified_individual or not im.verified_individual
            or not direct.proof_fresh or not im.proof_fresh
            or not direct.principal_ref or not direct.household_ref
            or direct.principal_ref != im.principal_ref
            or direct.household_ref != im.household_ref):
        return {"identity": "independent_current_subject_binding_missing"}
    result = {}
    for name, phase in required.items():
        a, b = direct.capabilities.get(name), im.capabilities.get(name)
        if phase not in PHASES or a is None:
            result[name] = "reference_action_not_verified"
        elif b is None:
            result[name] = "im_action_not_exposed"
        elif a.phase != phase or b.phase != phase or a.allowed != b.allowed:
            result[name] = "privilege_differs"
        elif not a.allowed:
            result[name] = "claimed_action_not_authorized_in_either_entry"
        elif a.confirmation != b.confirmation:
            result[name] = "confirmation_differs"
        elif not a.handler or a.handler != b.handler:
            result[name] = "different_action_executor"
        elif not a.delivery_ready or not b.delivery_ready:
            result[name] = "action_delivery_not_ready"
    return result
