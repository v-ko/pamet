import { getLogger } from "sivkit/logging";
import { Store } from "sivkit/storage/domain-store/BaseStore";
import { InMemoryStore } from "sivkit/storage/domain-store/InMemoryStore";
import { Origin } from "sivkit/storage/domain-store/Origin";
import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { CommitGraph } from "sivkit/storage/version-control/CommitGraph";
import { Commit } from "sivkit/storage/version-control/Commit";
import { computeRepoSyncDelta } from "sivkit/storage/management/sync-utils";
import type { RepoUpdateData } from "sivkit/storage/repository/Repository";
import type { StorageServiceProxy } from "sivkit/storage/management/StorageServiceProxy";
import { createId } from "sivkit/util/base";
import { action } from "sivkit/registries/Action";
import { appActions } from "@/actions/app";
import { pamet } from "@/app/facade";

let log = getLogger('OptimisticProjectSyncService');

const FLUSH_DEBOUNCE_MS = 100;
const CLOSE_TIMEOUT_MS = 5000;

export type CloseOutcome = 'completed' | 'failed' | 'timed out';

/**
 * Handles the optimistic-commit + reconciliation cycle for a single project.
 *
 * Responsibilities:
 * - Accumulates uncommitted changes from the store
 * - Sends commits to the authority (StorageService) asynchronously
 * - Tracks what was sent (expectedDelta)
 * - Receives authority updates (via Channel/BroadcastChannel)
 * - Reconciles: reverses the expected delta, applies the authority's actual delta
 *   back into the store
 *
 * Commits are serialized (only one in-flight at a time) and debounced to
 * avoid races where a repo-update reverses not-yet-committed changes.
 *
 * Does NOT own the store. Reports save status through app actions.
 * The store's onChange callback is the view model's concern.
 */
export class OptimisticProjectSyncService {
    readonly origin: Origin = new Origin('OptimisticProjectSyncService');
    private _store: Store;
    private _storageService: StorageServiceProxy;
    private _projectId: string;

    private _localCommitGraph: CommitGraph;
    private _currentBranch: string;
    private _unstagedChanges: Delta = new Delta({});
    private _stagedChanges: Delta = new Delta({});
    private _stagedActionNames: string[] = [];
    private _inFlight: Array<{ requestId: string; delta: Delta }> = [];
    private _clientId = createId(8);
    private _requestSeq = 0;

    private _requestError: string | null = null;
    private _pausedOnError = false;
    private _pendingCommit: Promise<boolean> | null = null;
    private _closing = false;
    private _disposed = false;
    private _flushTimer: ReturnType<typeof setTimeout> | null = null;

    private _beforeUnloadHandler: ((e: BeforeUnloadEvent) => void) | null = null;

    constructor(
        store: Store,
        storageService: StorageServiceProxy,
        projectId: string,
        currentBranch: string,
    ) {
        this._store = store;
        this._storageService = storageService;
        this._projectId = projectId;
        this._currentBranch = currentBranch;
        this._localCommitGraph = new CommitGraph();
        appActions.setSaveError(pamet.appViewState, null);

        this._beforeUnloadHandler = (e: BeforeUnloadEvent) => {
            if (this.hasUnsavedChanges()) {
                e.preventDefault();
            }
        };
        window.addEventListener('beforeunload', this._beforeUnloadHandler);
    }

    hasUnsavedChanges(): boolean {
        return !this._unstagedChanges.isEmpty() ||
            !this._stagedChanges.isEmpty() ||
            !!this._pendingCommit ||
            this._hasSaveErrors();
    }

    get uncommittedDelta(): Delta {
        return this._unstagedChanges;
    }

    /**
     * Hydrate from the storage service. Pulls the remote commit graph and
     * applies the initial delta to the store.
     * Returns the delta that was applied (for callers that need it, e.g. to
     * initialize the view model).
     */
    async initialize(): Promise<Delta | null> {
        const remoteGraphData = await this._storageService.getCommitGraph(this._projectId);
        const remoteGraph = CommitGraph.fromData(remoteGraphData);

        const emptyLocalGraph = new CommitGraph();
        emptyLocalGraph.createBranch(this._currentBranch);

        const allCommits = remoteGraph.commits();
        const allCommitIds = allCommits.map(c => c.id);
        let upsertedCommits: Commit[] = [];

        if (allCommitIds.length > 0) {
            const commitDataArray = await this._storageService.getCommits(this._projectId, allCommitIds);
            upsertedCommits = commitDataArray.map(data => new Commit(data));
        }

        const syncDelta = computeRepoSyncDelta(emptyLocalGraph, remoteGraph, upsertedCommits, this._currentBranch);
        if (syncDelta) {
            this._store.applyDelta(syncDelta, this.origin);
        }

        this._localCommitGraph = remoteGraph;
        this._updateSaveStatus();
        log.info('OPSS initialized successfully');
        return syncDelta;
    }

    /**
     * Record a delta for later commit. Skips deltas applied by this sync service.
     * Designed to be called directly from store.onChanges.
     */
    trackDelta(delta: Delta, origin?: Origin) {
        if (this._disposed || this._closing || origin === this.origin) {
            return;
        }
        if (!delta.isEmpty()) {
            this._unstagedChanges.mergeWithPriority(delta);
            this._updateSaveStatus();
        }
    }

    /**
     * Stage accumulated uncommitted changes for commit.
     * The actual network commit is debounced and serialized (one in-flight at a time).
     * Returns true if data was staged, false if there was nothing to stage.
     */
    saveUncommittedChanges(actionName?: string): boolean {
        if (this._disposed || this._unstagedChanges.isEmpty()) {
            return false;
        }

        log.info('Staging uncommitted delta');

        // Move uncommitted → staged. This replaces _uncommittedDelta with a new
        // object so that undo references (which hold the old object) remain stable.
        this._stagedChanges.mergeWithPriority(this._unstagedChanges);
        this._unstagedChanges = new Delta({});
        if (actionName) this._stagedActionNames.push(actionName);

        // A new user edit merges onto any retained failed delta and resumes flushing.
        this._pausedOnError = false;
        if (!this._pendingCommit && this._stagedChanges.isEmpty()) {
            // The new edit cancelled out the retained failed delta (e.g. undo or deleting the rejected draft).
            this._stagedActionNames = [];
            this._clearRequestError();
        } else {
            this._scheduleFlush();
        }
        this._updateSaveStatus();
        return true;
    }

    /** User-invoked retry for a failed save. Flushes retained changes immediately. */
    retrySave(): boolean {
        if (this._disposed || this._closing) {
            return false;
        }
        if (!this._unstagedChanges.isEmpty()) {
            this._stagedChanges.mergeWithPriority(this._unstagedChanges);
            this._unstagedChanges = new Delta({});
        }
        if (this._stagedChanges.isEmpty() && !this._pendingCommit) {
            return false;
        }
        this._pausedOnError = false;
        this._clearRequestError();
        if (this._flushTimer !== null) {
            clearTimeout(this._flushTimer);
            this._flushTimer = null;
        }
        this._flushStaged();
        this._updateSaveStatus();
        return true;
    }

    private _scheduleFlush() {
        if (this._closing) return;
        // Reset the debounce timer on each call (trailing-edge debounce)
        if (this._flushTimer !== null) {
            clearTimeout(this._flushTimer);
        }
        this._flushTimer = setTimeout(() => {
            this._flushTimer = null;
            this._flushStaged();
        }, FLUSH_DEBOUNCE_MS);
    }

    private _flushStaged() {
        if (this._disposed || this._pausedOnError || this._stagedChanges.isEmpty()) {
            return;
        }
        if (this._pendingCommit) {
            // The request completion sends any staged work next.
            return;
        }

        const delta = this._stagedChanges;
        this._stagedChanges = new Delta({});
        const actionNames = this._stagedActionNames;
        this._stagedActionNames = [];
        const requestId = `${this._clientId}-${++this._requestSeq}`;
        this._inFlight.push({ requestId, delta });

        const pendingCommit = this._storageService.commit(
            this._projectId,
            delta.data,
            actionNames.join(', ') || 'Auto-commit',
            { requestId },
        )
            .then((result) => {
                if (!this._disposed) {
                    this._clearRequestError();
                }
                if (!result.commit) {
                    // All changes in this delta conflicted and were skipped.
                    // Revert only the remaining optimistic effect of this request so a
                    // canonical external change that already converged to the same state is kept.
                    const removed = this._removeInFlight(requestId);
                    if (removed && !removed.delta.isEmpty()) {
                        this._revertSkippedLocalDelta(removed.delta);
                    }
                    log.warning('Auto-commit skipped all conflicting local changes.', {
                        projectId: this._projectId,
                        delta: delta.data,
                    });
                    return true;
                }
                const appliedDeltaData = result.commit.delta_data;
                const unappliedDelta = delta.copy();
                unappliedDelta.mergeWithPriority(new Delta(appliedDeltaData).reversed());
                if (!unappliedDelta.isEmpty()) {
                    log.warning('Auto-commit skipped conflicting local changes.', {
                        projectId: this._projectId,
                        unappliedDelta: unappliedDelta.data,
                        appliedDelta: appliedDeltaData,
                        commit: result.commit,
                    });
                }
                return true;
            })
            .catch((error) => {
                if (this._disposed) {
                    log.error('Save failed after the project was closed', { error, delta: delta.data });
                    return false;
                }
                // Removal discards local work; other failures remain visible and retained for Retry.
                if (error?.name === 'ProjectStorageLifecycleError' &&
                    !pamet.trackedProjects().some(project => project.id === this._projectId)) {
                    this._stopForRemoval();
                    return false;
                }
                log.error('Save failed; retaining changes for retry or subsequent edit.', {
                    error,
                    projectId: this._projectId,
                    delta: delta.data,
                });

                // Prepend the failed delta (rebased if external updates arrived) back
                // into _stagedChanges without reverting UI.
                const removed = this._removeInFlight(requestId);
                const failedDelta = removed ? removed.delta : delta;
                if (!failedDelta.isEmpty()) {
                    const retained = failedDelta.copy();
                    retained.mergeWithPriority(this._stagedChanges);
                    this._stagedChanges = retained;
                    this._stagedActionNames = [...actionNames, ...this._stagedActionNames];
                }
                this._pausedOnError = true;
                this._recordRequestError(error instanceof Error ? error.message : String(error));
                return false;
            })
            .finally(() => {
                this._pendingCommit = null;
                if (!this._disposed && !this._closing) {
                    if (!this._pausedOnError) {
                        this._flushStaged();
                    }
                    this._updateSaveStatus();
                }
            });
        this._pendingCommit = pendingCommit;
        this._updateSaveStatus();

    }

    private _recordRequestError(message: string) {
        this._requestError = message;
        appActions.setSaveError(pamet.appViewState, message);
    }

    private _clearRequestError() {
        if (this._requestError !== null) {
            this._requestError = null;
            appActions.setSaveError(pamet.appViewState, null);
        }
    }

    @action({ name: 'revertSkippedLocalDelta', issuer: 'service' })
    private _revertSkippedLocalDelta(delta: Delta) {
        this._store.applyDelta(delta.reversed(), this.origin, true);
    }

    private _hasSaveErrors(): boolean {
        const fs = pamet.projectStorageState(this._projectId)?.filesystem;
        return this._requestError !== null || Object.keys(fs?.errors ?? {}).length > 0
            || pamet.appViewState.storageState.backendConnected === false;
    }

    private _updateSaveStatus() {
        if (this._disposed) return;
        const status = this._requestError ? 'error'
            : this._pendingCommit ? 'saving'
            : !this._unstagedChanges.isEmpty() || !this._stagedChanges.isEmpty() ? 'unsaved'
            : 'saved';
        appActions.setSaveStatus(pamet.appViewState, status);
    }

    /**
     * Prepare to close: stop taking edits, send the pending save and wait for
     * it. The timers and the beforeunload listener are disposed even when the
     * save fails or times out; the unsaved changes are then logged.
     */
    async flushAndDispose(timeoutMs = CLOSE_TIMEOUT_MS): Promise<CloseOutcome> {
        this.saveUncommittedChanges('Close');
        this._closing = true;
        if (this._flushTimer !== null) clearTimeout(this._flushTimer);
        this._flushTimer = null;

        let timeout: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<CloseOutcome>(resolve => {
            timeout = setTimeout(() => resolve('timed out'), timeoutMs);
        });
        const outcome = await Promise.race([this._drain(), timedOut]);
        clearTimeout(timeout);

        if (outcome !== 'completed') {
            log.error(`Closing project ${this._projectId}: save ${outcome}`, {
                unsent: this._stagedChanges.data,
                requestPending: !!this._pendingCommit,
            });
        }
        // Closing reports its final outcome before disposing status updates.
        appActions.setSaveStatus(pamet.appViewState, outcome === 'completed' ? 'saved' : 'error');
        this._dispose();
        return outcome;
    }

    private async _drain(): Promise<CloseOutcome> {
        while (this._pendingCommit || (!this._pausedOnError && !this._stagedChanges.isEmpty())) {
            if (this._disposed) return 'timed out';
            if (this._pendingCommit) {
                if (!await this._pendingCommit) return 'failed';
                continue;
            }
            // Closing doesn't wait for the repo update, only for the request
            this._flushStaged();
        }
        return this._hasSaveErrors() || this._pausedOnError ? 'failed' : 'completed';
    }

    private _dispose() {
        this._disposed = true;
        if (this._flushTimer !== null) clearTimeout(this._flushTimer);
        if (this._beforeUnloadHandler) window.removeEventListener('beforeunload', this._beforeUnloadHandler);
        this._flushTimer = null;
        this._beforeUnloadHandler = null;
    }

    private _removeInFlight(requestId: string): { requestId: string; delta: Delta } | null {
        const idx = this._inFlight.findIndex(entry => entry.requestId === requestId);
        if (idx === -1) return null;
        return this._inFlight.splice(idx, 1)[0];
    }

    private _stopForRemoval() {
        this._dispose();
        this._pendingCommit = null;
        this._inFlight = [];
        this._stagedChanges = new Delta({});
        this._unstagedChanges = new Delta({});
        this._stagedActionNames = [];
        log.info('Discarding pending save for removed project', this._projectId);
    }

    /**
     * Receive an update from the authority (via BroadcastChannel).
     * Reconciles optimistic local state with the canonical remote state.
     *
     * Decorated as a service action so MobX batching applies to the
     * store.onChange → view model reducer calls triggered by applyDelta.
     */
    @action({ issuer: 'service' })
    receiveRepoUpdate(repoUpdate: RepoUpdateData, requestId?: string) {
        // While closing, the store is about to be dropped
        if (this._disposed || this._closing) return;
        log.info('Received repo update', repoUpdate);

        try {
            const remoteGraph = CommitGraph.fromData(repoUpdate.commitGraph);
            const upsertedCommits = repoUpdate.upsertedCommits.map(data => new Commit(data));

            const repoSyncDelta = computeRepoSyncDelta(
                this._localCommitGraph, remoteGraph, upsertedCommits, this._currentBranch
            );

            if (!repoSyncDelta) {
                log.info('No repo sync changes needed');
                return;
            }

            // Partition _inFlight: if requestId matches an entry, it (and any
            // earlier entries serialized before it) is now confirmed in remoteGraph.
            const matchIdx = requestId !== undefined
                ? this._inFlight.findIndex(entry => entry.requestId === requestId)
                : -1;
            const retired = matchIdx >= 0 ? this._inFlight.slice(0, matchIdx + 1) : [];
            const remaining = matchIdx >= 0 ? this._inFlight.slice(matchIdx + 1) : this._inFlight;

            // Fast path: canonical update matches our retired commit(s) exactly.
            // Remaining _inFlight, _stagedChanges, and _unstagedChanges stay untouched.
            if (retired.length > 0) {
                const diff = new Delta({});
                for (let i = retired.length - 1; i >= 0; i--) {
                    diff.mergeWithPriority(retired[i].delta.reversed());
                }
                diff.mergeWithPriority(repoSyncDelta);
                if (diff.isEmpty()) {
                    this._inFlight = remaining;
                    this._localCommitGraph = remoteGraph;
                    log.info('Successfully applied repo update');
                    return;
                }
            }

            // General path (external update or partial-conflict commit):
            // Rebase remaining _inFlight, _stagedChanges, and _unstagedChanges on top
            // of the new canonical state using a scratch store of affected entities,
            // then apply a single net delta to this._store.
            const affectedIds = new Set<string>([
                ...repoSyncDelta.entityIds(),
                ...this._stagedChanges.entityIds(),
                ...this._unstagedChanges.entityIds(),
            ]);
            for (const entry of retired) {
                for (const id of entry.delta.entityIds()) affectedIds.add(id);
            }
            for (const entry of remaining) {
                for (const id of entry.delta.entityIds()) affectedIds.add(id);
            }

            const scratch = new InMemoryStore();
            for (const id of affectedIds) {
                const current = this._store.findOne({ id });
                if (current) scratch.insertOne(current);
            }

            // 1. Peel off the local optimistic overlay to reach the old canonical base.
            if (!this._unstagedChanges.isEmpty()) {
                scratch.applyDelta(this._unstagedChanges.reversed(), undefined, true);
            }
            if (!this._stagedChanges.isEmpty()) {
                scratch.applyDelta(this._stagedChanges.reversed(), undefined, true);
            }
            for (let i = remaining.length - 1; i >= 0; i--) {
                if (!remaining[i].delta.isEmpty()) {
                    scratch.applyDelta(remaining[i].delta.reversed(), undefined, true);
                }
            }
            for (let i = retired.length - 1; i >= 0; i--) {
                if (!retired[i].delta.isEmpty()) {
                    scratch.applyDelta(retired[i].delta.reversed(), undefined, true);
                }
            }

            // 2. Advance scratch to the new canonical state.
            scratch.applyDelta(repoSyncDelta, undefined, true);

            // 3. Re-apply remaining _inFlight, _stagedChanges, and _unstagedChanges,
            // recording each layer's actual rebased effect against the new base.
            this._inFlight = remaining.map(entry => ({
                requestId: entry.requestId,
                delta: entry.delta.isEmpty()
                    ? new Delta({})
                    : scratch.applyDelta(entry.delta, undefined, true),
            }));
            if (!this._stagedChanges.isEmpty()) {
                this._stagedChanges = scratch.applyDelta(this._stagedChanges, undefined, true);
            }
            if (!this._unstagedChanges.isEmpty()) {
                this._unstagedChanges = scratch.applyDelta(this._unstagedChanges, undefined, true);
            }

            // 4. Apply a single net diff from this._store to scratch.
            const netChanges: Change[] = [];
            for (const id of affectedIds) {
                const before = this._store.findOne({ id });
                const after = scratch.findOne({ id });
                if (!before && after) {
                    netChanges.push(Change.create(after));
                } else if (before && !after) {
                    netChanges.push(Change.delete(before));
                } else if (before && after) {
                    const update = Change.update(before, after);
                    if (!update.isEmpty()) netChanges.push(update);
                }
            }
            const finalDelta = Delta.fromChanges(netChanges);
            if (!finalDelta.isEmpty()) {
                this._store.applyDelta(finalDelta, this.origin, true);
            }

            this._localCommitGraph = remoteGraph;
            log.info('Successfully applied repo update');
        } catch (e) {
            log.error('Error applying repo update:', e);
            alert('Critical error (check the console). Please reload the page');
        }

    }
}
