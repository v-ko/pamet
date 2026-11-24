import { useEffect, useRef } from "react";
import { getLogger } from "sivkit/logging";
import type { HealingAction } from "sivkit/storage/version-control/HistoryIntegrity";
import type { HistoryAddonMessage, HistoryFixProposal, HistoryProblem, HistoryState } from "@/storage/HistoryAddon";
import "@/views/dialogs/Dialog.css";
import "@/views/replay/HistoryDiagnosticsModal.css";

const log = getLogger("HistoryDiagnosticsModal");

const SOURCE_LABELS: Record<HistoryProblem["source"], string> = {
    startup: "Found by the startup check",
    recording: "Found while recording",
    diagnostic: "Found by the diagnostic",
    fix: "Failed while applying a fix",
};

function formatTime(at: number): string {
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function isDesktopApiAvailable(): boolean {
    return Boolean(window.PAMET_DESKTOP_API_BASE_URL && window.PAMET_DESKTOP_ACCESS_TOKEN);
}

export function openDesktopHistoryFolder(projectId: string): void {
    const baseUrl = window.PAMET_DESKTOP_API_BASE_URL;
    const token = window.PAMET_DESKTOP_ACCESS_TOKEN;
    if (!baseUrl || !token) return;
    fetch(`${baseUrl}/desktop/gui/commands/open_history_folder/`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ project_id: projectId }),
    }).catch(e => log.error("Failed to open history folder", e));
}

function ProposalDetails({ proposal }: { proposal: HistoryFixProposal }) {
    const discards = proposal.actions.filter(
        (a): a is Extract<HealingAction, { type: "discard" }> => a.type === "discard",
    );
    const patches = proposal.actions.filter(
        (a): a is Extract<HealingAction, { type: "patch" }> => a.type === "patch",
    );
    const rehashes = proposal.actions.filter(
        (a): a is Extract<HealingAction, { type: "rehash" }> => a.type === "rehash",
    );
    const relinks = proposal.actions.filter(
        (a): a is Extract<HealingAction, { type: "relink" }> => a.type === "relink",
    );

    return (
        <>
            <div className="hd-box plain">
                <strong>Project files do not change.</strong> {proposal.description}
            </div>

            {discards.length > 0 && (
                <>
                    <div className="hd-subhead">Removed commits ({discards.length})</div>
                    <pre className="hd-pre">
                        {JSON.stringify(
                            discards.map(d => ({
                                commit_id: d.commit_id,
                                timestamp: new Date(d.timestamp).toISOString(),
                                message: d.message,
                                delta: d.delta,
                            })),
                            null,
                            2,
                        )}
                    </pre>
                </>
            )}

            {patches.length > 0 && (
                <>
                    <div className="hd-subhead">History repairs ({patches.length})</div>
                    <pre className="hd-pre">
                        {JSON.stringify(
                            patches.map(p => ({ commit_id: p.commit_id, delta: p.delta })),
                            null,
                            2,
                        )}
                    </pre>
                </>
            )}

            {rehashes.length > 0 && (
                <details className="hd-details">
                    <summary>Hash updates ({rehashes.length})</summary>
                    <pre className="hd-pre">
                        {JSON.stringify(rehashes.map(r => r.commit_id), null, 2)}
                    </pre>
                </details>
            )}

            {relinks.length > 0 && (
                <details className="hd-details">
                    <summary>Relinks ({relinks.length})</summary>
                    <pre className="hd-pre">
                        {JSON.stringify(relinks.map(r => r.commit_id), null, 2)}
                    </pre>
                </details>
            )}

            <details className="hd-details">
                <summary>Raw proposal JSON</summary>
                <pre className="hd-pre">{JSON.stringify(proposal, null, 2)}</pre>
            </details>
        </>
    );
}

export function HistoryDiagnosticsModal({
    projectId,
    history,
    indexLoadError,
    onCommand,
    onClose,
}: {
    projectId: string | null;
    history: HistoryState | undefined;
    indexLoadError: string | null;
    onCommand: (message: HistoryAddonMessage) => void;
    onClose: () => void;
}) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const mouseDownOnBackdrop = useRef(false);

    useEffect(() => {
        const dialog = dialogRef.current;
        if (dialog && !dialog.open) dialog.showModal();
    }, []);

    const diagnostic = history?.diagnostic ?? { kind: "notRun" as const };
    const fix = history?.fix ?? { kind: "none" as const };
    const busy = diagnostic.kind === "running" || fix.kind === "applying";
    const proposal = diagnostic.kind === "finished" ? diagnostic.proposal : null;
    const problem = history?.problem ?? null;
    const hasProblem = Boolean(problem || indexLoadError);
    const showFix = Boolean(proposal) || fix.kind !== "none";
    const desktopAvailable = isDesktopApiAvailable() && Boolean(projectId);

    return (
        <dialog
            ref={dialogRef}
            onClose={onClose}
            onMouseDown={e => { mouseDownOnBackdrop.current = e.target === dialogRef.current; }}
            onClick={e => {
                if (e.target === dialogRef.current && mouseDownOnBackdrop.current) onClose();
            }}
            className="app-dialog history-diagnostics-dialog"
        >
            <div className="hd-head">
                <h3>History diagnostics</h3>
                <button type="button" className="hd-close" onClick={onClose} title="Close">✕</button>
            </div>

            <div className="hd-body">
                {hasProblem && (
                    <section className="hd-section">
                        <h4>Problem</h4>
                        {problem && (
                            <>
                                <div className="hd-meta">
                                    {SOURCE_LABELS[problem.source]} · {formatTime(problem.at)}
                                </div>
                                <div className="hd-box red" role="alert">{problem.message}</div>
                            </>
                        )}
                        {indexLoadError && (
                            <>
                                <div className="hd-meta">Failed to load history index</div>
                                <div className="hd-box red" role="alert">{indexLoadError}</div>
                            </>
                        )}
                        <div className="hd-hint">
                            While history has a problem, recording is stopped. The project itself is safe.
                        </div>
                    </section>
                )}

                <section className="hd-section">
                    <h4>Diagnostic</h4>
                    {diagnostic.kind === "notRun" && (
                        <>
                            <div className="hd-meta">Not run in this session.</div>
                            <div className="hd-hint">
                                The diagnostic replays all history and compares it with the project. It writes nothing.
                            </div>
                            <div className="hd-row">
                                <button
                                    type="button"
                                    className="btn btn-primary"
                                    disabled={busy || !history}
                                    onClick={() => onCommand({ type: "runDiagnostic" })}
                                >
                                    Run diagnostic
                                </button>
                            </div>
                        </>
                    )}

                    {diagnostic.kind === "running" && (
                        <>
                            <div className="hd-hint">
                                The diagnostic replays all history and compares it with the project. It writes nothing.
                            </div>
                            <div className="hd-row">
                                {diagnostic.total > 0 ? (
                                    <>
                                        <progress value={diagnostic.done} max={diagnostic.total} />
                                        <span>{diagnostic.done.toLocaleString()} / {diagnostic.total.toLocaleString()} commits</span>
                                    </>
                                ) : (
                                    <>
                                        <progress />
                                        <span>Working…</span>
                                    </>
                                )}
                                <button
                                    type="button"
                                    className="btn"
                                    onClick={() => onCommand({ type: "cancelDiagnostic" })}
                                >
                                    Cancel
                                </button>
                            </div>
                        </>
                    )}

                    {diagnostic.kind === "failed" && (
                        <>
                            <div className="hd-meta">Failed · {formatTime(diagnostic.at)}</div>
                            <div className="hd-box red">{diagnostic.message}</div>
                            <div className="hd-row">
                                <button
                                    type="button"
                                    className="btn"
                                    disabled={busy || !history}
                                    onClick={() => onCommand({ type: "runDiagnostic" })}
                                >
                                    Run again
                                </button>
                            </div>
                        </>
                    )}

                    {diagnostic.kind === "finished" && (
                        <>
                            <div className="hd-meta">
                                Checked {diagnostic.total.toLocaleString()} commits · {formatTime(diagnostic.at)}
                                {diagnostic.problems.length > 0 && ` · ${diagnostic.problems.length} ${diagnostic.problems.length === 1 ? "problem" : "problems"}`}
                            </div>
                            {diagnostic.problems.length === 0 ? (
                                <div className="hd-box green">No problems found.</div>
                            ) : (
                                <ul className="hd-list">
                                    {diagnostic.problems.map((p, idx) => (
                                        <li key={idx}>{p.message}</li>
                                    ))}
                                </ul>
                            )}
                            <div className="hd-row">
                                <button
                                    type="button"
                                    className="btn"
                                    disabled={busy || !history}
                                    onClick={() => onCommand({ type: "runDiagnostic" })}
                                >
                                    Run again
                                </button>
                            </div>
                        </>
                    )}
                </section>

                {showFix && (
                    <section className="hd-section">
                        <h4>Fix</h4>
                        {proposal && <ProposalDetails proposal={proposal} />}

                        {fix.kind === "applying" && (
                            <div className="hd-row">
                                {fix.total > 0 ? (
                                    <>
                                        <progress value={fix.done} max={fix.total} />
                                        <span>Checking again: {fix.done.toLocaleString()} / {fix.total.toLocaleString()}</span>
                                    </>
                                ) : (
                                    <>
                                        <progress />
                                        <span>Applying fix…</span>
                                    </>
                                )}
                            </div>
                        )}

                        {fix.kind === "applied" && (
                            <div className="hd-box green">
                                Fix applied · {formatTime(fix.at)}. Recording restarted and the history view reloaded.
                            </div>
                        )}

                        {fix.kind === "rejected" && (
                            <>
                                <div className="hd-box red">
                                    Fix rejected · {formatTime(fix.at)}: {fix.message}
                                </div>
                                <div className="hd-row">
                                    <button
                                        type="button"
                                        className="btn btn-primary"
                                        disabled={busy || !history}
                                        onClick={() => onCommand({ type: "runDiagnostic" })}
                                    >
                                        Run diagnostic
                                    </button>
                                </div>
                            </>
                        )}

                        {fix.kind === "none" && proposal && (
                            <>
                                <div className="hd-hint">
                                    Apply runs the diagnostic again. If history or the project changed, nothing is written.
                                </div>
                                <div className="hd-row">
                                    <button
                                        type="button"
                                        className="btn btn-danger"
                                        disabled={busy || !history}
                                        onClick={() => onCommand({ type: "applyFix", proposal })}
                                    >
                                        Apply fix
                                    </button>
                                </div>
                            </>
                        )}
                    </section>
                )}
            </div>

            <div className="hd-foot">
                {desktopAvailable && (
                    <button
                        type="button"
                        className="btn"
                        onClick={() => openDesktopHistoryFolder(projectId!)}
                        title="Opens the .pamet folder holding change-history.db. Delete the database only while Pamet is closed."
                    >
                        Open history folder
                    </button>
                )}
                <span className="hd-spacer" />
                <button type="button" className="btn" onClick={onClose}>Close</button>
            </div>
        </dialog>
    );
}
