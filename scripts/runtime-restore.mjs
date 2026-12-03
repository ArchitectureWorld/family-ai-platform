#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import {
  atomicWrite, copyInventory, die, fsyncTree, inventoryDigest, inventoryTree,
  parseArgs, readJson, requireAbsolute, requireRegular0600, requireSafeId,
  sealJson, sha256File, verifySidecar
} from "./runtime-release-lib.mjs";

import { requireConsumerLock, consumerStage, requireRestoreAdminObservation } from "./runtime-consumer-lock.mjs";
import { checkStopped as stopped } from "./runtime-stop-live.mjs";

const PREFIX = "RUNTIME_RESTORE_FAILED";

function persistParent(target) {
  const parent = dirname(target), expectedParent = statSync(parent);
  const parentFd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(parentFd), current = statSync(parent);
    if (opened.dev !== expectedParent.dev || opened.ino !== expectedParent.ino || current.dev !== opened.dev || current.ino !== opened.ino) throw new Error("RESTORE_PARENT_DRIFT");
    fsyncSync(parentFd);
  } finally { closeSync(parentFd); }
}

function sqlite(path, expectedSchema) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const version = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version;
    if (version !== expectedSchema || db.pragma("quick_check", { simple: true }) !== "ok" || db.pragma("foreign_key_check").length) throw new Error("RESTORED_SQLITE_INVALID");
  } finally { db.close(); }
}

function sealed(path, name) {
  requireRegular0600(path, name);
  verifySidecar(path, sha256File(path), name);
  return readJson(path, name);
}

async function main() {
  const recovery = ["--recovery-release-root", "--recovery-instance-output", "--materialization-receipt-output", "--guard-handoff-manifest-output"];
  const args = parseArgs(process.argv.slice(2), { required: ["--scope", "--phase", "--release-id", "--preflight", "--expected-preflight-sha256", "--stop-evidence", "--exchange-capability", "--snapshot", "--target-runtime-root", "--client-rollback-mode", "--receipt"], optional: ["--candidate-manifest", "--committed-exchange-receipt", ...recovery] });
  if (![["formal-production", "candidate-rollback"], ["formal-production", "restore-previous"], ["fixture-rehearsal", "candidate-rollback"], ["fixture-rehearsal", "restore-previous"]].some(([scope, phase]) => args["--scope"] === scope && args["--phase"] === phase)) throw new Error("SCOPE_PHASE_INVALID");
  if (args["--scope"] === "formal-production") throw new Error("FORMAL_WRITER_SCOPE_UNVERIFIED");
  if (args["--client-rollback-mode"] === "read-only-recovery") throw new Error("RECOVERY_REENTRY_UNSUPPORTED");
  const stage = consumerStage("restore");
  if (!["prepare", "commit"].includes(stage)) throw new Error("RUNTIME_LOCK_CONTEXT_INVALID");
  const admin = requireRestoreAdminObservation(stage);
  const targetDb = join(args["--target-runtime-root"], "data", "gateway.sqlite");
  const parkedDb = join(dirname(args["--target-runtime-root"]), `.parked-${args["--release-id"]}`, "data", "gateway.sqlite");
  const lock = requireConsumerLock("restore", stage, stage === "prepare" ? [targetDb] : [targetDb, parkedDb]);
  const releaseId = requireSafeId(args["--release-id"], "RELEASE_ID");
  const preflightPath = requireRegular0600(args["--preflight"], "PREFLIGHT");
  const preflightSha = verifySidecar(preflightPath, args["--expected-preflight-sha256"], "PREFLIGHT");
  const preflight = readJson(preflightPath, "PREFLIGHT");
  const evidence = sealed(args["--stop-evidence"], "STOP_EVIDENCE");
  const exchange = sealed(args["--exchange-capability"], "EXCHANGE_CAPABILITY");
  const snapshot = requireAbsolute(args["--snapshot"], "SNAPSHOT", { type: "dir", mode: 0o700 });
  const snapshotManifestPath = join(snapshot, "manifest.json");
  const snapshotManifest = sealed(snapshotManifestPath, "SNAPSHOT_MANIFEST");
  if ((snapshotManifest.manifestKind === "runtime-snapshot-v2" || snapshotManifest.adminBarrierExclusions) && !admin) throw new Error("ADMIN_SNAPSHOT_RESTORE_NOT_IMPLEMENTED");
  if (admin) admin.snapshot(snapshotManifest, join(snapshot, "payload", "runtime"));
  if (snapshotManifest.rollbackClientRequired === true) throw new Error("RECOVERY_REENTRY_UNSUPPORTED");
  const target = requireAbsolute(args["--target-runtime-root"], "TARGET_RUNTIME_ROOT", { type: "dir", mode: 0o700 });
  const receiptExists = admin && stage === "commit" && existsSync(args["--receipt"]);
  const receipt = receiptExists ? requireRegular0600(args["--receipt"], "RECEIPT") : requireAbsolute(args["--receipt"], "RECEIPT", { exists: false });
  if (preflight.scope !== args["--scope"] || preflight.releaseId !== releaseId || evidence.scope !== args["--scope"] || evidence.phase !== args["--phase"] || evidence.releaseId !== releaseId || evidence.expectedPreflightSha256 !== preflightSha || snapshotManifest.releaseId !== releaseId || snapshotManifest.expectedPreflightSha256 !== preflightSha) throw new Error("RESTORE_AUTHORITY_MISMATCH");
  if (target !== preflight.runtime.root || statSync(dirname(target)).dev !== exchange.targetParentDevice || exchange.probeResult !== "exchanged-and-restored") throw new Error("RESTORE_TARGET_MISMATCH");
  const helper = requireAbsolute(exchange.helperPath, "EXCHANGE_HELPER", { type: "file" });
  if (admin && (admin.authority.operationId !== releaseId || admin.authority.targetRoot !== target || admin.authority.receiptPath !== receipt || admin.authority.preflightSha256 !== preflightSha || admin.authority.snapshotSha256 !== sha256File(snapshotManifestPath) || admin.authority.helperSha256 !== exchange.helperSha256 || admin.authority.runtimeInventorySha256 !== snapshotManifest.runtimeInventorySha256)) throw new Error("ADMIN_RESTORE_AUTHORITY_MISMATCH");
  if (sha256File(helper) !== exchange.helperSha256) throw new Error("EXCHANGE_HELPER_DRIFT");
  const mode = args["--client-rollback-mode"];
  if (mode === "previous-native") {
    if (recovery.some(key => args[key])) throw new Error("RECOVERY_ARGUMENTS_FORBIDDEN");
  } else if (mode === "read-only-recovery") {
    if (recovery.some(key => !args[key])) throw new Error("RECOVERY_ARGUMENTS_REQUIRED");
  } else throw new Error("CLIENT_ROLLBACK_MODE_INVALID");
  let recoveryInputs = null;
  if (mode === "read-only-recovery") {
    const releaseRoot = requireAbsolute(args["--recovery-release-root"], "RECOVERY_RELEASE_ROOT", { type: "dir", mode: 0o700 });
    const bundle = requireAbsolute(join(snapshot, "payload", "rollback", "rollback_client_bundle.tar"), "SNAPSHOT_ROLLBACK_BUNDLE", { type: "file" });
    const template = requireAbsolute(join(snapshot, "payload", "rollback", "rollback_recovery_template.json"), "SNAPSHOT_RECOVERY_TEMPLATE", { type: "file" });
    const bundleSha = snapshotManifest.rollbackAssets?.rollback_client_bundle?.sha256;
    if (!/^[0-9a-f]{64}$/.test(bundleSha ?? "") || sha256File(bundle) !== bundleSha || sha256File(template) !== snapshotManifest.rollbackAssets?.rollback_recovery_template?.sha256) throw new Error("SNAPSHOT_RECOVERY_ASSET_DRIFT");
    if (existsSync(args["--recovery-instance-output"]) || existsSync(args["--materialization-receipt-output"]) || existsSync(args["--guard-handoff-manifest-output"])) throw new Error("RECOVERY_OUTPUT_MUST_BE_NEW");
    recoveryInputs = { releaseRoot, bundle, template, bundleSha };
  }
  let candidate = null;
  if (args["--phase"] === "candidate-rollback") {
    if (!args["--candidate-manifest"] || !args["--committed-exchange-receipt"]) throw new Error("CANDIDATE_EXCHANGE_EVIDENCE_REQUIRED");
    candidate = sealed(args["--candidate-manifest"], "CANDIDATE_MANIFEST");
    const committed = sealed(args["--committed-exchange-receipt"], "COMMITTED_EXCHANGE_RECEIPT");
    if (candidate.releaseId !== releaseId || committed.releaseId !== releaseId || committed.direction !== "candidate-activated") throw new Error("CANDIDATE_EXCHANGE_EVIDENCE_INVALID");
  } else if (args["--candidate-manifest"] || args["--committed-exchange-receipt"]) throw new Error("CANDIDATE_EXCHANGE_EVIDENCE_FORBIDDEN");
  stopped(evidence, true);
  const source = requireAbsolute(join(snapshot, "payload", "runtime"), "SNAPSHOT_RUNTIME", { type: "dir" });
  const sourceInventory = inventoryTree(source);
  if (inventoryDigest(sourceInventory) !== snapshotManifest.runtimeInventorySha256) throw new Error("SNAPSHOT_RUNTIME_DRIFT");
  const parked = join(dirname(target), `.parked-${releaseId}`);
  const intentPath = `${receipt}.intent.json`;
  let intent;
  let exchangeCommitted = false;
  if (existsSync(parked) || existsSync(intentPath)) {
    if (!existsSync(parked) || !existsSync(intentPath)) throw new Error("RESTORE_INCOMPLETE_STATE_INVALID");
    requireAbsolute(parked, "PARKED_RUNTIME", { type: "dir", mode: 0o700 });
    intent = sealed(intentPath, "EXCHANGE_INTENT");
    if (intent.releaseId !== releaseId || intent.snapshotManifestSha256 !== sha256File(snapshotManifestPath) || intent.helperSha256 !== exchange.helperSha256) throw new Error("RESTORE_INTENT_AUTHORITY_MISMATCH");
    if (intent.formatVersion !== 2 || intent.manifestKind !== "runtime-exchange-intent-v2" || intent.targetBasename !== basename(target) || intent.parkedBasename !== basename(parked)) throw new Error("RESTORE_INTENT_FORMAT_UNSUPPORTED");
    const targetStat = statSync(target), parkedStat = statSync(parked);
    const targetInode = targetStat.ino;
    const parkedInode = statSync(parked).ino;
    if (targetStat.dev === intent.restoredBeforeDevice && parkedStat.dev === intent.targetBeforeDevice && targetInode === intent.restoredBeforeInode && parkedInode === intent.targetBeforeInode) exchangeCommitted = true;
    else if (targetStat.dev !== intent.targetBeforeDevice || parkedStat.dev !== intent.restoredBeforeDevice || targetInode !== intent.targetBeforeInode || parkedInode !== intent.restoredBeforeInode) throw new Error("RESTORE_INTENT_INODE_AMBIGUOUS");
  } else {
    if (stage !== "prepare") throw new Error("RESTORE_PREPARE_REQUIRED");
    if (candidate && candidate.runtimeInode !== statSync(target).ino) throw new Error("CANDIDATE_EXCHANGE_EVIDENCE_INVALID");
    lock.validate();
  admin?.validate();
    requireAbsolute(parked, "PARKED_RUNTIME", { exists: false });
    copyInventory(source, parked, sourceInventory);
    chmodSync(parked, 0o700);
    fsyncTree(parked);
    persistParent(parked);
    intent = { manifestKind: "runtime-exchange-intent-v2", formatVersion: 2, releaseId, direction: "restore-previous", targetBasename: basename(target), parkedBasename: basename(parked), targetBeforeDevice: statSync(target).dev, restoredBeforeDevice: statSync(parked).dev, targetBeforeInode: statSync(target).ino, restoredBeforeInode: statSync(parked).ino, snapshotManifestSha256: sha256File(snapshotManifestPath), helperSha256: exchange.helperSha256 };
    sealJson(intentPath, intent);
  }
  if (candidate && candidate.runtimeInode !== intent.targetBeforeInode) throw new Error("CANDIDATE_EXCHANGE_EVIDENCE_INVALID");
  lock.validate();
  admin?.validate();
  if (stage === "prepare") {
    if (admin) process.stdout.write(`${JSON.stringify({ prepared: true, intentSha256: sha256File(intentPath), operationDigest: admin.operationDigest })}\n`);
    return;
  }
  const restored = exchangeCommitted ? target : parked;
  if (inventoryDigest(admin ? admin.filtered(restored, inventoryTree(restored)) : inventoryTree(restored)) !== snapshotManifest.runtimeInventorySha256) throw new Error("RESTORE_COPY_DRIFT");
  sqlite(join(restored, "data", "gateway.sqlite"), snapshotManifest.schemaVersion);
  let paths = [targetDb, parkedDb];
  if (!exchangeCommitted) {
    stopped(evidence);
    lock.validate();
  admin?.validate();
    execFileSync(helper, [target, parked], { stdio: admin ? admin.stdio(lock.stdio(["ignore", "ignore", "pipe"])) : lock.stdio(["ignore", "ignore", "pipe"]) });
    paths = [parkedDb, targetDb];
  }
  lock.validate(paths);
  admin?.validate();
  if (statSync(target).dev !== intent.restoredBeforeDevice || statSync(parked).dev !== intent.targetBeforeDevice || statSync(target).ino !== intent.restoredBeforeInode || statSync(parked).ino !== intent.targetBeforeInode) throw new Error("RESTORE_EXCHANGE_INODE_MISMATCH");
  // Persist the exchange independently of where the receipt is located.
  persistParent(target);
  sqlite(join(target, "data", "gateway.sqlite"), snapshotManifest.schemaVersion);
  let handoffSha = null;
  if (mode === "read-only-recovery") {
    const { releaseRoot, bundle, template: templatePath, bundleSha } = recoveryInputs;
    execFileSync("node", [join(dirname(new URL(import.meta.url).pathname), "runtime-rollback-assets.mjs"), "materialize", "--bundle", bundle, "--expected-bundle-sha256", bundleSha, "--release-root", releaseRoot, "--receipt", args["--materialization-receipt-output"]], { stdio: admin ? admin.stdio(lock.stdio(["ignore", "ignore", "pipe"])) : lock.stdio(["ignore", "ignore", "pipe"]) });
    const template = JSON.stringify(readJson(templatePath, "RECOVERY_TEMPLATE"));
    if ((template.match(/\$\{RECOVERY_ASSET_DIR\}/g) ?? []).length !== 1) throw new Error("RECOVERY_TEMPLATE_TOKEN_INVALID");
    const materialized = join(releaseRoot, "recovery", bundleSha);
    const instanceOutput = requireAbsolute(args["--recovery-instance-output"], "RECOVERY_INSTANCE_OUTPUT", { exists: false });
    mkdirSync(instanceOutput, { mode: 0o700 });
    atomicWrite(join(instanceOutput, "instance.json"), Buffer.from(`${template.replace('${RECOVERY_ASSET_DIR}', materialized)}\n`), 0o600);
    const handoff = requireAbsolute(args["--guard-handoff-manifest-output"], "GUARD_HANDOFF", { exists: false });
    handoffSha = sealJson(handoff, { manifestKind: "rollback-guard-handoff-v1", formatVersion: 1, releaseId, snapshotManifestSha256: sha256File(snapshotManifestPath), materializationReceiptSha256: sha256File(args["--materialization-receipt-output"]), instanceSha256: sha256File(join(instanceOutput, "instance.json")), guardImageId: snapshotManifest.rollbackAssets?.rollback_guard_image_id });
  }
  stopped(evidence);
  const value = { manifestKind: "runtime-restore-receipt-v1", formatVersion: 1, createdAt: new Date().toISOString(), releaseId, scope: args["--scope"], phase: args["--phase"], clientRollbackMode: mode, snapshotManifestSha256: sha256File(snapshotManifestPath), preflightSha256: preflightSha, stopEvidenceSha256: sha256File(args["--stop-evidence"]), exchangeCapabilitySha256: sha256File(args["--exchange-capability"]), exchangeIntentSha256: sha256File(intentPath), restoredRuntimeInode: statSync(target).ino, parkedRuntimeInode: statSync(parked).ino, runtimeInventorySha256: inventoryDigest(admin ? admin.filtered(target, inventoryTree(target)) : inventoryTree(target)), ...(admin ? { adminRestoreOperationDigest: admin.operationDigest } : {}), guardHandoffManifestSha256: handoffSha };
  lock.validate(paths);
  admin?.validate();
  let receiptSha;
  if (receiptExists) {
    const previous = sealed(receipt, "EXISTING_RESTORE_RECEIPT");
    if (JSON.stringify(Object.keys(previous).sort()) !== JSON.stringify(Object.keys(value).sort()) || Object.entries(value).some(([key,item]) => key !== "createdAt" && JSON.stringify(previous[key]) !== JSON.stringify(item)) || !Number.isFinite(Date.parse(previous.createdAt))) throw new Error("EXISTING_RECEIPT_MISMATCH");
    receiptSha = sha256File(receipt);
  } else receiptSha = sealJson(receipt, value);
  process.stdout.write(admin ? `${JSON.stringify({ receiptSha256: receiptSha, operationDigest: admin.operationDigest, exchangeIntentSha256: sha256File(intentPath) })}\n` : `${receiptSha}\n`);
}

main().catch(error => die(PREFIX, error));
