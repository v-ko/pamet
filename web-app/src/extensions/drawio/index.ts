import type { PametExtension } from "@/extensions/registry";
import { DrawioNote } from "@/extensions/drawio/DrawioNote";
import { DrawioNoteCanvasView } from "@/extensions/drawio/DrawioNoteCanvasView";
import {
    createNewDrawioNote,
    importDroppedDrawioFile,
    isDrawioFilename,
    openDrawioNote,
} from "@/extensions/drawio/drawioProcedures";

export const drawioExtension: PametExtension = {
    id: "drawio",

    registerViews() {
        // Side-effect import registers DrawioNote -> DrawioNoteCanvasView.
        void DrawioNoteCanvasView;
    },

    getContextMenuItems({ pageVS, realPos, noteUnderMouse }) {
        if (pageVS.isReplay) {
            return [];
        }
        if (noteUnderMouse instanceof DrawioNote) {
            return [
                {
                    label: "Open in Draw.io",
                    onClick: () => {
                        void openDrawioNote(noteUnderMouse, pageVS);
                    },
                },
            ];
        }
        if (!noteUnderMouse) {
            return [
                {
                    label: "New Draw.io Diagram",
                    onClick: () => {
                        void createNewDrawioNote(pageVS, realPos);
                    },
                },
            ];
        }
        return [];
    },

    onNoteDoubleClick(note, pageVS) {
        if (note instanceof DrawioNote) {
            void openDrawioNote(note, pageVS);
            return true;
        }
        return false;
    },

    onNoteEdit(note, pageVS) {
        if (note instanceof DrawioNote) {
            void openDrawioNote(note, pageVS);
            return true;
        }
        return false;
    },

    canAcceptDropFile(file) {
        return isDrawioFilename(file.name);
    },

    onFileDrop(file, pageId, pos) {
        return importDroppedDrawioFile(file, pageId, pos);
    },
};
