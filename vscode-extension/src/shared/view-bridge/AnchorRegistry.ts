/**
 * Surface-agnostic ephemeral spatial anchor registry.
 *
 * Bridges heterogeneous scrollable/pannable content surfaces (Markdown Document,
 * future Pamet Canvas, future Spreadsheet/Table) and review panes (Suggestions,
 * Chat) to the top-level SVG LinkOverlay — without putting layout pixels into
 * SivKit ViewState/Actions and without coupling sibling views to each other's DOM.
 */

export interface SimpleRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export type AnchorVisibility =
  | "visible"
  | "above"
  | "below"
  | "left"
  | "right"
  | "offscreen"
  | "collapsed";

export type AttachSide = "left" | "right" | "top" | "bottom" | "center";

export interface AnchorGeometry {
  rect: SimpleRect | null;
  visibility: AnchorVisibility;
  attachSide?: AttachSide;
}

export interface RevealOptions {
  flash?: boolean;
  behavior?: ScrollBehavior;
}

export interface AnchorProvider {
  /** Visible clipping rectangle of this pane in client coordinates. */
  getViewportRect(): SimpleRect | null;
  /** Resolve a logical anchor key (e.g. "site:s1", "card:s1", "dest:s1") to client-space geometry. */
  measureAnchor(anchorKey: string): AnchorGeometry | null;
  /** Subscribe to scroll / resize / pan / zoom invalidations from this pane. */
  onLayoutInvalidated(cb: () => void): () => void;
  /** Optional: scroll/pan this pane to bring anchorKey into view and optionally pulse it. */
  revealAnchor?(anchorKey: string, opts?: RevealOptions): void;
}

export interface OverlayEndpoint {
  pane: string;
  key: string;
}

export type OverlayLinkKind =
  | "replace"
  | "edit"
  | "insert"
  | "move"
  | "canvas-link"
  | "table-link";

export interface OverlayLink {
  id: string;
  /** Shared hover/selection highlight group (typically suggestion ID). */
  groupId: string;
  from: OverlayEndpoint;
  to: OverlayEndpoint;
  kind: OverlayLinkKind;
  routing: "cross-pane" | "same-pane-arc";
  clipPane?: string;
}

export function domRectToSimple(r: DOMRect): SimpleRect {
  return {
    left: r.left,
    top: r.top,
    right: r.right,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
  };
}

export function unionElementRects(
  elements: readonly HTMLElement[],
): SimpleRect | null {
  if (!elements.length) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const el of elements) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  if (!Number.isFinite(left)) {
    return domRectToSimple(elements[0].getBoundingClientRect());
  }
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

export function classifyRectVisibility(
  rect: SimpleRect,
  viewport: SimpleRect,
  margin = 2,
): AnchorVisibility {
  if (rect.bottom < viewport.top + margin) return "above";
  if (rect.top > viewport.bottom - margin) return "below";
  if (rect.right < viewport.left + margin) return "left";
  if (rect.left > viewport.right - margin) return "right";
  return "visible";
}

/** Standard DOM scroll + ResizeObserver (viewport & content) invalidation helper. */
export function observeDomViewport(
  el: HTMLElement | null,
  cb: () => void,
): () => void {
  if (!el) return () => {};
  el.addEventListener("scroll", cb, { passive: true });
  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(cb);
    ro.observe(el);
    if (el.firstElementChild) {
      ro.observe(el.firstElementChild);
    }
  }
  return () => {
    el.removeEventListener("scroll", cb);
    ro?.disconnect();
  };
}

export class AnchorRegistry {
  private readonly _providers = new Map<string, AnchorProvider>();
  private readonly _providerUnsubs = new Map<string, () => void>();
  private readonly _listeners = new Set<() => void>();

  registerProvider(paneId: string, provider: AnchorProvider): () => void {
    this._providerUnsubs.get(paneId)?.();
    this._providers.set(paneId, provider);
    const unsub = provider.onLayoutInvalidated(() =>
      this.notifyLayoutChanged(),
    );
    this._providerUnsubs.set(paneId, unsub);
    this.notifyLayoutChanged();

    return () => {
      if (this._providers.get(paneId) === provider) {
        this._providers.delete(paneId);
        this._providerUnsubs.get(paneId)?.();
        this._providerUnsubs.delete(paneId);
        this.notifyLayoutChanged();
      }
    };
  }

  getProvider(paneId: string): AnchorProvider | undefined {
    return this._providers.get(paneId);
  }

  reveal(paneId: string, anchorKey: string, opts?: RevealOptions): void {
    this._providers.get(paneId)?.revealAnchor?.(anchorKey, opts);
  }

  subscribe(listener: () => void): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  notifyLayoutChanged(): void {
    for (const listener of this._listeners) {
      listener();
    }
  }
}
