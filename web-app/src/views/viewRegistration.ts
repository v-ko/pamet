import { CardNoteCanvasView } from "@/views/note/CardNoteCanvasView";
import { ScriptNoteCanvasView } from "@/views/note/ScriptNoteCanvasView";
import { registerExtensions } from "@/extensions";

/**
 * Registers canvas views and UI extensions in main-thread entry points only.
 * Never imported by SharedWorkers.
 */
export function registerCanvasViews(): void {
    // Reference core canvas views so side-effect registerElementView() calls are kept.
    void CardNoteCanvasView;
    void ScriptNoteCanvasView;
    registerExtensions();
}
