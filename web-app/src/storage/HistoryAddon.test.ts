/** @jest-environment node */
import { Change } from 'sivkit/model/Change';
import { Delta } from 'sivkit/model/Delta';
import { InMemoryStore } from 'sivkit/storage/domain-store/InMemoryStore';
import { InMemoryAsyncStore } from 'sivkit/storage/domain-store/AsyncStore';
import { RestSyncedStore } from 'sivkit/storage/sync/RestSyncedStore';
import type { ProjectStorageManager, ProjectStorageConfig } from 'sivkit/storage/management/ProjectStorageManager';
import { StorageService } from 'sivkit/storage/management/StorageService';
import { IndexedDBVcsAdapter } from 'sivkit/storage/repository/IndexedDBVcsAdapter';
import { clearInMemoryAdapterInstances } from 'sivkit/storage/repository/Repository';
import { clearChannels } from 'sivkit/registries/Channel';
import { Commit, type CommitData } from 'sivkit/storage/version-control/Commit';
import { buildHashTree, updateHashTree, type HashTree } from 'sivkit/storage/version-control/HashTree';
import { DummyPage } from 'sivkit/storage/test-utils';
import { createId } from 'sivkit/util/base';
import { HistoryAddon, historyAddonDescriptor, type DiagnosticStage } from '@/storage/HistoryAddon';
import type { HistoryRepo } from '@/storage/HistoryRepo';
import { DesktopStorageAddon } from '@/storage/DesktopStorageAddon';

// FIFO exclusive locks, including the history writer's nonblocking acquisition.
{
    type LockCallback = (lock: Lock | null) => unknown;
    const queues = new Map<string, Promise<void>>();
    const locks = {
        request: async (
            name: string,
            optionsOrCallback: LockOptions | LockCallback,
            callback?: LockCallback,
        ) => {
            const onAcquired = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback!;
            const previous = queues.get(name);
            if (previous && typeof optionsOrCallback !== 'function' && optionsOrCallback.ifAvailable) {
                return onAcquired(null);
            }
            let release!: () => void;
            const current = new Promise<void>(resolve => { release = resolve; });
            queues.set(name, current);
            await previous;
            try {
                return await onAcquired({ name, mode: 'exclusive' });
            } finally {
                if (queues.get(name) === current) queues.delete(name);
                release();
            }
        },
    };
    if (typeof globalThis.navigator === 'undefined') {
        (globalThis as any).navigator = { locks };
    } else {
        Object.defineProperty(globalThis.navigator, 'locks', { value: locks, configurable: true });
    }
}

async function waitFor(cond: () => boolean) {
    for (let i = 0; i < 500 && !cond(); i++) await new Promise(r => setTimeout(r, 0));
    expect(cond()).toBe(true);
}

function page(name: string) {
    return new DummyPage({ id: createId(), parent_id: '', name });
}

function signal() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return { promise, resolve };
}

afterEach(() => {
    jest.restoreAllMocks();
    clearChannels();
    clearInMemoryAdapterInstances();
});

test('HistoryAddon checks history at startup, copies commits and patches edits missed while disabled', async () => {
    const headStore = new InMemoryStore();
    const first = page('first');
    headStore.insertOne(first);
    const repo = {
        headStore: new InMemoryAsyncStore(headStore), hashTree: await buildHashTree(headStore),
    };
    const reportError = jest.fn();
    const publishAddonState = jest.fn();
    const psm = {
        config: { projectId: 'p1' },
        onDeviceRepo: repo,
        parentStorageService: { reportError, publishAddonState },
    } as unknown as ProjectStorageManager;
    const addon = new HistoryAddon(psm, { adapter: 'InMemory' });
    const historyRepo: HistoryRepo = addon['_repo'];
    const history = async () => {
        const ids = (await historyRepo.getCommitGraph()).branchCommits('main').map(c => c.id);
        return await historyRepo.getCommits(ids);
    };
    const idle = () => waitFor(() =>
        addon.state.recording === 'recording' && addon['_wakeWorker'] !== null && addon['_queue'].length === 0
    );

    // Advance the project as a normal save would, then return its commit.
    async function commit(name: string): Promise<CommitData> {
        const delta = headStore.applyDelta(Delta.fromChanges([Change.create(page(name))]));
        await updateHashTree(repo.hashTree, headStore, delta);
        return {
            id: createId(), parent_id: 'main-parent', message: name, timestamp: 0,
            snapshot_hash: repo.hashTree.rootHash(), delta_data: delta.data,
        };
    }

    // Empty history, different hash: a clean replay gives one History patch.
    addon.onMessage({ type: 'setEnabled', enabled: true });
    await idle();
    let commits = await history();
    expect(commits.map(c => c.message)).toEqual(['History patch']);
    expect(commits[0].snapshotHash).toBe(repo.hashTree.rootHash());
    expect(publishAddonState).toHaveBeenLastCalledWith('p1', 'HistoryAddon', addon.state);

    // Copy a saved commit onto the history chain, leaving its original parent alone.
    const saved = await commit('second');
    addon.onCommitted(saved);
    await idle();
    commits = await history();
    expect(commits.map(c => c.parentId)).toEqual(['', commits[0].id]);
    expect(commits[1].data()).toEqual({ ...saved, parent_id: commits[0].id });
    expect(saved.parent_id).toBe('main-parent');

    // Same hash on a re-enable: no replay and no patch.
    const reads = jest.spyOn(historyRepo, 'getCommits');
    addon.onMessage({ type: 'setEnabled', enabled: false });
    addon.onMessage({ type: 'setEnabled', enabled: true });
    await idle();
    expect(reads).not.toHaveBeenCalled();
    expect(await history()).toHaveLength(2);

    // An edit made while disabled is recovered as a patch on re-enable.
    addon.onMessage({ type: 'setEnabled', enabled: false });
    const missed = await commit('missed');
    addon.onCommitted(missed);
    addon.onMessage({ type: 'setEnabled', enabled: true });
    await idle();
    commits = await history();
    expect(commits).toHaveLength(3);
    expect(commits[2].message).toBe('History patch');
    expect(Object.keys(commits[2].deltaData)).toEqual(Object.keys(missed.delta_data));
    expect(commits[2].snapshotHash).toBe(repo.hashTree.rootHash());

    // A disable during the check leaves recording off. The check patches the edit in; its commit isn't copied.
    addon.onMessage({ type: 'setEnabled', enabled: false });
    const checked = signal();
    const readGraph = historyRepo.getCommitGraph.bind(historyRepo);
    jest.spyOn(historyRepo, 'getCommitGraph')
        .mockImplementationOnce(async () => { await checked.promise; return readGraph(); });
    addon.onMessage({ type: 'setEnabled', enabled: true });
    await waitFor(() => addon.state.recording === 'checking');
    addon.onMessage({ type: 'setEnabled', enabled: false });
    addon.onCommitted(await commit('ignored'));
    checked.resolve();
    await waitFor(() => addon['_worker'] === null);
    expect(addon.state.recording).toBe('off');
    expect((await history()).map(c => c.message)).toEqual([
        'History patch', 'second', 'History patch', 'History patch',
    ]);

    // A failed replay: the problem is set and nothing is recorded.
    const head = (await history()).at(-1)!;
    await historyRepo.append([new Commit({
        id: createId(), parent_id: head.id, message: 'duplicate create', timestamp: 0,
        snapshot_hash: head.snapshotHash, delta_data: Delta.fromChanges([Change.create(first)]).data,
    })]);
    await commit('after break');
    addon.onMessage({ type: 'setEnabled', enabled: true });
    await waitFor(() => addon['_worker'] === null);
    expect(addon.state).toMatchObject({ recording: 'off', problem: { source: 'startup' } });
    expect(await history()).toHaveLength(5);

    // The diagnostic proposes a fix. Applying it clears the problem and recording starts again.
    addon.onMessage({ type: 'runDiagnostic' });
    await waitFor(() => addon.state.diagnostic.kind === 'finished');
    const diagnostic = addon.state.diagnostic as Extract<DiagnosticStage, { kind: 'finished' }>;
    expect(diagnostic.problems.map(p => p.type)).toEqual(['replay_error']);
    addon.onMessage({ type: 'applyFix', proposal: diagnostic.proposal! });
    await idle();
    expect(addon.state).toMatchObject({ problem: null, fix: { kind: 'applied' } });
    commits = await history();
    expect(commits.at(-1)!.snapshotHash).toBe(repo.hashTree.rootHash());
    expect(reportError).not.toHaveBeenCalled();

    await addon.onProjectUnloading();
});

test('desktop history drains an accepted append before the bridge disconnects', async () => {
    const appending = signal(), finish = signal();
    const order: string[] = [];
    let copied: CommitData[] = [];
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const path = String(url);
        if (path.endsWith('/changes/stream')) {
            return new Promise<Response>((_, reject) => {
                init!.signal!.addEventListener('abort', () => reject(new Error('stream aborted')), { once: true });
            });
        }
        if (path.endsWith('/bridge')) {
            order.push(init!.method === 'DELETE' ? 'bridge closed' : 'bridge opened');
        } else if (path.endsWith('/entities')) {
            return new Response(JSON.stringify({ entities: [] }));
        } else if (path.includes('/history/commit-graph')) {
            // Empty history and an empty project have the same hash: no patch.
            return new Response(JSON.stringify({ branches: [], commits: [] }));
        } else if (path.endsWith('/history/commits')) {
            copied = JSON.parse(init!.body as string).commits;
            appending.resolve();
            await finish.promise;
            order.push('history appended');
        } else if (path.endsWith('/changes')) {
            const body = JSON.parse(init!.body as string);
            return new Response(JSON.stringify({ accepted: true, delta: body.delta }));
        } else {
            throw new Error(`Unexpected request ${path}`);
        }
        return new Response('{}');
    });
    const config: ProjectStorageConfig = {
        projectId: 'desktop-lifecycle', deviceBranchName: 'main',
        onDeviceVcsAdapter: { name: 'InMemorySingletonForTesting', args: { projectId: 'desktop-lifecycle', localBranchName: 'main' } },
        onDeviceFileStore: { name: 'InMemory', args: { projectId: 'desktop-lifecycle' } },
        remoteStore: { name: 'RestApi', args: {
            projectId: 'desktop-lifecycle', baseUrl: 'http://desktop.test', auth: { type: 'Bearer', token: 'test' },
        } },
    };
    let addon!: HistoryAddon;
    const service = new StorageService([
        { name: 'DesktopStorageAddon', create: psm => new DesktopStorageAddon(psm) },
        { name: 'HistoryAddon', create: psm => (addon = new HistoryAddon(psm, { adapter: 'desktop' })) },
    ]);
    try {
        await service.loadProject(config.projectId, config, 'file:///test-project');
        await service.sendToAddon(config.projectId, 'HistoryAddon', { type: 'setEnabled', enabled: true });
        await waitFor(() => addon.state.recording === 'recording' && addon['_wakeWorker'] !== null);
        const saved = await service.commit(config.projectId, Delta.fromChanges([Change.create(page('saved'))]).data, 'save');
        await appending.promise;
        const unloading = service.unloadProject(config.projectId);
        await waitFor(() => addon['_disposed']);
        expect(order).toEqual(['bridge opened']);
        finish.resolve();
        await unloading;
        expect(order).toEqual(['bridge opened', 'history appended', 'bridge closed']);
        expect(copied).toEqual([{ ...saved.commit, parent_id: '' }]);
        expect(addon.state.recording).toBe('off');
    } finally {
        finish.resolve();
        await service.unloadProject(config.projectId);
        service.disconnect();
        fetchMock.mockRestore();
    }
});

test('local history erasure targets its IndexedDB store without opening it; backend history is preserved', async () => {
    const config: ProjectStorageConfig = {
        projectId: 'local-lifecycle', deviceBranchName: 'main',
        onDeviceVcsAdapter: { name: 'InMemorySingletonForTesting', args: { projectId: 'local-lifecycle', localBranchName: 'main' } },
        onDeviceFileStore: { name: 'InMemory', args: { projectId: 'local-lifecycle' } },
    };
    const initialize = jest.spyOn(IndexedDBVcsAdapter.prototype, 'initialize');
    const erase = jest.spyOn(IndexedDBVcsAdapter.prototype, 'eraseStorage').mockImplementation(async function () {
        return;
    });
    const descriptor = historyAddonDescriptor({ adapter: 'IndexedDB' });
    await descriptor.eraseLocalStorage!(config);
    expect(erase).toHaveBeenCalledTimes(1);
    expect(erase.mock.instances[0]).toMatchObject({ _projectId: 'local-lifecycle-history' });
    expect(initialize).not.toHaveBeenCalled();
    expect(historyAddonDescriptor({ adapter: 'desktop' }).eraseLocalStorage).toBeUndefined();
});

test('an unreadable desktop history stops recording until the user approves a new history', async () => {
    const headStore = new InMemoryStore();
    const reportError = jest.fn();
    const psm = {
        config: { projectId: 'p1', remoteStore: { args: {
            projectId: 'p1', baseUrl: 'http://desktop.test', auth: { type: 'Bearer', token: 'test' },
        } } },
        onDeviceRepo: { headStore: new InMemoryAsyncStore(headStore), hashTree: await buildHashTree(headStore) },
        parentStorageService: { reportError, publishAddonState: jest.fn() },
    } as unknown as ProjectStorageManager;
    let unreadable = true;
    const requests: string[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        const path = String(url).split('/changes/history/')[1];
        requests.push(path);
        if (path === 'start-new') {
            unreadable = false;
            return new Response('{}');
        }
        if (unreadable) {
            return new Response(
                JSON.stringify({ detail: { code: 'history_unreadable', message: 'file is not a database' } }),
                { status: 422 },
            );
        }
        if (path.startsWith('commit-graph')) return new Response(JSON.stringify({ branches: [], commits: [] }));
        throw new Error(`Unexpected request ${path}`);
    });
    const addon = new HistoryAddon(psm, { adapter: 'desktop' });
    try {
        // The startup check fails. Recording stays off and nothing is scheduled.
        addon.onMessage({ type: 'setEnabled', enabled: true });
        await waitFor(() => addon['_worker'] === null);
        expect(addon.state).toMatchObject({ recording: 'off', problem: { source: 'startup' } });
        expect(addon['_retryTimer']).toBeNull();
        expect(requests).toEqual(['commit-graph?branch=main']);

        // The diagnostic proposes a new, empty history.
        addon.onMessage({ type: 'runDiagnostic' });
        await waitFor(() => addon.state.diagnostic.kind === 'finished');
        const diagnostic = addon.state.diagnostic as Extract<DiagnosticStage, { kind: 'finished' }>;
        expect(diagnostic.problems.map(p => p.type)).toEqual(['unreadable_db']);
        expect(diagnostic.proposal).toMatchObject({ newHistory: true });

        // The approved fix starts a new history, and recording starts again.
        addon.onMessage({ type: 'applyFix', proposal: diagnostic.proposal! });
        await waitFor(() => addon.state.recording === 'recording');
        expect(addon.state).toMatchObject({ problem: null, fix: { kind: 'applied' } });
        expect(requests.filter(path => path === 'start-new')).toHaveLength(1);
        expect(reportError).not.toHaveBeenCalled();
    } finally {
        await addon.onProjectUnloading();
    }
});

test('file-change streams throttle EOF reconnects and report backend rejection once', async () => {
    jest.useFakeTimers();
    try {
        for (const rejected of [false, true]) {
            const reportError = jest.fn();
            let connections = 0;
            jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
                if (!String(url).endsWith('/changes/stream')) return new Response('{}');
                connections++;
                return rejected ? new Response(JSON.stringify({ detail: 'Project is not loaded' }), { status: 412 })
                    : new Response(new ReadableStream({ start(controller) { controller.close(); } }));
            });
            const remote = new RestSyncedStore({
                endpoint: 'http://desktop.test/desktop/projects/p1',
                onStreamError: reportError,
            });
            try {
                remote.startStream();
                await jest.advanceTimersByTimeAsync(0);
                expect(connections).toBe(1);
                await jest.advanceTimersByTimeAsync(2000);
                expect(connections).toBe(rejected ? 1 : 2);
                expect(reportError.mock.calls).toEqual(rejected
                    ? [['External change updates stopped (412): Project is not loaded']]
                    : []);
            } finally {
                remote.dispose();
                await jest.advanceTimersByTimeAsync(2000);
            }
        }
    } finally {
        jest.useRealTimers();
    }
});
