/**
 * Full-bleed mobile spatial canvas view powered by Pamet's real `DirectRenderer`
 * and our mobile-first `TouchCanvasController`.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { reaction, runInAction } from "mobx";
import { Point2D } from "sivkit/primitives/Point2D";
import { DirectRenderer } from "@/views/page/DirectRenderer";
import { pamet } from "@/app/facade";
import type { MobileSyncController } from "../mobileSync";
import {
  centerOnNote,
  commitNoteGeometry,
  createArrowBetweenNotes,
  deleteNote,
  fitPageToViewport,
  followNoteLink,
  selectNote,
} from "../mobileActions";
import {
  TouchCanvasController,
  type PointerSample,
} from "../touchCanvasController";

interface MobileCanvasViewProps {
  sync: MobileSyncController;
  onRequestQuickCreateAt: (realPos: Point2D) => void;
}

function toPointerSample(
  ev: React.PointerEvent | PointerEvent,
  el: HTMLElement,
): PointerSample {
  const rect = el.getBoundingClientRect();
  return {
    pointerId: ev.pointerId,
    x: ev.clientX - rect.left,
    y: ev.clientY - rect.top,
    timeStamp: ev.timeStamp || performance.now(),
  };
}

export const MobileCanvasView: React.FC<MobileCanvasViewProps> = observer(
  ({ sync, onRequestQuickCreateAt }) => {
    const state = sync.state;
    const pageVS = state.currentPageVS;
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const fittedPageRef = useRef<{ id: string; hadNotes: boolean } | null>(null);
    const [isDraggingElement, setIsDraggingElement] = useState(false);

    // Touch gesture controller lives for the component lifetime and reads live state via getters.
    const controller = useMemo(
      () =>
        new TouchCanvasController({
          getPageVS: () => sync.state.currentPageVS,
          getSelectedNoteId: () => sync.state.selectedNoteId,
          isConnectMode: () => sync.state.connectFromNoteId !== null,
          isReadOnly: () => sync.state.isReadOnlyCache,
          onSelectNote: (noteId) => selectNote(sync, noteId),
          onOpenNoteEditor: (noteId) => {
            runInAction(() => {
              sync.state.editingNoteId = noteId;
              sync.state.activeSheet = "note-edit";
            });
          },
          onConnectToNote: (targetNoteId) => {
            const fromId = sync.state.connectFromNoteId;
            runInAction(() => {
              sync.state.connectFromNoteId = null;
            });
            if (fromId && fromId !== targetNoteId) {
              const arrow = createArrowBetweenNotes(sync, fromId, targetNoteId);
              if (arrow) sync.showToast("Arrow connected");
            }
          },
          onCancelConnectMode: () => {
            runInAction(() => {
              sync.state.connectFromNoteId = null;
            });
          },
          onDoubleTapEmpty: (realPos) => {
            onRequestQuickCreateAt(realPos);
          },
          onCommitNoteGeometry: (noteId, rect) => commitNoteGeometry(sync, noteId, rect),
          onDragStateChange: (dragging) => setIsDraggingElement(dragging),
          vibrate: (ms) => {
            if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
              navigator.vibrate(ms);
            }
          },
        }),
      [sync, onRequestQuickCreateAt],
    );

    useEffect(() => () => controller.dispose(), [controller]);

    // Mount DirectRenderer + ResizeObserver + MobX reactive rendering loop per PageViewState
    useEffect(() => {
      const container = containerRef.current;
      const canvas = canvasRef.current;
      if (!container || !canvas || !pageVS) return;

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const renderer = new DirectRenderer(ctx, pageVS);
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      let rafId: number | null = null;
      let needsCacheClear = true;

      const scheduleRender = (clearCaches: boolean) => {
        if (clearCaches) needsCacheClear = true;
        if (rafId !== null) return;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (needsCacheClear) {
            needsCacheClear = false;
            renderer.clearAllCaches();
          }
          renderer.renderCurrentPage();
        });
      };

      const syncCanvasSize = () => {
        const bounds = container.getBoundingClientRect();
        if (bounds.width <= 0 || bounds.height <= 0) return;
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(bounds.width * dpr);
        canvas.height = Math.round(bounds.height * dpr);
        runInAction(() => {
          pageVS.viewportGeometry = [0, 0, bounds.width, bounds.height];
        });
        const pageId = pageVS.page().id;
        const hasNotes = pageVS.noteViewStatesById.size > 0;
        const pendingFocusId = sync.state.pendingFocusNoteId;
        if (pendingFocusId && pageVS.noteViewStatesById.has(pendingFocusId)) {
          fittedPageRef.current = { id: pageId, hadNotes: hasNotes };
          runInAction(() => {
            sync.state.pendingFocusNoteId = null;
          });
          centerOnNote(pageVS, pendingFocusId);
        } else if (
          fittedPageRef.current?.id !== pageId ||
          (!fittedPageRef.current.hadNotes && hasNotes)
        ) {
          fittedPageRef.current = { id: pageId, hadNotes: hasNotes };
          fitPageToViewport(pageVS);
        }
      };

      syncCanvasSize();
      const resizeObserver = new ResizeObserver(syncCanvasSize);
      resizeObserver.observe(container);

      const disposeReaction = reaction(
        () => ({
          center: pageVS.viewportCenter,
          height: pageVS.viewportHeight,
          geom: pageVS.viewportGeometry,
          renderIdx: pageVS.renderIdx,
          selectedCount: pageVS.selectedElementsVS.size,
          notesCount: pageVS.noteViewStatesById.size,
          arrowsCount: pageVS.arrowViewStatesById.size,
          fileCount: pageVS.fileUrlsByPath.size,
          themeMode: pamet.themeManager.resolvedMode,
        }),
        (cur, prev) => {
          const shouldClear =
            !prev || cur.themeMode !== prev.themeMode || cur.renderIdx !== prev.renderIdx;
          scheduleRender(shouldClear);

          if (prev && (cur.center !== prev.center || cur.height !== prev.height)) {
            if (settleTimer) clearTimeout(settleTimer);
            settleTimer = setTimeout(() => {
              renderer.expireAllCaches();
              scheduleRender(false);
            }, 150);
          }
        },
        { fireImmediately: true },
      );

      return () => {
        if (settleTimer) clearTimeout(settleTimer);
        if (rafId !== null) cancelAnimationFrame(rafId);
        disposeReaction();
        resizeObserver.disconnect();
        renderer.dispose();
      };
    }, [pageVS]);

    // Focus a note selected via Search when staying on the same already-mounted page
    useEffect(() => {
      const targetId = state.pendingFocusNoteId;
      if (!targetId || !pageVS) return;
      if (!pageVS.noteViewStatesById.has(targetId)) return;
      const [, , w, h] = pageVS.viewportGeometry;
      if (w <= 0 || h <= 0) return;
      runInAction(() => {
        state.pendingFocusNoteId = null;
      });
      centerOnNote(pageVS, targetId);
    }, [state.pendingFocusNoteId, pageVS, state]);

    // Non-passive wheel listener for smooth desktop-browser testing
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      const onWheel = (ev: WheelEvent) => {
        ev.preventDefault();
        const rect = el.getBoundingClientRect();
        controller.onWheelZoom(
          ev.deltaY,
          new Point2D([ev.clientX - rect.left, ev.clientY - rect.top]),
        );
      };
      el.addEventListener("wheel", onWheel, { passive: false });
      return () => el.removeEventListener("wheel", onWheel);
    }, [controller]);

    // Selected note overlay calculations (touch resize handle + contextual action pill)
    const selectedNvs =
      pageVS && state.selectedNoteId
        ? pageVS.noteViewStatesById.get(state.selectedNoteId) ?? null
        : null;
    const selectedNote = selectedNvs?.note() ?? null;
    const selectedScreenRect =
      pageVS && selectedNote ? pageVS.viewport.projectRect(selectedNote.rect()) : null;

    const hasLink = Boolean(
      selectedNote?.content.page_ref?.id || selectedNote?.content.url,
    );

    const fileEntries = pageVS ? Array.from(pageVS.fileUrlsByPath.entries()) : [];

    return (
      <div
        ref={containerRef}
        className="pamet-canvas-host"
        onPointerDown={(ev) => {
          if (!containerRef.current) return;
          if ((ev.target as HTMLElement).closest("[data-canvas-overlay='true']")) {
            return;
          }
          try {
            containerRef.current.setPointerCapture(ev.pointerId);
          } catch {
            // Synthetic events in tests may not support capture
          }
          controller.onPointerDown(toPointerSample(ev, containerRef.current));
        }}
        onPointerMove={(ev) => {
          if (!containerRef.current) return;
          controller.onPointerMove(toPointerSample(ev, containerRef.current));
        }}
        onPointerUp={(ev) => {
          if (!containerRef.current) return;
          controller.onPointerUp(toPointerSample(ev, containerRef.current));
        }}
        onPointerCancel={(ev) => {
          controller.onPointerCancel(ev.pointerId);
        }}
      >
        <canvas ref={canvasRef} className="pamet-canvas-el" />

        {/* Hidden image cache elements required by DirectRenderer.getImage(src) */}
        <div className="pamet-hidden-img-cache" aria-hidden="true">
          {fileEntries.map(([path, url]) => (
            <img
              key={`${path}:${url}`}
              src={url}
              alt=""
              onLoad={() => {
                if (pageVS) {
                  runInAction(() => {
                    pageVS.renderIdx++;
                  });
                }
              }}
            />
          ))}
        </div>

        {/* Dedicated 44x44px touch resize handle on selected note's bottom-right corner */}
        {selectedNote &&
          selectedScreenRect &&
          !state.isReadOnlyCache &&
          !state.connectFromNoteId && (
            <button
              type="button"
              data-canvas-overlay="true"
              className="pamet-resize-handle"
              aria-label="Resize selected note"
              style={{
                left: `${selectedScreenRect.right()}px`,
                top: `${selectedScreenRect.bottom()}px`,
              }}
              onPointerDown={(ev) => {
                ev.stopPropagation();
                if (!containerRef.current) return;
                try {
                  containerRef.current.setPointerCapture(ev.pointerId);
                } catch {
                  // ignore
                }
                controller.beginResizeNote(
                  selectedNote.id,
                  toPointerSample(ev, containerRef.current),
                );
              }}
            >
              <span className="pamet-resize-grip" />
            </button>
          )}

        {/* Connect-arrow banner */}
        {state.connectFromNoteId && (
          <div data-canvas-overlay="true" className="pamet-mode-banner">
            <span>Tap a note to connect arrow</span>
            <button
              type="button"
              className="pamet-pill-btn pamet-pill-btn--ghost"
              onClick={() =>
                runInAction(() => {
                  state.connectFromNoteId = null;
                })
              }
            >
              Cancel
            </button>
          </div>
        )}

        {/* Read-only offline cache indicator */}
        {state.isReadOnlyCache && pageVS && (
          <div data-canvas-overlay="true" className="pamet-offline-banner">
            Offline cached snapshot (read-only) — waiting for desktop
          </div>
        )}

        {/* Empty page onboarding hint */}
        {pageVS && pageVS.noteViewStatesById.size === 0 && (
          <div className="pamet-empty-canvas-hint">
            <p>This page is empty</p>
            <span>Double-tap anywhere or tap + to add a note</span>
          </div>
        )}

        {/* Floating contextual note action bar (ergonomic thumb zone above bottom bar) */}
        {selectedNote && !isDraggingElement && !state.connectFromNoteId && (
          <div data-canvas-overlay="true" className="pamet-selection-bar" role="toolbar">
            <button
              type="button"
              className="pamet-sel-btn pamet-sel-btn--primary"
              onClick={() =>
                runInAction(() => {
                  state.editingNoteId = selectedNote.id;
                  state.activeSheet = "note-edit";
                })
              }
            >
              Edit
            </button>
            {hasLink && (
              <button
                type="button"
                className="pamet-sel-btn"
                onClick={() => followNoteLink(sync, selectedNote)}
              >
                Open Link
              </button>
            )}
            {!state.isReadOnlyCache && (
              <>
                <button
                  type="button"
                  className="pamet-sel-btn"
                  onClick={() =>
                    runInAction(() => {
                      state.connectFromNoteId = selectedNote.id;
                    })
                  }
                >
                  Connect
                </button>
                <button
                  type="button"
                  className="pamet-sel-btn pamet-sel-btn--danger"
                  onClick={() => {
                    deleteNote(sync, selectedNote.id);
                    sync.showToast("Note deleted — tap Undo to restore");
                  }}
                >
                  Delete
                </button>
              </>
            )}
          </div>
        )}
      </div>
    );
  },
);
