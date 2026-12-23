import { Rectangle } from "sivkit/primitives/Rectangle";
import { Size } from "sivkit/primitives/Size";
import { registerElementView } from "@/views/elementViewLibrary";
import { BorderType, NoteCanvasView } from "@/views/note/NoteCanvasView";
import { calculateTextLayout } from "@/views/note/note-dependent-utils";
import { imageGeometryToFitAre, textRect } from "@/views/note/util";
import { DEFAULT_FONT_STRING } from "@/app/constants";
import { pamet } from "@/app/facade";
import { DrawioNote } from "@/extensions/drawio/DrawioNote";
import { drawioRenderService, type DrawioTheme } from "@/extensions/drawio/DrawioRenderService";

const DIAGRAM_PADDING = 6;
const BADGE_FONT = "10px sans-serif";

function currentDrawioTheme(): DrawioTheme {
    const mode = pamet.appViewState?.themeResolvedMode ?? pamet.themeManager?.activeTheme?.meta?.mode;
    return mode === "dark" ? "dark" : "light";
}

export class DrawioNoteCanvasView extends NoteCanvasView {
    render(context: CanvasRenderingContext2D): void {
        const note = this.noteViewState.note() as DrawioNote;
        const noteRect = note.rect();
        const theme = currentDrawioTheme();

        this.drawBackground(context);

        const entry = drawioRenderService.getOrRequest(
            note,
            theme,
            this.noteViewState,
            this.renderer
        );

        if (entry.status === "ready" && entry.image && entry.image.naturalWidth > 0) {
            const innerRect = new Rectangle([
                noteRect.x + DIAGRAM_PADDING,
                noteRect.y + DIAGRAM_PADDING,
                Math.max(1, noteRect.width - DIAGRAM_PADDING * 2),
                Math.max(1, noteRect.height - DIAGRAM_PADDING * 2),
            ]);
            const intrinsicW = entry.width || entry.image.naturalWidth;
            const intrinsicH = entry.height || entry.image.naturalHeight;
            const imgRect = imageGeometryToFitAre(innerRect, new Size([intrinsicW, intrinsicH]));
            context.drawImage(entry.image, imgRect.x, imgRect.y, imgRect.w, imgRect.h);
        } else {
            const label = note.text ? `${note.text}\n` : "";
            let statusText: string;
            switch (entry.status) {
                case "pending":
                    statusText = `${label}(rendering diagram...)`;
                    break;
                case "missing":
                    statusText = `${label}(diagram missing)`;
                    break;
                case "replay-unavailable":
                    statusText = `${label}(diagram version unavailable)`;
                    break;
                default:
                    statusText = `${label}(diagram render failed)`;
                    break;
            }
            const layout = calculateTextLayout(statusText, textRect(noteRect), DEFAULT_FONT_STRING);
            this.drawText(context, layout);
        }

        // Subtle border + small "draw.io" corner tag so diagram notes are visually distinct.
        this.drawBorder(context, entry.status === "missing" ? BorderType.Dashed : BorderType.Solid);

        context.save();
        context.font = BADGE_FONT;
        context.fillStyle = pamet.themeManager.canvasColor(note.style.color_role);
        context.globalAlpha = 0.55;
        context.textAlign = "right";
        context.textBaseline = "bottom";
        context.fillText("draw.io", noteRect.right() - 6, noteRect.bottom() - 4);
        context.restore();
    }
}

registerElementView(DrawioNote, DrawioNoteCanvasView);
