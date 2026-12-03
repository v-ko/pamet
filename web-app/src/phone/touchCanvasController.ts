/**
 * Mobile-first spatial canvas touch gesture controller.
 *
 * Pure state machine operating on Pointer Events (touch, stylus, mouse) plus
 * wheel zoom, decoupled from DOM mounting so gesture math can be unit tested
 * deterministically.
 *
 * Gestures:
 * - 1-finger drag on empty canvas -> 1:1 pan + smooth exponential inertia flick
 * - 2-finger pinch -> simultaneous midpoint-anchored zoom + pan (zero jump on
 *   finger add/remove transitions)
 * - Tap note (14px generous touch slop) -> select note (or connect arrow when
 *   in connect mode); tap already-selected note -> open editor
 * - Tap empty canvas -> cancel connect mode or deselect
 * - Double-tap empty canvas -> quick-create note at exact real-world position
 * - Long-press note (360ms + haptic) OR drag already-selected note -> live
 *   move preview (no WSSS spam) with atomic geometry commit on release
 * - Dedicated resize handle drag -> live resize preview + atomic commit
 */

import { runInAction } from "mobx";
import { Point2D } from "sivkit/primitives/Point2D";
import { Rectangle } from "sivkit/primitives/Rectangle";
import type { PageViewState } from "@/views/page/PageViewState";
import type { NoteViewState } from "@/views/note/NoteViewState";
import {
  clampViewportHeight,
  MIN_MOBILE_NOTE_HEIGHT,
  MIN_MOBILE_NOTE_WIDTH,
} from "./mobileActions";

export const TOUCH_HIT_SLOP_PX = 14;
export const DRAG_THRESHOLD_PX = 7;
export const LONG_PRESS_MS = 360;
export const DOUBLE_TAP_MS = 320;
export const DOUBLE_TAP_MAX_DIST_PX = 36;
const INERTIA_MIN_VELOCITY_PX_MS = 0.08;
const INERTIA_FRICTION_PER_16MS = 0.91;

export interface PointerSample {
  pointerId: number;
  x: number;
  y: number;
  timeStamp: number;
}

export interface TouchCanvasCallbacks {
  getPageVS: () => PageViewState | null;
  getSelectedNoteId: () => string | null;
  isConnectMode: () => boolean;
  isReadOnly: () => boolean;
  onSelectNote: (noteId: string | null) => void;
  onOpenNoteEditor: (noteId: string) => void;
  onConnectToNote: (targetNoteId: string) => void;
  onCancelConnectMode: () => void;
  onDoubleTapEmpty: (realPos: Point2D) => void;
  onCommitNoteGeometry: (noteId: string, rect: Rectangle) => boolean | void;
  onDragStateChange?: (dragging: boolean) => void;
  vibrate?: (ms: number) => void;
}

type GestureMode =
  | "idle"
  | "pending-canvas"
  | "pending-note"
  | "panning"
  | "pinching"
  | "dragging-note"
  | "resizing-note";

interface VelocitySample {
  x: number;
  y: number;
  t: number;
}

export function hitTestNoteWithSlop(
  pageVS: PageViewState,
  screenPos: Point2D,
  slopPx = TOUCH_HIT_SLOP_PX,
): NoteViewState | null {
  const viewport = pageVS.viewport;
  const notes = Array.from(pageVS.noteViewStatesById.values());

  // Pass 1: exact projected rect hit (topmost / latest inserted first)
  for (let i = notes.length - 1; i >= 0; i--) {
    const nvs = notes[i];
    const r = viewport.projectRect(nvs.note().rect());
    if (
      screenPos.x >= r.left() &&
      screenPos.x <= r.right() &&
      screenPos.y >= r.top() &&
      screenPos.y <= r.bottom()
    ) {
      return nvs;
    }
  }

  // Pass 2: expanded slop hit, choosing the closest center
  let best: NoteViewState | null = null;
  let bestDistSq = Infinity;
  for (let i = notes.length - 1; i >= 0; i--) {
    const nvs = notes[i];
    const r = viewport.projectRect(nvs.note().rect());
    if (
      screenPos.x >= r.left() - slopPx &&
      screenPos.x <= r.right() + slopPx &&
      screenPos.y >= r.top() - slopPx &&
      screenPos.y <= r.bottom() + slopPx
    ) {
      const cx = (r.left() + r.right()) / 2;
      const cy = (r.top() + r.bottom()) / 2;
      const distSq = (screenPos.x - cx) ** 2 + (screenPos.y - cy) ** 2;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        best = nvs;
      }
    }
  }
  return best;
}

export class TouchCanvasController {
  private readonly cb: TouchCanvasCallbacks;
  private pointers = new Map<number, PointerSample>();
  private mode: GestureMode = "idle";

  private primaryId: number | null = null;
  private downPos: Point2D = new Point2D([0, 0]);
  private lastPanPos: Point2D = new Point2D([0, 0]);
  private velocitySamples: VelocitySample[] = [];

  // Note interaction state
  private pressedNoteId: string | null = null;
  private pressedNoteWasSelected = false;
  private noteStartRect: Rectangle | null = null;
  private noteCurrentRect: Rectangle | null = null;
  private dragStartReal: Point2D = new Point2D([0, 0]);
  private longPressTimer: ReturnType<typeof setTimeout> | null = null;

  // Pinch state
  private pinchStartDist = 1;
  private pinchStartHeight = 30;
  private pinchAnchorReal: Point2D = new Point2D([0, 0]);

  // Double-tap tracking
  private lastEmptyTapTime = 0;
  private lastEmptyTapPos: Point2D | null = null;

  // Inertia animation
  private inertiaRaf: number | null = null;
  private inertiaVx = 0;
  private inertiaVy = 0;
  private inertiaLastTime = 0;

  constructor(callbacks: TouchCanvasCallbacks) {
    this.cb = callbacks;
  }

  get currentMode(): GestureMode {
    return this.mode;
  }

  dispose(): void {
    this.clearLongPress();
    this.stopInertia();
    this.pointers.clear();
    this.mode = "idle";
  }

  onPointerDown(sample: PointerSample): void {
    this.stopInertia();
    const pageVS = this.cb.getPageVS();
    if (!pageVS) return;

    this.pointers.set(sample.pointerId, sample);

    // Second (or additional) finger landed -> seamlessly upgrade / re-baseline pinch
    if (this.pointers.size >= 2) {
      if (this.mode === "dragging-note" || this.mode === "resizing-note") {
        this.cancelActiveNotePreviewIfNeeded();
        this.cb.onDragStateChange?.(false);
      }
      this.clearLongPress();
      this.beginPinch(pageVS);
      return;
    }

    // Single finger down
    this.primaryId = sample.pointerId;
    this.downPos = new Point2D([sample.x, sample.y]);
    this.lastPanPos = new Point2D([sample.x, sample.y]);
    this.velocitySamples = [{ x: sample.x, y: sample.y, t: sample.timeStamp }];

    const hit = hitTestNoteWithSlop(pageVS, this.downPos);
    if (hit) {
      this.mode = "pending-note";
      this.pressedNoteId = hit.note().id;
      this.pressedNoteWasSelected = this.cb.getSelectedNoteId() === hit.note().id;
      this.noteStartRect = hit.note().rect();
      this.noteCurrentRect = this.noteStartRect;
      this.dragStartReal = pageVS.viewport.unprojectPoint(this.downPos);

      if (!this.cb.isConnectMode() && !this.cb.isReadOnly()) {
        this.scheduleLongPress(hit.note().id);
      }
    } else {
      this.mode = "pending-canvas";
      this.pressedNoteId = null;
      this.pressedNoteWasSelected = false;
      this.noteStartRect = null;
      this.noteCurrentRect = null;
    }
  }

  onPointerMove(sample: PointerSample): void {
    if (!this.pointers.has(sample.pointerId)) return;
    this.pointers.set(sample.pointerId, sample);

    const pageVS = this.cb.getPageVS();
    if (!pageVS) return;

    if (this.mode === "pinching" && this.pointers.size >= 2) {
      this.updatePinch(pageVS);
      return;
    }

    if (sample.pointerId !== this.primaryId) return;

    const curPos = new Point2D([sample.x, sample.y]);
    const distFromDown = Math.hypot(curPos.x - this.downPos.x, curPos.y - this.downPos.y);

    if (this.mode === "pending-canvas") {
      if (distFromDown >= DRAG_THRESHOLD_PX) {
        this.mode = "panning";
        const dx = curPos.x - this.lastPanPos.x;
        const dy = curPos.y - this.lastPanPos.y;
        this.panByScreenDelta(pageVS, dx, dy);
        this.lastPanPos = curPos;
        this.recordVelocity(sample);
      }
      return;
    }

    if (this.mode === "pending-note") {
      if (distFromDown >= DRAG_THRESHOLD_PX) {
        this.clearLongPress();
        // Dragging an already-selected note immediately moves it (if writable);
        // dragging an unselected note pans the canvas naturally so users aren't
        // trapped on dense pages!
        if (
          this.pressedNoteWasSelected &&
          !this.cb.isConnectMode() &&
          !this.cb.isReadOnly() &&
          this.pressedNoteId &&
          this.noteStartRect
        ) {
          this.mode = "dragging-note";
          this.cb.onDragStateChange?.(true);
          this.updateNoteDrag(pageVS, curPos);
        } else {
          this.mode = "panning";
          const dx = curPos.x - this.lastPanPos.x;
          const dy = curPos.y - this.lastPanPos.y;
          this.panByScreenDelta(pageVS, dx, dy);
          this.lastPanPos = curPos;
          this.recordVelocity(sample);
        }
      }
      return;
    }

    if (this.mode === "panning") {
      const dx = curPos.x - this.lastPanPos.x;
      const dy = curPos.y - this.lastPanPos.y;
      this.panByScreenDelta(pageVS, dx, dy);
      this.lastPanPos = curPos;
      this.recordVelocity(sample);
      return;
    }

    if (this.mode === "dragging-note") {
      this.updateNoteDrag(pageVS, curPos);
      return;
    }

    if (this.mode === "resizing-note") {
      this.updateNoteResize(pageVS, curPos);
    }
  }

  onPointerUp(sample: PointerSample): void {
    this.pointers.delete(sample.pointerId);
    const pageVS = this.cb.getPageVS();
    this.clearLongPress();

    // Stepping down from multi-finger pinch -> re-baseline if >=2 remain, or transition to pan if 1 remains
    if (this.mode === "pinching") {
      if (this.pointers.size >= 2 && pageVS) {
        this.beginPinch(pageVS);
      } else if (this.pointers.size === 1) {
        const [remaining] = this.pointers.values();
        this.primaryId = remaining.pointerId;
        this.lastPanPos = new Point2D([remaining.x, remaining.y]);
        this.velocitySamples = [{ x: remaining.x, y: remaining.y, t: remaining.timeStamp }];
        this.mode = "panning";
      } else if (this.pointers.size === 0) {
        this.resetGesture();
      }
      return;
    }

    if (sample.pointerId !== this.primaryId) return;

    if (this.mode === "pending-note" && this.pressedNoteId) {
      const noteId = this.pressedNoteId;
      const wasSelected = this.pressedNoteWasSelected;
      this.resetGesture();
      if (this.cb.isConnectMode()) {
        this.cb.onConnectToNote(noteId);
      } else if (wasSelected) {
        this.cb.onOpenNoteEditor(noteId);
      } else {
        this.cb.onSelectNote(noteId);
      }
      return;
    }

    if (this.mode === "pending-canvas" && pageVS) {
      const tapPos = new Point2D([sample.x, sample.y]);
      const now = sample.timeStamp;
      const isDoubleTap =
        this.lastEmptyTapPos !== null &&
        now - this.lastEmptyTapTime <= DOUBLE_TAP_MS &&
        Math.hypot(tapPos.x - this.lastEmptyTapPos.x, tapPos.y - this.lastEmptyTapPos.y) <=
          DOUBLE_TAP_MAX_DIST_PX;

      this.resetGesture();

      if (this.cb.isConnectMode()) {
        this.cb.onCancelConnectMode();
        this.lastEmptyTapPos = null;
        return;
      }

      if (isDoubleTap && !this.cb.isReadOnly()) {
        this.lastEmptyTapPos = null;
        this.lastEmptyTapTime = 0;
        const realPos = pageVS.viewport.unprojectPoint(tapPos);
        this.cb.onDoubleTapEmpty(realPos);
      } else {
        this.lastEmptyTapPos = tapPos;
        this.lastEmptyTapTime = now;
        this.cb.onSelectNote(null);
      }
      return;
    }

    if (this.mode === "dragging-note" || this.mode === "resizing-note") {
      const noteId = this.pressedNoteId;
      const startRect = this.noteStartRect;
      const finalRect = this.noteCurrentRect;
      this.resetGesture();
      this.cb.onDragStateChange?.(false);
      if (noteId && startRect && finalRect && !rectsEqual(startRect, finalRect)) {
        const committed = this.cb.onCommitNoteGeometry(noteId, finalRect);
        if (committed === false && pageVS) {
          const nvs = pageVS.noteViewStatesById.get(noteId);
          if (nvs) this.previewNoteRect(pageVS, nvs, startRect);
        }
      }
      return;
    }

    if (this.mode === "panning") {
      const vel = this.computeVelocity(sample.timeStamp);
      this.resetGesture();
      if (Math.hypot(vel.vx, vel.vy) >= INERTIA_MIN_VELOCITY_PX_MS) {
        this.startInertia(vel.vx, vel.vy);
      }
      return;
    }

    this.resetGesture();
  }

  onPointerCancel(pointerId: number): void {
    this.pointers.delete(pointerId);
    this.clearLongPress();
    if (this.mode === "dragging-note" || this.mode === "resizing-note") {
      this.cancelActiveNotePreviewIfNeeded();
      this.cb.onDragStateChange?.(false);
    }
    if (this.pointers.size === 0) {
      this.resetGesture();
    }
  }

  /** Begin a dedicated touch resize handle drag for the selected note. */
  beginResizeNote(noteId: string, sample: PointerSample): void {
    this.stopInertia();
    this.clearLongPress();
    const pageVS = this.cb.getPageVS();
    if (!pageVS || this.cb.isReadOnly()) return;
    const nvs = pageVS.noteViewStatesById.get(noteId);
    if (!nvs) return;

    this.pointers.clear();
    this.pointers.set(sample.pointerId, sample);
    this.primaryId = sample.pointerId;
    this.pressedNoteId = noteId;
    this.noteStartRect = nvs.note().rect();
    this.noteCurrentRect = this.noteStartRect;
    this.dragStartReal = pageVS.viewport.unprojectPoint(new Point2D([sample.x, sample.y]));
    this.mode = "resizing-note";
    this.cb.onDragStateChange?.(true);
  }

  /** Smooth mouse-wheel / trackpad zoom anchored at screen point (useful for desktop preview). */
  onWheelZoom(deltaY: number, screenPos: Point2D): void {
    this.stopInertia();
    const pageVS = this.cb.getPageVS();
    if (!pageVS) return;
    const factor = Math.exp(deltaY * 0.0018);
    const nextHeight = clampViewportHeight(pageVS.viewportHeight * factor);
    if (Math.abs(nextHeight - pageVS.viewportHeight) < 1e-4) return;

    runInAction(() => {
      const beforeReal = pageVS.viewport.unprojectPoint(screenPos);
      pageVS.viewportHeight = nextHeight;
      const afterReal = pageVS.viewport.unprojectPoint(screenPos);
      pageVS.viewportCenter = pageVS.viewportCenter.add(beforeReal.subtract(afterReal));
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private beginPinch(pageVS: PageViewState): void {
    const [a, b] = Array.from(this.pointers.values());
    const mid = new Point2D([(a.x + b.x) / 2, (a.y + b.y) / 2]);
    this.pinchStartDist = Math.max(12, Math.hypot(b.x - a.x, b.y - a.y));
    this.pinchStartHeight = pageVS.viewportHeight;
    this.pinchAnchorReal = pageVS.viewport.unprojectPoint(mid);
    this.mode = "pinching";
  }

  private updatePinch(pageVS: PageViewState): void {
    const [a, b] = Array.from(this.pointers.values());
    const dist = Math.max(12, Math.hypot(b.x - a.x, b.y - a.y));
    const mid = new Point2D([(a.x + b.x) / 2, (a.y + b.y) / 2]);

    // Scale ratio > 1 when fingers spread apart -> zoom IN -> viewportHeight decreases
    const ratio = dist / this.pinchStartDist;
    const nextHeight = clampViewportHeight(this.pinchStartHeight / ratio);

    runInAction(() => {
      pageVS.viewportHeight = nextHeight;
      // Keep `pinchAnchorReal` pinned directly under the live midpoint `mid`
      const currentAtMidReal = pageVS.viewport.unprojectPoint(mid);
      const correction = this.pinchAnchorReal.subtract(currentAtMidReal);
      pageVS.viewportCenter = pageVS.viewportCenter.add(correction);
    });
  }

  private panByScreenDelta(pageVS: PageViewState, dxScreen: number, dyScreen: number): void {
    const scale = pageVS.viewport.heightScaleFactor();
    if (scale <= 0) return;
    runInAction(() => {
      pageVS.viewportCenter = new Point2D([
        pageVS.viewportCenter.x - dxScreen / scale,
        pageVS.viewportCenter.y - dyScreen / scale,
      ]);
    });
  }

  private scheduleLongPress(noteId: string): void {
    this.clearLongPress();
    this.longPressTimer = setTimeout(() => {
      this.longPressTimer = null;
      if (this.mode !== "pending-note" || this.pressedNoteId !== noteId) return;
      this.cb.onSelectNote(noteId);
      this.cb.vibrate?.(14);
      this.mode = "dragging-note";
      this.cb.onDragStateChange?.(true);
    }, LONG_PRESS_MS);
  }

  private clearLongPress(): void {
    if (this.longPressTimer !== null) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }

  private updateNoteDrag(pageVS: PageViewState, curScreenPos: Point2D): void {
    if (!this.pressedNoteId || !this.noteStartRect) return;
    const nvs = pageVS.noteViewStatesById.get(this.pressedNoteId);
    if (!nvs) return;

    const curReal = pageVS.viewport.unprojectPoint(curScreenPos);
    const dx = curReal.x - this.dragStartReal.x;
    const dy = curReal.y - this.dragStartReal.y;
    const nextRect = new Rectangle([
      Math.round(this.noteStartRect.x + dx),
      Math.round(this.noteStartRect.y + dy),
      this.noteStartRect.width,
      this.noteStartRect.height,
    ]);
    this.noteCurrentRect = nextRect;
    this.previewNoteRect(pageVS, nvs, nextRect);
  }

  private updateNoteResize(pageVS: PageViewState, curScreenPos: Point2D): void {
    if (!this.pressedNoteId || !this.noteStartRect) return;
    const nvs = pageVS.noteViewStatesById.get(this.pressedNoteId);
    if (!nvs) return;

    const curReal = pageVS.viewport.unprojectPoint(curScreenPos);
    const dx = curReal.x - this.dragStartReal.x;
    const dy = curReal.y - this.dragStartReal.y;
    const nextW = Math.max(MIN_MOBILE_NOTE_WIDTH, Math.round(this.noteStartRect.width + dx));
    const nextH = Math.max(MIN_MOBILE_NOTE_HEIGHT, Math.round(this.noteStartRect.height + dy));
    const nextRect = new Rectangle([
      this.noteStartRect.x,
      this.noteStartRect.y,
      nextW,
      nextH,
    ]);
    this.noteCurrentRect = nextRect;
    this.previewNoteRect(pageVS, nvs, nextRect);
  }

  private previewNoteRect(pageVS: PageViewState, nvs: NoteViewState, rect: Rectangle): void {
    runInAction(() => {
      nvs._elementData = {
        ...nvs._elementData,
        geometry: rect.data(),
      };
      pageVS.renderIdx++;
    });
  }

  private cancelActiveNotePreviewIfNeeded(): void {
    if (
      (this.mode === "dragging-note" || this.mode === "resizing-note") &&
      this.pressedNoteId &&
      this.noteStartRect
    ) {
      const pageVS = this.cb.getPageVS();
      const nvs = pageVS?.noteViewStatesById.get(this.pressedNoteId);
      if (pageVS && nvs) {
        this.previewNoteRect(pageVS, nvs, this.noteStartRect);
      }
    }
  }

  private recordVelocity(sample: PointerSample): void {
    this.velocitySamples.push({ x: sample.x, y: sample.y, t: sample.timeStamp });
    const cutoff = sample.timeStamp - 90;
    while (this.velocitySamples.length > 2 && this.velocitySamples[0].t < cutoff) {
      this.velocitySamples.shift();
    }
  }

  private computeVelocity(now: number): { vx: number; vy: number } {
    if (this.velocitySamples.length < 2) return { vx: 0, vy: 0 };
    const last = this.velocitySamples[this.velocitySamples.length - 1];
    if (now - last.t > 80) return { vx: 0, vy: 0 };
    const first = this.velocitySamples[0];
    const dt = Math.max(1, last.t - first.t);
    return {
      vx: (last.x - first.x) / dt,
      vy: (last.y - first.y) / dt,
    };
  }

  private startInertia(vx: number, vy: number): void {
    if (typeof requestAnimationFrame === "undefined") return;
    this.inertiaVx = vx;
    this.inertiaVy = vy;
    this.inertiaLastTime = performance.now();

    const step = (now: number) => {
      const pageVS = this.cb.getPageVS();
      if (!pageVS) {
        this.stopInertia();
        return;
      }
      const dt = Math.min(32, Math.max(1, now - this.inertiaLastTime));
      this.inertiaLastTime = now;

      this.panByScreenDelta(pageVS, this.inertiaVx * dt, this.inertiaVy * dt);

      const decay = Math.pow(INERTIA_FRICTION_PER_16MS, dt / 16);
      this.inertiaVx *= decay;
      this.inertiaVy *= decay;

      if (Math.hypot(this.inertiaVx, this.inertiaVy) < INERTIA_MIN_VELOCITY_PX_MS * 0.4) {
        this.stopInertia();
        return;
      }
      this.inertiaRaf = requestAnimationFrame(step);
    };

    this.inertiaRaf = requestAnimationFrame(step);
  }

  private stopInertia(): void {
    if (this.inertiaRaf !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(this.inertiaRaf);
    }
    this.inertiaRaf = null;
    this.inertiaVx = 0;
    this.inertiaVy = 0;
  }

  private resetGesture(): void {
    this.mode = "idle";
    this.primaryId = null;
    this.pressedNoteId = null;
    this.pressedNoteWasSelected = false;
    this.noteStartRect = null;
    this.noteCurrentRect = null;
    this.velocitySamples = [];
  }
}

function rectsEqual(a: Rectangle, b: Rectangle): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height
  );
}
