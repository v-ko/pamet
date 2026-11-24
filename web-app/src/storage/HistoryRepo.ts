import type { DomainStoreAdapterArgs } from 'sivkit/storage/domain-store-adapter/DomainStoreAdapter';
import { IndexedDBVcsAdapter } from 'sivkit/storage/repository/IndexedDBVcsAdapter';
import { getVcsAdapter } from 'sivkit/storage/repository/Repository';
import { RestApiVcsAdapter } from 'sivkit/storage/repository/RestApiVcsAdapter';
import {
    VcsConflictError,
    type InternalRepoUpdate,
    type VcsAdapter,
} from 'sivkit/storage/repository/VcsAdapter';
import { Commit } from 'sivkit/storage/version-control/Commit';
import { CommitGraph } from 'sivkit/storage/version-control/CommitGraph';
import type { HistoryReader } from 'sivkit/storage/version-control/HistoryIntegrity';

export const HISTORY_BRANCH = 'main';
export { VcsConflictError as HistoryConflictError };

/** Change history storage. Only `HistoryAddon` writes to it, under its Web Lock. */
export interface HistoryRepo extends HistoryReader {
    /** Append commits on top of the branch head. */
    append(commits: Commit[]): Promise<void>;
    /** Write a fix in one transaction if the head is still `expectedHeadId`. Returns the new head ID. */
    update(update: InternalRepoUpdate, expectedHeadId: string): Promise<string>;
    /** Remove an unreadable history. The next append starts a new one. */
    startNewHistory(): Promise<void>;
    close(): void;
}

export function localHistoryStoreId(projectId: string): string {
    return `${projectId}-history`;
}

/** History in a local VCS adapter of the shared worker. */
export class LocalHistoryRepo implements HistoryRepo {
    private _adapter: VcsAdapter | null = null;

    constructor(
        private readonly _adapterName: 'IndexedDB' | 'InMemory',
        private readonly _projectId: string,
    ) { }

    private async _open(): Promise<VcsAdapter> {
        this._adapter ??= await getVcsAdapter({
            name: this._adapterName,
            args: { projectId: localHistoryStoreId(this._projectId), localBranchName: HISTORY_BRANCH },
        });
        return this._adapter;
    }

    async getCommitGraph(): Promise<CommitGraph> {
        return (await this._open()).getCommitGraph();
    }

    async getCommits(ids: string[]): Promise<Commit[]> {
        return (await this._open()).getCommits(ids);
    }

    async append(commits: Commit[]): Promise<void> {
        await (await this._open()).applyUpdate({
            addedCommits: commits,
            removedCommits: [],
            updatedCommits: [],
            addedBranches: [],
            updatedBranches: [{ name: HISTORY_BRANCH, head_commit_id: commits.at(-1)!.id }],
            removedBranches: [],
        });
    }

    async update(update: InternalRepoUpdate, expectedHeadId: string): Promise<string> {
        const adapter = await this._open();
        const headId = () => adapter.getCommitGraph().then(graph => graph.branch(HISTORY_BRANCH)?.head_commit_id ?? '');
        const head = await headId();
        if (head !== expectedHeadId) {
            throw new VcsConflictError(`History head is ${head}, expected ${expectedHeadId}`);
        }
        await adapter.applyUpdate(update);
        return headId();
    }

    async startNewHistory(): Promise<void> {
        const adapter = this._adapter;
        this._adapter = null;
        if (adapter) {
            await adapter.eraseStorage();
        } else if (this._adapterName === 'IndexedDB') {
            // An unreadable store may fail to open. Delete it without opening it.
            await new IndexedDBVcsAdapter(localHistoryStoreId(this._projectId)).eraseStorage();
        }
    }

    close(): void {
        this._adapter?.close();
        this._adapter = null;
    }
}

/** History in the desktop backend's SQLite database, through SivKit's `RestApiVcsAdapter`. */
export class DesktopHistoryRepo implements HistoryRepo {
    private _adapter: RestApiVcsAdapter;

    constructor(args: DomainStoreAdapterArgs) {
        const pathPrefix = `/desktop/projects/${encodeURIComponent(args.projectId)}/changes/history`;
        this._adapter = new RestApiVcsAdapter(pathPrefix, HISTORY_BRANCH, args.baseUrl, args.auth);
    }

    getCommitGraph(): Promise<CommitGraph> {
        return this._adapter.getCommitGraph();
    }

    getCommits(ids: string[]): Promise<Commit[]> {
        return this._adapter.getCommits(ids);
    }

    async append(commits: Commit[]): Promise<void> {
        await this._adapter.appendCommits(commits);
    }

    update(update: InternalRepoUpdate, expectedHeadId: string): Promise<string> {
        return this._adapter.applyUpdateWithExpectedHead(update, expectedHeadId);
    }

    async startNewHistory(): Promise<void> {
        await this._adapter.postAction('start-new');
    }

    close(): void {
        this._adapter.close();
    }
}
