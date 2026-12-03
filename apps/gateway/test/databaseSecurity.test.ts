import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { DomainEventStore } from "../src/domainEvents.js";
import {
  openGatewayDatabase,
  type GatewayDatabase,
  type GatewayDatabaseOpenRequest
} from "../src/database.js";
import type { DatabaseSecurityHooks } from "../src/databaseSecurity.js";
import {
  validateImmutableGatewayV15DatabaseForTest,
  validateImmutableGatewayV17Database,
  validateImmutableGatewayV18Database,
  validateImmutableGatewayV19Database,
  validateImmutableGatewayV20Database,
  validateImmutableGatewayV21Database,
  validateImmutableGatewayV22Database,
  validateImmutableGatewayV23Database,
  validateImmutableGatewayRecoveryDatabase,
  type ImmutableGatewayV15ValidationInput
} from "../src/databaseSecurity.js";

type PlannedLease = GatewayDatabase & {
  database: GatewayDatabase;
  intent: GatewayDatabaseOpenRequest["intent"];
};

const openWithIntent = openGatewayDatabase as unknown as (
  path: string,
  request: GatewayDatabaseOpenRequest,
) => PlannedLease;

describe("secure Gateway database intents", () => {
  let directory = "";

  afterEach(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  const prepareDirectory = (): string => {
    directory = mkdtempSync(join(tmpdir(), "family-ai-secure-database-"));
    chmodSync(directory, 0o700);
    return join(directory, "gateway.sqlite");
  };

  const createFixture = (path: string, version: 10 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23): void => {
    const opened = openWithIntent(path, {
      intent: "test-create-or-existing",
      simulate: "migrate-create-or-existing",
      migrationLimit: version
    });
    opened.close();
    chmodSync(path, 0o600);
  };

  const openFileCount = (): number => readdirSync("/proc/self/fd").length;

  const databaseDescriptorCount = (path: string): number => {
    const identity = statSync(path);
    let count = 0;
    for (const name of readdirSync("/proc/self/fd")) {
      if (!/^\d+$/u.test(name)) continue;
      try {
        const state = fstatSync(Number(name));
        if (state.isFile() && state.dev === identity.dev && state.ino === identity.ino) {
          count += 1;
        }
      } catch {
        // The proc enumeration descriptor may disappear before inspection.
      }
    }
    return count;
  };

  const immutableProof = (path: string): ImmutableGatewayV15ValidationInput => {
    const parentProofFd = openSync(
      dirname(path),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
    const databaseProofFd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    const parent = fstatSync(parentProofFd, { bigint: true });
    const database = fstatSync(databaseProofFd, { bigint: true });
    return {
      databasePath: path,
      parentProofFd,
      databaseProofFd,
      expectedParentIdentity: { dev: parent.dev, ino: parent.ino },
      expectedDatabaseIdentity: { dev: database.dev, ino: database.ino }
    };
  };

  it("pins current V23 and refuses exact V19 before migration without weakening historical validation", () => {
    const path=prepareDirectory();createFixture(path,19);
    const oldProof=immutableProof(path);
    try {expect(()=>validateImmutableGatewayV19Database(oldProof)).not.toThrow();expect(()=>validateImmutableGatewayV20Database(oldProof)).toThrow('GATEWAY_DATABASE_SCHEMA_INVALID');}
    finally {closeSync(oldProof.databaseProofFd);closeSync(oldProof.parentProofFd);}
    expect(()=>openWithIntent(path,{intent:'test-create-or-existing',simulate:'gateway-existing'})).toThrow('GATEWAY_DATABASE_SCHEMA_INVALID');
    const migrated=openWithIntent(path,{intent:'migrate-create-or-existing'});migrated.close();
    const currentProof=immutableProof(path);
    try {expect(()=>validateImmutableGatewayV23Database(currentProof)).not.toThrow();expect(()=>validateImmutableGatewayRecoveryDatabase(currentProof)).not.toThrow();expect(()=>validateImmutableGatewayV21Database(currentProof)).toThrow("GATEWAY_DATABASE_SCHEMA_INVALID");expect(()=>validateImmutableGatewayV19Database(currentProof)).toThrow('GATEWAY_DATABASE_SCHEMA_INVALID');}
    finally {closeSync(currentProof.databaseProofFd);closeSync(currentProof.parentProofFd);}
  });

  it("migrates the actual production V21 boundary to V23 without changing existing business rows", () => {
    const path=prepareDirectory();createFixture(path,21);
    const before=new Database(path,{readonly:true});const families=before.prepare("SELECT * FROM families").all();before.close();
    const migrated=openWithIntent(path,{intent:"migrate-create-or-existing"});
    expect(migrated.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({version:23});
    expect(migrated.prepare("SELECT * FROM families").all()).toEqual(families);
    expect(migrated.prepare("SELECT COUNT(*) AS count FROM admin_password_accounts").get()).toEqual({count:0});migrated.close();
  });

  it("validates V22 credentials schema exactly and permits a tested metadata-only rollback to V21", () => {
    const path=prepareDirectory();createFixture(path,22);
    const raw=new Database(path);
    raw.exec("ALTER TABLE admin_password_accounts ADD COLUMN unexpected TEXT");raw.close();
    const tampered=immutableProof(path);
    try {expect(()=>validateImmutableGatewayV22Database(tampered)).toThrow("GATEWAY_DATABASE_SCHEMA_INVALID");}
    finally {closeSync(tampered.databaseProofFd);closeSync(tampered.parentProofFd);}
    const rollback=new Database(path);
    rollback.transaction(()=>{rollback.exec("DROP TABLE admin_password_accounts; DROP TABLE admin_login_throttle; DELETE FROM schema_migrations WHERE version=22;");})();rollback.close();
    const old=immutableProof(path);
    try {expect(()=>validateImmutableGatewayV21Database(old)).not.toThrow();expect(()=>validateImmutableGatewayRecoveryDatabase(old)).not.toThrow();}
    finally {closeSync(old.databaseProofFd);closeSync(old.parentProofFd);}
  });

  it("pins V18 immutable validation while retaining the historical V17 boundary", () => {
    const path = prepareDirectory();
    createFixture(path, 18);
    const input = immutableProof(path);
    try {
      expect(() => validateImmutableGatewayV18Database(input)).not.toThrow();
      expect(() => validateImmutableGatewayV17Database(input)).toThrow("GATEWAY_DATABASE_SCHEMA_INVALID");
    } finally {
      closeSync(input.databaseProofFd);
      closeSync(input.parentProofFd);
    }
  });

  it("retains exact historical V17 validation without accepting it as V18", () => {
    const path = prepareDirectory();
    createFixture(path, 17);
    const input = immutableProof(path);
    try {
      expect(() => validateImmutableGatewayV17Database(input)).not.toThrow();
      expect(() => validateImmutableGatewayV18Database(input)).toThrow("GATEWAY_DATABASE_SCHEMA_INVALID");
    } finally {
      closeSync(input.databaseProofFd);
      closeSync(input.parentProofFd);
    }
  });

  it("accepts retained V17 Gateway event and cursor schema only after exact V23 migration", () => {
    const path = prepareDirectory();
    const old = openWithIntent(path, {
      intent: "test-create-or-existing", simulate: "migrate-create-or-existing", migrationLimit: 17
    });
    new DomainEventStore(old);
    old.close();
    const migrated = openWithIntent(path, { intent: "migrate-create-or-existing" });
    expect(migrated.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version: 23 });
    expect(migrated.prepare("SELECT name FROM sqlite_master WHERE name = 'device_sync_cursors'").get())
      .toEqual({ name: "device_sync_cursors" });
    migrated.close();
    const existing = openWithIntent(path, { intent: "gateway-existing" });
    existing.close();
    const provision = openWithIntent(path, { intent: "provision-existing" });
    provision.close();
  });

  const matchingBigIntDescriptors = (proofDescriptor: number): number[] => {
    const proof = fstatSync(proofDescriptor, { bigint: true });
    const descriptors: number[] = [];
    for (const name of readdirSync("/proc/self/fd")) {
      if (!/^\d+$/u.test(name)) continue;
      const descriptor = Number(name);
      try {
        const state = fstatSync(descriptor, { bigint: true });
        if (state.isFile() && state.dev === proof.dev && state.ino === proof.ino) {
          descriptors.push(descriptor);
        }
      } catch {
        // The proc enumeration descriptor may disappear before inspection.
      }
    }
    return descriptors.toSorted((left, right) => left - right);
  };

  it("keeps caller BigInt proofs open and removes the immutable connection identity", () => {
    const path = prepareDirectory();
    createFixture(path, 15);
    const input = immutableProof(path);
    const before = matchingBigIntDescriptors(input.databaseProofFd);
    let connectionDescriptor = -1;

    try {
      validateImmutableGatewayV15DatabaseForTest(input, {
        connectionDescriptor: (descriptor) => {
          connectionDescriptor = descriptor;
          const connection = fstatSync(descriptor, { bigint: true });
          expect(typeof connection.dev).toBe("bigint");
          expect(connection.dev).toBe(input.expectedDatabaseIdentity.dev);
          expect(connection.ino).toBe(input.expectedDatabaseIdentity.ino);
        }
      });

      expect(connectionDescriptor).toBeGreaterThan(2);
      expect(() => fstatSync(connectionDescriptor, { bigint: true }))
        .toThrow(expect.objectContaining({ code: "EBADF" }));
      expect(matchingBigIntDescriptors(input.databaseProofFd)).toEqual(before);
      const parentAfter = fstatSync(input.parentProofFd, { bigint: true });
      const databaseAfter = fstatSync(input.databaseProofFd, { bigint: true });
      expect({ dev: parentAfter.dev, ino: parentAfter.ino })
        .toEqual(input.expectedParentIdentity);
      expect({ dev: databaseAfter.dev, ino: databaseAfter.ino })
        .toEqual(input.expectedDatabaseIdentity);
    } finally {
      closeSync(input.databaseProofFd);
      closeSync(input.parentProofFd);
    }
  });

  it.each(["same-database", "different-file"] as const)(
    "rejects a post-close %s descriptor reuse instead of treating every fstat error as EBADF",
    (kind) => {
      const path = prepareDirectory();
      createFixture(path, 15);
      const input = immutableProof(path);
      const otherPath = join(directory, "other.txt");
      writeFileSync(otherPath, "other", { mode: 0o600 });
      let replacementDescriptor = -1;

      try {
        expect(() => validateImmutableGatewayV15DatabaseForTest(input, {
          afterConnectionClose: (descriptor) => {
            replacementDescriptor = openSync(
              kind === "same-database" ? path : otherPath,
              constants.O_RDONLY | constants.O_NOFOLLOW
            );
            expect(replacementDescriptor).toBe(descriptor);
          }
        })).toThrow("GATEWAY_DATABASE_SCHEMA_INVALID");
      } finally {
        if (replacementDescriptor >= 0) closeSync(replacementDescriptor);
        closeSync(input.databaseProofFd);
        closeSync(input.parentProofFd);
      }
    }
  );

  it("requires an explicit intent before creating any database path", () => {
    const path = prepareDirectory();
    expect(() => (openGatewayDatabase as unknown as (path: string) => GatewayDatabase)(path))
      .toThrow("GATEWAY_DATABASE_INTENT_REQUIRED");
    expect(existsSync(path)).toBe(false);
  });

  it("allows only migrate intent to create exact V23 with protected modes and no sidecars", () => {
    const path = prepareDirectory();
    const lease = openWithIntent(path, { intent: "migrate-create-or-existing" });
    expect(lease.intent).toBe("migrate-create-or-existing");
    expect(lease.database).toBe(lease);
    expect(lease.prepare("SELECT MAX(version) AS version FROM schema_migrations").get())
      .toEqual({ version: 23 });
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    lease.close();
    expect(readdirSync(directory).filter((name) => name.startsWith("gateway.sqlite-")))
      .toEqual([]);

    const missing = join(directory, "missing.sqlite");
    expect(() => openWithIntent(missing, { intent: "gateway-existing" }))
      .toThrow("GATEWAY_DATABASE_INVALID");
    expect(() => openWithIntent(missing, { intent: "provision-existing" }))
      .toThrow("GATEWAY_DATABASE_INVALID");
    expect(existsSync(missing)).toBe(false);
  });

  it.each(["gateway-existing", "provision-existing"] as const)("rejects exact historical V16 for %s until migrated", (intent) => {
    const path = prepareDirectory();
    createFixture(path, 16);
    const before = readFileSync(path);
    expect(() => openWithIntent(path, { intent })).toThrow("GATEWAY_DATABASE_SCHEMA_INVALID");
    expect(readFileSync(path)).toEqual(before);
    expect(readdirSync(directory).filter(name => name.startsWith("gateway.sqlite-"))).toEqual([]);
    const migrated = openWithIntent(path, { intent: "migrate-create-or-existing" });
    migrated.close();
    const current = openWithIntent(path, { intent });
    current.close();
  });

  it("rejects V14 Gateway open before WAL or database mutation", () => {
    const path = prepareDirectory();
    createFixture(path, 14);
    const beforeLedger = (() => {
      const legacy = new Database(path, { readonly: true, fileMustExist: true });
      try {
        return legacy.prepare("SELECT version FROM schema_migrations ORDER BY version").all();
      } finally {
        legacy.close();
      }
    })();
    const beforeBytes = readFileSync(path);
    const before = statSync(path);

    expect(() => openWithIntent(path, { intent: "gateway-existing" }))
      .toThrow("GATEWAY_DATABASE_SCHEMA_INVALID");
    expect(readFileSync(path)).toEqual(beforeBytes);
    const after = statSync(path);
    expect({ size: after.size, mode: after.mode & 0o777, mtimeMs: after.mtimeMs })
      .toEqual({ size: before.size, mode: before.mode & 0o777, mtimeMs: before.mtimeMs });
    expect(readdirSync(directory).filter((name) => name.startsWith("gateway.sqlite-")))
      .toEqual([]);
    const verification = new Database(path, { readonly: true, fileMustExist: true });
    expect(verification.prepare("SELECT version FROM schema_migrations ORDER BY version").all())
      .toEqual(beforeLedger);
    verification.close();
  }, 20_000);

  it("accepts the exact legacy V10 shape only for one controlled migration to V23", () => {
    const path = prepareDirectory();
    createFixture(path, 10);
    const lease = openWithIntent(path, { intent: "migrate-create-or-existing" });
    expect(lease.prepare("SELECT MAX(version) AS version FROM schema_migrations").get())
      .toEqual({ version: 23 });
    lease.close();
    expect(readdirSync(directory).filter((name) => name.startsWith("gateway.sqlite-") || name.endsWith("-journal")))
      .toEqual([]);
  }, 90_000);

  it("rejects a V13 production migration without changing the legacy database", () => {
    const path = prepareDirectory();
    createFixture(path, 13);
    const before = readFileSync(path);
    const beforeState = statSync(path);

    expect(() => openWithIntent(path, { intent: "migrate-create-or-existing" }))
      .toThrow("GATEWAY_DATABASE_SCHEMA_INVALID");
    expect(readFileSync(path)).toEqual(before);
    const afterState = statSync(path);
    expect({ size: afterState.size, mtimeMs: afterState.mtimeMs })
      .toEqual({ size: beforeState.size, mtimeMs: beforeState.mtimeMs });
    expect(readdirSync(directory).filter((name) => name.startsWith("gateway.sqlite-")))
      .toEqual([]);
  }, 30_000);

  it("rolls back the complete V14-to-V23 migration when the exclusive commit faults", () => {
    const path = prepareDirectory();
    createFixture(path, 14);

    expect(() => openGatewayDatabase(
      path,
      { intent: "migrate-create-or-existing" },
      {
        checkpoint: (stage) => {
          if (stage === "beforeMigrationCommit") throw new Error("MIGRATION_FAULT");
        }
      }
    )).toThrow("MIGRATION_FAULT");

    const verification = new Database(path, { readonly: true, fileMustExist: true });
    expect(verification.prepare("SELECT MAX(version) AS version FROM schema_migrations").get())
      .toEqual({ version: 14 });
    expect(verification.prepare("PRAGMA table_info(federation_actor_contexts)").all())
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ name: "service_ref" })]));
    verification.close();
    expect(existsSync(`${path}-journal`)).toBe(false);
  }, 30_000);

  it.each([14, 15, 16, 17, 18, 19] as const)(
    "rejects a non-exact V%d production migration schema before mutation",
    (version) => {
      const path = prepareDirectory();
      createFixture(path, version);
      const hostile = new Database(path, { fileMustExist: true });
      hostile.exec("CREATE VIEW permissive_migration_view AS SELECT version FROM schema_migrations");
      hostile.close();
      const before = readFileSync(path);
      const beforeState = statSync(path);

      expect(() => openWithIntent(path, { intent: "migrate-create-or-existing" }))
        .toThrow("GATEWAY_DATABASE_SCHEMA_INVALID");
      expect(readFileSync(path)).toEqual(before);
      const afterState = statSync(path);
      expect({ size: afterState.size, mtimeMs: afterState.mtimeMs })
        .toEqual({ size: beforeState.size, mtimeMs: beforeState.mtimeMs });
      expect(readdirSync(directory).filter((name) => name.startsWith("gateway.sqlite-")))
        .toEqual([]);
    },
    30_000
  );

  it.each(["wal", "shm", "journal"] as const)(
    "rejects a pre-existing %s sidecar without changing database bytes",
    (kind) => {
      const path = prepareDirectory();
      createFixture(path, 23);
      const before = readFileSync(path);
      writeFileSync(`${path}-${kind}`, "hostile-sidecar", { mode: 0o600 });
      expect(() => openWithIntent(path, { intent: "gateway-existing" }))
        .toThrow("GATEWAY_DATABASE_INVALID");
      expect(readFileSync(path)).toEqual(before);
    },
    30_000
  );

  it("rejects a recovery marker and invalid test-intent combinations", () => {
    const path = prepareDirectory();
    createFixture(path, 23);
    mkdirSync(join(directory, ".gateway.sqlite.wal-recovery"), { mode: 0o700 });
    expect(() => openWithIntent(path, { intent: "gateway-existing" }))
      .toThrow("GATEWAY_DATABASE_INVALID");
    expect(() => openWithIntent(path, {
      intent: "test-create-or-existing",
      simulate: "gateway-existing",
      migrationLimit: 14
    } as unknown as GatewayDatabaseOpenRequest)).toThrow("GATEWAY_DATABASE_INTENT_INVALID");
  });

  it("holds an independent database proof descriptor through inspection, writable open and lease", () => {
    const path = prepareDirectory();
    createFixture(path, 23);
    const observed = new Map<string, number>();

    const lease = openGatewayDatabase(
      path,
      { intent: "gateway-existing" },
      {
        checkpoint: (stage) => {
          if (stage !== "beforeMigrationCommit") {
            observed.set(stage, databaseDescriptorCount(path));
          }
        }
      }
    );

    expect(observed.get("afterReadonlyOpen")).toBeGreaterThanOrEqual(2);
    expect(observed.get("afterReadonlyValidation")).toBeGreaterThanOrEqual(2);
    expect(observed.get("afterWritableOpen")).toBeGreaterThanOrEqual(2);
    expect(observed.get("beforeReturn")).toBeGreaterThanOrEqual(2);
    expect(databaseDescriptorCount(path)).toBeGreaterThanOrEqual(2);
    lease.close();
    expect(databaseDescriptorCount(path)).toBe(0);
  });

  it.each(["path", "sidecar", "marker"] as const)(
    "closes every held descriptor across 50 readonly-to-writable %s transition failures",
    (failureKind) => {
      const path = prepareDirectory();
      createFixture(path, 23);
      const replacementPath = join(directory, "replacement.sqlite");
      const originalPath = join(directory, "original.sqlite");
      if (failureKind === "path") createFixture(replacementPath, 15);
      const initialBytes = readFileSync(path);
      const baseline = openFileCount();

      for (let attempt = 0; attempt < 50; attempt += 1) {
        const stages: string[] = [];
        try {
          expect(() => openGatewayDatabase(
            path,
            { intent: "gateway-existing" },
            {
              checkpoint: (stage) => {
                stages.push(stage);
                if (stage !== "afterReadonlyValidation") return;
                if (failureKind === "path") {
                  renameSync(path, originalPath);
                  renameSync(replacementPath, path);
                } else if (failureKind === "sidecar") {
                  writeFileSync(`${path}-wal`, "transition-sidecar", { mode: 0o600 });
                } else {
                  mkdirSync(join(directory, ".gateway.sqlite.wal-recovery"), { mode: 0o700 });
                }
              }
            }
          )).toThrow("GATEWAY_DATABASE_INVALID");
        } finally {
          if (failureKind === "path" && existsSync(originalPath)) {
            renameSync(path, replacementPath);
            renameSync(originalPath, path);
          }
          rmSync(`${path}-wal`, { force: true });
          rmSync(join(directory, ".gateway.sqlite.wal-recovery"), {
            recursive: true,
            force: true
          });
        }
        expect(stages).not.toContain("afterWritableOpen");
        expect(stages).not.toContain("beforeReturn");
        expect(openFileCount()).toBe(baseline);
      }

      expect(readFileSync(path)).toEqual(initialBytes);
      expect(databaseDescriptorCount(path)).toBe(0);
    },
    60_000
  );

  it("uses fixed production 1000:1000 ownership and test-only injected uid/gid expectations", () => {
    const path = prepareDirectory();
    createFixture(path, 23);
    const uid = process.getuid();
    const gid = process.getgid();
    const currentIds: DatabaseSecurityHooks = {
      expectedParentUid: uid,
      expectedParentGid: gid,
      expectedDatabaseUid: uid,
      expectedDatabaseGid: gid
    };

    const testLease = openGatewayDatabase(
      path,
      { intent: "test-create-or-existing", simulate: "gateway-existing" },
      currentIds
    );
    testLease.close();
    const beforeHostileAttempts = readFileSync(path);

    for (const hostile of [
      { ...currentIds, expectedParentUid: uid + 1 },
      { ...currentIds, expectedParentGid: gid + 1 },
      { ...currentIds, expectedDatabaseUid: uid + 1 },
      { ...currentIds, expectedDatabaseGid: gid + 1 },
      {
        expectedParentUid: 0,
        expectedParentGid: 0,
        expectedDatabaseUid: 0,
        expectedDatabaseGid: 0
      }
    ]) {
      expect(() => openGatewayDatabase(
        path,
        { intent: "test-create-or-existing", simulate: "gateway-existing" },
        hostile
      )).toThrow("GATEWAY_DATABASE_INVALID");
      expect(readFileSync(path)).toEqual(beforeHostileAttempts);
    }

    const production = openGatewayDatabase(
      path,
      { intent: "gateway-existing" },
      {
        expectedParentUid: uid + 1,
        expectedParentGid: gid + 1,
        expectedDatabaseUid: uid + 1,
        expectedDatabaseGid: gid + 1
      }
    );
    production.close();
    expect(readdirSync(directory).filter((name) => name.startsWith("gateway.sqlite-")))
      .toEqual([]);
  }, 60_000);

  it.each([
    ["V13", 13, false],
    ["altered V15", 15, true]
  ] as const)(
    "rejects a fresh-create proof-window replacement with %s without changing either inode",
    (_label, version, altered) => {
      const path = prepareDirectory();
      const replacementPath = join(directory, "replacement.sqlite");
      const createdPath = join(directory, "created.sqlite");
      createFixture(replacementPath, version);
      if (altered) {
        const replacement = new Database(replacementPath, { fileMustExist: true });
        replacement.exec("CREATE TABLE hostile_replacement(value TEXT)");
        replacement.close();
      }
      const replacementBytes = readFileSync(replacementPath);
      const replacementLedger = new Database(replacementPath, {
        readonly: true,
        fileMustExist: true
      });
      const ledgerBefore = replacementLedger.prepare(
        "SELECT version FROM schema_migrations ORDER BY version"
      ).all();
      replacementLedger.close();
      let createdBytes: Buffer | undefined;
      const stages: string[] = [];
      const baseline = openFileCount();

      expect(() => openGatewayDatabase(
        path,
        { intent: "migrate-create-or-existing" },
        {
          checkpoint: (stage) => {
            stages.push(stage);
            if (String(stage) !== "afterDatabaseCreate") return;
            renameSync(path, createdPath);
            renameSync(replacementPath, path);
            createdBytes = readFileSync(createdPath);
          }
        }
      )).toThrow("GATEWAY_DATABASE_INVALID");

      expect(createdBytes).toBeDefined();
      expect(readFileSync(createdPath)).toEqual(createdBytes);
      expect(readFileSync(path)).toEqual(replacementBytes);
      const replacementAfter = new Database(path, { readonly: true, fileMustExist: true });
      expect(replacementAfter.prepare(
        "SELECT version FROM schema_migrations ORDER BY version"
      ).all()).toEqual(ledgerBefore);
      replacementAfter.close();
      expect(stages).not.toContain("afterWritableOpen");
      expect(stages).not.toContain("beforeMigrationCommit");
      expect(stages).not.toContain("beforeReturn");
      expect(openFileCount()).toBe(baseline);
    },
    60_000
  );

  it("treats a create-time EEXIST race as existing and runs immutable validation", () => {
    const path = prepareDirectory();
    const replacementPath = join(directory, "replacement.sqlite");
    createFixture(replacementPath, 13);
    const before = readFileSync(replacementPath);
    const baseline = openFileCount();
    const stages: string[] = [];

    expect(() => openGatewayDatabase(
      path,
      { intent: "migrate-create-or-existing" },
      {
        checkpoint: (stage) => {
          stages.push(stage);
          if (String(stage) === "beforeDatabaseCreate") {
            renameSync(replacementPath, path);
          }
        }
      }
    )).toThrow("GATEWAY_DATABASE_SCHEMA_INVALID");

    expect(readFileSync(path)).toEqual(before);
    const verification = new Database(path, { readonly: true, fileMustExist: true });
    expect(verification.prepare("SELECT MAX(version) AS version FROM schema_migrations").get())
      .toEqual({ version: 13 });
    verification.close();
    expect(stages).not.toContain("afterWritableOpen");
    expect(stages).not.toContain("beforeMigrationCommit");
    expect(stages).not.toContain("beforeReturn");
    expect(openFileCount()).toBe(baseline);
  }, 60_000);
});
