import React, { useEffect } from "react";
import { observer } from "mobx-react-lite";
import { getLogger } from "sivkit/logging";
import { ReplayControls } from "@/views/replay/ReplayControls";
import { HistoryDiagnosticsModal } from "@/views/replay/HistoryDiagnosticsModal";
import { ReplayPanelViewState } from "@/views/replay/ReplayViewState";
import { replayActions } from "@/actions/replay";
import { pamet } from "@/app/facade";
import { buildReplayIndex } from "@/procedures/replay";
import type { HistoryAddonMessage, HistoryState } from "@/storage/HistoryAddon";
import "@/views/replay/ReplayPanel.css";

const log = getLogger("ReplayPanel");

function sendHistoryCommand(message: HistoryAddonMessage) {
    const projectId = pamet.appViewState.currentProjectId;
    if (!projectId) return;
    pamet.storageService.sendToAddon(projectId, 'HistoryAddon', message)
        .catch(e => log.error(`History command ${message.type} failed`, e));
}

/**
 * Floating panel for replay controls, rendered inside the panel-layer.
 * Styled to match the existing top-left/top-right panels.
 */
export const ReplayPanel = observer(({
    state,
}: {
    state: ReplayPanelViewState;
}) => {
    useEffect(() => {
        void buildReplayIndex();
    }, []);
    const history = pamet.appViewState.storageState.service.addonStates.HistoryAddon as HistoryState | undefined;
    const appliedAt = history?.fix.kind === 'applied' ? history.fix.at : null;
    useEffect(() => {
        if (appliedAt !== null) void buildReplayIndex();
    }, [appliedAt]);

    const stopPropagation = (e: React.MouseEvent) => e.stopPropagation();
    const stopTouchPropagation = (e: React.TouchEvent) => e.stopPropagation();

    const diagnostic = history?.diagnostic;
    const fix = history?.fix;
    const progress = diagnostic?.kind === 'running' ? diagnostic : fix?.kind === 'applying' ? fix : null;
    const proposal = diagnostic?.kind === 'finished' ? diagnostic.proposal : null;
    const problemMessage = history?.problem?.message ?? state.indexLoadError;

    const historyOpen = pamet.appViewState.historyPageViewState !== null;
    const currentMarker = state.currentMarkerIdx >= 0
        ? state.commitMarkers[state.currentMarkerIdx]
        : null;

    const pct = progress && progress.total > 0
        ? Math.min(100, Math.round((progress.done / progress.total) * 100))
        : null;

    let diagBtnClass = "replay-panel-btn replay-panel-diag-btn";
    let diagBtnTitle = "Check history for problems";
    if (progress && !state.diagnosticsOpen) {
        diagBtnClass += " busy";
        diagBtnTitle = pct !== null ? `Diagnostic running (${pct}%)` : "Diagnostic running";
    } else if (problemMessage) {
        diagBtnClass += " problem";
        diagBtnTitle = `${problemMessage} Click to open diagnostics.`;
    }

    return (
        <div
            className="replay-panel"
            onClick={stopPropagation}
            onMouseDown={stopPropagation}
            onMouseUp={stopPropagation}
            onMouseMove={stopPropagation}
            onTouchStart={stopTouchPropagation}
            onTouchMove={stopTouchPropagation}
            onTouchEnd={stopTouchPropagation}
        >
            <ReplayControls state={state} />
            {historyOpen && currentMarker && (
                <div className="replay-panel-commit-id" title={currentMarker.id}>
                    {state.currentMarkerIdx}/{pamet.replayService.index?.allCommits.length ?? '?'} {currentMarker.id.slice(0, 8)}
                </div>
            )}
            {state.indexStale && (
                <button
                    className="replay-panel-btn reindex-btn"
                    onClick={() => buildReplayIndex()}
                    title="New commits detected — rebuild index"
                >
                    Reindex
                </button>
            )}
            <button
                className={diagBtnClass}
                onClick={() => replayActions.setDiagnosticsOpen(state, true)}
                title={diagBtnTitle}
            >
                {progress && !state.diagnosticsOpen ? (
                    pct !== null ? (
                        <>Diagnostic <progress value={progress.done} max={progress.total} /> {pct}%</>
                    ) : (
                        "Diagnostic…"
                    )
                ) : problemMessage ? (
                    proposal ? "⚠ History problem · fix ready" : "⚠ History problem"
                ) : (
                    "Diagnostics"
                )}
            </button>
            {state.diagnosticsOpen && (
                <HistoryDiagnosticsModal
                    projectId={pamet.appViewState.currentProjectId}
                    history={history}
                    indexLoadError={state.indexLoadError}
                    onCommand={sendHistoryCommand}
                    onClose={() => replayActions.setDiagnosticsOpen(state, false)}
                />
            )}
            <button
                className="replay-panel-close"
                onClick={() => {
                    pamet.replayService.stopPlayback();
                    replayActions.hideHistoryPage(pamet.appViewState);
                    replayActions.closeReplay(pamet.appViewState);
                }}
                title="Close replay"
            >
                ✕
            </button>
        </div>
    );
});
