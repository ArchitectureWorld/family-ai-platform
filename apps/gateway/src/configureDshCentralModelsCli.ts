// Explicitly reconstructed from retained 153266f JS and declarations; not original source.
import type {DatabaseSync as SqliteDatabase} from 'node:sqlite';
import type {CentralMember} from './dshCentralModels.js';
import { constants, openSync, closeSync, lstatSync, fstatSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { requireInheritedGatewayDatabaseLock } from './databaseLock.js';
import { validateImmutableGatewayV23Database } from './databaseSecurity.js';
import { DshCentralModels, loadDshCentralRuntimeConfiguration, centralUpdateSchema } from './dshCentralModels.js';
import { GatewayDomainError } from './service.js';
function invalid():never { throw Error('DSH_CENTRAL_OPERATOR_ARGUMENTS_INVALID'); }
function parse(argv:readonly string[]) { const values = new Map<string,string>(), people:string[] = []; let apply = false, enabled; for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (key === '--apply') {
        if (apply)
            invalid();
        apply = true;
        continue;
    }
    if (key === '--enable' || key === '--disable') {
        if (enabled !== undefined)
            invalid();
        enabled = key === '--enable';
        continue;
    }
    if (!['--database', '--runtime-config', '--expected-revision', '--person-ref'].includes(key))
        invalid();
    const value = argv[++i];
    if (!value || value.startsWith('--'))
        invalid();
    if (key === '--person-ref')
        people.push(value);
    else {
        if (values.has(key))
            invalid();
        values.set(key, value);
    }
} const databasePath = values.get('--database'), runtimeConfig = values.get('--runtime-config'), revision = values.get('--expected-revision'); if (!databasePath || !runtimeConfig || revision === undefined || !/^(0|[1-9][0-9]*)$/.test(revision) || enabled === undefined)
    invalid(); for (const path of [databasePath, runtimeConfig])
    if (!isAbsolute(path) || resolve(path) !== path)
        invalid(); const command = centralUpdateSchema.safeParse({ expectedRevision: Number(revision), enabled, personRefs: people }); if (!command.success || new Set(people).size !== people.length)
    invalid(); return { databasePath: databasePath, runtimeConfig: runtimeConfig, command: command.data, apply }; }
function sidecars(path:string) { for (const suffix of ['-wal', '-shm', '-journal'])
    if (existsSync(path + suffix))
        throw Error('DSH_CENTRAL_OPERATOR_DATABASE_NOT_COLD'); }
/** Operator-only metadata change. Requires the existing provision lease and a cold
 * canonical V23 database. No session impersonation, migration, checkpoint or DB writes. */
export function runDshCentralModelsOperator(argv:readonly string[]) {
    const input = parse(argv);
    const lock = requireInheritedGatewayDatabaseLock({ role: 'provision', databasePath: input.databasePath });
    let parentFd:number|undefined, proofFd:number|undefined;
    let db:SqliteDatabase|undefined;
    try {
        lock.assertHeld();
        const protectedPaths = new Set([input.databasePath, ...['-wal', '-shm', '-journal'].map(s => input.databasePath + s), join(dirname(input.databasePath), '.family-ai-gateway.lock')]);
        if (protectedPaths.has(input.runtimeConfig))
            throw Error('DSH_CENTRAL_OPERATOR_ARGUMENTS_INVALID');
        const config = loadDshCentralRuntimeConfiguration(input.runtimeConfig);
        if ([config.metadataPath, config.metadataPath + '.lock', config.socketPath].some(p => protectedPaths.has(p)))
            throw Error('DSH_CENTRAL_OPERATOR_ARGUMENTS_INVALID');
        parentFd = openSync(dirname(input.databasePath), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        proofFd = openSync(input.databasePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const parent = fstatSync(parentFd, { bigint: true }), file = fstatSync(proofFd!, { bigint: true });
        const bound = () => { lock.assertHeld(); sidecars(input.databasePath); const live = lstatSync(input.databasePath, { bigint: true }), proof = fstatSync(proofFd!, { bigint: true }), dir = lstatSync(dirname(input.databasePath), { bigint: true }); if (realpathSync(input.databasePath) !== input.databasePath || dir.dev !== parent.dev || dir.ino !== parent.ino || [live, proof].some(s => s.dev !== file.dev || s.ino !== file.ino || s.size !== file.size || s.mtimeNs !== file.mtimeNs || s.ctimeNs !== file.ctimeNs))
            throw Error('DSH_CENTRAL_OPERATOR_DATABASE_CHANGED'); };
        bound();
        validateImmutableGatewayV23Database({ databasePath: input.databasePath, parentProofFd: parentFd, databaseProofFd: proofFd, expectedParentIdentity: parent, expectedDatabaseIdentity: file });
        bound();
        const matchingDescriptors = () => readdirSync('/proc/self/fd').map(Number).filter(fd => { try {
            const s = fstatSync(fd, { bigint: true });
            return s.dev === file.dev && s.ino === file.ino;
        }
        catch {
            return false;
        } });
        const before = new Set(matchingDescriptors());
        const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
        db = new DatabaseSync(pathToFileURL(input.databasePath).href + '?immutable=1', { readOnly: true });
        const connectionFds = matchingDescriptors().filter(fd => !before.has(fd));
        if (connectionFds.length !== 1)
            throw Error('DSH_CENTRAL_OPERATOR_DATABASE_CHANGED');
        const check = () => { bound(); const s = fstatSync(connectionFds[0]!, { bigint: true }); if (s.dev !== file.dev || s.ino !== file.ino)
            throw Error('DSH_CENTRAL_OPERATOR_DATABASE_CHANGED'); };
        check();
        const list = () => db!.prepare("SELECT p.person_ref AS personRef,p.display_name AS displayName,fm.family_role AS familyRole FROM persons p JOIN family_memberships fm ON fm.person_ref=p.person_ref JOIN families f ON f.family_ref=fm.family_ref WHERE fm.family_ref=? AND f.status='active' AND p.status='active' AND fm.status='active'").all(config.familyRef) as unknown as CentralMember[];
        const store = new DshCentralModels(config, list), view = store.view(config.familyRef);
        if (view.revision !== input.command.expectedRevision)
            throw new GatewayDomainError('DSH_MODELS_CONFLICT', 409, 'conflict', false, '配置已变化，请刷新核对后再保存。');
        for (const personRef of input.command.personRefs) {
            const binding = config.bindings.find(b => b.subject.personRef === personRef);
            if (!binding || config.legacyDshBindings.some(b => b.personRef === personRef) || !list().some(m => m.personRef === personRef && m.familyRole !== 'owner'))
                throw Error('DSH_CENTRAL_OPERATOR_MEMBER_INVALID');
            const s = binding.subject;
            const ready = db.prepare(`SELECT 1 FROM assistant_assignments aa JOIN agent_runtime_bindings rb ON rb.agent_ref=aa.agent_ref AND rb.provider_profile_ref=aa.provider_profile_ref JOIN provider_profiles pp ON pp.provider_profile_ref=rb.provider_profile_ref JOIN federation_services fs ON fs.service_ref=? WHERE aa.person_ref=? AND aa.agent_ref=? AND aa.provider_profile_ref=? AND aa.status='active' AND aa.is_default=0 AND rb.status='active' AND pp.provider_kind='dsh' AND fs.product='canvas' AND fs.status='active' AND fs.revoked_at IS NULL`).get(s.serviceRef, personRef, s.agentRef, binding.providerProfileRef);
            const conflict = db.prepare(`SELECT 1 FROM assistant_assignments WHERE (agent_ref=? OR provider_profile_ref=?) AND (agent_ref<>? OR person_ref<>? OR provider_profile_ref<>? OR (status='active' AND is_default<>0)) LIMIT 1`).get(s.agentRef, binding.providerProfileRef, s.agentRef, personRef, binding.providerProfileRef);
            const alias = db.prepare('SELECT 1 FROM agent_runtime_bindings WHERE provider_profile_ref=? AND agent_ref<>? LIMIT 1').get(binding.providerProfileRef, s.agentRef);
            if (!ready || conflict || alias)
                throw Error('DSH_CENTRAL_OPERATOR_MEMBER_MOUNT_INVALID');
        }
        check();
        const result = input.apply ? store.update(config.familyRef, input.command) : view;
        check();
        return { status: input.apply ? 'applied' : 'preflight', operator: 'protected-provision-cli', familyRef: config.familyRef, expectedRevision: input.command.expectedRevision, revision: result.revision, enabled: input.command.enabled, personRefs: input.command.personRefs, routeRef: result.source.routeRef, billingRef: result.source.billingRef, databaseReadOnly: true };
    }
    finally {
        db?.close();
        if (proofFd !== undefined)
            closeSync(proofFd);
        if (parentFd !== undefined)
            closeSync(parentFd);
        lock.close();
    }
}
function main() { process.umask(0o077); try {
    if (process.argv.length === 3 && process.argv[2] === '--help') {
        process.stdout.write('Offline operator CLI; inherited provision database lock and cold V23 database required. Defaults to preflight. --database PATH --runtime-config PATH --expected-revision N [--person-ref REF ...] --enable|--disable [--apply]\n');
        return;
    }
    process.stdout.write(JSON.stringify(runDshCentralModelsOperator(process.argv.slice(2))) + '\n');
}
catch (e) {
    const code = e instanceof GatewayDomainError ? e.code : e instanceof Error && /^(GATEWAY_DATABASE_[A-Z_]+|DSH_CENTRAL_OPERATOR_[A-Z_]+)$/.test(e.message) ? e.message : 'DSH_CENTRAL_OPERATOR_FAILED';
    process.stderr.write(code + '\n');
    process.exitCode = 1;
} }
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
    main();
