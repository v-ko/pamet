/**
 * Mobile user actions operating on the live synced Pamet project store.
 *
 * Every mutation writes directly into `sync.projectStore`, which automatically:
 * 1. Projects into the active `PageViewState` (and `DirectRenderer`)
 * 2. Sends a WSSS delta over WebRTC to desktop (which persists `.canvas` files)
 * 3. Records a reversible undo delta
 */

import { runInAction } from "mobx";
import { Point2D } from "sivkit/primitives/Point2D";
import { Rectangle } from "sivkit/primitives/Rectangle";
import { dumpToDict, getEntityId, loadFromDict } from "sivkit/model/Entity";
import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { currentTime, timestamp } from "sivkit/util/base";
import { CardNote } from "@/model/CardNote";
import { Note } from "@/model/Note";
import { Arrow, ArrowAnchorOnNoteType, ArrowAnchorTypeToString } from "@/model/Arrow";
import { Page } from "@/model/Page";
import type { PageViewState } from "@/views/page/PageViewState";
import {
  DEFAULT_BACKGROUND_COLOR_ROLE,
  DEFAULT_NOTE_HEIGHT,
  DEFAULT_NOTE_WIDTH,
  DEFAULT_TEXT_COLOR_ROLE,
  DEFAULT_VIEW_HEIGHT,
  MAX_HEIGHT_SCALE,
  MIN_HEIGHT_SCALE,
  NO_SCALE_LINE_SPACING,
} from "@/app/constants";
import type { MobileSyncController } from "./mobileSync";

export const MIN_MOBILE_NOTE_WIDTH = 60;
export const MIN_MOBILE_NOTE_HEIGHT = 40;

const SAFE_EXTERNAL_URL_RE = /^(https?:|mailto:)/i;

export function isSafeExternalUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return SAFE_EXTERNAL_URL_RE.test(trimmed);
}

export function clampViewportHeight(h: number): number {
  return Math.max(MIN_HEIGHT_SCALE, Math.min(MAX_HEIGHT_SCALE, h));
}

function assertWritable(sync: MobileSyncController): boolean {
  if (sync.state.isReadOnlyCache) {
    sync.showToast("Connect to desktop (live sync) to edit");
    return false;
  }
  return true;
}

function cloneNoteWithPatch(existing: Note, patch: Record<string, unknown>): Note {
  // Preserve exact Note subclass (CardNote, ScriptNote, OtherPageListNote, etc.)
  const serialized = dumpToDict(existing) as unknown as Record<string, unknown>;
  return loadFromDict({ ...serialized, ...patch } as any) as Note;
}

export function createTextNoteAt(
  sync: MobileSyncController,
  realPos: Point2D,
  text = "",
  options?: {
    width?: number;
    height?: number;
    colorRole?: string;
    backgroundColorRole?: string;
    url?: string;
  },
): Note | null {
  if (!assertWritable(sync)) return null;
  const pageId = sync.state.activePageId;
  if (!pageId) return null;

  const w = options?.width ?? DEFAULT_NOTE_WIDTH;
  const h = options?.height ?? DEFAULT_NOTE_HEIGHT;
  const note = CardNote.createNew({
    parent_id: pageId,
    geometry: [Math.round(realPos.x - w / 2), Math.round(realPos.y - h / 2), w, h],
    content: {
      text,
      ...(options?.url ? { url: options.url } : {}),
    },
    style: {
      color_role: options?.colorRole ?? DEFAULT_TEXT_COLOR_ROLE,
      background_color_role: options?.backgroundColorRole ?? DEFAULT_BACKGROUND_COLOR_ROLE,
    },
  });

  sync.projectStore.insertOne(note);
  selectNote(sync, note.id);
  return note;
}

export async function createImageNoteFromFile(
  sync: MobileSyncController,
  file: File,
  realPos?: Point2D,
  caption = "",
): Promise<Note | null> {
  if (!assertWritable(sync)) return null;
  const projectId = sync.state.activeProjectId;
  const pageId = sync.state.activePageId;
  const pageVS = sync.state.currentPageVS;
  if (!projectId || !pageId || !pageVS) return null;

  const uploaded = await sync.imageLoader.uploadImage(projectId, file);
  // Re-verify project, page, and live writability after async upload completes.
  if (
    sync.state.activeProjectId !== projectId ||
    sync.state.isReadOnlyCache ||
    !sync.projectStore.findOne({ id: pageId, type: Page })
  ) {
    return null;
  }
  const activePageVS = sync.state.currentPageVS;
  const center =
    realPos ?? (activePageVS?.page().id === pageId ? activePageVS.viewportCenter : pageVS.viewportCenter);

  // Scale image card cleanly to ~320px max width while preserving aspect ratio.
  const maxDim = 320;
  const scale = Math.min(1, maxDim / Math.max(uploaded.width, uploaded.height, 1));
  const w = Math.max(120, Math.round(uploaded.width * scale));
  const h = Math.max(90, Math.round(uploaded.height * scale) + (caption ? 36 : 0));

  const note = CardNote.createNew({
    parent_id: pageId,
    geometry: [Math.round(center.x - w / 2), Math.round(center.y - h / 2), w, h],
    content: {
      ...(caption ? { text: caption } : {}),
      image: {
        path: uploaded.path,
        width: uploaded.width,
        height: uploaded.height,
        hash: uploaded.hash,
      },
    },
  });

  sync.projectStore.insertOne(note);
  selectNote(sync, note.id);
  return note;
}

export function updateNoteContentAndStyle(
  sync: MobileSyncController,
  noteId: string,
  patch: {
    text?: string;
    url?: string;
    colorRole?: string;
    backgroundColorRole?: string;
    image?: { path: string; width: number; height: number; hash: string };
  },
): boolean {
  if (!assertWritable(sync)) return false;
  const existing = sync.projectStore.findOne({ id: noteId, type: Note }) as Note | undefined;
  if (!existing) return false;

  const data = existing.data();
  const nextContent = { ...data.content };
  if (patch.text !== undefined) nextContent.text = patch.text;
  if (patch.url !== undefined) {
    if (patch.url.trim()) nextContent.url = patch.url.trim();
    else delete nextContent.url;
  }
  if (patch.image !== undefined) {
    nextContent.image = patch.image;
  }

  const nextStyle = {
    ...data.style,
    color_role: patch.colorRole ?? data.style.color_role,
    background_color_role: patch.backgroundColorRole ?? data.style.background_color_role,
  };

  const updated = cloneNoteWithPatch(existing, {
    content: nextContent,
    style: nextStyle,
    modified: timestamp(currentTime()),
  });

  sync.projectStore.updateOne(updated);
  return true;
}

export function commitNoteGeometry(
  sync: MobileSyncController,
  noteId: string,
  rect: Rectangle,
): boolean {
  if (!assertWritable(sync)) return false;
  const existing = sync.projectStore.findOne({ id: noteId, type: Note }) as Note | undefined;
  if (!existing) return false;

  const updated = cloneNoteWithPatch(existing, {
    geometry: [
      Math.round(rect.x),
      Math.round(rect.y),
      Math.max(MIN_MOBILE_NOTE_WIDTH, Math.round(rect.width)),
      Math.max(MIN_MOBILE_NOTE_HEIGHT, Math.round(rect.height)),
    ],
    modified: timestamp(currentTime()),
  });
  sync.projectStore.updateOne(updated);
  return true;
}

export function deleteNote(sync: MobileSyncController, noteId: string): boolean {
  if (!assertWritable(sync)) return false;
  const existing = sync.projectStore.findOne({ id: noteId, type: Note }) as Note | undefined;
  if (!existing) return false;

  // Delete note and all anchored arrows atomically in a single Delta so undo
  // and WSSS sync treat it as one reversible operation.
  const pageId = existing.parentId;
  const changes: Change[] = [];
  const arrows = Array.from(
    sync.projectStore.find({ parentId: pageId, type: Arrow }),
  ) as Arrow[];
  for (const arrow of arrows) {
    if (arrow.headNoteId === noteId || arrow.tailNoteId === noteId) {
      changes.push(Change.delete(arrow));
    }
  }
  changes.push(Change.delete(existing));
  sync.projectStore.applyDelta(Delta.fromChanges(changes));
  selectNote(sync, null);
  return true;
}

export function createArrowBetweenNotes(
  sync: MobileSyncController,
  tailNoteId: string,
  headNoteId: string,
): Arrow | null {
  if (!assertWritable(sync)) return null;
  const pageId = sync.state.activePageId;
  if (!pageId || tailNoteId === headNoteId) return null;

  const autoAnchor = ArrowAnchorTypeToString[ArrowAnchorOnNoteType.auto];
  const arrow = new Arrow({
    id: getEntityId(),
    parent_id: pageId,
    tail: {
      position: null,
      note_anchor_id: tailNoteId,
      note_anchor_type: autoAnchor,
    },
    head: {
      position: null,
      note_anchor_id: headNoteId,
      note_anchor_type: autoAnchor,
    },
    mid_points: [],
    style: {
      color_role: DEFAULT_TEXT_COLOR_ROLE,
      line_type: "solid",
      thickness: 2,
      line_function: "bezier_cubic",
      head_shape: "arrow",
      tail_shape: "arrow",
    },
  });

  sync.projectStore.insertOne(arrow);
  runInAction(() => {
    sync.state.connectFromNoteId = null;
  });
  return arrow;
}

export function createNewPage(sync: MobileSyncController, name: string): Page | null {
  if (!assertWritable(sync)) return null;
  const trimmed = name.trim();
  if (!trimmed) return null;

  const slug =
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "page";

  // Ensure unique relative path
  const existingPaths = new Set(sync.state.pages.map((p) => p.path));
  let candidate = `${slug}.canvas.html`;
  let suffix = 2;
  while (existingPaths.has(candidate)) {
    candidate = `${slug}-${suffix++}.canvas.html`;
  }

  const now = timestamp(currentTime());
  const page = new Page({
    id: getEntityId(),
    parent_id: "",
    path: candidate,
    created: now,
    modified: now,
  });
  sync.projectStore.insertOne(page);
  sync.openPage(page.id);
  return page;
}

export function selectNote(sync: MobileSyncController, noteId: string | null): void {
  const pageVS = sync.state.currentPageVS;
  runInAction(() => {
    sync.state.selectedNoteId = noteId;
    if (!pageVS) return;
    pageVS.selectedElementsVS.clear();
    if (noteId) {
      const nvs = pageVS.noteViewStatesById.get(noteId);
      if (nvs) pageVS.selectedElementsVS.add(nvs);
    }
    pageVS.renderIdx++;
  });
}

export function followNoteLink(sync: MobileSyncController, note: Note): boolean {
  const pageRef = note.content.page_ref;
  if (pageRef?.id) {
    const target = sync.projectStore.findOne({ id: pageRef.id, type: Page }) as Page | undefined;
    if (target) {
      sync.openPage(target.id);
      sync.showToast(`Opened ${target.name}`);
      return true;
    }
  }
  const url = note.content.url;
  if (url) {
    if (!isSafeExternalUrl(url)) {
      sync.showToast("Blocked unsupported link scheme");
      return false;
    }
    window.open(url.trim(), "_blank", "noopener,noreferrer");
    return true;
  }
  return false;
}

export function fitPageToViewport(pageVS: PageViewState): void {
  const notes = Array.from(pageVS.noteViewStatesById.values());
  if (notes.length === 0) {
    runInAction(() => {
      pageVS.viewportCenter = new Point2D([0, 0]);
      pageVS.viewportHeight = DEFAULT_VIEW_HEIGHT;
      pageVS.renderIdx++;
    });
    return;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const nvs of notes) {
    const r = nvs.note().rect();
    minX = Math.min(minX, r.left());
    minY = Math.min(minY, r.top());
    maxX = Math.max(maxX, r.right());
    maxY = Math.max(maxY, r.bottom());
  }

  const contentW = Math.max(160, maxX - minX);
  const contentH = Math.max(120, maxY - minY);
  const [, , rawW, rawH] = pageVS.viewportGeometry;
  const viewW = rawW > 0 ? rawW : 390;
  const viewH = rawH > 0 ? rawH : 740;
  // Account for top & bottom floating chrome bars on mobile
  const usableW = Math.max(160, viewW - 32);
  const usableH = Math.max(200, viewH - 168);
  const pad = 1.15;
  const targetScale = Math.min(usableW / (contentW * pad), usableH / (contentH * pad), 1.35);
  const targetHeight = clampViewportHeight(NO_SCALE_LINE_SPACING / Math.max(0.05, targetScale));

  runInAction(() => {
    pageVS.viewportCenter = new Point2D([(minX + maxX) / 2, (minY + maxY) / 2]);
    pageVS.viewportHeight = targetHeight;
    pageVS.renderIdx++;
  });
}

export function centerOnNote(pageVS: PageViewState, noteId: string): void {
  const nvs = pageVS.noteViewStatesById.get(noteId);
  if (!nvs) return;
  const r = nvs.note().rect();
  const [, , rawW, rawH] = pageVS.viewportGeometry;
  const viewW = rawW > 0 ? rawW : 390;
  const viewH = rawH > 0 ? rawH : 740;
  const targetScale = Math.min(
    (viewW * 0.8) / Math.max(120, r.width),
    (viewH * 0.45) / Math.max(80, r.height),
    1.15,
  );
  const targetHeight = clampViewportHeight(NO_SCALE_LINE_SPACING / Math.max(0.1, targetScale));

  runInAction(() => {
    pageVS.viewportCenter = r.center();
    pageVS.viewportHeight = targetHeight;
    pageVS.renderIdx++;
  });
}

export function zoomViewportBy(
  pageVS: PageViewState,
  factor: number,
  focalScreenPos?: Point2D,
): void {
  const currentH = pageVS.viewportHeight;
  const nextH = clampViewportHeight(currentH * factor);
  if (Math.abs(nextH - currentH) < 0.001) return;

  runInAction(() => {
    if (focalScreenPos) {
      const beforeReal = pageVS.viewport.unprojectPoint(focalScreenPos);
      pageVS.viewportHeight = nextH;
      const afterReal = pageVS.viewport.unprojectPoint(focalScreenPos);
      pageVS.viewportCenter = pageVS.viewportCenter.add(beforeReal.subtract(afterReal));
    } else {
      pageVS.viewportHeight = nextH;
    }
    pageVS.renderIdx++;
  });
}

export function searchAllNotesAndPages(
  sync: MobileSyncController,
  query: string,
): Array<
  | { kind: "page"; id: string; title: string; subtitle: string }
  | { kind: "note"; id: string; pageId: string; pageName: string; title: string; subtitle: string }
> {
  const q = query.trim().toLowerCase();
  const results: Array<
    | { kind: "page"; id: string; title: string; subtitle: string }
    | { kind: "note"; id: string; pageId: string; pageName: string; title: string; subtitle: string }
  > = [];

  const pageNameById = new Map<string, string>();
  for (const page of sync.state.pages) {
    pageNameById.set(page.id, page.name);
    if (!q || page.name.toLowerCase().includes(q)) {
      results.push({
        kind: "page",
        id: page.id,
        title: page.name,
        subtitle: page.path,
      });
    }
  }

  if (q) {
    for (const entity of sync.projectStore.find({ type: Note })) {
      const note = entity as Note;
      const text = (note.content.text ?? "").trim();
      const url = (note.content.url ?? "").trim();
      if (text.toLowerCase().includes(q) || url.toLowerCase().includes(q)) {
        const pageName = pageNameById.get(note.parentId) ?? "Page";
        results.push({
          kind: "note",
          id: note.id,
          pageId: note.parentId,
          pageName,
          title: text.split("\n")[0]?.slice(0, 80) || url || "(image note)",
          subtitle: pageName,
        });
      }
      if (results.length >= 60) break;
    }
  }

  return results;
}

export { MIN_HEIGHT_SCALE, MAX_HEIGHT_SCALE };
