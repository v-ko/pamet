import React, { useEffect, useState } from "react";
import { observer } from "mobx-react-lite";
import { ReplayControls } from "@/views/replay/ReplayControls";
import { HistoryFixDialog } from "@/views/replay/HistoryFixDialog";
import { ReplayPanelViewState } from "@/views/replay/ReplayViewState";
import { replayActions } from "@/actions/replay";
import { pamet } from "@/app/facade";
import { applyHistoryFix, buildReplayIndex, checkAllHistory } from "@/procedures/replay";
import "@/views/replay/ReplayPanel.css";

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
    const [reviewing, setReviewing] = useState(false);

    const stopPropagation = (e: React.MouseEvent) => e.stopPropagation();
    const stopTouchPropagation = (e: React.TouchEvent) => e.stopPropagation();

    const op = state.integrityOp;
    const opRunning = op.status === "running";
    const integrityError = pamet.appViewState.currentStorageProject?.history_error;

    const historyOpen = pamet.appViewState.historyPageViewState !== null;
    const currentMarker = state.currentMarkerIdx >= 0
        ? state.commitMarkers[state.currentMarkerIdx]
        : null;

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
            {(integrityError || op.status !== "idle") && (
                <div className="replay-panel-integrity">
                    <div className="integrity-label">
                        ⚠ {integrityError ? 'History integrity error'
                            : op.status === 'error' ? 'History operation failed' : 'History integrity check'}
                    </div>
                    {integrityError && <div className="integrity-error" role="alert">{integrityError}</div>}
                    <div className="integrity-hint">
                        Run Check All to find problems. A proposed fix is applied only after you review it.
                    </div>
                    <div className="integrity-buttons">
                        <button
                            className="replay-panel-btn"
                            disabled={opRunning}
                            onClick={() => checkAllHistory(state)}
                            title="Check history replay and content hashes"
                        >
                            Check All
                        </button>
                        {op.proposal && (
                            <button
                                className="replay-panel-btn"
                                disabled={opRunning}
                                onClick={() => setReviewing(true)}
                                title="Review the proposed fix before you apply it"
                            >
                                Review fix…
                            </button>
                        )}
                    </div>
                    {opRunning && (
                        <div className="integrity-progress">
                            {op.progressTotal > 0
                                ? <><progress value={op.progressIndex} max={op.progressTotal} /><span>{op.progressIndex} / {op.progressTotal}</span></>
                                : <><progress /><span>Working…</span></>
                            }
                        </div>
                    )}
                    {(op.status === "done" || op.status === "error") && op.resultSummary && (
                        <div className={`integrity-result ${op.status}`}>
                            {op.resultSummary}
                        </div>
                    )}
                </div>
            )}
            {reviewing && op.proposal && (
                <HistoryFixDialog
                    proposal={op.proposal}
                    onApply={() => {
                        setReviewing(false);
                        applyHistoryFix(state, op.proposal);
                    }}
                    onClose={() => setReviewing(false)}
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
