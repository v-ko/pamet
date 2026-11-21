import { useEffect, useRef } from "react";
import "@/views/dialogs/Dialog.css";

/** Shows a proposed history fix with its full data. Nothing is written until Apply. */
export function HistoryFixDialog({ proposal, onApply, onClose }: {
    proposal: any;
    onApply: () => void;
    onClose: () => void;
}) {
    const dialogRef = useRef<HTMLDialogElement>(null);

    useEffect(() => {
        const dialog = dialogRef.current;
        if (dialog && !dialog.open) dialog.showModal();
    }, []);

    return (
        <dialog ref={dialogRef} onClose={onClose} className="app-dialog">
            <div className="dialog-content">
                <h3 className="dialog-title">Review history fix</h3>
                <div>{proposal.description}</div>
                <div className="dialog-hint">
                    A backup of the history database is made before the fix is applied.
                </div>
                <textarea
                    className="dialog-textarea"
                    readOnly
                    rows={16}
                    value={JSON.stringify(proposal, null, 2)}
                />
                <div className="dialog-actions">
                    <button type="button" className="btn" onClick={onClose}>Cancel</button>
                    <button type="button" className="btn btn-primary" onClick={onApply}>Apply</button>
                </div>
            </div>
        </dialog>
    );
}
