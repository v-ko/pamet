import { Point2D } from "sivkit/primitives/Point2D";
import { Size } from "sivkit/primitives/Size";
import { getLogger } from "sivkit/logging";
import { toUriFriendlyFileName } from "sivkit/util/base";
import { AGU } from "@/app/constants";
import { pamet } from "@/app/facade";
import * as util from "@/app/util";
import { pageActions } from "@/actions/page";
import { PageViewState } from "@/views/page/PageViewState";
import {
    DEFAULT_DRAWIO_NOTE_HEIGHT,
    DEFAULT_DRAWIO_NOTE_WIDTH,
    DrawioNote,
} from "@/extensions/drawio/DrawioNote";

const log = getLogger("drawioProcedures");

export const DRAWIO_FILE_EXT = ".drawio";
const DIAGRAMS_FOLDER = "diagrams";
const MAX_COLLISION_RETRIES = 10;

export const EMPTY_DRAWIO_XML =
    `<mxfile host="Pamet" modified="2026-01-01T00:00:00.000Z" version="29.0.0">` +
    `<diagram id="diagram-1" name="Page-1">` +
    `<mxGraphModel dx="800" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="827" pageHeight="1169">` +
    `<root><mxCell id="0"/><mxCell id="1" parent="0"/></root>` +
    `</mxGraphModel></diagram></mxfile>\n`;

export function isDrawioFilename(filename: string): boolean {
    return filename.trim().toLowerCase().endsWith(DRAWIO_FILE_EXT);
}

export function diagramCaptionFromPath(filePath: string): string {
    const base = filePath.split("/").pop() || filePath;
    if (base.toLowerCase().endsWith(DRAWIO_FILE_EXT)) {
        return base.slice(0, -DRAWIO_FILE_EXT.length);
    }
    return base;
}

function generateCompactTimestamp(): string {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return (
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
        `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    );
}

function sanitizeStem(rawStem: string): string {
    const safe = toUriFriendlyFileName(rawStem.trim(), 80);
    return safe || `diagram-${generateCompactTimestamp()}`;
}

function isConflictError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return msg.includes("409") || msg.toLowerCase().includes("already");
}

function existingDiagramPathsLower(): Set<string> {
    const used = new Set<string>();
    try {
        for (const entity of pamet.find({ type: DrawioNote })) {
            if (entity instanceof DrawioNote && entity.diagramPath) {
                used.add(entity.diagramPath.toLowerCase());
            }
        }
    } catch {
        // Store may not be initialized in isolated unit tests.
    }
    return used;
}

/**
 * Store a `.drawio` blob under `diagrams/` with a unique portable filename.
 * Checks existing project note references (preventing silent overwrites in web
 * CacheAPI mode) and retries desktop `409 Conflict` collisions with numbered suffixes.
 */
export async function addDrawioFileUnique(
    blob: Blob,
    preferredStem: string,
    targetProjectId?: string
): Promise<{ path: string; hash: string }> {
    const projectId = targetProjectId ?? pamet.appViewState.currentProjectId;
    if (!projectId) {
        throw new Error("No current project set");
    }
    const baseStem = sanitizeStem(preferredStem);
    const usedPaths = existingDiagramPathsLower();

    const upload = (candidatePath: string) =>
        targetProjectId
            ? pamet.storageService.addFile(projectId, blob, candidatePath)
            : pamet.addFile(blob, candidatePath);

    for (let attempt = 0; attempt < MAX_COLLISION_RETRIES; attempt++) {
        const suffix = attempt === 0 ? "" : `-${attempt + 1}`;
        const candidatePath = `${DIAGRAMS_FOLDER}/${baseStem}${suffix}${DRAWIO_FILE_EXT}`;
        if (usedPaths.has(candidatePath.toLowerCase())) {
            continue;
        }
        try {
            return await upload(candidatePath);
        } catch (err) {
            if (!isConflictError(err)) {
                throw err;
            }
        }
    }
    const randomSuffix = Math.random().toString(36).slice(2, 8);
    const fallbackPath = `${DIAGRAMS_FOLDER}/${baseStem}-${randomSuffix}${DRAWIO_FILE_EXT}`;
    return await upload(fallbackPath);
}

function isSameActivePage(projectId: string, pageId: string): boolean {
    const activePageVS = pamet.appViewState.currentPageViewState;
    return (
        pamet.appViewState.currentProjectId === projectId &&
        activePageVS !== null &&
        !activePageVS.isReplay &&
        activePageVS.page().id === pageId
    );
}

export async function createNewDrawioNote(
    pageVS: PageViewState,
    position: Point2D
): Promise<DrawioNote | null> {
    if (pageVS.isReplay) {
        window.alert("Cannot create diagrams while viewing history.");
        return null;
    }
    const targetProjectId = pamet.appViewState.currentProjectId;
    if (!targetProjectId) {
        return null;
    }
    const targetPageId = pageVS.page().id;
    const stem = `diagram-${generateCompactTimestamp()}`;
    const blob = new Blob([EMPTY_DRAWIO_XML], { type: "application/xml" });
    try {
        const { path, hash } = await addDrawioFileUnique(blob, stem, targetProjectId);
        if (!isSameActivePage(targetProjectId, targetPageId)) {
            await pamet.storageService.removeFile(targetProjectId, path).catch(() => undefined);
            return null;
        }
        const note = DrawioNote.createNew({
            pageId: targetPageId,
            content: {
                path,
                hash,
                text: diagramCaptionFromPath(path),
            },
        });
        const rect = note.rect();
        rect.setTopLeft(util.snapVectorToGrid(position));
        rect.setSize(
            util.snapVectorToGrid(
                new Size([DEFAULT_DRAWIO_NOTE_WIDTH, DEFAULT_DRAWIO_NOTE_HEIGHT])
            )
        );
        note.setRect(rect);

        pageActions.pasteSpecialAddElements([note]);

        if (pamet.context.desktopMode && isSameActivePage(targetProjectId, targetPageId)) {
            void openDrawioNote(note, pageVS, targetProjectId);
        }
        return note;
    } catch (err) {
        log.error("Failed to create new draw.io note", err);
        window.alert(`Failed to create draw.io diagram: ${err instanceof Error ? err.message : String(err)}`);
        return null;
    }
}

export async function importDroppedDrawioFile(
    file: File,
    pageId: string,
    position: Point2D
): Promise<Point2D | null> {
    if (!isDrawioFilename(file.name)) {
        return null;
    }
    const currentPageVS = pamet.appViewState.currentPageViewState;
    const targetProjectId = pamet.appViewState.currentProjectId;
    if (!targetProjectId || currentPageVS?.isReplay) {
        if (currentPageVS?.isReplay) {
            window.alert("Cannot import diagrams while viewing history.");
        }
        return position;
    }
    try {
        const preferredStem = diagramCaptionFromPath(file.name);
        const { path, hash } = await addDrawioFileUnique(file, preferredStem, targetProjectId);
        if (!isSameActivePage(targetProjectId, pageId)) {
            await pamet.storageService.removeFile(targetProjectId, path).catch(() => undefined);
            return position;
        }
        const note = DrawioNote.createNew({
            pageId,
            content: {
                path,
                hash,
                text: diagramCaptionFromPath(path),
            },
        });
        const rect = note.rect();
        rect.setTopLeft(util.snapVectorToGrid(position));
        const size = util.snapVectorToGrid(
            new Size([DEFAULT_DRAWIO_NOTE_WIDTH, DEFAULT_DRAWIO_NOTE_HEIGHT])
        );
        rect.setSize(size);
        note.setRect(rect);

        pageActions.pasteSpecialAddElements([note]);
        return position.add(new Point2D([0, size.y + AGU]));
    } catch (err) {
        log.error("Failed to import dropped .drawio file", file.name, err);
        window.alert(`Failed to import "${file.name}": ${err instanceof Error ? err.message : String(err)}`);
        return position;
    }
}

export async function openDrawioNote(
    note: DrawioNote,
    pageVS: PageViewState,
    projectId?: string
): Promise<void> {
    if (pageVS.isReplay) {
        window.alert("Editing diagrams is unavailable while viewing history.");
        return;
    }
    if (!pamet.context.desktopMode) {
        window.alert("Editing .drawio diagrams is currently supported in the Pamet desktop app.");
        return;
    }
    if (!note.diagramPath) {
        window.alert("This diagram note has no associated .drawio file.");
        return;
    }
    try {
        await pamet.openProjectFile(note.diagramPath, projectId);
    } catch (err) {
        log.error("Failed opening .drawio file on desktop", note.diagramPath, err);
        window.alert(`Could not open "${note.diagramPath}": ${err instanceof Error ? err.message : String(err)}`);
    }
}
