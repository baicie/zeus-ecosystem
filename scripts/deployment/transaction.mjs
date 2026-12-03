/**
 * Stage 2 deployment transaction.
 *
 * The transaction is explicit so that a failed deployment never leaves the
 * host in a half-replaced state:
 *
 *   lock → verify artifact → snapshot → database preflight → backup →
 *   stop/rename the previous containers → compose up → health → acceptance →
 *   keep running, or roll back the containers and the database snapshot.
 *
 * Production never runs `compose down` on success and never deletes a data
 * directory. Local integration runs an isolated Compose project and removes
 * only its own containers, volumes and data directories. Fault injection is
 * environment-driven and always exercises the real rollback path.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyProvenance } from './build-info.mjs';
import { advanceJournal, createJournal, listJournals, markRecoveryRequired, sha256FileOrUndefined, sha256Text, transactionDirectory, writeBackupsManifest, writeJsonAtomic, writePreviousState } from './journal.mjs';
import { runDeploymentAcceptance } from './acceptance.mjs';
import { createAiDeploymentEnvironment } from './ai-environment.mjs';
import { createOnlineManifest, readLayout, resolveTrustedDeploymentFile, sha256File, validateLayout, verifyLayoutDigest, } from './layout.mjs';
import { restoreWorkspaceArchive, } from './workspace-restore.mjs';
import { actionFor, inspectStack } from './service-state.mjs';
import { reachCheckpoint, checkpointEnabled } from './checkpoints.mjs';
import { nginxContractOf, playgroundComposeFiles } from './playground-nginx-contract.mjs';
import {
    assertComposeServicesMatchScope,
    assertPreviousStateInScope,
    buildDeploymentScope,
    scopeOwnsContainer,
    scopeOwnsKey,
    scopedLayout,
} from './deployment-scope.mjs';
import { DECISIONS, mutate, ownershipOf } from './mutation-guard.mjs';
export const TRANSACTION_REPORT_SCHEMA = 'zeus.deployment-transaction/v1';
/**
 * The topology a local integration run pretends to have.
 *
 * It is not a production topology and nothing reads it as one: a local run's
 * compose file is the one it renders itself, and its project is a tmp-named
 * one. What it supplies is the four services and their transaction keys, so the
 * same scope code path runs locally and in production — a local pass is
 * evidence about the scope logic rather than about a different branch.
 */
const LOCAL_TOPOLOGY = Object.freeze({
    units: {
        'full-stack': {
            products: ['playground', 'admin', 'ai-host', 'ai-workbench'],
            composeProject: 'local',
            composeFile: 'local',
            services: ['playground', 'admin', 'ai-host', 'ai-workbench'],
            startOrder: ['playground', 'admin', 'ai-host', 'ai-workbench'],
            stopOrder: ['ai-workbench', 'ai-host', 'admin', 'playground'],
            dataDirectories: [],
            expectedPorts: [],
            legacyAdoption: false,
            stateful: true,
        },
    },
});
function localScopeProducts(options) {
    return Object.entries(options.images ?? {}).map(([key]) =>
        key === 'workbench' ? 'ai-workbench' : key === 'aiHost' ? 'ai-host' : key,
    );
}
const SHA_PATTERN = /^sha256:[0-9a-f]{64}$/i;
const SAFE_PASSWORD = /^[\x20-\x7e]{12,200}$/;

/**
 * The checkpoint request, with the one opt-in only the isolation stage sets.
 *
 * A production transaction never carries `allowIsolationCheckpoints`; the
 * checkpoint module still refuses a non-local mode unless it is explicitly
 * true, and `stageProduction` refuses `ZEUS_TEST_CHECKPOINTS` before anything
 * else runs.
 */
function checkpointOptions(options) {
    return {
        mode: options.mode,
        allowIsolation: options.allowIsolationCheckpoints === true,
    };
}
export async function runDeploymentTransaction(options) {
    const startedAt = new Date().toISOString();
    const composeDigest = sha256File(options.composeFile);
    const imageDigests = Object.fromEntries(Object.entries(options.images).map(([key, image]) => [
        key,
        image.imageDigest,
    ]));
    const deployId = `${options.coreCommit.slice(0, 12)}-${options.uiCommit.slice(0, 12)}-${Date.now()}`;
    options.deployId = deployId;
    const reportBase = {
        schema: TRANSACTION_REPORT_SCHEMA,
        mode: options.mode,
        deployId,
        coreCommit: options.coreCommit,
        uiCommit: options.uiCommit,
        startedAt,
        composeDigest,
        projectName: options.projectName,
        images: imageDigests,
    };
    assertSafeStateDirectory(options);
    fs.mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    const lock = acquireDeploymentLock(options.stateDir);
    /*
     * A new deployment must not start on top of an unfinished one.
     *
     * The lock stops two processes at the same instant; this stops a second
     * deployment starting after a crash left a transaction at `SWITCHING`. Both
     * would write to the same containers, and the survivor would be whichever
     * ran second — with a previous-state record that describes neither.
     *
     * The answer is `recover` first. `--abandon-journal` exists for the case
     * where an operator has already cleaned up by hand and needs the record
     * gone; it is explicit because guessing wrong here loses the only map back.
     */
    /*
     * Tracks whether the journal exists yet, so the failure path does not try
     * to advance a record that was never created — a failure during
     * verification has nothing to roll back and no journal to update.
     */
    const journalState = { active: false, deployId: deployId, candidateId: undefined };
    let report;
    try {
        assertNoUnfinishedTransaction(options);
        /*
         * Everything that reads the host to decide what this deployment may
         * replace belongs under the same lock as the replacement.
         *
         * The production stage used to capture its Previous Snapshot before
         * calling this function. The lock was taken here, afterwards, so a
         * second deployment could change a container between the snapshot and
         * the first mutation. The admission state had the same gap. Both now
         * run after the lock and before the runtime is built.
         */
        const prepared = options.prepareDeployment?.({
            deployId,
            stateDir: options.stateDir,
            options,
        });
        if (prepared?.previousSnapshot) {
            options.previousSnapshot = prepared.previousSnapshot;
        }
        const runtime = createRuntimeConfiguration(options);
        const layout = runtime.layout;
        /*
         * ## The scope is built before anything else can be
         *
         * On 2026-12-01 this transaction was asked to deploy the Playground —
         * one product, one service — and stopped all four production
         * containers. The scope existed (`options.transactionServices`) and was
         * read by exactly one function, the reverse plan check. Everything that
         * actually moved something read the whole layout instead.
         *
         * So it is built here, once, from the approved unit and the measured
         * topology, and every mutating path below reads `scope` rather than
         * `layout`. `layout` stays available for the readers that describe the
         * host — port ownership, Caddy upstreams, topology drift — because
         * those questions are about the host and not about this deployment.
         */
        /*
         * A local integration run has no approved plan and no production
         * topology: it deploys four products onto a project it creates itself.
         * That is `full-stack` by definition, and its single compose file is
         * the one the caller passed. Nothing about a local run can be confused
         * with a production unit, because the mode is part of the transaction
         * and production is the only mode that reads a topology.
         */
        const scope = buildDeploymentScope({
            unit: options.deploymentUnit ?? (options.mode === 'local' ? 'full-stack' : undefined),
            topology: options.topology ?? LOCAL_TOPOLOGY,
            layout,
            products: options.products ?? localScopeProducts(options),
            /*
             * The project name the caller runs under, for the shapes that may
             * choose one. A production unit's name comes from the topology and
             * this is ignored; the full-stack shape accepts it so a simulation
             * can run under a run-scoped project.
             */
            projectName: options.projectName,
        });
        /*
         * A unit with an image it does not publish, or no image for one it
         * does, is not a deployment this engine knows how to perform. Checked
         * against the scope's transaction keys, which is the vocabulary the
         * images are keyed by.
         */
        for (const key of scope.transactionKeys) {
            if (!options.images?.[key]) {
                throw new Error(`the ${scope.deploymentUnit} unit runs ${key} and no candidate image was supplied for it`);
            }
        }
        for (const key of Object.keys(options.images ?? {})) {
            if (!scopeOwnsKey(scope, key)) {
                throw new Error(`a candidate image was supplied for ${key}, which the ${scope.deploymentUnit} unit does not run`);
            }
        }
        const scoped = scopedLayout(layout, scope);
        reportBase.deploymentUnit = scope.deploymentUnit;
        reportBase.scopeSha256 = scope.scopeSha256;
        reportBase.scope = {
            products: [...scope.products],
            transactionKeys: [...scope.transactionKeys],
            composeProject: scope.composeProject,
            services: [...scope.services],
        };
        const audit = createMutationAudit(options, scope);
        const layoutDigest = options.layoutFile
            ? sha256File(options.layoutFile)
            : undefined;
        for (const [key, image] of Object.entries(options.images)) {
            if (!SHA_PATTERN.test(image.imageDigest)) {
                throw new Error(`candidate image ${key} has an invalid image digest`);
            }
        }
        if (options.mode === 'online' &&
            options.productionEnvFile &&
            options.layoutFile &&
            options.layoutSha256) {
            verifyLayoutDigest(options.layoutFile, options.layoutSha256);
        }
        const previous = capturePreviousState(scoped, options);
        /*
         * A record that names services outside the scope is refused here, not
         * repaired later.
         *
         * The accident's previous-state described four containers for a
         * one-container deployment, because `capturePreviousState` walked the
         * layout. Fixing the capture fixes today's writes; this check is what
         * catches a record written by an older build, or by a version of this
         * file that is one commit behind.
         */
        assertPreviousStateInScope(scope, previous);
        /*
         * The plan's expected current images must be what is actually running.
         *
         * Between approval and execution the host can change — an unrelated
         * deployment, a manual `docker run`, a rollback from another incident.
         * Without this check the plan would be applied to a machine it was not
         * approved against, and its rollback target would be an image that is
         * not the one it recorded.
         *
         * `PLAN_STALE` is its own outcome: the plan is not wrong, it is out of
         * date, and the operator needs to look and produce a new one rather
         * than see a generic failure.
         */
        // A replay of this exact committed plan has already matched its receipt and live containers.
        // The approved "previous" images describe the original switch, before these containers existed.
        if (!prepared?.alreadyCommitted) assertPlanIsCurrent(options, layout, previous);
        /*
         * Both read the *scoped* layout.
         *
         * A port check over the global layout asks whether another product's
         * service holds a port this deployment was never going to publish —
         * and on a host running three projects, it always does.
         */
        assertPortOwnership(scoped, previous);
        assertCaddyUpstreams(scoped);
        /*
         * ## A production deployment pulls; a local one loads
         *
         * The local path produces `docker save` archives and loads them, which
         * pins the bytes against a tag that could move between capture and
         * `compose up`. Production has no archive: it names a registry digest,
         * and a digest cannot move. Demanding an archive there refused a
         * deployment whose images were already pulled and verified by
         * `verifyPublishedArtifact`.
         *
         * What production checks instead is that each digest is present in the
         * daemon — the operation a rollback would rely on — which is the same
         * claim the archive check makes, against a stronger reference.
         */
        if (options.mode === 'online') {
            assertImagesPresent(options.images);
        }
        else {
            loadAndVerifyImages(options.images);
        }
        preflightAdminDatabase(previous, layout);
        preflightAiDatabase(previous, layout);
        /*
         * The journal starts here, once the candidate and the topology have
         * been verified and the previous stack has been read.
         *
         * `candidateId` is derived from the inputs, not from the clock: two
         * runs of the same tree with the same images produce the same id, so a
         * recovery can refuse a journal that does not describe what it is
         * being asked to recover. The deploy id keeps the timestamp, because
         * it names a *run*.
         */
        journalState.deployId = deployId;
        journalState.candidateId = sha256Text(
            [
                options.coreCommit,
                options.uiCommit,
                layoutDigest ?? '',
                composeDigest,
                ...Object.entries(imageDigests)
                    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
                    .map(([key, digest]) => `${key}=${digest}`),
            ].join('\n'),
        );
        /*
         * ## The report carries the candidate this transaction ran
         *
         * The journal derives its candidate from what the run resolved — the
         * core and ui commits, the layout digest, the compose digest and the
         * image set. An approved plan carries a different value, computed by
         * `candidateIdentity` from the release pair, the lockfile and the
         * images, and the two are not the same number.
         *
         * The adoption record is a fact about production and must name the
         * candidate production is running. It read the plan's value, so every
         * `adopted.json` named a candidate no journal had recorded — a record
         * that cannot be matched to the transaction that produced it.
         */
        reportBase.candidateId = journalState.candidateId;
        // A verified no-op must not open a second journal for the running deployment.
        if (prepared?.alreadyCommitted || (!options.captureAdoption && isAlreadyDeployed(options, layout, previous))) {
            const acceptanceManifestFile = writeAcceptanceManifest(options, layout, runtime.envFile);
            const acceptance = await runAcceptance(options, layout, acceptanceManifestFile, 'already-deployed', runtime);
            report = {
                ...reportBase,
                finishedAt: new Date().toISOString(),
                status: 'ALREADY_DEPLOYED',
                ...(prepared?.alreadyCommitted ? { committedDeployId: prepared.alreadyCommitted } : {}),
                layoutDigest,
                previous: summarizePrevious(previous),
                acceptance,
            };
            writeTransactionReport(options, report);
            console.log('STAGE2_ALREADY_DEPLOYED');
            return report;
        }
        /*
         * For a local run there is no layout *file* — `createLocalLayout`
         * builds the topology in memory — so the layout itself is written
         * beside the journal. A recovery has to be able to read the topology
         * it is restoring, and "the caller still has the same arguments" is not
         * something a process started after a crash can assume.
         */
        const journalLayoutFile = options.layoutFile
            ?? path.join(transactionDirectory(options.stateDir, deployId), 'layout.json');
        if (!options.layoutFile) {
            writeJsonAtomic(journalLayoutFile, layout);
        }
        /*
         * The scope document is written beside the journal *before* the journal
         * names it. A journal pointing at a file that does not exist is a
         * recovery that cannot start, and the two writes are not atomic
         * together — so the file goes first.
         */
        const scopePath = path.join(transactionDirectory(options.stateDir, deployId), 'scope.json');
        writeJsonAtomic(scopePath, scope);
        createJournal({
            stateDir: options.stateDir,
            deployId,
            mode: options.mode,
            deploymentUnit: scope.deploymentUnit,
            scope,
            scopePath,
            previousSnapshotPath: options.previousSnapshot?.composeSnapshotPath,
            coreCommit: options.coreCommit,
            uiCommit: options.uiCommit,
            candidateId: journalState.candidateId,
            planSha256: options.planSha256,
            releaseEvidence: options.releaseEvidence,
            layoutSha256: layoutDigest ?? sha256FileOrUndefined(journalLayoutFile),
            composeSha256: composeDigest,
            layoutFile: journalLayoutFile,
            composeFile: options.composeFile,
            projectName: options.projectName,
            images: imageDigests,
        });
        journalState.active = true;
        /*
         * The previous stack is persisted before anything can touch it. From
         * this write on, a process that dies has a record of what was running
         * and where its data lives.
         */
        writePreviousState(options.stateDir, deployId, previous);
        advanceJournal(options.stateDir, deployId, 'SNAPSHOTTED');
        advanceJournal(options.stateDir, deployId, 'VERIFIED');
        /*
         * ## A failure before any container is touched is a terminal state
         *
         * `writeAcceptanceManifest` runs after VERIFIED and before anything is
         * stopped. It failed on a production path that had never been executed,
         * and the journal stayed at VERIFIED — so the next run refused with
         * "an unfinished deployment is recorded" about a transaction that never
         * touched a container, and only `deploy:recover` could clear it.
         *
         * Everything from here to the first container mutation is preparation.
         * A failure in it leaves the running system exactly as it was, and the
         * journal says so rather than asking an operator to recover nothing.
         */
        let acceptanceManifestFile;
        try {
            acceptanceManifestFile = writeAcceptanceManifest(options, layout, runtime.envFile);
        }
        catch (error) {
            advanceJournal(options.stateDir, deployId, 'ROLLED_BACK', {
                recoveryReason: `preparation failed before any container was touched: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            });
            journalState.active = false;
            throw error;
        }
        const backups = backupDatabases(previous, scoped, options.stateDir);
        /*
         * Backups recorded, then the phase advanced, before a single container
         * is stopped. `after-backup` fires on the other side of this write, so
         * a failure injected here leaves a journal saying BACKED_UP and a
         * previous stack that is still running — which a recovery reads as
         * "nothing to undo".
         */
        writeBackupsManifest(options.stateDir, deployId, backups);
        advanceJournal(options.stateDir, deployId, 'BACKED_UP');
        injectFailure(options.failureInjection, 'after-backup');
        await reachCheckpoint('AFTER_BACKUP', checkpointOptions(options));
        let rollback;
        try {
            /*
             * SWITCHING is written before the first stop. It is the phase that
             * says "the running system may no longer be the previous one", and
             * it is what a recovery reads to decide whether it has to bring
             * anything back at all.
             */
            advanceJournal(options.stateDir, deployId, 'SWITCHING');
            /*
             * The stop is instrumented, not only the phases around it.
             *
             * `AFTER_FIRST_PREVIOUS_STOP` and `AFTER_ALL_PREVIOUS_STOPPED` are
             * the two states a kill inside the stop loop produces, and they
             * recover differently: one has a running container to leave alone
             * and one has four stopped ones to start. A checkpoint at the
             * journal's phase names could not reach either.
             */
            await stopPreviousContainers(
                previous,
                renamed => {
                    writePreviousState(options.stateDir, deployId, previous);
                    void renamed;
                },
                async stoppedCount => {
                    if (stoppedCount === 1) await reachCheckpoint('AFTER_FIRST_PREVIOUS_STOP', checkpointOptions(options));
                },
                { scope, audit, deployId },
            );
            await reachCheckpoint('AFTER_ALL_PREVIOUS_STOPPED', checkpointOptions(options));
            injectFailure(options.failureInjection, 'before-up');
            /*
             * The candidate's own start, observed halfway.
             *
             * `AFTER_CANDIDATE_UP` is a kill with the whole new stack running;
             * this is a kill with *some* of it running and the rest not yet
             * created — the state `docker compose up` produces on the way. It
             * recovers differently: there are containers on the candidate image
             * that must be replaced, and containers on the previous image that
             * must be left alone or restarted, in one pass.
             *
             * `composeUp` is one blocking call, so the moment is taken by
             * asking the compose file for the service list and starting half of
             * it. That is more machinery than the other checkpoints need, and it
             * is the only way to observe this state without a fixed sleep.
             */
            if (checkpointEnabled('AFTER_PARTIAL_CANDIDATE_UP', checkpointOptions(options))) {
                const services = composeServices(options, runtime.envFile);
                const half = services.slice(0, Math.max(1, Math.floor(services.length / 2)));
                compose(options, runtime.envFile, ['up', '-d', '--no-deps', ...half]);
                await reachCheckpoint('AFTER_PARTIAL_CANDIDATE_UP', checkpointOptions(options));
            }
            composeUp(options, runtime.envFile, { scope, audit, deployId });
            injectFailure(options.failureInjection, 'after-up');
            await reachCheckpoint('AFTER_CANDIDATE_UP', checkpointOptions(options));
            await waitForHealth(scoped, options);
            advanceJournal(options.stateDir, deployId, 'HEALTHY');
            injectFailure(options.failureInjection, 'after-health');
            advanceJournal(options.stateDir, deployId, 'ACCEPTING');
            await reachCheckpoint('BEFORE_ACCEPTANCE_COMMIT', checkpointOptions(options));
            /*
             * ## Acceptance is skipped only for an isolation run
             *
             * The browser acceptance drives the products through their public
             * origins. An isolation run has no ingress — its containers are
             * behind per-run ports, and the Caddy that fronts production is
             * not routing to them — so every product fails a check that is
             * about the URL rather than about the deployment.
             *
             * Running it there and calling the result `NOT_ACCEPTED` would
             * fail the matrix for a reason unrelated to isolation; skipping it
             * silently would be worse. The stage that sets this says so in its
             * name, the report records `acceptance: SKIPPED_BY_ISOLATION_RUN`,
             * and production has no way to set it — `stageProduction` never
             * passes the flag, and the check below refuses it outside an
             * isolation run.
             */
            /*
             * The flag is only meaningful from a stage that declares itself
             * an isolation run, and the value says which. A production caller
             * cannot reach it: `stageProduction` builds its options through a
             * function that never sets this field.
             */
            if (options.acceptance !== undefined && options.acceptance !== 'skip-for-isolation') {
                throw new Error(`unknown acceptance mode ${JSON.stringify(options.acceptance)}`)
            }
            const acceptance =
                options.acceptance === 'skip-for-isolation'
                    ? { decision: 'SKIPPED_BY_ISOLATION_RUN', file: null }
                    : await runAcceptance(options, layout, acceptanceManifestFile, 'candidate', runtime);
            removeAcceptanceUser(scoped, { scope, audit, deployId });
            stripAcceptanceEnvironment(runtime.envFile);
            /*
             * ## The Admin restart is part of the Admin unit, not every unit
             *
             * This ran unconditionally after every deployment, including a
             * Playground one, and it force-recreates `admin` in whatever
             * compose project the command was given. For the Playground unit
             * that compose file declares no `admin` service at all, so the
             * call was at best a no-op and at worst a restart of a container
             * this deployment had no business touching.
             *
             * The restart's purpose is to make sure a container restart cannot
             * re-seed the acceptance account from the persisted environment.
             * That concern only exists where the acceptance signed in.
             */
            if (scope.transactionKeys.includes('admin')) {
                compose(options, runtime.envFile, [
                    'up',
                    '-d',
                    '--no-deps',
                    '--force-recreate',
                    'admin',
                ]);
                await waitForAdminHealth(layout);
            }
            injectFailure(options.failureInjection, 'after-acceptance');
            const adoption = options.captureAdoption?.({ deployId, candidateId: journalState.candidateId, acceptance });
            const acceptanceSha256 = acceptance.transactionFile ? sha256File(acceptance.transactionFile) : undefined;
            writeDeploymentState(options, layout, deployId);
            advanceJournal(options.stateDir, deployId, 'COMMITTED', { acceptanceSha256, adoption });
            journalState.active = false;
            report = {
                ...reportBase,
                finishedAt: new Date().toISOString(),
                status: 'PASS',
                layoutDigest,
                previous: summarizePrevious(previous),
                backups,
                acceptance,
            };
        }
        catch (error) {
            const failure = error instanceof Error ? error.message : String(error);
            removeAcceptanceUser(scoped, { scope, audit, deployId });
            if (Object.keys(previous.containers).length === 0) {
                // First deployment: there is nothing to roll back to. Remove only the
                // candidate containers; local data is disposable, production data is
                // never deleted.
                composeDown(options, runtime.envFile, options.mode === 'local', { scope, audit, deployId });
                if (options.mode === 'local') {
                    /*
                     * Local data directories are this run's own tmp directory,
                     * and the scope is what says so. A production unit never
                     * reaches here — `previous.containers` is non-empty there —
                     * but writing the removal through the scope means it cannot
                     * become reachable by accident.
                     */
                    for (const directory of Object.values(scope.dataDirectories)) {
                        fs.rmSync(directory, { recursive: true, force: true });
                    }
                }
                report = {
                    ...reportBase,
                    finishedAt: new Date().toISOString(),
                    status: 'FAILED',
                    layoutDigest,
                    previous: summarizePrevious(previous),
                    backups,
                    failure,
                };
                /*
                 * The first deployment has no previous stack to restore, but it
                 * still leaves a journal. `composeDown` removed the candidate,
                 * so the transaction is finished — and a journal left at
                 * HEALTHY would block every later deployment with "an
                 * unfinished deployment is recorded" about work that no longer
                 * exists. This is the terminal state, not a rollback.
                 */
                if (journalState.active) {
                    advanceJournal(options.stateDir, journalState.deployId, 'ROLLED_BACK', {
                        recoveryReason: `the first deployment failed and its candidate was removed: ${failure}`,
                    });
                    journalState.active = false;
                }
                writeTransactionReport(options, report);
                throw Object.assign(new Error(failure), { transactionReport: report });
            }
            try {
                rollback = await rollbackDeployment(previous, scoped, backups, options, runtime.envFile, {
                    scope,
                    audit,
                    deployId,
                });
                report = {
                    ...reportBase,
                    finishedAt: new Date().toISOString(),
                    status: 'ROLLED_BACK',
                    layoutDigest,
                    previous: summarizePrevious(previous),
                    backups,
                    rollback,
                    failure,
                };
            }
            catch (rollbackError) {
                const partial = rollbackError
                    .rollback;
                const message = rollbackError instanceof Error
                    ? rollbackError.message
                    : String(rollbackError);
                report = {
                    ...reportBase,
                    finishedAt: new Date().toISOString(),
                    status: 'ROLLBACK_FAILED',
                    layoutDigest,
                    previous: summarizePrevious(previous),
                    backups,
                    failure,
                    rollback: partial ?? {
                        startedAt: new Date().toISOString(),
                        finishedAt: new Date().toISOString(),
                        restoredContainers: [],
                        restoredDatabases: [],
                        restoredWorkspaces: [],
                        workspaceRestored: false,
                        requiresManualIntervention: true,
                        errors: [message],
                        health: 'FAIL',
                        buildInfoVerified: false,
                        error: message,
                    },
                };
            }
            writeTransactionReport(options, report);
            /*
             * A rollback that completed is ROLLED_BACK; one that did not is
             * RECOVERY_REQUIRED. Both are written for a human to read, but the
             * journal is what a next process reads, and it has to distinguish
             * "handled" from "needs another attempt".
             */
            if (journalState.active) {
                try {
                    advanceJournal(
                        options.stateDir,
                        journalState.deployId,
                        report.status === 'ROLLED_BACK' ? 'ROLLED_BACK' : 'RECOVERY_REQUIRED',
                        report.status === 'ROLLED_BACK'
                            ? {}
                            : { recoveryReason: failure },
                    );
                    journalState.active = false;
                } catch (journalError) {
                    console.warn(`[stage2] could not finalise the deployment journal: ${errorMessage(journalError)}`);
                }
            }
            throw Object.assign(new Error(failure), {
                transactionReport: report,
            });
        }
        // The journal is terminal. A failed receipt write is retried from its frozen facts.
        if (report.status === 'PASS' && options.onCommitted) {
            try {
                options.onCommitted(report);
            } catch (error) {
                report.status = 'COMMITTED_RECEIPT_PENDING';
                report.failure = error instanceof Error ? error.message : String(error);
                writeTransactionReport(options, report);
                console.error(`COMMITTED_RECEIPT_PENDING: ${report.failure}`);
                return report;
            }
        }
        writeTransactionReport(options, report);
        if (options.mode === 'local' && !options.keepLocal) {
            cleanupLocalDeployment(options, runtime.envFile);
        }
        console.log(options.mode === 'local'
            ? 'STAGE2_LOCAL_INTEGRATION_PASS'
            : 'STAGE2_ONLINE_TRANSACTION_PASS');
        return report;
    }
    catch (error) {
        if (!report) {
            report = {
                ...reportBase,
                finishedAt: new Date().toISOString(),
                status: 'FAILED',
                failure: error instanceof Error ? error.message : String(error),
            };
            writeTransactionReport(options, report);
        }
        throw error;
    }
    finally {
        lock.release();
    }
}
// ---------------------------------------------------------------------------
// Runtime configuration and secrets
function createRuntimeConfiguration(options) {
    const local = options.mode === 'local';
    const layout = local
        ? loadLocalLayout(options)
        : loadProductionLayout(options);
    const production = !local;
    for (const dir of [layout.dataDirs.admin, layout.dataDirs.ai]) {
        fs.mkdirSync(dir, { recursive: true, mode: local ? 0o777 : 0o700 });
        if (local)
            fs.chmodSync(dir, 0o777);
    }
    let adminEmail;
    let adminPassword;
    let viewerPassword;
    /*
     * ## Admin credentials are read only for a deployment that runs Admin
     *
     * This read three secrets unconditionally, so a production deployment of
     * the Playground — a static host and a sandbox, with no login — refused
     * without credentials it would never use. The credentials exist for the
     * acceptance, which signs in as a synthetic user; a unit that does not run
     * that acceptance does not need them.
     *
     * `options.runsAdminAcceptance` is what the caller knows and this function
     * does not: `deploy.mjs` resolves the unit before it gets here.
     */
    if (production) {
        if (options.runsAdminAcceptance === false) {
            /* Never validated, never used: the unit has no Admin surface. */
            adminEmail = 'not-used@production.invalid';
            adminPassword = `not-used-${randomToken()}`;
            viewerPassword = `not-used-${randomToken()}`;
        }
        else {
            const secrets = readProductionSecrets(options.productionEnvFile);
            adminEmail = secrets.ZEUS_ADMIN_EMAIL;
            adminPassword = secrets.ZEUS_ADMIN_PASSWORD;
            viewerPassword = secrets.ZEUS_ADMIN_VIEWER_PASSWORD;
            assertCredentialSeparation({
                adminEmail,
                adminPassword,
                viewerPassword,
                acceptanceEmail: options.acceptanceEmail,
                acceptancePassword: options.acceptancePassword,
            });
        }
    }
    else {
        adminEmail = 'stage2-admin@local.test';
        adminPassword = `stage2-admin-${randomToken()}`;
        viewerPassword = `stage2-viewer-${randomToken()}`;
        if (!options.acceptanceEmail) {
            options = {
                ...options,
                acceptanceEmail: 'stage2-acceptance@local.test',
                acceptancePassword: `stage2-acceptance-${randomToken()}`,
            };
        }
    }
    /*
     * The acceptance credentials are required by the acceptance, and only by it.
     *
     * A unit with no Admin surface runs no sign-in, so demanding an acceptance
     * account for it refuses a deployment that would never read one. The
     * password rules still apply to the values that exist — a placeholder must
     * not be a way to smuggle in a weak real credential.
     */
    if (options.runsAdminAcceptance !== false) {
        if (!SAFE_PASSWORD.test(adminPassword)) {
            throw new Error('production admin password must be 12-200 printable chars');
        }
        if (!SAFE_PASSWORD.test(viewerPassword)) {
            throw new Error('production viewer password must be 12-200 printable chars');
        }
        if (!options.acceptanceEmail || !options.acceptancePassword) {
            throw new Error('acceptance credentials are missing');
        }
    }
    const envFile = path.join(options.stateDir, 'runtime.env');
    const ai = createAiDeploymentEnvironment(options.tenant, {
        publicReplay: true,
    });
    const aiOrigin = production
        ? new URL(layout.products['ai-workbench']).origin
        : `http://127.0.0.1:${layout.ports.workbench}`;
    const adminOrigin = production
        ? new URL(layout.products.admin).origin
        : `http://127.0.0.1:${layout.ports.admin}`;
    const adminDatabaseFile = path.join(layout.dataDirs.admin, 'admin.sqlite');
    const bootstrap = !fs.existsSync(adminDatabaseFile);
    /*
     * The two Playground origins are runtime inputs the compose template
     * refuses to start without, and this writer did not produce them.
     *
     * `compose.yml` interpolates `ZEUS_PLAYGROUND_HOST_ORIGIN` into the
     * sandbox's `frame-ancestors` and `ZEUS_SANDBOX_ORIGIN` into the host's
     * `frame-src`, both guarded with `:?` so a missing value stops the stack
     * instead of silently dropping isolation. After the move from Core the
     * template kept that requirement while the environment writer stopped
     * emitting the values, so *every* deployment — local and production —
     * failed at `compose up` with `required variable ZEUS_SANDBOX_ORIGIN is
     * missing a value`. Found by the first full simulation after the move.
     *
     * `layout.sandboxUrl` is the sandbox document URL; its origin is the value
     * the host's `frame-src` must allow.
     */
    const sandboxOrigin = production
        ? new URL(layout.sandboxUrl).origin
        : `http://127.0.0.1:${layout.ports.playgroundSandbox}`;
    const playgroundHostOrigin = production
        ? new URL(layout.products['native-lab']).origin
        : `http://127.0.0.1:${layout.ports.playgroundHost}`;
    /*
     * ## One image line per product this deployment actually resolves
     *
     * These were four unconditional lines, so a Playground deployment — which
     * resolves one image — threw `Cannot read properties of undefined (reading
     * 'imageDigest')` while writing the environment. The unit decides what runs;
     * the environment describes what runs.
     *
     * A compose file declares `:?` on each image variable it needs, so a
     * missing line for a service that *is* being deployed fails at
     * `docker compose` with the variable's name rather than silently starting
     * the wrong build.
     */
    const imageLines = [
        ['playground', 'ZEUS_PLAYGROUND_IMAGE'],
        ['admin', 'ZEUS_ADMIN_IMAGE'],
        ['aiHost', 'ZEUS_AI_HOST_IMAGE'],
        ['workbench', 'ZEUS_AI_WORKBENCH_IMAGE'],
    ]
        .filter(([key]) => options.images[key] !== undefined)
        .map(([key, variable]) => `${variable}=${runtimeImage(options.images[key])}`);
    const lines = [
        ...imageLines,
        `ZEUS_PLAYGROUND_CONTAINER=${layout.containers.playground}`,
        `ZEUS_ADMIN_CONTAINER=${layout.containers.admin}`,
        `ZEUS_AI_HOST_CONTAINER=${layout.containers.aiHost}`,
        `ZEUS_AI_WORKBENCH_CONTAINER=${layout.containers.workbench}`,
        'ZEUS_PLAYGROUND_BIND=127.0.0.1',
        `ZEUS_PLAYGROUND_HOST_PORT=${layout.ports.playgroundHost}`,
        `ZEUS_PLAYGROUND_SANDBOX_PORT=${layout.ports.playgroundSandbox}`,
        'ZEUS_ADMIN_BIND=127.0.0.1',
        `ZEUS_ADMIN_PORT=${layout.ports.admin}`,
        'ZEUS_AI_WORKBENCH_BIND=127.0.0.1',
        `ZEUS_AI_WORKBENCH_PORT=${layout.ports.workbench}`,
        /*
         * The bind *source* only.
         *
         * ## The names have to be the template's, not a private pair
         *
         * These were `ZEUS_ADMIN_VOLUME` and `ZEUS_AI_VOLUME` — names no
         * compose file reads. The production templates interpolate
         * `ZEUS_ADMIN_DATA_DIR` and `ZEUS_AI_DATA_DIR`, so both fell back to
         * their defaults: `/home/ubuntu/zeus-admin/data` and
         * `/home/ubuntu/zeus-ai/data`.
         *
         * On this host the defaults happen to be the right directories, which
         * is why the mistake was invisible in production while being wrong in
         * every run whose layout named somewhere else. The matrix found it the
         * moment its data directory was not the default: the backup, the
         * restore and the compose mount would have been three different
         * directories.
         *
         * The container side stays `/data`; it is fixed by the template.
         */
        `ZEUS_ADMIN_DATA_DIR=${layout.dataDirs.admin}`,
        `ZEUS_AI_DATA_DIR=${layout.dataDirs.ai}`,
        /*
         * The host-validation template mounts `ZEUS_ADMIN_VOLUME` and
         * `ZEUS_AI_VOLUME`; the production templates use `DATA_DIR`. Both name
         * the same host path, and a local run that sets only one family lets
         * the other template fall back to a path relative to the compose file
         * — a backup and a container looking at two different directories.
         */
        `ZEUS_ADMIN_VOLUME=${layout.dataDirs.admin}`,
        `ZEUS_AI_VOLUME=${layout.dataDirs.ai}`,
        `ZEUS_ADMIN_EMAIL=${envValue(adminEmail)}`,
        `ZEUS_ADMIN_PASSWORD=${envValue(adminPassword)}`,
        `ZEUS_ADMIN_VIEWER_PASSWORD=${envValue(viewerPassword)}`,
        'ZEUS_ADMIN_SEED_DEMO=false',
        `ZEUS_ADMIN_BOOTSTRAP=${bootstrap ? 'true' : 'false'}`,
        `ZEUS_ADMIN_ACCEPTANCE_EMAIL=${envValue(options.acceptanceEmail)}`,
        `ZEUS_ADMIN_ACCEPTANCE_PASSWORD=${envValue(options.acceptancePassword)}`,
        'ZEUS_ADMIN_ACCEPTANCE_USER_ID=acceptance',
        'ZEUS_ADMIN_ACCEPTANCE_TTL_MINUTES=120',
        'ZEUS_ADMIN_TRUST_PROXY=true',
        /*
         * `ZEUS_ADMIN_ORIGIN` (singular) is what the template requires and what
         * the Admin server reads for its same-origin check. `ZEUS_ADMIN_ORIGINS`
         * is the plural list this writer used to emit, which no template
         * consumes — the variable existed only here, so removing it changes
         * nothing a product reads.
         */
        `ZEUS_ADMIN_ORIGIN=${envValue(adminOrigin)}`,
        `ZEUS_AI_ORIGINS=${envValue(aiOrigin)}`,
        'ZEUS_AI_PUBLIC_REPLAY=true',
        'ZEUS_AI_TRUST_PROXY=true',
        `ZEUS_SANDBOX_ORIGIN=${envValue(sandboxOrigin)}`,
        `ZEUS_PLAYGROUND_HOST_ORIGIN=${envValue(playgroundHostOrigin)}`,
        /*
         * The BYOK unit's production template reads an optional env file that
         * belonged to the Host-backed deployment. A local simulation has no
         * such file and must not inherit the host path; `/dev/null` makes the
         * optional entry resolve to an empty file.
         */
        ...(production ? [] : ['ZEUS_AI_WORKBENCH_ENV_FILE=/dev/null']),
        ...ai.lines,
        '',
    ];
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, lines.join('\n'), { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);
    return {
        layout,
        envFile,
        production,
        adminEmail,
        adminPassword,
        viewerPassword,
        acceptanceEmail: options.acceptanceEmail,
        acceptancePassword: options.acceptancePassword,
    };
}
/**
 * Escapes a value for a dotenv line.
 *
 * An absent value becomes the empty string rather than throwing. The caller
 * decides whether a variable is required — a unit with no Admin surface has no
 * acceptance account, and an environment file is the wrong place to discover
 * that. A required variable is declared `:?` in the compose file, which fails
 * at `docker compose` with the variable's name.
 */
function envValue(value) {
    if (value === undefined || value === null)
        return '';
    return String(value)
        .replace(/\\/g, '\\\\')
        .replace(/\$/g, '$$$$')
        .replace(/[\r\n]/g, '');
}
function runtimeImage(image) {
    // The candidate binds a locally loaded image ID (sha256:<config>). Loading
    // and deploying by ID is immutable even when the archive reuses a tag; a
    // tag@manifest-digest reference is not available for an unpushed image.
    return image.imageDigest;
}
export function readProductionSecrets(file, options = {}) {
    if (!file)
        throw new Error('production secrets file is required');
    if (!path.isAbsolute(file)) {
        throw new Error('production secrets file must be an absolute path');
    }
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('production secrets file must be a regular file');
    }
    if ((stat.mode & 0o077) !== 0) {
        throw new Error('production secrets file must not be readable by group or others');
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
        throw new Error('production secrets file must be owned by the deploy user');
    }
    const values = {};
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#'))
            continue;
        const separator = line.indexOf('=');
        if (separator <= 0)
            continue;
        const key = line.slice(0, separator).trim();
        if (!/^[A-Z][A-Z0-9_]*$/.test(key))
            continue;
        if (key in values) {
            throw new Error(`production secrets file duplicates ${key}`);
        }
        let value = line.slice(separator + 1);
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        values[key] = value;
    }
    /*
     * ## Which variables are required depends on the unit
     *
     * These three were required unconditionally, so a Playground deployment —
     * a static host and a sandbox, with no login and no database — could not
     * start without Admin credentials it would never read. A check that refuses
     * the least risky unit for a reason that does not apply to it pushes
     * operators toward the units that do take credentials.
     *
     * `requiredSecrets` names what the caller's unit needs; the file is still
     * parsed the same way, and a duplicated or unreadable file is still an
     * error regardless of which keys are required.
     */
    const required = Array.isArray(options?.requiredSecrets)
        ? options.requiredSecrets
        : ['ZEUS_ADMIN_EMAIL', 'ZEUS_ADMIN_PASSWORD', 'ZEUS_ADMIN_VIEWER_PASSWORD'];
    for (const key of required) {
        if (!values[key]) {
            throw new Error(`production secrets file is missing ${key}`);
        }
    }
    return values;
}
export function assertCredentialSeparation(input) {
    if (input.adminPassword === input.viewerPassword) {
        throw new Error('production admin and viewer passwords must differ');
    }
    if (input.acceptanceEmail.toLowerCase() === input.adminEmail.toLowerCase()) {
        throw new Error('acceptance account must not be the production admin');
    }
    if (input.acceptancePassword === input.adminPassword) {
        throw new Error('acceptance password must differ from the admin password');
    }
    if (input.acceptancePassword === input.viewerPassword) {
        throw new Error('acceptance password must differ from the viewer password');
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.acceptanceEmail)) {
        throw new Error('acceptance email is invalid');
    }
}
// ---------------------------------------------------------------------------
// Layout
export function createLocalLayout(options) {
    // These must match the Stage 1 local build's baked sandbox URL.
    const ports = options.localPorts ?? [8080, 8081, 8082, 8083];
    if (ports.length !== 4)
        throw new Error('local layout needs four ports');
    const [playgroundHost, playgroundSandbox, admin, workbench] = ports;
    const suffix = options.tenant.replace(/[^a-z0-9-]/g, '-').slice(0, 24);
    // Stable across local runs: a drill must back up and restore the same
    // bind-mounted data directory that the previous containers use.
    const dataRoot = path.join(os.tmpdir(), 'zeus-stage2-data', suffix);
    const layout = {
        schema: 'zeus.deployment-layout/v1',
        environment: 'local',
        allowedHosts: ['127.0.0.1'],
        allowedPorts: ['443', '8443'],
        sandboxUrl: `http://127.0.0.1:${playgroundSandbox}/sandbox.html`,
        products: {
            'webc-studio': `http://127.0.0.1:${playgroundHost}/webc.html`,
            'native-lab': `http://127.0.0.1:${playgroundHost}/`,
            admin: `http://127.0.0.1:${admin}/`,
            'ai-workbench': `http://127.0.0.1:${workbench}/`,
        },
        containers: {
            playground: `zeus-stage2-${suffix}-playground`,
            admin: `zeus-stage2-${suffix}-admin`,
            aiHost: `zeus-stage2-${suffix}-ai-host`,
            workbench: `zeus-stage2-${suffix}-ai-workbench`,
        },
        ports: {
            playgroundHost: playgroundHost,
            playgroundSandbox: playgroundSandbox,
            admin: admin,
            workbench: workbench,
        },
        dataDirs: {
            admin: path.join(dataRoot, 'admin'),
            ai: path.join(dataRoot, 'ai'),
        },
    };
    const validated = validateLayout(layout, {
        mode: 'local',
        environment: 'local',
        coreCommit: options.coreCommit,
        uiCommit: options.uiCommit,
    });
    if (!validated.layout)
        throw new Error(validated.errors.join('; '));
    return validated.layout;
}

/**
 * The layout this local run actually wrote, when it wrote one.
 *
 * `stageSimulate` chooses the ports, container names and data directories and
 * writes them beside its compose file. The transaction used to rebuild a
 * default local layout instead, so a run given `--ports 19200,...` started
 * containers on 8080 and the health checks agreed with the transaction rather
 * than with the caller. Reading the caller's document makes one layout the
 * answer for compose, backup, health and cleanup.
 */
function loadLocalLayout(options) {
    if (!options.layoutFile) return createLocalLayout(options);
    const file = path.resolve(options.layoutFile);
    if (!fs.existsSync(file)) {
        throw new Error(`the local layout ${file} does not exist`);
    }
    const validated = validateLayout(readLayout(file), {
        mode: 'local',
        environment: 'local',
        coreCommit: options.coreCommit,
        uiCommit: options.uiCommit,
    });
    if (!validated.layout)
        throw new Error(validated.errors.join('; '));
    return validated.layout;
}
function loadProductionLayout(options) {
    if (!options.layoutFile) {
        throw new Error('production deployment requires an approved layout file');
    }
    const file = resolveTrustedDeploymentFile({
        root: process.cwd(),
        value: options.layoutFile,
        artifactDir: options.artifactDir,
    });
    if (options.layoutSha256)
        verifyLayoutDigest(file, options.layoutSha256);
    const validated = validateLayout(readLayout(file), {
        mode: 'online',
        environment: options.expectedEnvironment ?? 'production',
        coreCommit: options.coreCommit,
        uiCommit: options.uiCommit,
    });
    if (!validated.layout)
        throw new Error(validated.errors.join('; '));
    const layout = validated.layout;
    for (const key of ['admin', 'ai']) {
        if (!fs.existsSync(layout.dataDirs[key])) {
            throw new Error(`production data directory is missing: ${key}`);
        }
        if (!fs.statSync(layout.dataDirs[key]).isDirectory()) {
            throw new Error(`production data path is not a directory: ${key}`);
        }
    }
    return layout;
}
// ---------------------------------------------------------------------------
// Previous state, ports, Caddy and database preflight
/**
 * Reads the containers this deployment is about to replace.
 *
 * ## Why it walks the layout instead of a fixed list of four
 *
 * It used to build a `candidates` map naming `playground`, `admin`, `aiHost`
 * and `workbench` literally, and read whichever of them existed. That was
 * correct only because every deployment happened to be a full stack. When the
 * engine learned to deploy one unit, the caller was passing a scoped layout
 * with the other units removed — and the fixed list turned a Playground
 * deployment into a record naming four containers, three of which it had no
 * business holding.
 *
 * A capture is a description of *this deployment's* previous state. The scope
 * decides what that is; this reads exactly the keys the layout it was given
 * carries, and the caller is responsible for that layout being the scoped one.
 */
function capturePreviousState(layout, options) {
    let previousSnapshotPath;
    const containers = {};
    const names = layout.containers ?? {};
    for (const [key, name] of Object.entries(names)) {
        if (typeof name !== 'string') continue;
        const inspected = inspectContainer(name);
        if (!inspected)
            continue;
        containers[key] = {
            key,
            name,
            image: inspected.image,
            imageId: inspected.imageId,
            ...(inspected.platform ? { platform: inspected.platform } : {}),
            running: inspected.running,
            ...(inspected.health ? { health: inspected.health } : {}),
            mounts: inspected.mounts,
            env: inspected.env,
            /*
             * The identity a rename cannot change. Recovery compares against
             * this rather than against a name, because a name is a string
             * somebody can hand to a different container.
             */
            containerId: inspected.containerId,
            composeProject: inspected.composeProject,
            composeService: inspected.composeService,
        };
    }
    const buildInfos = {};
    for (const [product, url] of Object.entries(productBuildInfoUrls(layout))) {
        if (!url) continue;
        const digest = fetchJsonDigest(url);
        if (digest)
            buildInfos[product] = digest;
    }
    /*
     * ## The previous compose belongs in the previous-state record
     *
     * A legacy adoption captures the project's own compose before it stops
     * anything. The rollback has to replay *that* file — this deployment's
     * template was written for the candidate and, on the Playground, has no
     * host `nginx.conf` mount. Restoring the old image into it starts nginx with
     * no server block: the container is up, the health check connects to
     * nothing, and the "restored" stack serves 502.
     *
     * The path was only in the journal, and the rollback reads this record. A
     * process that dies between the two writes then rolls back into the
     * candidate's template — which is the state the adoption exists to avoid.
     * Writing it here means one file answers the question.
     */
    if (options.previousSnapshot?.composeSnapshotPath) {
        previousSnapshotPath = options.previousSnapshot.composeSnapshotPath;
    }
    return {
        containers,
        buildInfos,
        renamed: [],
        ...(previousSnapshotPath ? { previousSnapshotPath } : {}),
        ...(options.previousSnapshot?.composeProject ? { previousSnapshotProject: options.previousSnapshot.composeProject } : {}),
    };
}
export function productBuildInfoUrls(layout) {
    return {
        'webc-studio': `http://127.0.0.1:${layout.ports.playgroundHost}/build-info.json`,
        'native-lab': `http://127.0.0.1:${layout.ports.playgroundHost}/build-info.json`,
        admin: `http://127.0.0.1:${layout.ports.admin}/build-info.json`,
        'ai-workbench': `http://127.0.0.1:${layout.ports.workbench}/build-info.json`,
    };
}
/**
 * Refuses a plan whose recorded current images are not what is running.
 *
 * `expectedCurrentImages` is keyed by product id, which is not the transaction's
 * key — `ai-host` is `aiHost` there. The mapping is explicit rather than
 * camel-cased so a product that is not in the map is an error instead of a
 * silently skipped check.
 */
const PLAN_PRODUCT_TO_CONTAINER = {
    playground: 'playground',
    admin: 'admin',
    'ai-host': 'aiHost',
    'ai-workbench': 'workbench',
};
export function assertPlanIsCurrent(options, layout, previous) {
    const expected = options.expectedCurrentImages;
    if (!expected) {
        /*
         * A production deployment must carry one. A local simulation does not —
         * it deploys onto nothing and has no approved plan.
         */
        if (options.mode === 'online') {
            throw Object.assign(
                new Error('the approved plan records no expectedCurrentImages; a production deployment cannot verify it is deploying onto the state it was approved for'),
                { planStale: true },
            );
        }
        return;
    }
    const drift = [];
    for (const [product, plannedImage] of Object.entries(expected)) {
        const key = PLAN_PRODUCT_TO_CONTAINER[product];
        if (!key) {
            drift.push(`${product}: not a known product`);
            continue;
        }
        const container = previous.containers[key];
        const actual = container?.imageId;
        /*
         * `"absent"` is a first deployment, stated rather than omitted.
         *
         * An empty map would skip the check altogether, which is how a plan
         * approved for a host with nothing running gets applied to a host that
         * has four services on it. A first deployment says so and matches only
         * a host where nothing is running.
         */
        if (plannedImage === 'absent') {
            if (actual !== undefined) {
                drift.push(`${product}: plan expects nothing running, container ${layout.containers[key]} runs ${actual}`);
            }
            continue;
        }
        /*
         * ## Why an identity object is compared field by field
         *
         * A plan string is `repository@sha256:<manifest digest>` and a
         * container reports a *config* digest. Comparing them directly never
         * matches — and it fails in both directions: on a daemon where the image
         * ID is the manifest digest it would accidentally pass, and on one where
         * it is the config digest it would refuse a correct host.
         *
         * The object form carries both numbers, so the container is checked
         * against the one it actually reports. See
         * `production-image-identity.mjs` for what each number is.
         */
        if (typeof plannedImage === 'object' && plannedImage !== null) {
            /*
             * ## Two digests, and the host may report either
             *
             * The plan records what the registry said the image's config blob
             * is. The container reports `.Image`, which on this host is the
             * *manifest* digest — measured: `/v2/<repo>/manifests/<.Image>`
             * answers 200 while `/v2/<repo>/blobs/<.Image>` answers 404.
             *
             * So the check accepts either the config digest or the manifest
             * digest the plan also carries. Both name the same immutable
             * content, and which one a daemon reports is a property of the
             * daemon. What this must never do is accept a *different* build, and
             * neither of those two values can be.
             */
            const acceptable = [plannedImage.configDigest, plannedImage.manifestDigest].filter(
                digest => typeof digest === 'string',
            );
            if (!acceptable.includes(actual)) {
                drift.push(
                    `${product}: plan expects config ${String(plannedImage.configDigest).slice(0, 19)}… ` +
                        `(manifest ${String(plannedImage.manifestDigest).slice(0, 19)}…), ` +
                        `container ${layout.containers[key]} runs ${actual ?? 'nothing'}`,
                );
            }
            if (plannedImage.platform !== undefined && container?.platform !== undefined && container.platform !== plannedImage.platform) {
                drift.push(
                    `${product}: plan expects ${plannedImage.platform}, container reports ${container.platform}`,
                );
            }
            continue;
        }
        /*
         * ## A string plan entry names a reference; the container names its image
         *
         * `--previous <product>=<repository>@<digest>` stores the whole
         * reference, and a container reports `.Image`, which is a bare digest.
         * Comparing the two directly never matches, so a plan approved against
         * exactly the image the host is running was reported as
         *
         *     plan expects …zeus-playground@sha256:0d573df6…
         *     container … runs    sha256:0d573df6…
         *
         * — the same digest on both lines, as a mismatch. The operator's only
         * reading of that message is that the host moved, which it had not.
         *
         * The digest is what names immutable content; the repository names where
         * it came from. Comparing digests keeps the check exactly as strict —
         * a different build still differs — and stops it refusing a correct
         * host for a reason that belongs to the string form.
         */
        const plannedDigest = typeof plannedImage === 'string' && plannedImage.includes('@sha256:')
            ? plannedImage.slice(plannedImage.lastIndexOf('@') + 1)
            : plannedImage
        if (actual !== plannedDigest) {
            drift.push(
                `${product}: plan expects ${plannedImage}, container ${layout.containers[key]} runs ${actual ?? 'nothing'}`,
            );
        }
    }
    /*
     * And the reverse: a service running that the plan does not mention. A
     * partial plan that lists two products while four are up is not a plan for
     * this host.
     */
    /*
     * ## The reverse check is about *this deployment's* services
     *
     * It used to walk every container on the host, so a unit-scoped plan was
     * `PLAN_STALE` because the other two units were running — which they always
     * are, and that is the point of running them as separate projects.
     *
     * A plan has to mention every service its own compose declares. Whether
     * something else is running on the host is not this deployment's business
     * and must not be able to block it: the unit boundary exists precisely so
     * that one unit's failure or absence cannot take another down.
     */
    for (const key of Object.keys(previous.containers ?? {})) {
        const product = Object.entries(PLAN_PRODUCT_TO_CONTAINER).find(([, value]) => value === key)?.[0];
        if (!product) continue;
        /*
         * Only services this deployment's compose file declares.
         */
        /*
         * The services this deployment's compose declares, which is what the
         * caller resolved for the unit. Absent means "not told", and then the
         * reverse check does not run — guessing would be worse than silence.
         */
        if (!Array.isArray(options.transactionServices) || !options.transactionServices.includes(key)) continue;
        if (!(product in expected)) {
            drift.push(
                `${product}: this deployment runs it (${previous.containers[key].imageId}) but the plan does not name it`,
            );
        }
    }
    if (drift.length > 0) {
        throw Object.assign(
            new Error(`PLAN_STALE: the host is not in the state this plan was approved for: ${drift.join('; ')}`),
            { planStale: true },
        );
    }
}
/**
 * Refuses to start when a previous transaction in this state directory has not
 * finished.
 *
 * The journal is the authority, not the lock: a lock is gone when its process
 * dies, and a journal is exactly what survives that.
 */
function assertNoUnfinishedTransaction(options) {
    const unfinished = listJournals(options.stateDir).filter(
        journal => !TERMINAL_JOURNAL_PHASES.has(journal.phase),
    );
    if (unfinished.length === 0)
        return;
    if (options.abandonJournal === unfinished[0].deployId) {
        /*
         * The operator named this exact transaction. Record the decision rather
         * than deleting the evidence: a journal that simply disappears leaves
         * no trace that anything was abandoned.
         */
        advanceJournal(options.stateDir, unfinished[0].deployId, 'ROLLED_BACK', {
            abandoned: true,
            abandonedAt: new Date().toISOString(),
        });
        return;
    }
    throw Object.assign(
        new Error(
            `an unfinished deployment is recorded in ${options.stateDir}: ` +
                unfinished
                    .map(journal => `${journal.deployId} at ${journal.phase}`)
                    .join(', ') +
                '. Run `pnpm deploy:recover` before starting a new deployment.',
        ),
        { unfinishedTransactions: unfinished.map(journal => journal.deployId) },
    );
}
const TERMINAL_JOURNAL_PHASES = new Set(['COMMITTED', 'ROLLED_BACK']);
/**
 * Refuses to deploy onto a port another service is already publishing.
 *
 * ## Why it checks only the unit's ports
 *
 * This iterated every port in the layout — all four products' — while the
 * containers it was willing to replace came from `previous`, which is this
 * deployment's own. A Playground deployment therefore examined Admin's and the
 * AI unit's ports, found their services there, and refused: "port 8080 is
 * already used by zeus-admin; refusing to replace an unrelated service".
 *
 * On a host running three projects, that is every deployment after the first.
 * The ports that matter are the ones this deployment is about to publish, and
 * the layout it is given is the scoped one.
 */
function assertPortOwnership(layout, previous) {
    const owners = publishedPortOwners();
    const allowed = new Set(Object.values(previous.containers).map(container => container.name));
    /*
     * A port key the layout does not carry is skipped rather than compared as
     * `undefined`, which is what `publishedPortOwners` would then look up.
     */
    for (const [key, port] of Object.entries(layout.ports ?? {})) {
        if (typeof port !== 'number') continue;
        const owner = owners.get(port);
        if (owner && !allowed.has(owner)) {
            throw new Error(`port ${port} (${key}) is already used by ${owner}; refusing to replace an unrelated service`);
        }
    }
}
export function assertCaddyUpstreams(layout) {
    if (!layout.caddyFile || !layout.caddyUpstreams)
        return;
    if (!fs.existsSync(layout.caddyFile)) {
        throw new Error(`Caddyfile is missing: ${layout.caddyFile}`);
    }
    const content = fs.readFileSync(layout.caddyFile, 'utf8');
    for (const [host, upstream] of Object.entries(layout.caddyUpstreams)) {
        if (!content.includes(host)) {
            throw new Error(`Caddyfile does not contain the ${host} site block`);
        }
        if (!content.includes(`reverse_proxy ${upstream}`)) {
            throw new Error(`Caddyfile does not route ${host} to the expected upstream ${upstream}`);
        }
    }
}
function preflightAdminDatabase(previous, layout) {
    const container = previous.containers.admin;
    if (!container || !container.running)
        return;
    const databaseFile = container.env.ZEUS_ADMIN_DB ?? '/data/admin.sqlite';
    const result = execDatabaseProbe(container.name, databaseFile, true);
    if (!result.exists)
        return;
    if (!result.ok) {
        throw new Error(`production Admin database is not safe to migrate: ${result.message}`);
    }
    if (result.users > 0 && result.activeAdmins === 0) {
        throw new Error('production Admin database has users but no active administrator; refusing to auto-reset');
    }
}
function preflightAiDatabase(previous, layout) {
    const container = previous.containers.aiHost;
    if (!container || !container.running)
        return;
    const databaseFile = aiDatabaseFile(container.env);
    if (!databaseFile) {
        throw new Error('cannot preflight the AI database: the host declares no database path');
    }
    const result = execDatabaseProbe(container.name, databaseFile, false);
    if (result.exists && !result.ok) {
        throw new Error(`production AI database is corrupt: ${result.message}`);
    }
}
function execDatabaseProbe(container, databaseFile, admin) {
    const script = `
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
const file = process.env.ZEUS_PROBE_DB
const exists = fs.existsSync(file)
if (!exists) { console.log(JSON.stringify({exists:false,ok:true,message:'missing'})); process.exit(0) }
const db = new DatabaseSync(file, { readOnly: true })
const messages = db.prepare('PRAGMA quick_check').all().flatMap(row => Object.values(row)).filter(value => typeof value === 'string')
const ok = messages.length === 1 && messages[0] === 'ok'
let users = 0
let activeAdmins = 0
if (process.env.ZEUS_PROBE_ADMIN === 'true') {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get()
  if (table) {
    users = db.prepare('SELECT COUNT(*) AS count FROM users').get().count
    activeAdmins = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='admin' AND status='active'").get().count
  }
}
db.close()
console.log(JSON.stringify({exists:true,ok,message:messages.join('; '),users,activeAdmins}))
`;
    const result = dockerCapture([
        'exec',
        '-e',
        `ZEUS_PROBE_DB=${databaseFile}`,
        '-e',
        `ZEUS_PROBE_ADMIN=${admin}`,
    ], container, ['node', '--input-type=module', '-e', script]);
    if (result.status !== 0) {
        throw new Error(`database preflight failed inside ${container}`);
    }
    try {
        return JSON.parse(lastLine(stdoutText(result)) || '{}');
    }
    catch {
        throw new Error(`database preflight returned invalid output from ${container}`);
    }
}
// ---------------------------------------------------------------------------
// Backup
function backupDatabases(previous, layout, stateDir) {
    const directory = path.join(stateDir, 'backups', timestamp());
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const summary = { directory };
    const admin = previous.containers.admin;
    if (admin?.running) {
        const file = backupDatabase({
            container: admin.name,
            source: admin.env.ZEUS_ADMIN_DB ?? '/data/admin.sqlite',
            dataDir: layout.dataDirs.admin,
            directory,
            name: 'admin.sqlite',
            verifierImage: previous.containers.admin.image,
            admin: true,
        });
        if (file)
            summary.admin = file;
    }
    /*
     * The AI Host, when this deployment has one.
     *
     * It is absent from the production AI unit: the workbench is BYOK and keeps
     * nothing server-side, so `previous.containers.aiHost` is undefined and
     * this block is skipped — which is the whole of what "no AI data to back
     * up" means. `full-stack` still runs the Host, and there this branch does
     * the work it always did.
     *
     * The condition is the container's existence, not the unit's name: a unit
     * that starts running a Host again needs no change here, and one that stops
     * cannot back up a container it does not have.
     */
    const aiHost = previous.containers.aiHost;
    if (aiHost?.running) {
        const source = requireAiDatabaseFile(aiHost.env, 'backing up the AI database');
        /*
         * The backup is named after the file it came from. A constant
         * `ai.sqlite` was how a restore could be pointed at a different file
         * from the one that was captured — the two names never had to agree.
         */
        const file = backupDatabase({
            container: aiHost.name,
            source,
            dataDir: layout.dataDirs.ai,
            directory,
            name: databaseFileName(source),
            verifierImage: aiHost.image,
            admin: false,
        });
        if (file)
            summary.ai = file;
        const workspace = backupWorkspace(layout.dataDirs.ai, directory, aiHost.image);
        if (workspace)
            summary.aiWorkspace = workspace;
    }
    const lines = [];
    for (const entry of [summary.admin, summary.ai, summary.aiWorkspace]) {
        if (entry)
            lines.push(`${entry.sha256.slice(7)}  ${path.basename(entry.file)}`);
    }
    if (lines.length > 0) {
        fs.writeFileSync(path.join(directory, 'SHA256SUMS'), `${lines.join('\n')}\n`);
    }
    return summary;
}
function backupDatabase(input) {
    const targetName = `.zeus-deploy-backup-${input.name}`;
    const target = `/data/${targetName}`;
    const hostTarget = path.join(input.dataDir, targetName);
    const script = `
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
const source = process.env.ZEUS_BACKUP_SOURCE
const target = process.env.ZEUS_BACKUP_TARGET
if (!fs.existsSync(source)) { console.log('MISSING'); process.exit(0) }
fs.rmSync(target, { force: true })
const db = new DatabaseSync(source)
db.exec("VACUUM INTO '" + target.replace(/'/g, "''") + "'")
db.close()
const backup = new DatabaseSync(target, { readOnly: true })
const rows = backup.prepare('PRAGMA quick_check').all()
backup.close()
console.log(JSON.stringify(rows))
`;
    const probe = dockerCapture([
        'exec',
        '-e',
        `ZEUS_BACKUP_SOURCE=${input.source}`,
        '-e',
        `ZEUS_BACKUP_TARGET=${target}`,
    ], input.container, ['node', '--input-type=module', '-e', script]);
    if (probe.status !== 0) {
        throw new Error(`database backup failed inside ${input.container}`);
    }
    if (stdoutText(probe).trim() === 'MISSING') {
        console.warn(`[stage2] ${input.container} has no database at ${input.source}`);
        return undefined;
    }
    const file = path.join(input.directory, input.name);
    try {
        fs.copyFileSync(hostTarget, file);
    }
    catch (error) {
        throw new Error(`failed to copy the database backup out of ${input.container}: ${error instanceof Error ? error.message : String(error)}`);
    }
    finally {
        dockerCapture(['exec'], input.container, ['rm', '-f', target], true);
    }
    const check = verifyBackupFile(input.verifierImage, input.directory, input.name);
    if (!check.ok) {
        throw new Error(`backup verification failed: ${check.messages}`);
    }
    return {
        file,
        sha256: sha256File(file),
        sqliteCheck: check.messages,
    };
}
function backupWorkspace(dataDir, directory, image) {
    if (!fs.existsSync(path.join(dataDir, 'workspace')))
        return undefined;
    const file = path.join(directory, 'ai-workspace.tgz');
    const archive = spawnSync('docker', [
        'run',
        '--rm',
        '--user',
        '0',
        '-v',
        `${dataDir}:/data:ro`,
        '-v',
        `${directory}:/backup`,
        '--entrypoint',
        'sh',
        image,
        '-c',
        'tar -czf /backup/ai-workspace.tgz -C /data workspace',
    ], { encoding: 'utf8' });
    if (archive.status !== 0) {
        throw new Error('failed to archive the AI workspace');
    }
    const listing = spawnSync('docker', [
        'run',
        '--rm',
        '--user',
        '0',
        '-v',
        `${directory}:/backup:ro`,
        '--entrypoint',
        'sh',
        image,
        '-c',
        'tar -tzf /backup/ai-workspace.tgz | wc -l',
    ], { encoding: 'utf8' });
    if (listing.status !== 0) {
        throw new Error('failed to verify the AI workspace archive');
    }
    const entries = Number(stdoutText(listing).trim());
    if (!Number.isInteger(entries) || entries < 1) {
        throw new Error('AI workspace archive is empty');
    }
    return { file, sha256: sha256File(file), entries };
}
function verifyBackupFile(image, directory, name) {
    const script = `
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync('/backup/' + process.env.ZEUS_BACKUP_NAME, { readOnly: true })
const rows = db.prepare('PRAGMA quick_check').all()
const messages = rows.flatMap(row => Object.values(row)).filter(value => typeof value === 'string')
console.log(JSON.stringify({ok: messages.length === 1 && messages[0] === 'ok', messages: messages.join('; ')}))
db.close()
`;
    const result = dockerCapture([
        'run',
        '--rm',
        '--network',
        'none',
        '--user',
        '0',
        '-v',
        `${directory}:/backup:ro`,
        '-e',
        `ZEUS_BACKUP_NAME=${name}`,
        '--entrypoint',
        'node',
        image,
    ], undefined, ['--input-type=module', '-e', script]);
    if (result.status !== 0)
        return { ok: false, messages: 'verifier failed' };
    try {
        return JSON.parse(lastLine(stdoutText(result)) || '{}');
    }
    catch {
        return { ok: false, messages: 'verifier returned invalid output' };
    }
}
// ---------------------------------------------------------------------------
// Replacement and rollback
/**
 * Renames and stops the previous stack, one container at a time.
 *
 * ## The journal write is the point, and it is not optional
 *
 * A crash between two renames leaves a set where some containers are under
 * their own names and some under `-r44-rollback-*`. A record written after the
 * loop describes neither, so the record is written after *each* rename — and a
 * failure to write it stops the loop.
 *
 * The previous version caught and discarded that failure. The comment said it
 * was to avoid masking the rename, and what it actually did was continue
 * renaming containers after the record of the renames had been lost: a kill
 * later leaves containers whose restore names exist nowhere. Losing the record
 * is the failure the record exists to prevent, so it is fatal here.
 *
 * `onStopped` is the test-only hook. It is called after each container is
 * renamed *and* stopped, so a checkpoint placed on it sees a container that is
 * genuinely down rather than one mid-rename.
 */
async function stopPreviousContainers(previous, onRenamed, onStopped, guard = {}) {
    const stamp = timestamp();
    let stoppedCount = 0;
    /*
     * Only the containers this deployment owns, decided from the scope.
     *
     * The accident stopped four containers for a one-container deployment
     * because `previous` held four. Callers now pass a scoped record, and this
     * refuses a record that is wider than the scope anyway — a defence in depth,
     * because "the caller passed the right layout" is exactly the assumption
     * that failed.
     */
    const owned = Object.values(previous.containers).filter(container => {
        if (!guard.scope) return true;
        return guard.scope.transactionKeys.includes(container.key);
    });
    const foreign = Object.values(previous.containers).filter(container => !owned.includes(container));
    if (foreign.length > 0) {
        throw new Error(
            `refusing to stop ${foreign.map(container => container.name).join(', ')}: ` +
                `the ${guard.scope?.deploymentUnit ?? 'unknown'} unit does not own them`,
        );
    }
    for (const container of owned) {
        const renamed = `${container.name}-r44-rollback-${stamp}`;
        /*
         * The identity is persisted *before* the rename.
         *
         * A kill between `docker rename` and the journal write used to leave a
         * container under a rollback name with nothing recording that it was
         * ever ours. The id and name go into the record first, so a recovery
         * started afterwards can recognise the same container rather than
         * matching a `-r44-rollback-` prefix and claiming whatever it finds.
         */
        container.renamedFrom = { name: container.name, id: container.containerId };
        const rename = runGuarded({
            guard,
            intent: {
                operation: 'rename',
                serviceKey: container.key,
                containerName: container.name,
                expectedContainerId: container.containerId,
            },
            observed: { containerId: container.containerId, composeProject: container.composeProject },
            perform: () =>
                spawnSync('docker', ['rename', container.name, renamed], {
                    encoding: 'utf8',
                }),
        });
        if (rename.status !== 0) {
            throw new Error(`failed to preserve ${container.name} for rollback`);
        }
        previous.renamed.push({ from: renamed, to: container.name, containerId: container.containerId });
        if (onRenamed) {
            onRenamed(previous.renamed);
        }
        if (container.running) {
            runGuarded({
                guard,
                intent: {
                    operation: 'stop',
                    serviceKey: container.key,
                    containerName: renamed,
                    expectedContainerId: container.containerId,
                },
                observed: { containerId: container.containerId, composeProject: container.composeProject },
                perform: () => spawnSync('docker', ['stop', renamed], { encoding: 'utf8' }),
            });
        }
        stoppedCount += 1;
        if (onStopped) await onStopped(stoppedCount);
    }
}
/*
 * Async, because a checkpoint inside it parks the process.
 *
 * The function's body is synchronous apart from the barriers: every Docker call
 * is `spawnSync` and every reader is injected. Returning a promise from what
 * used to be a synchronous function is safe for the callers that already
 * `await` it, and the one that does not — the transaction's own rollback — is
 * inside an `async` function and awaits it too.
 */
export async function rollbackDeployment(previous, layout, backups, options, envFile, dependencies = {}) {
    /*
     * ## The recovery runs on the same scope as the deployment
     *
     * `dependencies.scope` is what the transaction built before anything moved.
     * A recovery started from a journal passes the scope it read back from the
     * journal. When neither exists the rollback still runs — the local
     * integration path has no production to protect — but every mutating helper
     * below takes the scope from here and refuses to act on a service it does
     * not name.
     */
    const guard = {
        scope: dependencies.scope,
        audit: dependencies.audit,
        deployId: dependencies.deployId,
        /*
         * The positional layout is the scoped one the caller built. Recovery
         * rebuilt it from the journal; a caller that also passes `layout` in
         * dependencies is describing the same document. Defaulting to the
         * positional argument keeps the scope-aware filters below from walking
         * nothing when the dependency is omitted.
         */
        layout: dependencies.layout ?? layout,
    }
    /*
     * Previous state is checked against the scope on the way in, not only on
     * the way out. A record that names services this deployment does not own
     * describes a stack that was never this deployment's to restore.
     */
    if (guard.scope) assertPreviousStateInScope(guard.scope, previous)
    const startedAt = new Date().toISOString();
    const restoredDatabases = [];
    const restoredWorkspaces = [];
    const restoredContainers = [];
    const errors = [];
    const warnings = [];
    const removedStale = [];
    const services = [];
    let workspaceRestored = backups?.aiWorkspace === undefined;
    /*
     * The rollback must not run `compose down --remove-orphans`.
     *
     * `stopPreviousContainers` renames each previous container to
     * `<name>-r44-rollback-<stamp>` before the candidate starts, exactly so a
     * rollback can rename it back. Compose does not recognise the renamed
     * container as its service any more — the service is keyed by
     * `container_name` — so `--remove-orphans` deletes it. The rollback then
     * finds nothing to rename and reports
     * `failed to rename … back to …` for all four.
     *
     * That is what happened on the first two-version drill: the transaction
     * recorded four healthy previous containers, the upgrade failed at
     * `after-health`, and the rollback destroyed the very artifacts it was
     * about to restore. `compose stop` leaves the containers in place and is
     * all the rollback needs.
     */
    const stop = dependencies.composeStop ?? composeStop;
    const restoreDatabase = dependencies.restoreDatabase ?? restoreDatabaseFile;
    const restoreWorkspace = dependencies.restoreWorkspace ?? restoreWorkspaceArchive;
    const renameContainer = dependencies.renameContainer ??
        ((from, to) => {
            const result = spawnSync('docker', ['rename', from, to], { encoding: 'utf8' });
            if (result.status !== 0) {
                /*
                 * The daemon's own words. A bare `false` here produced
                 * "failed to rename … back to …" with no reason, and the reason
                 * is the whole diagnosis: a name collision and a missing
                 * container look identical from the boolean.
                 */
                console.warn(`[stage2] docker rename ${from} -> ${to}: ${(result.stderr ?? '').trim()}`);
            }
            return result.status === 0;
        });
    const startContainer = dependencies.startContainer ??
        ((name) => spawnSync('docker', ['start', name], { encoding: 'utf8' }).status === 0);
    const waitForHealth = dependencies.waitForHealth ?? waitForHealthSync;
    const fetchBuildInfo = dependencies.fetchBuildInfo ?? fetchJsonDigest;
    try {
        /*
         * `compose stop` stops every service in *this project's* compose file.
         * In a unit deployment that is the unit's services and nothing else,
         * and the project name is what makes that true — it is passed on every
         * call and cannot be defaulted. The guard records it either way.
         */
        stop(options, envFile, guard);
    }
    catch (error) {
        errors.push(`failed to stop the candidate containers: ${errorMessage(error)}`);
    }
    if (backups) {
        if (backups.admin) {
            try {
                restoreDatabase(backups.admin.file, layout.dataDirs.admin, 'admin.sqlite', previous.containers.admin?.image ?? options.images.admin.image, guard);
                restoredDatabases.push(backups.admin.file);
            }
            catch (error) {
                errors.push(`failed to restore the Admin database: ${errorMessage(error)}`);
            }
        }
        if (backups.ai) {
            try {
                /*
                 * The restore writes the file the backup was taken from — read
                 * from the backup itself, not from a constant. A backup named
                 * `ai-host.sqlite` restored into `ai.sqlite` is a write to a
                 * path the running Host does not read, which reports success
                 * and changes nothing.
                 */
                restoreDatabase(
                    backups.ai.file,
                    layout.dataDirs.ai,
                    path.basename(backups.ai.file),
                    previous.containers.aiHost?.image ?? options.images.aiHost.image,
                    guard,
                );
                restoredDatabases.push(backups.ai.file);
            }
            catch (error) {
                errors.push(`failed to restore the AI database: ${errorMessage(error)}`);
            }
        }
        if (backups.aiWorkspace) {
            try {
                const result = restoreWorkspace({
                    archive: backups.aiWorkspace,
                    dataDir: layout.dataDirs.ai,
                    image: previous.containers.aiHost?.image ?? options.images.aiHost.image,
                });
                for (const warning of result.warnings) {
                    console.warn(`[stage2] ${warning}`);
                }
                restoredWorkspaces.push(backups.aiWorkspace.file);
                workspaceRestored = true;
            }
            catch (error) {
                /*
                 * A workspace that cannot be restored is reported, and the
                 * container rollback still proceeds.
                 *
                 * The first version treated it as fatal by pushing onto
                 * `errors`, which is the same array used for "the previous
                 * container could not be brought back". Those are different
                 * outcomes: an unrestored workspace is lost conversations
                 * (bad, and `requiresManualIntervention` says so), while an
                 * unrestored container is a deployment that is not running.
                 * Conflating them made a rollback that restored every
                 * container also report failure.
                 */
                workspaceRestored = false;
                warnings.push(`the AI workspace could not be restored: ${errorMessage(error)}`);
            }
        }
    }
    /*
     * Bring the previous stack back up from its image set, not by renaming.
     *
     * `docker compose up` reconciles by compose labels and `container_name`,
     * so it removes and recreates the containers it owns. The rename in
     * `stopPreviousContainers` was meant to preserve them, and it does not:
     * the compose project still recognises the renamed container as its
     * orphan and deletes it when the candidate starts. The drill showed
     * `docker rename … No such container` for all four on rollback — the
     * containers were gone, and the previous stack had to be started from
     * scratch anyway.
     *
     * `previous.images` is the set that was running before the switch, taken
     * from `docker inspect` rather than from a tag. Restarting it is the
     * operation that actually restores service; the rename path is kept for
     * the case where a container did survive, because starting what is
     * already running is a no-op.
     */
    /*
     * The image each previous container was actually running.
     *
     * `capturePreviousState` records `imageId` from `docker inspect`, which is
     * the config digest of the bytes that ran — not a tag, so re-tagging
     * between the two deployments cannot change what a rollback restarts.
     */
    const previousImages = {
        ...(previous.containers.playground?.imageId
            ? { playground: previous.containers.playground.imageId }
            : {}),
        ...(previous.containers.admin?.imageId
            ? { admin: previous.containers.admin.imageId }
            : {}),
        ...(previous.containers.aiHost?.imageId
            ? { aiHost: previous.containers.aiHost.imageId }
            : {}),
        ...(previous.containers.workbench?.imageId
            ? { workbench: previous.containers.workbench.imageId }
            : {}),
    }
    for (const entry of [...previous.renamed].reverse()) {
        if (renameContainer(entry.from, entry.to)) {
            if (startContainer(entry.to)) restoredContainers.push(entry.to)
            /*
             * ## A restored container must leave the rename list
             *
             * The state-driven pass below acts on every entry still in
             * `previous.renamed`: it removes whatever holds `entry.to` to
             * clear the way, then renames `entry.from` back. Once this loop
             * has renamed the previous container back and started it, the
             * entry describes work that is already done — and leaving it in
             * the list made the second pass treat the container this loop had
             * just restored as the occupant to remove.
             *
             * Measured on 2026-12-02 in the isolation matrix, ten cases: the
             * audit trail for one failure injection is
             * `rename -> stop -> remove <name> -> remove <name>-r44-rollback-*`,
             * after which the unit has no container at all and the rollback
             * reports `playground=absent`. The removal was authorized because
             * the name belongs to the scope; what the guard could not know is
             * that the container behind it was the previous one, three
             * milliseconds old.
             */
            previous.renamed = previous.renamed.filter(candidate => candidate !== entry)
            continue
        }
        /*
         * The container is gone or its name is taken by the candidate. That is
         * expected after a `compose up` on the candidate, and it is not itself
         * an error: the state-driven pass below either clears the occupant and
         * renames the preserved container back, or lets compose recreate the
         * service from the recorded image set.
         */
    }
    /*
     * Before `compose up` can recreate a service, the *name* has to be free.
     *
     * A crash between `SWITCHING` and `HEALTHY` leaves some containers renamed
     * to `<name>-r44-rollback-*` and the rest untouched. `compose up` wants to
     * create `<name>`, and the renamed container holds nothing it recognises —
     * but the untouched ones do, and those conflict. The recovery has to settle
     * on one path: rename what can be renamed back, remove what cannot, and
     * then let compose create the whole set at the previous images.
     */
    /*
     * Reconcile to the target set, not to "did the rename work".
     *
     * The previous condition was `restoredContainers.length === 0` — one
     * successful rename out of four was enough to skip the fallback, leaving
     * three services on the candidate image while the transaction reported a
     * rollback. The question is not how many renames succeeded; it is whether
     * every service is running the image it ran before.
     */
    /*
     * One reconciliation, decided from each container's actual state.
     *
     * ## What this replaces
     *
     * The previous rule was "does the image id match". That answers whether the
     * right bytes are on the machine and not whether the service is running —
     * and the state a SIGKILL during `SWITCHING` leaves behind is exactly the
     * case where the two differ: `stopPreviousContainers` stopped every
     * container and kept it, so all four hold the right image and none of them
     * is up. The rule found no mismatch, skipped the restart, and reported a
     * stack that was not answering.
     *
     * This was reproduced in real Docker before the code was changed; see
     * `scripts/release/reproduce-recovery-stop.mjs`, which builds that state,
     * prints `targetMismatch = EMPTY`, and shows the state-aware pass deciding
     * START for all four.
     *
     * ## Why one pass
     *
     * The old code walked `previous.renamed` twice — once here and once above —
     * with the same repair performed by both. Two passes that can both rename
     * the same container are one pass too many: the second finds the name it
     * wanted already taken by the container the first just restored.
     */
    const composeProject = options.projectName;
    /*
     * Two readers, one shape.
     *
     * A real recovery uses `inspectStack`, which asks Docker for existence,
     * running state, health and labels. A test injects `inspectImageId`, which
     * answers only "what image is under this name" — and the state is derived
     * from that plus the fact that a name which answers at all exists. Saying
     * `running: true` in that case is the assumption the injected reader
     * makes; it is stated here rather than silently substituted, because a
     * test that says "every service is at its previous image" is a test about
     * the images.
     */
    const readStack =
      dependencies.inspectStack ??
      (arguments_ => {
        if (!dependencies.inspectImageId) return inspectStack(arguments_)
        const services = {}
        for (const [key, name] of Object.entries(arguments_.layout?.containers ?? {})) {
          const imageId = dependencies.inspectImageId(name)
          services[key] = {
            serviceId: key,
            containerName: name,
            exists: imageId !== undefined,
            running: imageId !== undefined,
            paused: false,
            health: 'none',
            imageId,
            state:
              imageId === undefined
                ? 'ABSENT'
                : imageId === arguments_.previousImages?.[key]
                  ? 'RUNNING'
                  : 'WRONG_IMAGE',
          }
        }
        return services
      });

    /*
     * Renames the journal did not record are found by scanning first.
     *
     * A kill between `docker rename` and the journal write leaves a container
     * under `-r44-rollback-*` with no record of it. `docker ps` is the authority
     * on names, so the map is completed before the pass that acts on it.
     *
     * The id is read here too, because it is what the guard checks a renamed
     * container against. An entry discovered without one is a container the
     * rollback can rename but not remove — and removal is the path it needs
     * when the rename-back fails.
     */
    for (const [name, actual] of Object.entries(discoverRenamed(layout, guard.scope))) {
      const known = previous.renamed.some(entry => entry.from === actual)
      if (!known) {
        previous.renamed.push({ from: actual, to: name, containerId: inspectContainer(actual)?.containerId })
      }
    }

    const before = readStack({ layout, previousImages, composeProject })
    const actions = {}
    const refused = []

    for (const [key, service] of Object.entries(before)) {
      const action = actionFor(service.state)
      actions[key] = { state: service.state, action }

      if (action === 'REFUSE') {
        /*
         * A container this deployment does not own is not repaired by touching
         * it. A foreign compose project answers on the same port, or a container
         * whose state could not be read at all — either way, acting on it is how
         * one incident becomes somebody else's.
         */
        refused.push(`${key}: ${service.state}${service.why ? ` (${service.why})` : ''}`)
        continue
      }

      if (action === 'KEEP') continue

      if (action === 'START') {
        /*
         * The container exists with the right image and is stopped. Starting it
         * is the operation; recreating it would throw away the very artifact
         * the previous state recorded.
         */
        const renamed = previous.renamed.find(entry => entry.to === service.containerName)
        if (renamed) {
          /*
           * It is stopped under a rollback name. Give it its own name back
           * first, so compose recognises it and an operator can find it.
           */
          if (inspectImageId(renamed.to) !== undefined) removeContainer(renamed.to, guard, { serviceKey: key })
          if (renameContainer(renamed.from, renamed.to)) {
            previous.renamed = previous.renamed.filter(entry => entry !== renamed)
            if (startContainer(renamed.to)) restoredContainers.push(renamed.to)
            continue
          }
        }
        if (startContainer(service.containerName)) restoredContainers.push(service.containerName)
        continue
      }

      /*
       * `CREATE` and `RECREATE` end in the same place: the container is taken
       * out of the way if it exists, and compose is asked for the whole set
       * from the previous images. Doing them in the loop would run `compose up`
       * four times; the flag defers it to one call below.
       */
      actions[key].needsCompose = true
    }

    if (refused.length > 0) {
      errors.push(`refusing to repair containers this deployment does not own: ${refused.join('; ')}`)
    }

    /*
     * A kill inside the recovery itself.
     *
     * ## Why this is the hardest of the seven
     *
     * Every other checkpoint interrupts a deployment that has an untouched
     * previous stack behind it. This one interrupts the repair: some services
     * may have been renamed back, some restarted, and the compose call that
     * would finish the set has not run. A second recovery then reads a state
     * that is neither "before" nor "after", and the two ways to get it wrong
     * are to refuse (the host stays down) and to run the whole thing again
     * blindly (a container renamed twice, a database restored over live
     * writes).
     *
     * The barrier sits *after* the state-aware pass has decided and *before*
     * the compose call acts, which is the window where the second recovery's
     * decision differs from the first's.
     */
    await reachCheckpoint('DURING_RECOVERY', checkpointOptions(options));

    /*
     * The rename map is applied for containers that are absent or wrong, and
     * then compose recreates the set. This is the same single call the old code
     * made, now reached for a reason the state supports rather than for a
     * count of successful renames.
     */
    for (const entry of [...previous.renamed].reverse()) {
      /*
       * ## A rename entry outside the scope is not acted on
       *
       * The accident's rollback refused `admin`, `aiHost` and `workbench` as
       * FOREIGN_PROJECT — and then this loop removed all three, because it
       * decided from the *name* in a record it had already been told was too
       * wide. The refusal has to reach the operation, so the loop asks the
       * scope first and the name second.
       *
       * A stale record written before the scope existed is the case this
       * catches. The correct outcome for those entries is to leave them alone
       * and say so.
       */
      if (guard.scope) {
        const key = nameToKey(guard.layout, entry.to)
        if (key !== undefined && !guard.scope.transactionKeys.includes(key)) {
          warnings.push(`left ${entry.from} alone: it is not part of the ${guard.scope.deploymentUnit} unit`)
          continue
        }
      }
      /*
       * ## The key comes from the layout name, and the id from the record
       *
       * `entry.from` is the renamed container (`…-r44-rollback-<stamp>`) and
       * `entry.to` is the layout name it will be renamed back to. `nameToKey`
       * only knows layout names, so asking it about `entry.from` returned
       * `undefined` — and a removal with no key and a name outside the scope is
       * refused by the guard. The rollback could not remove the container it
       * had renamed, which is how a failed deployment became an outage.
       *
       * The recorded id belongs to the *preserved* container. The one holding
       * `entry.to` is the candidate the failed deployment started, and it has a
       * different id by definition — passing the recorded one here refuses the
       * removal that clears the way for the rename.
       */
      const entryKey = nameToKey(guard.layout, entry.to)
      const owned = inspectImageId(entry.to) !== undefined
      if (owned) removeContainer(entry.to, guard, { serviceKey: entryKey })
      if (renameContainer(entry.from, entry.to)) {
        if (startContainer(entry.to) && !restoredContainers.includes(entry.to)) {
          restoredContainers.push(entry.to)
        }
        continue
      }
      /*
       * The renamed container is gone or its name is taken. Neither can be
       * fixed by renaming again; stopping it and letting compose recreate from
       * the recorded image is the path that ends in a consistent set.
       */
      if (removeContainer(entry.from, guard, { serviceKey: entryKey, expectedContainerId: entry.containerId })) {
        removedStale.push(entry.from)
      }
    }

    /*
     * Whatever holds one of *this deployment's* names but is not running the
     * expected image is a candidate leftover.
     *
     * ## The condition that authorized deleting three foreign containers
     *
     * It used to read `actual !== previousImages[nameToKey(layout, name)]` over
     * every name in the layout. A service with no entry in `previousImages`
     * — every service outside this unit — compared `sha256:...` against
     * `undefined`, which is true, which authorized the removal. A comparison
     * that cannot succeed is not a check.
     *
     * The name has to belong to a service this deployment recorded before its
     * absence from the image set means anything.
     */
    for (const name of Object.values(guard.layout?.containers ?? {})) {
      const key = nameToKey(guard.layout, name)
      if (key === undefined) continue
      if (!Object.hasOwn(previousImages, key)) continue
      const actual = inspectImageId(name)
      if (actual && actual !== previousImages[key]) {
        if (removeContainer(name, guard, { serviceKey: key })) removedStale.push(name)
      }
    }

    /*
     * Compose recreates the set when any service was absent or wrong, and it is
     * also the path that brings back a stopped one whose own container was
     * removed between the snapshot and here. `KEEP` and a successful `START`
     * are not reasons to call it: `compose up` on a running, correct stack
     * would restart containers that are already serving.
     */
    const needsCompose = Object.values(actions).some(entry => entry.needsCompose === true)
    const stillDown = Object.entries(actions).filter(([, entry]) => entry.action === 'START')
    if (needsCompose || stillDown.length > 0) {
      try {
        /*
         * ## A legacy adoption rolls back to the compose that was there
         *
         * `composeUpWithImages` starts the previous *images* from the compose
         * this deployment wrote — the right operation for an upgrade of a
         * project this engine created, because the compose only changed its
         * image references.
         *
         * It is the wrong operation for a first adoption. The project was
         * created from a compose file that this repository did not write: it
         * has its own environment sources, its own networks and possibly its own
         * internal ports. Restoring images into our compose produces a stack
         * nobody has run, and calling that "recovered" would be the claim the
         * brief forbids.
         *
         * `options.previousSnapshot` is that compose, captured before anything
         * was stopped.
         *
         * ## The snapshot is in the options, or in the record
         *
         * A legacy adoption captures the previous project's compose before it
         * stops anything, and the rollback's only correct move is to replay
         * *that* file. `composeUpWithImages` would use this deployment's
         * template, which was written for the candidate — on the Playground it
         * has no host `nginx.conf` mount, so the previous image comes up with
         * nginx configured for nothing: the container is healthy by its own
         * probe and serves 502 to everyone else.
         *
         * The path was read from `options.previousSnapshot` alone. A recovery
         * reconstructs its options, so the field can be absent while the file
         * is right there on disk — and the previous-state record now carries
         * it, so one file answers the question for a process that did not
         * capture it.
         */
        const snapshotPath = options.previousSnapshot?.composeSnapshotPath ?? previous?.previousSnapshotPath
        if (options.previousSnapshot || snapshotPath) {
          /*
           * The journal's record is the fallback for everything the replay
           * needs: the compose path, the project name, and the image digests.
           * `previous.containers` carries `imageId` per service, which is what
           * the replay pins.
           */
          const snapshot = options.previousSnapshot ?? {
            composeProject: options.projectName,
            composeSnapshotPath: snapshotPath,
            services: Object.entries(previous?.containers ?? {}).map(([key, container]) => ({
              serviceId: key,
              containerName: container.name,
              imageReference: container.image,
              configDigest: container.imageId,
              wasRunning: container.running === true,
            })),
          }
          replaySnapshotCompose({ ...options, previousSnapshot: snapshot }, envFile, guard)
        }
        else {
          composeUpWithImages(options, envFile, previousImages, guard, previousImages)
        }
        for (const name of Object.values(layout.containers)) {
          if (!restoredContainers.includes(name)) restoredContainers.push(name)
        }
      }
      catch (error) {
        errors.push(`failed to restart the previous stack: ${errorMessage(error)}`)
      }
    }

    /*
     * The service set is verified independently of health.
     *
     * Health answers "is something answering on this port". A candidate
     * container that was never replaced answers too. This compares each
     * service's actual image id against the one it ran before the switch, and
     * reports every service separately so a partial restore cannot be summarised
     * as a whole one.
     */
    /*
     * The service set is verified from a fresh read, independently of health.
     *
     * Health answers "is something answering on this port"; a candidate
     * container that was never replaced answers too. This asks the same
     * question the repair asked — is every service running the image it ran
     * before — and reports each one separately so a partial restore cannot be
     * summarised as a whole one.
     */
    const after = readStack({ layout, previousImages, composeProject })
    for (const [key, expected] of Object.entries(previousImages)) {
      const actual = after[key]
      services.push({
        serviceId: key,
        container: layout.containers?.[key],
        expectedImageId: expected,
        actualImageId: actual?.imageId,
        exists: actual?.exists === true,
        running: actual?.running === true,
        health: actual?.health,
        state: actual?.state,
        action: actions[key]?.action,
        restored: actual?.exists === true && actual?.running === true && actual?.imageId === expected,
      })
    }
    const servicesRestored = services.every(entry => entry.restored);
    if (!servicesRestored) {
        const wrong = services.filter(entry => !entry.restored);
        errors.push(
            `the service set is not the previous one: ${wrong
                .map(entry => `${entry.serviceId}=${entry.actualImageId ?? 'absent'}`)
                .join(', ')}`,
        );
    }
    const health = waitForHealth(layout);
    let buildInfoVerified = true;
    for (const [product, expected] of Object.entries(previous.buildInfos)) {
        const actual = fetchBuildInfo(productBuildInfoUrls(layout)[product] ?? '');
        if (!actual || actual !== expected)
            buildInfoVerified = false;
    }
    /*
     * "Needs a human" has two independent causes and they are reported apart.
     *
     * `errors` is the rollback failing — containers not restored, the stack not
     * answering. `warnings` is something the rollback could not carry over —
     * today that means an AI workspace archive that did not verify. Both mean
     * a human should look; only the first means the deployment is not running.
     */
    const requiresManualIntervention =
        errors.length > 0 || warnings.length > 0 || !health || !buildInfoVerified;
    const summary = {
        startedAt,
        finishedAt: new Date().toISOString(),
        restoredContainers,
        restoredDatabases,
        restoredWorkspaces,
        workspaceRestored,
        requiresManualIntervention,
        errors,
        warnings,
        health: health ? 'PASS' : 'FAIL',
        buildInfoVerified,
        removedStale,
        services,
        ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    };
    /*
     * Throw only when the deployment itself is not restored.
     *
     * A lost workspace needs a human and must not be silent, and it is
     * reported through `requiresManualIntervention` and `warnings` — but the
     * stack is serving, so the caller must not receive an exception that reads
     * as "the rollback failed". The first version threw on any manual-
     * intervention condition, which made a fully restored deployment and a
     * broken one indistinguishable at the call site.
     */
    if (errors.length > 0 || !health || !buildInfoVerified) {
        throw Object.assign(new Error(`rollback did not fully restore the previous deployment${errors.length > 0 ? `: ${errors.join('; ')}` : ''}`), { rollback: summary });
    }
    return summary;
}
function restoreDatabaseFile(backup, dataDir, name, image, guard) {
    /*
     * A restore is a write over live production data, and it is the one
     * operation whose damage a rollback cannot undo. The scope check is first,
     * before the backup is even opened: a Playground deployment that reached
     * here is a bug in the caller, and the correct outcome is to refuse rather
     * than to copy Admin's database over itself.
     */
    if (guard?.scope) {
        mutate({
            scope: guard.scope,
            intent: { operation: 'restore-data', transactionId: guard.deployId, dataPath: dataDir },
            audit: guard.audit,
            perform: () => true,
        })
    }
    const check = verifyBackupFile(image, path.dirname(backup), path.basename(backup));
    if (!check.ok)
        throw new Error('refusing to restore an unverified backup');
    const script = `
set -e
cp "/backup/${name}" "/data/${name}"
rm -f "/data/${name}-wal" "/data/${name}-shm"
chown 10001:10001 "/data/${name}" || true
`;
    const result = spawnSync('docker', [
        'run',
        '--rm',
        '--network',
        'none',
        '--user',
        '0',
        '-v',
        `${dataDir}:/data`,
        '-v',
        `${path.dirname(backup)}:/backup:ro`,
        '--entrypoint',
        'sh',
        image,
        '-c',
        script,
    ], { encoding: 'utf8' });
    if (result.status !== 0) {
        throw new Error(`failed to restore the ${name} backup`);
    }
}
/**
 * Removes the deployment-acceptance account after acceptance. The Admin API
 * is deliberately not used: logging in as the production administrator would
 * revoke the operator's live sessions. The server-side TTL is the fallback if
 * this cleanup cannot run.
 */
function removeAcceptanceUser(layout, guard) {
    /*
     * Only a deployment that ran the Admin acceptance has an acceptance
     * account to remove. A Playground deployment used to run this against a
     * container it did not own — the warning "could not remove the acceptance
     * account" in the accident log is this function reaching into Admin.
     */
    if (guard?.scope && !guard.scope.transactionKeys.includes('admin')) return
    if (!layout?.containers?.admin) return
    const script = `
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
const file = process.env.ZEUS_ACCEPTANCE_DB
if (!fs.existsSync(file)) process.exit(0)
const db = new DatabaseSync(file)
db.exec('PRAGMA foreign_keys = ON')
db.prepare("DELETE FROM sessions WHERE user_id = 'acceptance'").run()
db.prepare("DELETE FROM users WHERE id = 'acceptance' AND role = 'viewer'").run()
db.close()
`;
    const result = dockerCapture(['exec', '-e', 'ZEUS_ACCEPTANCE_DB=/data/admin.sqlite'], layout.containers.admin, ['node', '--input-type=module', '-e', script], true);
    if (result.status !== 0) {
        console.warn('[stage2] could not remove the acceptance account; the Admin TTL will expire it');
    }
}
/**
 * Removes the acceptance credential from the persisted runtime env and
 * recreates only the Admin container. A container restart must never be able
 * to re-seed a deployment-acceptance account.
 */
function stripAcceptanceEnvironment(envFile) {
    const lines = fs
        .readFileSync(envFile, 'utf8')
        .split('\n')
        .filter(line => !line.startsWith('ZEUS_ADMIN_ACCEPTANCE_'));
    fs.writeFileSync(envFile, `${lines.join('\n')}\n`, { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);
}
async function waitForAdminHealth(layout) {
    const url = `http://127.0.0.1:${layout.ports.admin}/api/health`;
    for (let attempt = 0; attempt < 60; attempt += 1) {
        try {
            const response = await fetch(url);
            if (response.ok)
                return;
        }
        catch {
            // wait for the recreated container
        }
        await new Promise(resolve => setTimeout(resolve, 2_000));
    }
    throw new Error('recreated Admin container did not become healthy');
}
function cleanupLocalDeployment(options, envFile) {
    composeDown(options, envFile, true);
    const layout = loadLocalLayout(options);
    fs.rmSync(layout.dataDirs.admin, { recursive: true, force: true });
    fs.rmSync(layout.dataDirs.ai, { recursive: true, force: true });
    fs.rmSync(envFile, { force: true });
}
// ---------------------------------------------------------------------------
// Compose and health
/**
 * Stops this project's containers without removing anything.
 *
 * Used by the rollback, where the containers that must survive have been
 * renamed out from under compose's bookkeeping.
 */
function composeStop(options, envFile, guard) {
    const result = compose(options, envFile, ['stop'], false, guard);
    if (result.status !== 0) {
        console.warn('[stage2] compose stop returned a non-zero status');
    }
}
/**
 * Starts the stack at a given image set, by rewriting the env file compose
 * reads.
 *
 * The env file is the only input `compose.yml` takes, so pointing it at the
 * previous images is how a rollback restarts them. The rewrite is done on a
 * copy that is then restored, because the file is also the record of what the
 * candidate deployed.
 */
/** The transaction key for a container name, from the layout's own map. */
function nameToKey(layout, name) {
    for (const [key, value] of Object.entries(layout.containers ?? {})) {
        if (value === name) return key
    }
    return undefined
}
/** The image id a container currently runs, or undefined when it is absent. */
function inspectImageId(name) {
    const result = dockerCapture(['inspect', '--format', '{{.Image}}', name], undefined, []);
    return result.status === 0 ? stdoutText(result).trim() : undefined;
}
/**
 * Removes a container this deployment owns; returns whether it is gone.
 *
 * `docker rm -f` is the most destructive verb in the recovery and the one the
 * accident used on three foreign containers. It goes through the guard, which
 * reads the scope and — when the caller supplies it — the container's own
 * compose project label. A caller that cannot say which service key it is
 * removing gets a refusal rather than a deletion.
 *
 * ## A renamed container is identified by its id, not its name
 *
 * The guard decides ownership two ways: an in-scope `serviceKey`, or — when
 * there is no key — a `containerName` that appears in `scope.containerNames`.
 * The rollback's removal of a container it had renamed itself passed neither:
 * `nameToKey` looks the name up in `layout.containers`, which holds the
 * *layout* names, and `zeus-playground-r44-rollback-<stamp>` is not one of
 * them. The key came back `undefined`, the name was not in the scope, and the
 * removal was refused with "is not one of this deployment's containers" —
 * about the container this deployment had renamed forty milliseconds earlier.
 *
 * The rollback then had no way to put its own previous container back, the new
 * one was gone, and production was left serving nothing. That is the same
 * shape as the accident: a refusal that is correct in isolation and leaves the
 * recovery with no legal move.
 *
 * `expectedContainerId` is the identity the guard already accepts for exactly
 * this case — the comment on the name check says so, and the rename record
 * carries the id. Passing it is what makes a renamed container recognizable
 * without weakening the name check for a container this deployment never had.
 */
function removeContainer(name, guard, { serviceKey, expectedContainerId } = {}) {
    const perform = () => {
        spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8' });
        return inspectImageId(name) === undefined;
    }
    if (!guard?.scope) return perform()
    const observed = inspectContainer(name) ?? {}
    return mutate({
        scope: guard.scope,
        intent: {
            operation: 'remove',
            transactionId: guard.deployId,
            serviceKey,
            containerName: name,
            ...(expectedContainerId ? { expectedContainerId } : {}),
        },
        observed: {
            containerId: observed.containerId,
            composeProject: observed.composeProject,
        },
        audit: guard.audit,
        perform,
    })
}
/**
 * Containers that hold a layout name under a `-r44-rollback-*` suffix.
 *
 * Returns `{ [layoutName]: actualName }`. Used to recover from the window
 * between `docker rename` and the journal write — the container is renamed but
 * nothing recorded that it was.
 */
function discoverRenamed(layout, scope) {
    const result = dockerCapture(['ps', '-a', '--format', '{{.Names}}\t{{.Label "com.docker.compose.project"}}'], undefined, []);
    if (result.status !== 0) return {};
    const rows = stdoutText(result)
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
            const tab = line.indexOf('\t');
            return tab === -1
                ? { name: line, project: '' }
                : { name: line.slice(0, tab), project: line.slice(tab + 1) };
        });
    const found = {};
    for (const name of Object.values(layout.containers ?? {})) {
        /*
         * ## A prefix is not a claim of ownership
         *
         * This used to accept any container whose name began
         * `<container>-r44-rollback-`. An operator, an older deployment, or a
         * hand-run `docker rename` can produce that name, and the recovery
         * would adopt it — rename it, start it, and report the stack restored
         * with a container this transaction never created.
         *
         * The compose project label is what Docker records about where a
         * container came from, and it survives a rename. A candidate must
         * carry this deployment's project, and when a scope is present the
         * container must be one its own service keys name.
         */
        const match = rows.find(row => {
            if (!row.name.startsWith(`${name}-r44-rollback-`)) return false;
            if (scope && !scopeOwnsContainer(scope, name)) return false;
            return scope ? row.project === scope.composeProject : true;
        });
        if (match) found[name] = match.name;
    }
    return found;
}

/**
 * Starts the stack from the compose file that was running before the adoption.
 *
 * ## Why this is separate from `composeUpWithImages`
 *
 * That function rewrites image references in *our* env file and runs *our*
 * compose. A legacy project was built from a file this repository does not own,
 * and the only thing that is known to work is that file with the environment it
 * came with.
 *
 * The snapshot's compose copy and its environment *paths* are what it uses — not
 * the current env file, which by this point holds the candidate's values.
 *
 * ## What it deliberately does not do
 *
 * It does not `compose down` first. The recovery has already stopped and
 * reconciled the containers it owns, by name; a `down` on a project directory
 * that this repository only borrowed would remove networks and volumes the
 * original file declared and nothing here created.
 */
function replaySnapshotCompose(options, envFile, guard) {
    const snapshot = options.previousSnapshot;
    const problems = [];
    if (!snapshot.composeSnapshotPath || !fs.existsSync(snapshot.composeSnapshotPath)) {
        problems.push(`the previous compose snapshot ${snapshot.composeSnapshotPath ?? '(none)'} is missing`);
    }
    if (typeof snapshot.composeSha256 === 'string') {
        const actual = sha256FileOrUndefined(snapshot.composeSnapshotPath);
        if (actual !== snapshot.composeSha256) {
            problems.push(`the previous compose snapshot is not the file that was captured (${actual} vs ${snapshot.composeSha256})`);
        }
    }
    /*
     * Images are pinned by digest into the environment the snapshot's compose
     * reads. A tag would resolve to whatever the registry holds now, which is
     * not what was running.
     */
    for (const service of snapshot.services ?? []) {
        if (!/^sha256:[0-9a-f]{64}$/.test(String(service.configDigest))) {
            problems.push(`${service.serviceId}: the snapshot records no digest to restore`);
        }
    }
    if (problems.length > 0) {
        throw new Error(`the previous deployment cannot be replayed: ${problems.join('; ')}`);
    }
    /*
     * ## The snapshot's digests reach the environment it is replayed with
     *
     * The comment above states the rule and the code did not apply it: the
     * snapshot's compose was replayed against the deployment's env file, which
     * still held the *candidate's* image. `compose up` therefore resolved
     * `${ZEUS_PLAYGROUND_IMAGE}` to the image the deployment had just failed
     * on, recreated the stack from it, and the rollback reported
     * "the service set is not the previous one" about a container it had itself
     * restored correctly a moment earlier.
     *
     * Measured on 2026-12-02: the previous container was renamed back and
     * running, then removed by this replay, and the host was left serving the
     * candidate with no way back to the image that had been working.
     *
     * The mapping is the same one `composeUpWithImages` uses; only the source
     * of the digest differs — the snapshot's measurement rather than the
     * rollback's target.
     */
    const SNAPSHOT_IMAGE_VARIABLES = {
        playground: 'ZEUS_PLAYGROUND_IMAGE',
        admin: 'ZEUS_ADMIN_IMAGE',
        aiHost: 'ZEUS_AI_HOST_IMAGE',
        workbench: 'ZEUS_AI_WORKBENCH_IMAGE',
    }
    /*
     * ## A legacy compose reads its own variable names, and cannot hold a digest
     *
     * The snapshot is the previous project's file, not ours: the Playground's is
     * `${IMAGE_REPO:-ghcr.io/…}:${IMAGE_TAG:-main}`, and the Admin and AI
     * projects have their own spellings. Writing only `ZEUS_*_IMAGE` leaves
     * those unset, so compose falls back to the file's default — a *tag*
     * resolved against whatever the registry holds now, on a host that pulls
     * from a different registry entirely.
     *
     * Writing the digest into the tag half produces `repo:sha256:…`, which is
     * not a valid reference: measured, `docker compose` answers
     * "invalid reference format". A `${REPO}:${TAG}` template simply cannot
     * express `repo@digest`.
     *
     * So the digest is tagged locally, immutably, under a name this file can
     * spell: `zeus-rollback-<digest prefix>`. A local tag names the exact bytes
     * the snapshot measured — it cannot drift the way a registry tag does,
     * because nothing pushes to it.
     */
    const LEGACY_IMAGE_VARIABLES = {
        playground: ['IMAGE_REPO', 'IMAGE_TAG'],
        admin: ['ADMIN_IMAGE_REPO', 'ADMIN_IMAGE_TAG'],
        aiHost: ['AI_IMAGE_REPO', 'AI_IMAGE_TAG'],
        workbench: ['WORKBENCH_IMAGE_REPO', 'WORKBENCH_IMAGE_TAG'],
    }
    const snapshotImages = {}
    for (const service of snapshot.services ?? []) {
        const variable = SNAPSHOT_IMAGE_VARIABLES[service.serviceId]
        const reference = service.imageReference
        const digest = service.manifestDigest ?? service.configDigest
        if (!variable || typeof reference !== 'string' || typeof digest !== 'string') continue
        const at = reference.lastIndexOf('@')
        const repository = at === -1 ? reference : reference.slice(0, at)
        snapshotImages[variable] = `${repository}@${digest}`

        const legacy = LEGACY_IMAGE_VARIABLES[service.serviceId]
        if (!Array.isArray(legacy)) continue
        /*
         * `docker tag` accepts a digest reference and writes a tag beside it, so
         * this needs no pull: the bytes are already in the daemon, whatever
         * registry they came from.
         */
        const localTag = `zeus-rollback-${digest.replace(/^sha256:/, '').slice(0, 12)}`
        const tagged = spawnSync('docker', ['tag', `${repository}@${digest}`, `${repository}:${localTag}`], { encoding: 'utf8' })
        if (tagged.status === 0) {
            snapshotImages[legacy[0]] = repository
            snapshotImages[legacy[1]] = localTag
        }
        else {
            /*
             * Falling back to the recorded reference is wrong — the template
             * cannot spell it — and falling back to a registry tag is the drift
             * this whole function exists to avoid. Say so and let the replay
             * fail rather than start something unmeasured.
             */
            console.warn(
                `[stage2] could not tag ${repository}@${digest} for the replay: ` +
                    `${(tagged.stderr ?? '').trim() || 'docker tag failed'}`,
            )
        }
    }

    const original = fs.readFileSync(envFile, 'utf8')
    const withSnapshotImages = original
        .split('\n')
        .map(line => {
            const separator = line.indexOf('=')
            if (separator <= 0) return line
            const key = line.slice(0, separator)
            return snapshotImages[key] ? `${key}=${snapshotImages[key]}` : line
        })
        .join('\n')

    fs.writeFileSync(envFile, withSnapshotImages, { mode: 0o600 })
    try {
        /*
         * ## `composeFiles` has to be cleared, not just overridden
         *
         * `composeFileList` reads `options.composeFiles` first and falls back to
         * `options.composeFile`. The production caller supplies the array — the
         * unit template plus `compose.legacy-nginx.yml` — so setting
         * `composeFile` alone left the replay running the *candidate's* file
         * set. The snapshot's own compose, the one file that declares the host
         * `nginx.conf` mount, was never read: the previous image came up with
         * nginx configured for nothing and the container answered no port.
         *
         * Measured on 2026-12-02: every rollback brought the container back
         * with `Mounts: []` while the snapshot on disk had the mount in it, and
         * the branch log said the replay path was taken. The file it was given
         * and the file it ran were two different files.
         */
        composeUp(
            { ...options, composeFiles: undefined, composeFile: snapshot.composeSnapshotPath, projectName: snapshot.composeProject },
            envFile,
            guard,
        )
    }
    finally {
        fs.writeFileSync(envFile, original, { mode: 0o600 })
    }
    console.log(`[stage2] replayed the previous compose ${snapshot.composeSnapshotPath} with ${Object.values(snapshotImages).join(', ') || 'no pinned images'}`)
}

function composeUpWithImages(options, envFile, images, guard, previousImages) {
    /*
     * ## A rollback runs the previous images, so it needs their contract
     *
     * The deployment chose its compose files for the *candidate*. A rollback
     * restarts the previous Playground image, which may be the generation that
     * needs the host configuration mounted — and restarting it with the
     * candidate's file set leaves it listening on nothing, which is a rollback
     * that reports success and serves no page.
     *
     * The contract is re-read from the image about to run. It is measured, not
     * inherited, for the same reason the deployment measures it: the answer
     * belongs to the bytes, not to the deployment that is failing.
     */
    const files = composeFileList(options)
    const base = files[0]
    if (guard?.scope?.deploymentUnit === 'playground' && base.endsWith('playground/compose.yml')) {
        const previousImage = previousImages?.playground
        if (previousImage) {
            try {
                const { contract } = nginxContractOf(previousImage)
                options = { ...options, composeFiles: playgroundComposeFiles(base, contract) }
            }
            catch (error) {
                console.warn(`[stage2] could not read the nginx contract of ${previousImage}: ${errorMessage(error)}`)
            }
        }
    }
    const original = fs.readFileSync(envFile, 'utf8')
    /*
     * Only the images this deployment owns are substituted.
     *
     * The map used to name all four unconditionally. A unit deployment that
     * rolled back would rewrite the AI image variables in an env file whose
     * compose declares no AI service — harmless in itself, and a loaded gun the
     * moment one template is shared. Reading the scope's keys instead means
     * the set of images a rollback touches is the set the deployment owns.
     */
    const all = {
        ZEUS_PLAYGROUND_IMAGE: images.playground,
        ZEUS_ADMIN_IMAGE: images.admin,
        ZEUS_AI_HOST_IMAGE: images.aiHost,
        ZEUS_AI_WORKBENCH_IMAGE: images.workbench,
    }
    const KEY_TO_TRANSACTION = {
        ZEUS_PLAYGROUND_IMAGE: 'playground',
        ZEUS_ADMIN_IMAGE: 'admin',
        ZEUS_AI_HOST_IMAGE: 'aiHost',
        ZEUS_AI_WORKBENCH_IMAGE: 'workbench',
    }
    const replacements = {}
    for (const [variable, value] of Object.entries(all)) {
        if (value === undefined) continue
        if (guard?.scope && !guard.scope.transactionKeys.includes(KEY_TO_TRANSACTION[variable])) continue
        replacements[variable] = value
    }
    const rewritten = original
        .split('\n')
        .map(line => {
            const separator = line.indexOf('=')
            if (separator <= 0) return line
            const key = line.slice(0, separator)
            const value = replacements[key]
            return value ? `${key}=${value}` : line
        })
        .join('\n')
    fs.writeFileSync(envFile, rewritten, { mode: 0o600 })
    try {
        composeUp(options, envFile, guard)
    }
    finally {
        fs.writeFileSync(envFile, original, { mode: 0o600 })
    }
}
function composeUp(options, envFile, guard) {
    compose(options, envFile, ['up', '-d', '--wait', '--wait-timeout', '240'], true, guard);
}
/**
 * `compose down` is refused in production.
 *
 * A `down` on the unit's own project removes every service in its compose
 * file, its networks and — with `-v` — its volumes. The transaction's success
 * path never calls it, and the failure path calls it only for a first
 * deployment in local mode. Allowing it against a production project is how a
 * unit deployment becomes a unit outage: the compose file is the unit's, but
 * the removal is unconditional.
 *
 * Local integration keeps it, and so does a first local deployment, because
 * there the project was created by this run.
 */
function composeDown(options, envFile, volumes = false, guard) {
    if (options.mode === 'online') {
        throw new ScopeRefusal(
            { operation: 'compose-down', composeProject: options.projectName },
            ['compose down is not permitted against a production project; recovery stops and recreates services individually'],
        )
    }
    const args = ['down'];
    if (volumes)
        args.push('-v');
    const perform = () => compose(options, envFile, args, false);
    const result = guard?.scope
        ? mutate({
            scope: guard.scope,
            intent: { operation: 'compose-down', transactionId: guard.deployId },
            observed: { composeProject: options.projectName },
            audit: guard.audit,
            perform,
        })
        : perform();
    if (result.status !== 0) {
        console.warn('[stage2] compose down returned a non-zero status');
    }
}
/**
 * The service names the transaction's compose file declares.
 *
 * `docker compose config --services` reads the file, so this is the list the
 * daemon will actually act on rather than a copy of it — a service added to the
 * compose file is started by the partial-start checkpoint without this function
 * changing.
 *
 * `--env-file` is not optional here. The compose file declares required
 * variables (`ZEUS_ADMIN_ORIGIN`, `ZEUS_ADMIN_PASSWORD`), so `config` without
 * the environment fails on interpolation and the case reports NOT_RUN with a
 * reason that reads like a broken compose file. `compose()` passes the same
 * file for the same reason.
 */
/**
 * The compose files a compose call passes, in order.
 *
 * ## Why this is a list now
 *
 * The Playground has two image generations that need opposite things at
 * `/etc/nginx/conf.d/default.conf`, and compose cannot choose between them from
 * an environment variable. The override file `compose.legacy-nginx.yml` adds the
 * mount, and the deployment passes it only for an image that predates the
 * template — so one deployment may name one file and the next two.
 *
 * Every compose call site reads this, so a rollback that replays the previous
 * compose, a health check that asks for logs and the deployment itself cannot
 * disagree about which files are in play.
 */
function composeFileList(options) {
    if (Array.isArray(options.composeFiles) && options.composeFiles.length > 0) {
        return options.composeFiles
    }
    if (typeof options.composeFile === 'string') return [options.composeFile]
    throw new Error('the transaction was given no compose file')
}
function composeArgsFor(options, envFile, args) {
    const files = composeFileList(options).flatMap(file => ['-f', file])
    return ['compose', '--project-name', options.projectName, '--env-file', envFile, ...files, ...args]
}
function composeServices(options, envFile) {
    const result = spawnSync('docker', composeArgsFor(options, envFile, ['config', '--services']), {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.status !== 0) {
        throw new Error(`docker compose config --services failed: ${(result.stderr ?? '').trim().slice(0, 300)}`);
    }
    const services = result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
    if (services.length === 0)
        throw new Error('the compose file declares no services');
    return services;
}
function compose(options, envFile, args, required = true, guard) {
    /*
     * ## Every compose call names its project, and there is no fallback
     *
     * `--project-name` is always passed. Without it compose derives the project
     * from the directory it is run in, which for a unit deployment on a host
     * with three projects is whichever one the process happens to have as its
     * working directory. That is the "implicit default project" the brief
     * forbids, and it is one missing flag away at all times.
     */
    if (typeof options.projectName !== 'string' || options.projectName.length === 0) {
        throw new Error('a compose operation must name its project')
    }
    /*
     * In production the services in the file must be the scope's services.
     *
     * `compose up` reconciles everything the file declares. A file with a
     * service this deployment does not own would start or recreate it under
     * this transaction's name, and the unit boundary would be broken by the
     * template rather than by the code.
     */
    if (guard?.scope && options.mode === 'online' && args[0] === 'up') {
        assertComposeServicesMatchScope(guard.scope, composeServices(options, envFile))
    }
    const perform = () => spawnSync('docker', composeArgsFor(options, envFile, args), {
        encoding: 'utf8',
        stdio: required ? 'inherit' : 'pipe',
    });
    const result = guard?.scope
        ? mutate({
            scope: guard.scope,
            intent: { operation: args[0] === 'stop' ? 'compose-stop' : 'compose-up', transactionId: guard.deployId },
            observed: { composeProject: options.projectName },
            audit: guard.audit,
            perform,
        })
        : perform();
    if (required && result.status !== 0) {
        throw new Error(`docker compose ${args.join(' ')} failed`);
    }
    return result;
}
/**
 * The URLs this deployment is expected to answer on.
 *
 * ## Why the set comes from the containers, not from the layout
 *
 * This returned all four URLs for every deployment. A Playground deployment
 * therefore waited on `admin/api/health` and `workbench/ai-host/health` — the
 * health endpoints of two products it had just stopped on purpose — and could
 * not succeed no matter how correct the Playground was. The unit's own
 * containers decide the set: a unit that does not run admin has no admin health
 * to check.
 *
 * A layout that names a container with no known endpoint contributes nothing;
 * the container check in `waitForHealth` still requires it to be running.
 */
export function healthUrls(layout) {
    const urls = []
    const containers = layout?.containers ?? {}
    if (containers.playground) {
        urls.push(`http://127.0.0.1:${layout.ports.playgroundHost}/`)
        urls.push(`http://127.0.0.1:${layout.ports.playgroundSandbox}/sandbox.html`)
    }
    if (containers.admin) urls.push(`http://127.0.0.1:${layout.ports.admin}/api/health`)
    /*
     * The workbench's own liveness, not the Host's.
     *
     * This waited on `/ai-host/health`, which was the proxy path to a service
     * the unit no longer runs. The deployment then waited out its full retry
     * budget against an endpoint that answers 404 by design, and reported a
     * healthy workbench as a failed health check.
     *
     * `/healthz` is the shell's liveness: nginx answering. It deliberately
     * does not touch the Host — a workbench that serves its shell is healthy
     * whether or not a provider is reachable, and there is no provider to
     * reach from here anyway.
     */
    if (containers.workbench) urls.push(`http://127.0.0.1:${layout.ports.workbench}/healthz`)
    return urls
}
async function waitForHealth(layout, options) {
    for (const url of healthUrls(layout)) {
        let last = 'no response';
        for (let attempt = 0; attempt < 90; attempt += 1) {
            try {
                const response = await fetch(url);
                last = `${response.status}`;
                if (response.ok)
                    break;
            }
            catch (error) {
                last = error instanceof Error ? error.message : String(error);
            }
            await new Promise(resolve => setTimeout(resolve, 2_000));
            if (attempt === 89) {
                const logs = spawnSync(
                    'docker',
                    composeArgsFor(options, path.join(options.stateDir, 'runtime.env'), [
                        'logs',
                        '--no-color',
                        '--tail',
                        '100',
                    ]),
                    { encoding: 'utf8' },
                );
                throw new Error(`health check failed: ${url}: ${last}${logs.stdout ? `\n${logs.stdout}` : ''}`);
            }
        }
    }
}
function waitForHealthSync(layout) {
    for (const url of healthUrls(layout)) {
        let ok = false;
        for (let attempt = 0; attempt < 60; attempt += 1) {
            const result = spawnSync(process.execPath, [
                '-e',
                `fetch(${JSON.stringify(url)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`,
            ], { encoding: 'utf8' });
            if (result.status === 0) {
                ok = true;
                break;
            }
            sleepSync(2_000);
        }
        if (!ok)
            return false;
    }
    return true;
}
// ---------------------------------------------------------------------------
// Acceptance and manifests
function writeAcceptanceManifest(options, layout, envFile) {
    const directory = path.join(options.stateDir, 'acceptance');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const provenanceName = 'provenance.json';
    fs.copyFileSync(options.provenanceFile, path.join(directory, provenanceName));
    let manifest;
    if (options.mode === 'online') {
        const created = createOnlineManifest({
            layout,
            coreCommit: options.coreCommit,
            uiCommit: options.uiCommit,
            images: options.images,
            /*
             * The manifest lists the products this deployment runs. A unit runs
             * one or two of the four, and the acceptance manifest is the
             * document that says what it is deploying.
             */
            ...(Array.isArray(options.manifestProducts) ? { products: options.manifestProducts } : {}),
            provenanceFile: path.join(directory, provenanceName),
        });
        if (!created.manifest)
            throw new Error(created.errors.join('; '));
        const provenance = JSON.parse(fs.readFileSync(options.provenanceFile, 'utf8'));
        const verified = verifyProvenance(provenance, created.manifest);
        if (verified.errors.length > 0) {
            throw new Error(verified.errors.join('; '));
        }
        manifest = created.manifest;
    }
    else {
        /*
         * A local simulation of one unit names only that unit's manifest
         * products. The manifest used to enumerate all four unconditionally
         * and read `options.images.admin` even when this deployment resolved
         * one image, which is the crash `--unit` hit before it could start.
         */
        const localProducts = {
            'webc-studio': {
                url: layout.products['webc-studio'],
                commit: options.coreCommit,
                image: options.images.playground,
            },
            'native-lab': {
                url: layout.products['native-lab'],
                commit: options.coreCommit,
                image: options.images.playground,
            },
            admin: {
                url: layout.products.admin,
                commit: options.coreCommit,
                image: options.images.admin,
            },
            'ai-workbench': {
                url: layout.products['ai-workbench'],
                commit: options.uiCommit,
                image: options.images.workbench,
            },
        };
        const requested = Array.isArray(options.manifestProducts) && options.manifestProducts.length > 0
            ? options.manifestProducts
            : Object.keys(localProducts);
        const products = requested.map(product => {
            const entry = localProducts[product];
            if (!entry) {
                throw new Error(`the local manifest was asked for ${product}, which this deployment does not run`);
            }
            if (!entry.image) {
                throw new Error(`the local manifest needs an image for ${product}, and this deployment resolved none`);
            }
            return localProduct(product, entry.url, entry.commit, entry.image);
        });
        manifest = {
            schema: 'zeus.deployment-manifest/v2',
            coreCommit: options.coreCommit,
            uiCommit: options.uiCommit,
            sandboxUrl: layout.sandboxUrl,
            products,
            provenance: provenanceName,
        };
    }
    const file = path.join(directory, 'deployment.json');
    fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, {
        mode: 0o600,
    });
    void envFile;
    return file;
}
function localProduct(product, url, commit, image) {
    return {
        product,
        url,
        commit,
        repository: product === 'ai-workbench' ? 'baicie/zeus-ui' : 'baicie/zeus',
        artifactDigest: image.artifactDigest,
        imageDigest: image.imageDigest,
    };
}
async function runAcceptance(options, layout, manifestFile, phase, runtime) {
    process.env.ZEUS_ACCEPTANCE_ADMIN_EMAIL = runtime.acceptanceEmail;
    process.env.ZEUS_ACCEPTANCE_ADMIN_PASSWORD = runtime.acceptancePassword;
    process.env.ZEUS_ACCEPTANCE_AI_REPLAY = 'true';
    process.env.ZEUS_ACCEPTANCE_TENANT = options.tenant;
    const report = await runDeploymentAcceptance({
        manifestFile,
        mode: options.mode,
        coreCommit: options.coreCommit,
        uiCommit: options.uiCommit,
        /* The manifest products this deployment runs, so the check is about this stack. */
        ...(Array.isArray(options.manifestProducts) ? { manifestProducts: options.manifestProducts } : {}),
        engines: options.browsers.length > 0
            ? options.browsers
            : options.mode === 'online'
                ? ['chromium', 'firefox', 'webkit']
                : ['chromium'],
        writeMode: 'isolated',
        tenant: options.tenant,
        provenanceFile: path.join(path.dirname(manifestFile), 'provenance.json'),
    });
    const expected = options.mode === 'online' ? 'ONLINE_ACCEPTED' : 'LOCAL_VALIDATED';
    const file = path.join(options.artifactDir, phase === 'candidate'
        ? options.mode === 'online'
            ? 'deployment-acceptance.json'
            : 'stage2-local-acceptance.json'
        : 'deployment-acceptance.repeat.json');
    fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    /*
     * The artifact directory is shared by every production unit, so the file
     * above is overwritten by the next acceptance. Keep the copy that belongs
     * to this transaction next to its journal and bind the adoption record to
     * that copy rather than to the mutable path.
     */
    const transactionFile = phase === 'already-deployed'
        ? path.join(options.stateDir, 'reports', `${options.deployId}.acceptance.repeat.json`)
        : path.join(transactionDirectory(options.stateDir, options.deployId), 'acceptance.json');
    writeJsonAtomic(transactionFile, report);
    if (report.decision !== expected) {
        throw new Error(`deployment acceptance failed: ${report.decision}`);
    }
    return { decision: report.decision, file, transactionFile };
}
// ---------------------------------------------------------------------------
// Idempotency, state and reporting
function isAlreadyDeployed(options, layout, previous) {
    const stateFile = path.join(options.stateDir, 'deployment-state.json');
    if (!fs.existsSync(stateFile))
        return false;
    let state;
    try {
        state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    }
    catch {
        return false;
    }
    if (state.coreCommit !== options.coreCommit ||
        state.uiCommit !== options.uiCommit) {
        return false;
    }
    const images = state.images;
    if (!images)
        return false;
    for (const [key, image] of Object.entries(options.images)) {
        if (images[key] !== image.imageDigest)
            return false;
        const container = previous.containers[key];
        if (!container?.running)
            return false;
        if (container.imageId !== image.imageDigest)
            return false;
    }
    return true;
}
function writeDeploymentState(options, layout, deployId) {
    fs.writeFileSync(path.join(options.stateDir, 'deployment-state.json'), `${JSON.stringify({
        schema: 'zeus.deployment-state/v1',
        deployId,
        coreCommit: options.coreCommit,
        uiCommit: options.uiCommit,
        deployedAt: new Date().toISOString(),
        projectName: options.projectName,
        containers: layout.containers,
        ports: layout.ports,
        images: Object.fromEntries(Object.entries(options.images).map(([key, image]) => [
            key,
            image.imageDigest,
        ])),
    }, null, 2)}\n`, { mode: 0o600 });
}
const LOCK_WRITE_GRACE_MS = 5_000;
export function acquireDeploymentLock(stateDir) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const file = path.join(stateDir, 'deployment.lock');
    const acquire = () => {
        try {
            return fs.openSync(file, 'wx', 0o600);
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
            return undefined;
        }
    };
    let fd = acquire();
    if (fd === undefined) {
        const verdict = lockIsStale(file);
        if (!verdict.stale) {
            throw new Error(
                `another deployment holds the lock (${verdict.reason}); concurrent deployments are refused`,
            );
        }
        console.warn(`[stage2] taking over a stale deployment lock: ${verdict.reason}`);
        /*
         * Move it aside, then create — never delete.
         *
         * `rm` + `open(O_EXCL)` is two steps, and two processes doing them in
         * the same window both succeed: A removes the stale file, B opens it
         * before A does, A's `open` then fails and B holds a lock A has already
         * declared its own. `rename` is atomic, so exactly one process can move
         * the stale lock out of the way; the other finds `ENOENT` and retries
         * the acquire, where it sees the winner's fresh file.
         */
        const aside = `${file}.stale.${process.pid}`;
        try {
            fs.renameSync(file, aside);
            fs.rmSync(aside, { force: true });
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
        fd = acquire();
    }
    if (fd === undefined)
        throw new Error('failed to acquire the deployment lock');
    /*
     * The token is what proves ownership, and it is checked after the write.
     *
     * An inode comparison here looked appealing and is wrong: the legitimate
     * take-over path renames the stale file aside and creates a new one, so the
     * fd a winner holds never matches the path it just created. Writing the
     * token and reading it back is the check that distinguishes "I hold this
     * lock" from "someone else replaced it while I was acquiring".
     */
    /*
     * A token, not just a pid.
     *
     * Two processes on one host can reuse a pid; a token cannot collide within
     * the lifetime of a lock file. `release` checks it before removing the
     * file, so a process whose lock was taken over cannot delete the one that
     * took it over.
     */
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const payload = `${JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        startedAt: new Date().toISOString(),
        token,
    })}\n`;
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
    /*
     * Read back. Two processes can both win a `rename`-aside + `open(O_EXCL)`
     * sequence if the first one's create is not visible yet; the read-back is
     * the only step that sees which payload the path actually holds.
     */
    try {
        const observed = fs.readFileSync(file, 'utf8');
        if (observed !== payload) {
            fs.closeSync(fd);
            throw new Error('another process replaced the deployment lock while it was being acquired');
        }
    }
    catch (error) {
        if (error?.message?.includes('replaced the deployment lock'))
            throw error;
    }
    let released = false;
    return {
        token,
        release() {
            if (released)
                return;
            released = true;
            fs.closeSync(fd);
            /*
             * Only remove the lock if it is still ours. An unconditional
             * `rmSync` let a process that had lost its lock delete the lock its
             * successor created — and then a third process could start.
             */
            try {
                const current = JSON.parse(fs.readFileSync(file, 'utf8'));
                if (current.token !== token) {
                    console.warn(
                        '[stage2] the deployment lock was taken over; not removing it',
                    );
                    return;
                }
            }
            catch {
                return;
            }
            fs.rmSync(file, { force: true });
        },
    };
}
/*
 * Whether the holder of a lock is gone.
 *
 * The previous version returned true for any lock older than two hours,
 * regardless of whether its process was still running. A long deployment is
 * exactly the one that must not be preempted: it is the one most likely to be
 * mid-switch, and stealing its lock lets a second process start against a
 * half-moved stack.
 *
 * Age is not evidence of death. Only two things are:
 *
 *   same host, pid not alive        -> stale, with certainty
 *   other host, or unreadable file  -> stale, because nothing can be confirmed
 *
 * The second is fail-closed in the sense that matters: assuming a live lock on
 * another host would block forever with no way to tell, so it is treated as
 * stale *and* reported, which is what `acquireDeploymentLock` does.
 */
function lockIsStale(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    }
    catch {
        return { stale: true, reason: 'the lock file disappeared while being read' };
    }
    /*
     * An empty file is the window between `open(O_EXCL)` and the write that
     * follows it — not corruption.
     *
     * This used to fall into the `JSON.parse` failure below and be reported as
     * "unreadable", which the caller treats as stale and takes over. Two
     * processes starting at the same instant then both win: A creates the file,
     * B reads it before A's write lands, B is told it is stale, and B renames
     * A's lock out of the way. That is the `ACQUIRED, ACQUIRED` the concurrency
     * test produced, and the grace branch underneath was unreachable for the
     * one case it was written for.
     */
    if (raw.trim() === '') {
        try {
            const stat = fs.statSync(file);
            if (Date.now() - stat.mtimeMs < LOCK_WRITE_GRACE_MS) {
                return { stale: false, reason: 'another process is writing the lock right now' };
            }
        }
        catch {
            return { stale: true, reason: 'the lock disappeared while being read' };
        }
        return { stale: true, reason: 'the lock is empty and is not new' };
    }

    let value;
    try {
        value = JSON.parse(raw);
    }
    catch {
        /*
         * A file that has content and cannot be parsed is a different case: the
         * writer failed partway through a write, or something truncated it.
         * Leaving it would block every future deployment with no diagnosis.
         */
        return { stale: true, reason: 'the lock file is unparseable' };
    }
    if (typeof value.pid !== 'number') {
        /*
         * An empty or partial lock file is the window between `open(O_EXCL)`
         * and the write that follows it. Treating it as stale immediately lets
         * a second process delete a lock that is one instruction old — which is
         * exactly what the two-process race in the concurrency tests produced
         * (`ACQUIRED, ACQUIRED`).
         *
         * A lock file that has not been written and is not brand new really is
         * abandoned: the writer died between the two steps.
         */
        try {
            const stat = fs.statSync(file);
            if (Date.now() - stat.mtimeMs < LOCK_WRITE_GRACE_MS) {
                return {
                    stale: false,
                    reason: 'another process is writing the lock right now',
                };
            }
        }
        catch {
            return { stale: true, reason: 'the lock disappeared while being read' };
        }
        return { stale: true, reason: 'the lock records no pid and is not new' };
    }
    if (value.hostname !== os.hostname()) {
        /*
         * Another machine holds it. Nothing here can prove that process is
         * gone, and nothing can prove it is alive, so the answer is "cannot
         * confirm" — which the caller refuses on unless it is told otherwise.
         */
        return {
            stale: false,
            reason: `the lock is held by pid ${value.pid} on ${String(value.hostname)}, which this process cannot inspect`,
            unverifiable: true,
        };
    }
    try {
        process.kill(value.pid, 0);
        /*
         * Alive. Age is irrelevant: a six-hour deployment is still a deployment.
         */
        return { stale: false, reason: `pid ${value.pid} is still running` };
    }
    catch {
        return { stale: true, reason: `pid ${value.pid} is not running` };
    }
}
function assertSafeStateDirectory(options) {
    if (!path.isAbsolute(options.stateDir)) {
        throw new Error('deployment state directory must be absolute');
    }
    if (options.stateDir === '/') {
        throw new Error('deployment state directory must not be /');
    }
    const artifact = fs.realpathSync(options.artifactDir);
    const state = path.resolve(options.stateDir);
    if (state === artifact || state.startsWith(`${artifact}${path.sep}`)) {
        throw new Error('deployment state directory must not be inside the artifact bundle');
    }
}
function writeTransactionReport(options, report) {
    const reports = path.join(options.stateDir, 'reports');
    fs.mkdirSync(reports, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(reports, `${report.deployId}.json`), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(options.artifactDir, 'deployment-transaction.json'), `${JSON.stringify(report, null, 2)}\n`);
}
function summarizePrevious(previous) {
    return {
        containers: Object.fromEntries(Object.entries(previous.containers).map(([key, container]) => [
            key,
            {
                name: container.name,
                imageId: container.imageId,
                running: container.running,
                ...(container.health ? { health: container.health } : {}),
            },
        ])),
        buildInfoDigests: previous.buildInfos,
    };
}
// ---------------------------------------------------------------------------
/**
 * Runs one Docker mutation through the guard, or refuses it.
 *
 * `guard` carries the scope, the audit sink and the transaction id. When it is
 * absent the operation runs unguarded — which is only correct for the local
 * integration path, where the containers are this run's own and there is no
 * production to protect. Production always supplies one.
 */
function runGuarded({ guard, intent, observed, perform }) {
    if (!guard?.scope) return perform()
    return mutate({
        scope: guard.scope,
        intent: { ...intent, transactionId: guard.deployId },
        observed,
        audit: guard.audit,
        perform,
    })
}

/**
 * The audit sink for one transaction.
 *
 * Written as JSON Lines under the artifact directory, one record per decision.
 * The writer is deliberately dumb — it appends and never rewrites — because the
 * case it exists for is a process that dies mid-operation, and a log that has
 * to be flushed and finalised to be readable is a log that is missing exactly
 * the record somebody needs.
 */
function createMutationAudit(options, scope) {
    const file = path.join(options.artifactDir, `mutation-audit-${scope.deploymentUnit}.jsonl`)
    try {
        fs.mkdirSync(options.artifactDir, { recursive: true })
        return record => {
            try {
                fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 })
            }
            catch {
                /* An audit write that fails must not stop an authorised deployment. */
            }
        }
    }
    catch {
        return undefined
    }
}
// ---------------------------------------------------------------------------
// Docker helpers
/**
 * Loads the four archives after the previous deployment has been captured.
 * The previous containers keep their image IDs, so replacing a tag cannot
 * change what a rollback restarts. Compose then deploys the verified IDs.
 */

/**
 * Confirms every candidate image is in the daemon, by digest.
 *
 * A production deployment pulls from a registry, so there is no archive to load
 * and nothing to pin against a moving tag: the reference is already a digest.
 * The check that still matters is that the daemon has the bytes — a deploy that
 * reaches `docker compose` without them fails there, with a pull error that
 * names a network rather than the missing step.
 */
function assertImagesPresent(images) {
    const missing = [];
    for (const [key, image] of Object.entries(images)) {
        const result = dockerCapture(['image', 'inspect', '--format', '{{.Id}}', image.image], undefined, []);
        if (result.status !== 0)
            missing.push(`${key} (${image.image})`);
    }
    if (missing.length > 0) {
        throw new Error(
            `the candidate images are not in this daemon: ${missing.join(', ')}; ` +
                'pull them by digest before deploying',
        );
    }
}

function loadAndVerifyImages(images) {
    for (const [key, image] of Object.entries(images)) {
        const archive = image.ociArchive;
        if (!archive || !fs.existsSync(archive)) {
            throw new Error(`image archive for ${key} is missing`);
        }
        const loaded = spawnSync('docker', ['load', '--input', archive], {
            encoding: 'utf8',
        });
        if (loaded.status !== 0)
            throw new Error(`docker load failed for ${key}`);
        const byTag = dockerCapture(['image', 'inspect', '--format', '{{.Id}}', image.image], undefined, []);
        if (byTag.status !== 0 || stdoutText(byTag).trim() !== image.imageDigest) {
            throw new Error(`loaded image ${key} tag does not match the candidate`);
        }
        const byId = dockerCapture(['image', 'inspect', '--format', '{{.Id}}', image.imageDigest], undefined, []);
        if (byId.status !== 0 || stdoutText(byId).trim() !== image.imageDigest) {
            throw new Error(`loaded image ${key} ID does not match the candidate`);
        }
    }
}

/**
 * The `os/arch` an image was built for, read from the image behind a container.
 *
 * Returns `undefined` when the image cannot be read — a container whose image
 * was pruned still runs, and a snapshot of it should record what it knows
 * rather than refuse.
 */
function inspectedPlatform(imageId) {
    if (typeof imageId !== 'string' || imageId === '')
        return undefined;
    try {
        const raw = dockerCapture(['image', 'inspect', imageId, '--format', '{{json .}}'], undefined, []);
        if (raw.status !== 0)
            return undefined;
        const image = JSON.parse(stdoutText(raw));
        if (typeof image?.Os !== 'string' || typeof image?.Architecture !== 'string')
            return undefined;
        return `${image.Os}/${image.Architecture}`;
    }
    catch {
        return undefined;
    }
}

function inspectContainer(name) {
    const result = dockerCapture(['inspect', '--format', '{{json .}}', name], undefined, []);
    if (result.status !== 0)
        return undefined;
    const value = JSON.parse(stdoutText(result));
    const env = {};
    for (const entry of value.Config?.Env ?? []) {
        const separator = entry.indexOf('=');
        if (separator <= 0)
            continue;
        env[entry.slice(0, separator)] = entry.slice(separator + 1);
    }
    return {
        image: value.Config?.Image ?? value.Image ?? '',
        imageId: value.Image ?? '',
        /*
         * The platform, from the image rather than from the container.
         *
         * `docker inspect <container>` reports `Platform` as just `linux` — an
         * OS with no architecture — so a plan recording `linux/amd64` never
         * matched and every production deploy was `PLAN_STALE` for a host that
         * was running the right architecture. The image's own `Os` and
         * `Architecture` are the two halves of the value a plan names.
         */
        ...(inspectedPlatform(value.Image) ? { platform: inspectedPlatform(value.Image) } : {}),
        running: value.State?.Running === true,
        ...(value.State?.Health?.Status
            ? { health: value.State.Health.Status }
            : {}),
        mounts: (value.Mounts ?? []).map(mount => `${mount.Source}:${mount.Destination}`),
        env,
        /*
         * Ownership facts. A name is not ownership — an operator can hand any
         * container a name — and the compose labels plus the id are what a
         * recovery has to compare against.
         */
        containerId: value.Id,
        composeProject: value.Config?.Labels?.['com.docker.compose.project'],
        composeService: value.Config?.Labels?.['com.docker.compose.service'],
    };
}
function publishedPortOwners() {
    const result = dockerCapture(['ps', '--format', '{{.Names}}\t{{.Ports}}'], undefined, []);
    const owners = new Map();
    if (result.status !== 0)
        return owners;
    for (const line of stdoutText(result).split('\n')) {
        const [name, ports = ''] = line.split('\t');
        if (!name)
            continue;
        for (const match of ports.matchAll(/(?:127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d+)->/g)) {
            owners.set(Number(match[1]), name);
        }
    }
    return owners;
}
/**
 * The database the AI Host is actually using, from its own environment.
 *
 * ## The defect this replaces
 *
 * This read `ZEUS_AI_TENANTS` — a variable the *local* integration environment
 * sets — and fell back to `/data/ai.sqlite`. Production declares
 * `ZEUS_AI_DB: /data/ai-host.sqlite` and does not set `ZEUS_AI_TENANTS` at all,
 * so every production backup captured a file that does not exist or, worse,
 * one that did: the host was asked to copy `/data/ai.sqlite`, which on this
 * host was an *older* database left behind by a previous deployment, while
 * `/data/ai-host.sqlite` was the live one.
 *
 * The consequences were both wrong in the same direction. The backup was not a
 * snapshot of what was running, and the restore wrote over a file nothing was
 * reading — so a "successful" data restore changed nothing, and the live
 * database was never captured at all.
 *
 * The order below is the order the Host itself resolves: `ZEUS_AI_DB` is the
 * single-tenant setting and it is what production uses; `ZEUS_AI_TENANTS` is
 * the multi-tenant list and its first entry names the file for the default
 * workspace. A host with neither is a host this code cannot read, and guessing
 * a filename for it is how the wrong file gets restored.
 */
function aiDatabaseFile(env) {
    if (typeof env.ZEUS_AI_DB === 'string' && env.ZEUS_AI_DB.length > 0) {
        return env.ZEUS_AI_DB;
    }
    try {
        const tenants = JSON.parse(env.ZEUS_AI_TENANTS ?? '[]');
        const file = tenants[0]?.databaseFile;
        if (typeof file === 'string' && file.length > 0) return file;
    }
    catch {
        /* Reported below, not guessed around. */
    }
    return undefined;
}

/**
 * Refuses an AI backup whose source cannot be determined.
 *
 * The previous behaviour was a fallback filename. A fallback is the wrong shape
 * here: a backup taken from a path nobody can name is a backup that cannot be
 * restored, and reporting it as one makes the deployment look safer than it is.
 */
function requireAiDatabaseFile(env, what) {
    const file = aiDatabaseFile(env);
    if (!file) {
        throw new Error(
            `${what}: the AI Host declares neither ZEUS_AI_DB nor a ZEUS_AI_TENANTS databaseFile, ` +
                'so there is no database to back up or restore',
        );
    }
    return file;
}

/** The file name a database path ends in, which a restore writes. */
function databaseFileName(file) {
    return path.posix.basename(file);
}
function fetchJsonDigest(url) {
    if (!url)
        return undefined;
    const result = spawnSync(process.execPath, [
        '-e',
        `fetch(${JSON.stringify(url)}).then(async r=>{if(!r.ok)process.exit(1);const t=await r.text();process.stdout.write(t)}).catch(()=>process.exit(1))`,
    ], { encoding: 'utf8', timeout: 10_000 });
    if (result.status !== 0)
        return undefined;
    try {
        const value = JSON.parse(stdoutText(result));
        return typeof value.artifactDigest === 'string'
            ? value.artifactDigest
            : undefined;
    }
    catch {
        return undefined;
    }
}
function dockerCapture(prefix, target, args, allowFailure = false) {
    const command = ['docker', ...prefix];
    if (target)
        command.push(target);
    command.push(...args);
    const result = spawnSync(command[0], command.slice(1), {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0 && !allowFailure) {
        return result;
    }
    return result;
}
function injectFailure(injection, step) {
    if (injection === step) {
        throw new Error(`injected deployment failure at ${step}`);
    }
}
function lastLine(value) {
    const lines = value.trim().split('\n');
    return lines[lines.length - 1] ?? '';
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function stdoutText(result) {
    if (typeof result.stdout === 'string')
        return result.stdout;
    return result.stdout ? result.stdout.toString('utf8') : '';
}
function sleepSync(milliseconds) {
    const shared = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(shared), 0, 0, milliseconds);
}
function randomToken() {
    return createHash('sha256')
        .update(`${process.pid}:${Date.now()}:${Math.random()}`)
        .digest('hex')
        .slice(0, 24);
}
function timestamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}
