import { getLogger } from 'sivkit/logging';
import type { ProjectStorageManager, RemoteStoreArgs, StorageAddon } from 'sivkit/storage/management/ProjectStorageManager';
import type { StorageAddonDescriptor } from 'sivkit/storage/management/StorageService';
import { IndexedDBVcsAdapter } from 'sivkit/storage/repository/IndexedDBVcsAdapter';
import { CorruptVcsStoreError } from 'sivkit/storage/repository/VcsAdapter';
import { Commit, type CommitData } from 'sivkit/storage/version-control/Commit';
import { buildHashTree } from 'sivkit/storage/version-control/HashTree';
import {
    HistoryIntegrityError, HistoryRunAbortedError, buildFixUpdate, describeHealing, healHistory, replayHistory, stateDelta,
    type HealingAction, type HistoryProblemItem,
} from 'sivkit/storage/version-control/HistoryIntegrity';
import { InMemoryStore } from 'sivkit/storage/domain-store/InMemoryStore';
import type { Entity, EntityData } from 'sivkit/model/Entity';
import { createId } from 'sivkit/util/base';
import { DesktopHistoryRepo, HISTORY_BRANCH, LocalHistoryRepo, localHistoryStoreId, type HistoryRepo } from '@/storage/HistoryRepo';

const log = getLogger('HistoryAddon');

const RETRY_DELAY_MS = 3000;

/** Selects where history is stored. The engine is the same for all. */
export type HistoryAddonConfig =
    | { adapter: 'desktop' }
    | { adapter: 'IndexedDB' | 'InMemory' };

/** Desktop disconnects preserve backend history; offline removal erases its local copy. */
export function historyAddonDescriptor(config: HistoryAddonConfig): StorageAddonDescriptor {
    return {
        name: 'HistoryAddon',
        create: psm => new HistoryAddon(psm, config),
        eraseLocalStorage: config.adapter === 'IndexedDB'
            ? async storageConfig => {
                // Delete directly: missing history must not be opened or seeded.
                await new IndexedDBVcsAdapter(localHistoryStoreId(storageConfig.projectId)).eraseStorage();
            }
            : undefined,
    };
}

export type HistoryProblem = { message: string; source: 'startup' | 'recording' | 'diagnostic' | 'fix'; at: number };

export type HistoryDiagnosticItem = HistoryProblemItem | { type: 'unreadable_db'; message: string };

export interface HistoryFixProposal {
    description: string;
    actions: HealingAction[];
    /** The database is unreadable. The fix replaces it with a new, empty history. */
    newHistory?: boolean;
}

export type DiagnosticStage =
    | { kind: 'notRun' }
    | { kind: 'running'; done: number; total: number }
    | { kind: 'finished'; at: number; total: number; problems: HistoryDiagnosticItem[]; proposal: HistoryFixProposal | null }
    | { kind: 'failed'; at: number; message: string };

export type FixStage =
    | { kind: 'none' }
    | { kind: 'applying'; done: number; total: number }
    | { kind: 'applied'; at: number }
    | { kind: 'rejected'; at: number; message: string };

export interface HistoryState {
    recording: 'off' | 'checking' | 'recording';
    checkProgress?: { done: number; total: number } | null;
    problem: HistoryProblem | null;
    diagnostic: DiagnosticStage;
    fix: FixStage;
}

export type HistoryAddonMessage =
    | { type: 'setEnabled'; enabled: boolean }
    | { type: 'runDiagnostic' }
    | { type: 'cancelDiagnostic' }
    | { type: 'applyFix'; proposal: HistoryFixProposal };

interface HistoryJob {
    run(): Promise<void>;
    /** The job did not run, for example because another window holds the history lock. */
    skip(message: string): void;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Copies every main-branch commit into a separate history while enabled,
 * checks history and writes approved fixes. All history access runs in one
 * worker session that holds the `history-${projectId}` Web Lock.
 *
 * The state goes to the tabs through `publishAddonState`. History problems
 * are not reported as storage errors: a fix or a clean diagnostic clears them.
 */
export class HistoryAddon implements StorageAddon {
    private _psm: ProjectStorageManager;
    private _projectId: string;
    private _repo: HistoryRepo;

    private _state: HistoryState = {
        recording: 'off', problem: null, diagnostic: { kind: 'notRun' }, fix: { kind: 'none' },
    };
    private _enabled = false;
    // Off after a failed check or append, until a re-enable, a fix or a clean diagnostic.
    private _recordingRequested = false;
    private _disposed = false;
    private _disposeAbort = new AbortController();
    private _jobAbort: AbortController | null = null;
    private _jobs: HistoryJob[] = [];
    private _worker: Promise<void> | null = null;
    private _wakeWorker: (() => void) | null = null;
    private _retryTimer: ReturnType<typeof setTimeout> | null = null;
    private _headId = '';
    private _queue: CommitData[] = [];

    constructor(psm: ProjectStorageManager, config: HistoryAddonConfig) {
        this._psm = psm;
        this._projectId = psm.config.projectId;
        if (config.adapter === 'desktop') {
            const rsArgs = psm.config.remoteStore?.args as RemoteStoreArgs | undefined;
            if (!rsArgs) throw new Error('Desktop history requires remoteStore args');
            this._repo = new DesktopHistoryRepo(rsArgs);
        } else {
            this._repo = new LocalHistoryRepo(config.adapter, this._projectId);
        }
    }

    get state(): HistoryState {
        return this._state;
    }

    async onProjectLoaded(): Promise<void> { }

    async onProjectUnloading(): Promise<void> {
        this._disposed = true;
        this._disposeAbort.abort();
        this._jobAbort?.abort();
        if (this._retryTimer !== null) clearTimeout(this._retryTimer);
        this._retryTimer = null;
        this._wakeWorker?.();
        // Queued commits are still written before the repo closes.
        await this._worker;
        this._repo.close();
    }

    onCommitted(commit: CommitData): void {
        if (this._disposed || !this._recordingRequested || this._state.recording === 'off') return;
        this._queue.push(structuredClone(commit));
        this._wakeWorker?.();
    }

    onMessage(message: unknown): unknown {
        const msg = message as HistoryAddonMessage;
        if (this._disposed) return undefined;
        switch (msg.type) {
            case 'setEnabled':
                // Tabs repeat the setting on every property change. Only a change counts.
                if (msg.enabled === this._enabled) return undefined;
                this._enabled = msg.enabled;
                this._recordingRequested = msg.enabled;
                if (!msg.enabled) {
                    // Later commits are not recorded, so a re-enable must check history again.
                    if (this._state.recording !== 'off') this._setState({ recording: 'off' });
                    this._jobAbort?.abort();
                }
                this._start();
                return undefined;
            case 'runDiagnostic': {
                if (this._jobRunning()) return undefined;
                const abort = this._jobAbort = new AbortController();
                this._setState({ diagnostic: { kind: 'running', done: 0, total: 0 }, fix: { kind: 'none' } });
                this._submit({
                    run: () => this._diagnose(abort.signal),
                    skip: message => this._setState({ diagnostic: { kind: 'failed', at: Date.now(), message } }),
                });
                return undefined;
            }
            case 'cancelDiagnostic':
                if (this._state.diagnostic.kind === 'running') this._jobAbort?.abort();
                return undefined;
            case 'applyFix': {
                if (this._jobRunning()) return undefined;
                const abort = this._jobAbort = new AbortController();
                this._setState({ fix: { kind: 'applying', done: 0, total: 0 } });
                this._submit({
                    run: () => this._applyFix(msg.proposal, abort.signal),
                    skip: message => this._setState({
                        fix: { kind: 'rejected', at: Date.now(), message }, diagnostic: { kind: 'notRun' },
                    }),
                });
                return undefined;
            }
            default:
                throw new Error(`Unknown HistoryAddon message: ${(msg as { type?: string }).type}`);
        }
    }

    private _setState(patch: Partial<HistoryState>) {
        this._state = { ...this._state, ...patch };
        this._publish();
    }

    private _publish() {
        this._psm.parentStorageService?.publishAddonState(this._projectId, 'HistoryAddon', this._state);
    }

    private _jobRunning(): boolean {
        return this._state.diagnostic.kind === 'running' || this._state.fix.kind === 'applying';
    }

    private _submit(job: HistoryJob) {
        this._jobs.push(job);
        this._start();
    }

    /** After a fix or a clean diagnostic, recording starts again with a startup check. */
    private _resumeRecording() {
        if (this._enabled) this._recordingRequested = true;
    }

    private _start(): void {
        this._wakeWorker?.();
        if (this._worker || this._retryTimer !== null || this._disposed) return;
        if (!this._recordingRequested && !this._jobs.length && !this._queue.length) return;
        let busy = false;
        this._worker = this._runSession().then(result => {
            busy = result === 'busy';
        }).catch(error => {
            log.error('History session failed', error);
            this._recordingRequested = false;
            for (const job of this._jobs.splice(0)) job.skip(`History session failed: ${errorMessage(error)}`);
        }).finally(() => {
            this._worker = null;
            this._wakeWorker = null;
            if (this._disposed) return;
            if (!busy) {
                // Work that arrived while the session ended.
                this._start();
                return;
            }
            for (const job of this._jobs.splice(0)) job.skip('Another Pamet window uses this history. Try again later.');
            if (this._recordingRequested) {
                this._retryTimer = setTimeout(() => {
                    this._retryTimer = null;
                    this._start();
                }, RETRY_DELAY_MS);
            }
        });
    }

    private _runSession(): Promise<'busy' | 'done'> {
        return navigator.locks.request(`history-${this._projectId}`, { ifAvailable: true }, async lock => {
            if (!lock) return 'busy';
            try {
                // Write queued commits even after a disable or an unload.
                while (!this._disposed || this._queue.length) {
                    const job = this._disposed ? undefined : this._jobs.shift();
                    if (job) {
                        await job.run();
                    } else if (this._queue.length) {
                        await this._record();
                    } else if (!this._recordingRequested) {
                        break;
                    } else if (this._state.recording === 'off') {
                        await this._startRecording();
                    } else {
                        await new Promise<void>(resolve => { this._wakeWorker = resolve; });
                        this._wakeWorker = null;
                    }
                }
            } finally {
                if (this._state.recording !== 'off') this._setState({ recording: 'off' });
            }
            return 'done';
        });
    }

    private _underCommitLock<T>(fn: () => Promise<T>): Promise<T> {
        return navigator.locks.request(`storage-commit-${this._projectId}`, fn);
    }

    /**
     * Compare the history head with the project. Same hash: record. Different
     * hash: replay strictly and append one History patch for the difference.
     */
    private async _startRecording(): Promise<void> {
        this._setState({ recording: 'checking', checkProgress: null });
        const repo = this._psm.onDeviceRepo;
        try {
            const graph = await this._repo.getCommitGraph();
            const headId = graph.branch(HISTORY_BRANCH)?.head_commit_id ?? '';
            const storedHash = headId
                ? graph.commit(headId)?.snapshotHash
                : (await buildHashTree(new InMemoryStore())).rootHash();
            const project = await this._underCommitLock(async () => {
                // The check covers the commits up to here.
                this._queue = [];
                const entities = await repo.headStore.find();
                return { hash: repo.hashTree.rootHash(), entities: entities.map(e => e.copy()) };
            });
            this._headId = headId;
            if (storedHash !== project.hash) {
                const replay = await replayHistory(this._repo, HISTORY_BRANCH, {
                    graph,
                    signal: this._disposeAbort.signal,
                    onProgress: (done, total) => this._setState({ checkProgress: { done, total } }),
                });
                if (replay.error) throw new HistoryIntegrityError(replay.error);
                if (replay.mismatches.size) {
                    this._setState({ problem: {
                        message: `${replay.mismatches.size} commits store a hash that differs from replay.`,
                        source: 'startup', at: Date.now(),
                    } });
                }
                const delta = stateDelta(replay.store.find(), project.entities);
                if (!delta.isEmpty()) {
                    const patch = new Commit({
                        id: createId(), parent_id: headId, snapshot_hash: project.hash,
                        timestamp: Date.now(), message: 'History patch', delta_data: delta.data,
                    });
                    await this._repo.append([patch]);
                    this._headId = patch.id;
                    log.info('Patched change history with', patch.id);
                }
            }
            // A disable during the check leaves recording off.
            if (this._state.recording === 'checking') {
                this._setState({ recording: 'recording', checkProgress: null });
            } else {
                this._setState({ checkProgress: null });
            }
        } catch (error) {
            this._recordingRequested = false;
            this._queue = [];
            if (this._disposed) return;
            log.error('History check failed', error);
            this._setState({
                recording: 'off',
                checkProgress: null,
                problem: { message: `History check failed: ${errorMessage(error)}`, source: 'startup', at: Date.now() },
            });
        }
    }

    private async _record(): Promise<void> {
        const commits = this._queue.splice(0);
        let parent = this._headId;
        for (const commit of commits) {
            commit.parent_id = parent;
            parent = commit.id;
        }
        try {
            await this._repo.append(commits.map(c => new Commit(c)));
            this._headId = parent;
        } catch (error) {
            // The append may have succeeded despite the error. The next startup check covers it.
            this._queue = [];
            this._recordingRequested = false;
            log.error('Recording history failed', error);
            if (this._disposed) return;
            this._setState({
                recording: 'off',
                problem: { message: `Recording history failed: ${errorMessage(error)}`, source: 'recording', at: Date.now() },
            });
        }
    }

    /** The project head entities. Commits queued before it are written to history first. */
    private _headSnapshot(): Promise<Entity<EntityData>[]> {
        return this._underCommitLock(async () => {
            if (this._queue.length) await this._record();
            const entities = await this._psm.onDeviceRepo.headStore.find();
            return entities.map(entity => entity.copy());
        });
    }

    private async _diagnose(signal: AbortSignal): Promise<void> {
        try {
            const head = await this._headSnapshot();
            const healing = await healHistory(this._repo, HISTORY_BRANCH, head, {
                signal, onProgress: (done, total) => this._setState({ diagnostic: { kind: 'running', done, total } }),
            });
            const proposal = healing.actions.length
                ? { description: describeHealing(healing.actions), actions: healing.actions }
                : null;
            this._finishDiagnostic(healing.total, healing.problems, proposal);
        } catch (error) {
            if (error instanceof HistoryRunAbortedError) {
                this._setState({ diagnostic: { kind: 'notRun' } });
            } else if (error instanceof CorruptVcsStoreError) {
                this._finishDiagnostic(0, [{ type: 'unreadable_db', message: error.message }], {
                    description: 'The history database is unreadable. The fix replaces it with a new, empty history.',
                    actions: [], newHistory: true,
                });
            } else {
                const at = Date.now();
                const message = errorMessage(error);
                this._setState({
                    diagnostic: { kind: 'failed', at, message },
                    problem: { message, source: 'diagnostic', at },
                });
            }
        }
    }

    private _finishDiagnostic(total: number, problems: HistoryDiagnosticItem[], proposal: HistoryFixProposal | null) {
        const at = Date.now();
        this._setState({
            diagnostic: { kind: 'finished', at, total, problems, proposal },
            problem: problems.length
                ? { message: problems.map(problem => problem.message).join('\n'), source: 'diagnostic', at }
                : null,
        });
        if (!problems.length) this._resumeRecording();
    }

    /** Apply an approved fix, only if a new run gives the same fix. */
    private async _applyFix(proposal: HistoryFixProposal, signal: AbortSignal): Promise<void> {
        try {
            if (proposal.newHistory) {
                await this._confirmUnreadable(signal);
                await this._repo.startNewHistory();
                this._headId = '';
            } else {
                const head = await this._headSnapshot();
                const graph = await this._repo.getCommitGraph();
                const expectedHeadId = graph.branch(HISTORY_BRANCH)?.head_commit_id ?? '';
                const update = await buildFixUpdate(this._repo, HISTORY_BRANCH, head, proposal.actions, {
                    graph, signal, onProgress: (done, total) => this._setState({ fix: { kind: 'applying', done, total } }),
                });
                this._headId = await this._repo.update(update, expectedHeadId);
            }
        } catch (error) {
            const at = Date.now();
            const message = errorMessage(error);
            this._setState({
                fix: { kind: 'rejected', at, message },
                diagnostic: { kind: 'notRun' },
                // A rejected or stopped fix keeps the problem that the diagnostic found.
                ...(error instanceof HistoryIntegrityError || error instanceof HistoryRunAbortedError
                    ? {} : { problem: { message, source: 'fix' as const, at } }),
            });
            return;
        }
        this._setState({ fix: { kind: 'applied', at: Date.now() }, problem: null });
        this._resumeRecording();
    }

    private async _confirmUnreadable(signal: AbortSignal): Promise<void> {
        try {
            await replayHistory(this._repo, HISTORY_BRANCH, { signal });
        } catch (error) {
            if (error instanceof CorruptVcsStoreError) return;
            throw error;
        }
        throw new HistoryIntegrityError('The history database is readable now. Run the diagnostic again.');
    }
}
