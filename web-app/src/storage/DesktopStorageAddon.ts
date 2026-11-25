import { getLogger } from 'sivkit/logging';
import type {
    ProjectStorageManager,
    RemoteStoreArgs,
    StorageAddon,
} from 'sivkit/storage/management/ProjectStorageManager';
import type { AsyncStore } from 'sivkit/storage/domain-store/AsyncStore';
import { Delta } from 'sivkit/model/Delta';
import { Change } from 'sivkit/model/Change';
import { CardNote } from '@/model/CardNote';
import { Page, canvasPageNameFromPath } from '@/model/Page';
import {
    linkUpdatesForPageRename,
    linkUpdatesForPageDelete,
} from '@/model/correctness';
import { buildRestApiAuthHeaders } from 'sivkit/storage/rest-api/Auth';

const log = getLogger('DesktopStorageAddon');

/**
 * Desktop-specific addon for ProjectStorageManager.
 *
 * Handles:
 * - Bridge lifecycle (PUT/DELETE /bridge to backend)
 * - Derived page_ref link updates when external FS deltas rename/delete pages
 *
 * Entity snapshots, delta pushes, and SSE streaming are handled by
 * SivKit's `RestSyncedStore` configured via `remoteStore`.
 */
export class DesktopStorageAddon implements StorageAddon {
    private _psm: ProjectStorageManager;
    private _baseUrl: string;
    private _projectId: string;
    private _headers: HeadersInit;

    constructor(psm: ProjectStorageManager) {
        this._psm = psm;
        const rsArgs = psm.config.remoteStore?.args as RemoteStoreArgs | undefined;
        if (!rsArgs) {
            throw new Error('DesktopStorageAddon requires remoteStore config with args');
        }
        this._projectId = rsArgs.projectId;
        this._baseUrl = rsArgs.baseUrl;
        this._headers = buildRestApiAuthHeaders(rsArgs.auth);
    }

    private _projectUrl(path: string): string {
        return `${this._baseUrl}/desktop/projects/${encodeURIComponent(this._projectId)}${path}`;
    }

    // -- Bridge lifecycle --------------------------------------------------

    async onProjectLoading(): Promise<void> {
        const projectUri = this._psm.projectUri;
        if (!projectUri) {
            throw new Error('DesktopStorageAddon requires a project URI (from tracked projects)');
        }
        const response = await fetch(this._projectUrl('/bridge'), {
            method: 'PUT',
            headers: { ...this._headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ uri: projectUri }),
        });
        if (!response.ok) {
            throw new Error(`Failed to setup bridge (${response.status} ${response.statusText})`);
        }
        log.info('Bridge established for project', this._projectId);
    }

    async onProjectLoaded(): Promise<void> {
        // SSE stream is started by ProjectStorageManager on RestSyncedStore.
    }

    async onProjectUnloading(): Promise<void> {
        const response = await fetch(this._projectUrl('/bridge'), {
            method: 'DELETE',
            headers: this._headers,
        });
        if (!response.ok) {
            log.error(`Failed to discard bridge (${response.status} ${response.statusText})`);
        } else {
            log.info('Bridge discarded for project', this._projectId);
        }
    }

    // -- Reference enrichment for external FS changes ----------------------

    /**
     * Compute derived CardNote link updates for pages renamed or deleted by an
     * external filesystem delta. Called under the commit lock before the
     * external delta is committed, so `headStore` still holds pre-delta state.
     */
    async onRemoteDelta(delta: Delta, headStore: AsyncStore): Promise<Delta | null> {
        const pageChanges: Change[] = [];
        for (const change of delta.changes()) {
            const fwd = change.forwardComponent as Record<string, any>;
            const rev = change.reverseComponent as Record<string, any>;
            if (change.isDelete() && rev.type_name === 'Page') {
                pageChanges.push(change);
            } else if (change.isUpdate() && 'path' in fwd && 'path' in rev) {
                const existing = await headStore.findOne({ id: change.entityId });
                if (existing instanceof Page || fwd.type_name === 'Page' || rev.type_name === 'Page') {
                    pageChanges.push(change);
                }
            }
        }
        if (pageChanges.length === 0) return null;

        const notes = await headStore.find({ type: CardNote });
        const noteSource = {
            *find() {
                yield* notes;
            },
        };
        const extraChanges: Change[] = [];

        for (const change of pageChanges) {
            const fwd = change.forwardComponent as Record<string, any>;
            const rev = change.reverseComponent as Record<string, any>;

            if (change.isUpdate() && 'path' in fwd && 'path' in rev) {
                const newPath = fwd.path as string;
                const newName = canvasPageNameFromPath(newPath);
                extraChanges.push(
                    ...linkUpdatesForPageRename(noteSource, change.entityId, newName, newPath)
                        .map(u => Change.update(u.original, u.updated))
                );
            } else if (change.isDelete()) {
                const pageName = canvasPageNameFromPath(rev.path as string);
                extraChanges.push(
                    ...linkUpdatesForPageDelete(noteSource, change.entityId, pageName)
                        .map(u => Change.update(u.original, u.updated))
                );
            }
        }

        if (extraChanges.length === 0) return null;
        return Delta.fromChanges(extraChanges);
    }
}
