/**
 * Mobile bottom-sheet note editor.
 *
 * Designed specifically for touch keyboards: clean large text area, optional
 * URL field, Pamet semantic color-role swatches (matching desktop Light/Dark
 * themes), and image preview / photo attachment upload.
 */

import React, { useEffect, useState } from "react";
import { observer } from "mobx-react-lite";
import { runInAction } from "mobx";
import { Note } from "@/model/Note";
import { pamet } from "@/app/facade";
import type { MobileSyncController } from "../mobileSync";
import {
  deleteNote,
  followNoteLink,
  isSafeExternalUrl,
  updateNoteContentAndStyle,
} from "../mobileActions";

interface NoteEditorSheetProps {
  sync: MobileSyncController;
}

const COLOR_PRESETS: Array<{
  label: string;
  bgRole: string;
  fgRole: string;
}> = [
  { label: "Surface", bgRole: "surface", fgRole: "onSurface" },
  { label: "Blue", bgRole: "default", fgRole: "onDefault" },
  { label: "Attention", bgRole: "attention", fgRole: "onAttention" },
  { label: "Success", bgRole: "success", fgRole: "onSuccess" },
  { label: "Neutral", bgRole: "neutral", fgRole: "onSurface" },
  { label: "Clear", bgRole: "transparent", fgRole: "onSurface" },
];

export const NoteEditorSheet: React.FC<NoteEditorSheetProps> = observer(
  ({ sync }) => {
    const state = sync.state;
    const noteId = state.editingNoteId;
    const note = noteId
      ? (sync.projectStore.findOne({ id: noteId, type: Note }) as Note | undefined)
      : undefined;

    const [text, setText] = useState("");
    const [url, setUrl] = useState("");
    const [bgRole, setBgRole] = useState("surface");
    const [fgRole, setFgRole] = useState("onSurface");
    const [uploading, setUploading] = useState(false);

    useEffect(() => {
      if (!note) return;
      setText(note.text ?? "");
      setUrl(note.content.url ?? "");
      setBgRole(note.style.background_color_role || "surface");
      setFgRole(note.style.color_role || "onSurface");
    }, [noteId]);

    // Auto-close if the edited note is removed remotely while open
    useEffect(() => {
      if (state.activeSheet === "note-edit" && noteId && !note) {
        runInAction(() => {
          state.editingNoteId = null;
          state.activeSheet = "none";
        });
      }
    }, [state, state.activeSheet, noteId, note]);

    if (state.activeSheet !== "note-edit" || !note) return null;

    const readOnly = state.isReadOnlyCache;
    const imagePath = note.content.image?.path;
    const imageUrl = imagePath
      ? state.currentPageVS?.fileUrlsByPath.get(imagePath) ?? null
      : null;

    const close = () => {
      runInAction(() => {
        state.editingNoteId = null;
        state.activeSheet = "none";
      });
    };

    const handleSave = () => {
      if (!readOnly) {
        const trimmedUrl = url.trim();
        const prevText = note.text ?? "";
        const prevUrl = note.content.url ?? "";
        const prevBgRole = note.style.background_color_role || "surface";
        const prevFgRole = note.style.color_role || "onSurface";
        const changed =
          text !== prevText ||
          trimmedUrl !== prevUrl ||
          bgRole !== prevBgRole ||
          fgRole !== prevFgRole;
        if (changed) {
          updateNoteContentAndStyle(sync, note.id, {
            text,
            url: trimmedUrl,
            backgroundColorRole: bgRole,
            colorRole: fgRole,
          });
        }
      }
      close();
    };

    const handleAttachImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      const projectId = state.activeProjectId;
      if (!file || !projectId || readOnly) return;
      setUploading(true);
      try {
        const uploaded = await sync.imageLoader.uploadImage(projectId, file);
        const updated = updateNoteContentAndStyle(sync, note.id, {
          text,
          url: url.trim(),
          backgroundColorRole: bgRole,
          colorRole: fgRole,
          image: {
            path: uploaded.path,
            width: uploaded.width,
            height: uploaded.height,
            hash: uploaded.hash,
          },
        });
        if (updated) {
          sync.showToast("Photo attached");
        }
      } catch (err) {
        sync.showToast(`Photo upload failed: ${err}`);
      } finally {
        setUploading(false);
        e.target.value = "";
      }
    };

    return (
      <div className="pamet-sheet-backdrop" onClick={handleSave}>
        <section
          className="pamet-sheet pamet-sheet--tall"
          onClick={(e) => e.stopPropagation()}
          aria-label="Edit note"
        >
          <div className="pamet-sheet-handle" />
          <header className="pamet-sheet-header">
            <button type="button" className="pamet-text-btn" onClick={close}>
              Cancel
            </button>
            <h2>{readOnly ? "View Note" : "Edit Note"}</h2>
            <button
              type="button"
              className="pamet-text-btn pamet-text-btn--primary"
              onClick={handleSave}
            >
              {readOnly ? "Done" : "Save"}
            </button>
          </header>

          <div className="pamet-sheet-body pamet-editor-body">
            {imageUrl && (
              <div className="pamet-editor-image-wrap">
                <img src={imageUrl} alt="Note attachment" className="pamet-editor-image" />
              </div>
            )}

            <textarea
              className="pamet-editor-textarea"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Write note text…"
              readOnly={readOnly}
              autoFocus={!readOnly}
              rows={6}
            />

            <label className="pamet-field">
              <span className="pamet-field-label">Link URL (optional)</span>
              <div className="pamet-url-row">
                <input
                  type="url"
                  className="pamet-input"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://…"
                  readOnly={readOnly}
                />
                {(isSafeExternalUrl(url.trim()) || note.content.page_ref?.id) && (
                  <button
                    type="button"
                    className="pamet-pill-btn"
                    onClick={() => followNoteLink(sync, note)}
                  >
                    Open
                  </button>
                )}
              </div>
            </label>

            {!readOnly && (
              <>
                <div className="pamet-field">
                  <span className="pamet-field-label">Card style</span>
                  <div className="pamet-swatch-row">
                    {COLOR_PRESETS.map((preset) => {
                      const active = bgRole === preset.bgRole && fgRole === preset.fgRole;
                      const swatchBg = pamet.themeManager.canvasColor(preset.bgRole);
                      const swatchFg = pamet.themeManager.canvasColor(preset.fgRole);
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          className={`pamet-swatch ${active ? "is-active" : ""}`}
                          style={{
                            backgroundColor: swatchBg,
                            color: swatchFg,
                            borderColor: swatchFg,
                          }}
                          onClick={() => {
                            setBgRole(preset.bgRole);
                            setFgRole(preset.fgRole);
                          }}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="pamet-editor-footer-actions">
                  <label className="pamet-pill-btn pamet-file-label">
                    {uploading ? "Uploading…" : imagePath ? "Replace Photo" : "Add Photo"}
                    <input
                      type="file"
                      accept="image/*"
                      disabled={uploading}
                      onChange={handleAttachImage}
                      hidden
                    />
                  </label>

                  <button
                    type="button"
                    className="pamet-pill-btn pamet-pill-btn--danger"
                    onClick={() => {
                      deleteNote(sync, note.id);
                      close();
                      sync.showToast("Note deleted — tap Undo to restore");
                    }}
                  >
                    Delete Note
                  </button>
                </div>
              </>
            )}
          </div>
        </section>
      </div>
    );
  },
);
