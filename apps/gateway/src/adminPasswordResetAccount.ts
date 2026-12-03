import type { GatewayDatabase } from "./database.js";

export interface AdminPasswordResetOwner {
  personRef: string;
  familyRef: string;
  deviceRef: string;
  entryBindingRef: string;
  entrySessionRef: string;
}

type AdminPasswordErrorCode =
  | "ENTRY_SESSION_INVALID"
  | "ADMIN_PASSWORD_CHANGED"
  | "ADMIN_LOGIN_INVALID";

export class AdminPasswordAccountError extends Error {
  readonly code: AdminPasswordErrorCode;
  constructor(code: AdminPasswordErrorCode) {
    super(code);
    this.name = "AdminPasswordAccountError";
    this.code = code;
  }
}

export function replaceAdminPassword(
  db: GatewayDatabase,
  owner: AdminPasswordResetOwner,
  expectedHash: string,
  passwordHash: string,
  now: Date
): void {
  db.transaction(() => {
    const at = now.toISOString();
    // The caller supplies the owner from the verified protected operator entry.
    // Recheck its entire live identity under the same write lock as the reset.
    const root = db.prepare(`SELECT 1
      FROM entry_sessions s
      JOIN entry_bindings b ON b.entry_binding_ref=s.entry_binding_ref
        AND b.status='active' AND b.audience='family_admin'
      JOIN families f ON f.family_ref=b.family_ref AND f.status='active'
      JOIN persons p ON p.person_ref=b.person_ref AND p.status='active'
      JOIN family_memberships m ON m.family_ref=b.family_ref AND m.person_ref=b.person_ref
        AND m.status='active' AND m.family_role='owner'
      JOIN managed_devices d ON d.device_ref=b.device_ref AND d.status='active'
      JOIN device_bindings db ON db.device_ref=b.device_ref AND db.family_ref=b.family_ref
        AND db.person_ref=b.person_ref AND db.status='active' AND db.owner_scope='person'
      WHERE s.entry_session_ref=? AND s.status='active' AND s.expires_at>?
        AND b.entry_binding_ref=? AND b.family_ref=? AND b.person_ref=? AND b.device_ref=?`)
      .get(owner.entrySessionRef, at, owner.entryBindingRef, owner.familyRef, owner.personRef, owner.deviceRef);
    if (!root) throw new AdminPasswordAccountError("ENTRY_SESSION_INVALID");

    if (expectedHash === passwordHash) throw new AdminPasswordAccountError("ADMIN_PASSWORD_CHANGED");
    const changed = db.prepare(`UPDATE admin_password_accounts SET password_hash=?
      WHERE person_ref=? AND password_hash=?`).run(passwordHash, owner.personRef, expectedHash);
    if (changed.changes !== 1) throw new AdminPasswordAccountError("ADMIN_PASSWORD_CHANGED");

    db.prepare(`UPDATE entry_sessions SET status='revoked', revoked_at=?
      WHERE entry_binding_ref=? AND entry_session_ref<>? AND status='active'`)
      .run(at, owner.entryBindingRef, owner.entrySessionRef);
    db.prepare(`UPDATE admin_login_throttle SET failed_attempts=0, window_started_at=?
      WHERE singleton=1`).run(now.getTime());
  }).immediate();
}

export function withVerifiedAdminPassword<T>(
  db: GatewayDatabase,
  entrySessionRef: string,
  personRef: string,
  loginId: string,
  passwordHash: string,
  issue: () => T
): T {
  return db.transaction(() => {
    // No await here: the verified credential comparison, session insert and
    // throttle success are atomic against a simultaneous password reset.
    const current = db.prepare(`SELECT 1 FROM admin_password_accounts a
      JOIN entry_bindings b ON b.person_ref=a.person_ref AND b.audience='family_admin'
      JOIN entry_sessions s ON s.entry_binding_ref=b.entry_binding_ref
      JOIN family_memberships m ON m.family_ref=b.family_ref AND m.person_ref=b.person_ref
        AND m.status='active' AND m.family_role='owner'
      WHERE a.person_ref=? AND a.login_id=? AND a.password_hash=? AND s.entry_session_ref=?`)
      .get(personRef, loginId, passwordHash, entrySessionRef);
    if (!current) throw new AdminPasswordAccountError("ADMIN_LOGIN_INVALID");
    const session = issue();
    db.prepare("UPDATE admin_login_throttle SET failed_attempts=0 WHERE singleton=1").run();
    return session;
  }).immediate();
}
