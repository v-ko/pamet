import type { Point2D } from "sivkit/primitives/Point2D";
import type { Note } from "@/model/Note";
import type { MenuItem } from "@/views/menu/Menu";
import type { PageViewState } from "@/views/page/PageViewState";

export interface CanvasMenuContext {
    pageVS: PageViewState;
    realPos: Point2D;
    noteUnderMouse: Note | null;
}

export interface PametExtension {
    id: string;
    registerViews?: () => void;
    getContextMenuItems?: (ctx: CanvasMenuContext) => MenuItem[];
    /** Handles Edit Note (context menu, E shortcut, and fallback double-click). */
    onNoteEdit?: (note: Note, pageVS: PageViewState) => boolean;
    /** Handles double-click on a note (before default link/edit handling). */
    onNoteDoubleClick?: (note: Note, pageVS: PageViewState) => boolean;
    /** Returns true if this extension can import the dropped file. */
    canAcceptDropFile?: (file: File) => boolean;
    /** Handles a dropped file; returns next paste position or null if unhandled. */
    onFileDrop?: (file: File, pageId: string, pos: Point2D) => Promise<Point2D | null>;
}

const _extensions: PametExtension[] = [];
const _registeredIds = new Set<string>();

export function registerExtension(ext: PametExtension): void {
    if (_registeredIds.has(ext.id)) {
        return;
    }
    _registeredIds.add(ext.id);
    _extensions.push(ext);
    ext.registerViews?.();
}

export function getRegisteredExtensions(): readonly PametExtension[] {
    return _extensions;
}

export function dispatchNoteEdit(note: Note, pageVS: PageViewState): boolean {
    for (const ext of _extensions) {
        if (ext.onNoteEdit?.(note, pageVS)) {
            return true;
        }
    }
    return false;
}

export function dispatchNoteDoubleClick(note: Note, pageVS: PageViewState): boolean {
    for (const ext of _extensions) {
        if (ext.onNoteDoubleClick?.(note, pageVS)) {
            return true;
        }
    }
    return false;
}

export function collectExtensionContextMenuItems(ctx: CanvasMenuContext): MenuItem[] {
    const items: MenuItem[] = [];
    for (const ext of _extensions) {
        if (ext.getContextMenuItems) {
            items.push(...ext.getContextMenuItems(ctx));
        }
    }
    return items;
}

export function canAnyExtensionAcceptFile(file: File): boolean {
    return _extensions.some((ext) => ext.canAcceptDropFile?.(file) ?? false);
}

export async function dispatchExtensionFileDrop(
    file: File,
    pageId: string,
    pos: Point2D
): Promise<Point2D | null> {
    for (const ext of _extensions) {
        if (ext.canAcceptDropFile?.(file) && ext.onFileDrop) {
            const nextPos = await ext.onFileDrop(file, pageId, pos);
            if (nextPos !== null) {
                return nextPos;
            }
        }
    }
    return null;
}

/** Test-only helper to reset the extension registry cleanly between cases. */
export function _resetExtensionsForTest(): void {
    _extensions.length = 0;
    _registeredIds.clear();
}
