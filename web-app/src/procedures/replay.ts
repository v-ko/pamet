import { getLogger } from "sivkit/logging";
import { pamet } from "@/app/facade";
import { appActions } from "@/actions/app";
import { replayActions } from "@/actions/replay";
import { ReplayService } from "@/services/ReplayService";
import { PametRoute } from "@/services/routing/PametRoute";
import { ReplayPanelViewState } from "@/views/replay/ReplayViewState";

const log = getLogger("ReplayProcedures");

type IntegrityRun = (
    onProgress: (data: any) => void,
    onDone: (data: any) => void,
    onError: (err: string) => void,
) => void;

/** Run a long-running integrity operation with progress tracking. */
function runIntegrityOp(state: ReplayPanelViewState, run: IntegrityRun, onDone: (data: any) => void) {
    replayActions.setIntegrityOp(state, { status: "running", progressIndex: 0, progressTotal: 0, resultSummary: null });
    run(
        (data) => {
            replayActions.setIntegrityOp(state, {
                ...state.integrityOp,
                progressIndex: data.index ?? state.integrityOp.progressIndex,
                progressTotal: data.total ?? state.integrityOp.progressTotal,
            });
        },
        onDone,
        (err) => {
            replayActions.setIntegrityOp(state, { status: "error", progressIndex: 0, progressTotal: 0, resultSummary: `Error: ${err}` });
        },
    );
}

/** Check all history. If there are problems, keep the proposed fix for review. */
export function checkAllHistory(state: ReplayPanelViewState) {
    runIntegrityOp(
        state,
        (...callbacks) => pamet.replayService.checkAllHistory(...callbacks),
        (data) => {
            const problems: { message: string }[] = data.problems ?? [];
            const summary = problems.length
                ? `Checked ${data.total} commits. ${problems.map(p => p.message).join(". ")}`
                : `Checked ${data.total} commits: no problems found.`;
            replayActions.setIntegrityOp(state, {
                status: "done", progressIndex: 0, progressTotal: 0, resultSummary: summary,
                proposal: data.proposal ?? null,
            });
        },
    );
}

/** Apply a fix that the user approved, then restart recording if the project records history. */
export function applyHistoryFix(state: ReplayPanelViewState, proposal: unknown) {
    const projectId = pamet.appViewState.currentProjectId;
    runIntegrityOp(
        state,
        (...callbacks) => pamet.replayService.applyHistoryFix(proposal, ...callbacks),
        (data) => {
            replayActions.setIntegrityOp(state, {
                status: "done", progressIndex: 0, progressTotal: 0,
                resultSummary: `Fix applied. Backup: ${data.backup_path}`,
            });
            if (!projectId || pamet.appViewState.currentProjectId !== projectId) return;
            // A replay error stops recording. Recording checks history again when it starts.
            if (pamet.loadProjectProperties(projectId)?.record_all_changes) {
                pamet.storageService.sendToAddon(projectId, 'HistoryAddon', { type: 'setEnabled', enabled: true })
                    .catch(e => log.error('Failed to restart change history', e));
            }
            void buildReplayIndex();
        },
    );
}

/** Guard against concurrent index builds (e.g. rapid project switches). */
let _buildGeneration = 0;

export async function buildReplayIndex(): Promise<void> {
    const replayViewState = pamet.appViewState.replayPanelVS;
    if (!replayViewState) {
        log.error("Cannot build replay index: replay panel not open");
        return;
    }

    const projectId = pamet.appViewState.currentProjectId;
    if (!projectId) {
        log.error("Cannot build replay index: no current project");
        return;
    }

    const currentPageId = pamet.appViewState.currentPageId;

    const service = pamet.replayService;
    const appViewState = pamet.appViewState;
    if (replayViewState.integrityOp.status === 'error') {
        replayActions.setIntegrityOp(replayViewState, {
            status: 'idle', progressIndex: 0, progressTotal: 0, resultSummary: null,
        });
    }

    // Clear old replay state (also stops any running playback)
    service.clear();

    const generation = ++_buildGeneration;
    const isCurrentBuild = () => generation === _buildGeneration
        && appViewState.replayPanelVS === replayViewState
        && appViewState.currentProjectId === projectId;

    appActions.updateSystemDialogState(appViewState, {
        title: "Building replay index\u2026",
        taskDescription: "Fetching commits\u2026",
        taskProgress: -1,  // indeterminate
    });

    try {
        const index = await service.buildProjectIndex(
            (processed, total) => {
                // A stale build must not reopen the dialog that the current build closed.
                if (!isCurrentBuild()) return;
                const description = total !== null
                    ? `Processed ${processed} / ${total} commits`
                    : `Processed ${processed} commits\u2026`;
                const progress = total !== null
                    ? (processed / total) * 100
                    : -1;
                appActions.updateSystemDialogState(appViewState, {
                    taskDescription: description,
                    taskProgress: progress,
                });
            },
        );

        // A newer build was started while we were fetching — discard results
        if (!isCurrentBuild()) {
            log.info("Discarding stale index build (project changed during fetch)");
            return;
        }

        // Build page-relevant commit markers for the view state
        const markers = currentPageId
            ? ReplayService.getPageRelevantIndices(index, currentPageId)
                .map(i => ({ id: index.allCommits[i].id, timestamp: index.allCommits[i].timestamp }))
            : [];

        replayActions.updatePanelFromReplayIndex(replayViewState, projectId, markers);

        log.info(`Replay index ready: ${index.allCommits.length} commits, ${markers.length} page-relevant`);
    } catch (err) {
        log.error("Failed to build replay index", err);
        if (isCurrentBuild()) {
            replayActions.setIntegrityOp(replayViewState, {
                status: "error", progressIndex: 0, progressTotal: 0,
                resultSummary: `Could not load history: ${err instanceof Error ? err.message : String(err)}`,
            });
        }
    } finally {
        if (isCurrentBuild() && appViewState.loadingDialogState !== null) {
            appActions.updateSystemDialogState(appViewState, null);
        }
    }
}

/**
 * Navigate the replay view to a different page, seeking to the commit
 * closest to the current replay timestamp. Falls back to the latest
 * available version if no exact match exists.
 *
 * If the target page has no history at all, closes the replay and
 * navigates to the live page.
 */
export async function navigateReplayToPage(targetPageId: string): Promise<void> {
    const appVS = pamet.appViewState;
    const replayVS = appVS.replayPanelVS;
    const service = pamet.replayService;
    const index = service.index;

    if (!replayVS || !index) {
        // Replay not active or index not built — just close and navigate live
        replayActions.hideHistoryPage(appVS);
        replayActions.closeReplay(appVS);
        await pamet.navigateTo(new PametRoute({
            userId: appVS.userId,
            projectId: appVS.currentProjectId ?? undefined,
            pageId: targetPageId,
        }));
        return;
    }

    // Get the current replay timestamp from the active marker
    const currentIdx = replayVS.currentMarkerIdx;
    const currentTimestamp = currentIdx >= 0 && currentIdx < replayVS.commitMarkers.length
        ? replayVS.commitMarkers[currentIdx].timestamp
        : replayVS.commitMarkers[replayVS.commitMarkers.length - 1]?.timestamp ?? Date.now();

    // Check if the target page has any history
    const targetCommitId = ReplayService.commitIdClosestToTimestamp(index, targetPageId, currentTimestamp);

    if (!targetCommitId) {
        // No history for target page — close replay overlay and navigate live
        log.info(`No history for page ${targetPageId}, closing replay and navigating live`);
        service.stopPlayback();
        replayActions.hideHistoryPage(appVS);
        replayActions.closeReplay(appVS);
        await pamet.navigateTo(new PametRoute({
            userId: appVS.userId,
            projectId: appVS.currentProjectId ?? undefined,
            pageId: targetPageId,
        }));
        return;
    }

    // Stop any running playback
    service.stopPlayback();
    replayActions.setReplayPlaying(replayVS, false);

    // Hide the old history page BEFORE seeking, so the reducer doesn't
    // try to apply deltas to a stale page view state.
    replayActions.hideHistoryPage(appVS);

    // Navigate the live view to the target page
    await pamet.navigateTo(new PametRoute({
        userId: appVS.userId,
        projectId: appVS.currentProjectId ?? undefined,
        pageId: targetPageId,
    }));

    // Re-filter markers for the target page
    const markers = ReplayService.getPageRelevantIndices(index, targetPageId)
        .map(i => ({ id: index.allCommits[i].id, timestamp: index.allCommits[i].timestamp }));

    replayActions.seekToPage(replayVS, markers, targetCommitId);

    // Seek the replay store (reducer is a no-op since historyPVS is null)
    // then create a fresh history page view state from the resulting store.
    service.seekSnapshot(targetCommitId, targetPageId);
    replayActions.showHistoryPage(appVS, pamet.historyStore, targetPageId);
}

