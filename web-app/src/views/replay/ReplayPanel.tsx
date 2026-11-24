import React, { useEffect, useState } from "react";
import { observer } from "mobx-react-lite";
import { getLogger } from "sivkit/logging";
import { ReplayControls } from "@/views/replay/ReplayControls";
import { HistoryFixDialog } from "@/views/replay/HistoryFixDialog";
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

function historyResult(history: HistoryState): { text: string, kind: 'done' | 'error' } | null {
    const { diagnostic, fix } = history;
    if (fix.kind === 'applied') return { text: 'Fix applied.', kind: 'done' };
    if (fix.kind === 'rejected') return { text: `Fix not applied: ${fix.message}`, kind: 'error' };
    if (diagnostic.kind === 'failed') return { text: `Check failed: ${diagnostic.message}`, kind: 'error' };
    if (diagnostic.kind !== 'finished') return null;
    if (!diagnostic.problems.length) return { text: `Checked ${diagnostic.total} commits: no problems found.`, kind: 'done' };
    return {
        text: `Checked ${diagnostic.total} commits. ${diagnostic.problems.map(p => p.message).join(". ")}`,
        kind: 'error',
    };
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
    const [reviewing, setReviewing] = useState(false);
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
    const result = history ? historyResult(history) : null;
    const problem = history?.problem?.message ?? state.indexLoadError;
    const showHistory = !!problem || !!progress || !!result;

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
            {showHistory && (
                <div className="replay-panel-integrity">
                    <div className="integrity-label">
                        ⚠ {problem ? 'History problem' : 'History integrity check'}
                    </div>
                    {problem && <div className="integrity-error" role="alert">{problem}</div>}
                    <div className="integrity-hint">
                        Run Check All to find problems. A proposed fix is applied only after you review it.
                    </div>
                    <div className="integrity-buttons">
                        <button
                            className="replay-panel-btn"
                            disabled={!!progress || !history}
                            onClick={() => sendHistoryCommand({ type: 'runDiagnostic' })}
                            title="Check history replay and content hashes"
                        >
                            Check All
                        </button>
                        {diagnostic?.kind === 'running' && (
                            <button
                                className="replay-panel-btn"
                                onClick={() => sendHistoryCommand({ type: 'cancelDiagnostic' })}
                            >
                                Cancel
                            </button>
                        )}
                        {proposal && (
                            <button
                                className="replay-panel-btn"
                                disabled={!!progress}
                                onClick={() => setReviewing(true)}
                                title="Review the proposed fix before you apply it"
                            >
                                Review fix…
                            </button>
                        )}
                    </div>
                    {progress && (
                        <div className="integrity-progress">
                            {progress.total > 0
                                ? <><progress value={progress.done} max={progress.total} /><span>{progress.done} / {progress.total}</span></>
                                : <><progress /><span>Working…</span></>
                            }
                        </div>
                    )}
                    {result && (
                        <div className={`integrity-result ${result.kind}`}>
                            {result.text}
                        </div>
                    )}
                </div>
            )}
            {reviewing && proposal && (
                <HistoryFixDialog
                    proposal={proposal}
                    onApply={() => {
                        setReviewing(false);
                        sendHistoryCommand({ type: 'applyFix', proposal });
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
