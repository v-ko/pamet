/**
 * Ultra-fast mobile Quick Capture sheet for creating a text note or photo note
 * at either the viewport center or a double-tapped canvas coordinate.
 */

import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import { runInAction } from "mobx";
import type { Point2D } from "sivkit/primitives/Point2D";
import type { MobileSyncController } from "../mobileSync";
import {
  createImageNoteFromFile,
  createTextNoteAt,
  selectNote,
} from "../mobileActions";

interface QuickCaptureSheetProps {
  sync: MobileSyncController;
  targetRealPos: Point2D | null;
  onClearTarget: () => void;
}

export const QuickCaptureSheet: React.FC<QuickCaptureSheetProps> = observer(
  ({ sync, targetRealPos, onClearTarget }) => {
    const state = sync.state;
    const [text, setText] = useState("");
    const [uploading, setUploading] = useState(false);

    if (state.activeSheet !== "quick-capture") return null;

    const close = () => {
      setText("");
      onClearTarget();
      runInAction(() => {
        state.activeSheet = "none";
      });
    };

    const placementPoint = (): Point2D | null => {
      if (targetRealPos) return targetRealPos;
      return state.currentPageVS?.viewportCenter ?? null;
    };

    const handleCreateText = (e: React.FormEvent) => {
      e.preventDefault();
      const pt = placementPoint();
      if (!pt) return;
      const note = createTextNoteAt(sync, pt, text.trim());
      if (note) {
        selectNote(sync, note.id);
      }
      close();
    };

    const handlePhotoSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      const pt = placementPoint();
      if (!file || !pt) return;
      setUploading(true);
      try {
        const note = await createImageNoteFromFile(sync, file, pt, text.trim());
        if (note) {
          sync.showToast("Photo note created");
        }
        close();
      } catch (err) {
        sync.showToast(`Photo upload failed: ${err}`);
      } finally {
        setUploading(false);
        e.target.value = "";
      }
    };

    return (
      <div className="pamet-sheet-backdrop" onClick={close}>
        <section
          className="pamet-sheet"
          onClick={(e) => e.stopPropagation()}
          aria-label="New note"
        >
          <div className="pamet-sheet-handle" />
          <header className="pamet-sheet-header">
            <button type="button" className="pamet-text-btn" onClick={close}>
              Cancel
            </button>
            <h2>New Note</h2>
            <button
              type="submit"
              form="quick-capture-form"
              className="pamet-text-btn pamet-text-btn--primary"
              disabled={uploading}
            >
              Add
            </button>
          </header>

          <form
            id="quick-capture-form"
            className="pamet-sheet-body pamet-editor-body"
            onSubmit={handleCreateText}
          >
            <textarea
              className="pamet-editor-textarea"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Capture a thought, idea, or caption…"
              autoFocus
              rows={4}
            />

            <div className="pamet-capture-actions">
              <label className="pamet-pill-btn pamet-file-label">
                {uploading ? "Uploading photo…" : "📷 Camera / Photo"}
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  disabled={uploading}
                  onChange={handlePhotoSelected}
                  hidden
                />
              </label>

              <button
                type="submit"
                className="pamet-pill-btn pamet-pill-btn--primary"
                disabled={uploading}
              >
                Create Text Note
              </button>
            </div>
          </form>
        </section>
      </div>
    );
  },
);
