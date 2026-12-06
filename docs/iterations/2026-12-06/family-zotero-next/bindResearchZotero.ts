import type { FastifyInstance } from "fastify";
import {requireEntryRequestWithSession,type EntrySessionAuthenticator} from "./gateway/entrySessionAuth.js";
import {registerPrivateResearchZotero} from "./researchZotero.js";

interface ProjectGrant {
  workflowId: string;
  familyRef: string;
  ownerPersonRef: string;
  kind: string;
  status: "active" | "revoked";
}
type Dependencies = {
  enabled: boolean;
  authenticator: EntrySessionAuthenticator;
  readTrustedProject: (workflowId: string) => Promise<ProjectGrant|null>;
  // In production this must be the signed Unix-socket lookup; it independently
  // authenticates the original request (never a browser-supplied account name).
  lookupOwn?: Parameters<typeof registerPrivateResearchZotero>[1]["lookupOwn"];
};
export function registerBoundResearchZotero(app: FastifyInstance, deps: Dependencies): boolean {
  if (!deps.enabled || !deps.lookupOwn) return false;
  registerPrivateResearchZotero(app, {
    async authenticatePersonal(req) {
      try {
        const {context} = requireEntryRequestWithSession(req, deps.authenticator, "personal");
        const familyRole = context.membership.familyRole;
        if (familyRole !== "owner" && familyRole !== "adult") return null;
        return {familyRef:context.family.familyRef,personRef:context.person.personRef,audience:"personal",familyRole};
      } catch {return null;}
    },
    async authorizeProject(actor, workflowId) {
      const grant = await deps.readTrustedProject(workflowId);
      if (!grant || grant.status !== "active" || grant.kind !== "research" || grant.workflowId !== workflowId ||
          grant.familyRef !== actor.familyRef || grant.ownerPersonRef !== actor.personRef) return null;
      return {workflowId,familyRef:grant.familyRef,kind:"research",role:"owner"};
    },
    lookupOwn: deps.lookupOwn
  });
  return true;
}
