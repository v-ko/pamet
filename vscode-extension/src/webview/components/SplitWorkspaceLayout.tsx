/**
 * Functional 3-pane split workspace layout with Guided Review's signature
 * 2D intersection adjust dot at the junction of Primary (Document) |
 * Secondary Top (Suggestions) / Secondary Bottom (Chat/Comment).
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import type { AnchorRegistry } from "@shared/view-bridge/AnchorRegistry";

export interface SplitWorkspaceLayoutProps {
  documentWidthPct: number;
  chatHeightPx: number;
  chatCollapsed: boolean;
  onResize: (documentWidthPct?: number, chatHeightPx?: number) => void;
  onResizeCommit?: () => void;
  anchorRegistry: AnchorRegistry;
  containerRef: React.RefObject<HTMLDivElement>;
  primary: React.ReactNode;
  secondaryTop: React.ReactNode;
  secondaryBottom: React.ReactNode;
  overlay?: React.ReactNode;
}

export const SplitWorkspaceLayout: React.FC<SplitWorkspaceLayoutProps> = ({
  documentWidthPct,
  chatHeightPx,
  chatCollapsed,
  onResize,
  onResizeCommit,
  anchorRegistry,
  containerRef,
  primary,
  secondaryTop,
  secondaryBottom,
  overlay,
}) => {
  const sidebarRef = useRef<HTMLDivElement | null>(null);
  const [dragMode, setDragMode] = useState<"none" | "col" | "row" | "both">(
    "none",
  );

  const updateFromPointer = useCallback(
    (mode: "col" | "row" | "both", clientX: number, clientY: number) => {
      const root = containerRef.current;
      const sidebar = sidebarRef.current;
      let nextWidth: number | undefined;
      let nextHeight: number | undefined;

      if ((mode === "col" || mode === "both") && root) {
        const rect = root.getBoundingClientRect();
        if (rect.width > 0) {
          const pct = ((clientX - rect.left) / rect.width) * 100;
          nextWidth = Math.max(20, Math.min(80, pct));
        }
      }

      if ((mode === "row" || mode === "both") && sidebar) {
        const rect = sidebar.getBoundingClientRect();
        if (rect.height > 0) {
          const maxH = Math.max(140, rect.height * 0.72);
          const rawH = rect.bottom - clientY;
          nextHeight = Math.max(140, Math.min(maxH, rawH));
        }
      }

      onResize(nextWidth, nextHeight);
      anchorRegistry.notifyLayoutChanged();
    },
    [anchorRegistry, containerRef, onResize],
  );

  const startDrag = useCallback(
    (mode: "col" | "row" | "both", e: React.PointerEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const target = e.currentTarget;
      target.setPointerCapture(e.pointerId);
      setDragMode(mode);

      const onMove = (ev: PointerEvent) => {
        updateFromPointer(mode, ev.clientX, ev.clientY);
      };
      const onUp = (ev: PointerEvent) => {
        target.releasePointerCapture(ev.pointerId);
        target.removeEventListener("pointermove", onMove);
        target.removeEventListener("pointerup", onUp);
        target.removeEventListener("pointercancel", onUp);
        setDragMode("none");
        onResizeCommit?.();
        anchorRegistry.notifyLayoutChanged();
      };

      target.addEventListener("pointermove", onMove);
      target.addEventListener("pointerup", onUp);
      target.addEventListener("pointercancel", onUp);
    },
    [anchorRegistry, onResizeCommit, updateFromPointer],
  );

  const handleColKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        onResize(Math.max(20, documentWidthPct - 2), undefined);
        onResizeCommit?.();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        onResize(Math.min(80, documentWidthPct + 2), undefined);
        onResizeCommit?.();
      }
    },
    [documentWidthPct, onResize, onResizeCommit],
  );

  const handleRowKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "ArrowUp") {
        e.preventDefault();
        onResize(undefined, Math.min(680, chatHeightPx + 20));
        onResizeCommit?.();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        onResize(undefined, Math.max(140, chatHeightPx - 20));
        onResizeCommit?.();
      }
    },
    [chatHeightPx, onResize, onResizeCommit],
  );

  const handleIntersectionKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        handleColKeyDown(e);
      } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        handleRowKeyDown(e);
      }
    },
    [handleColKeyDown, handleRowKeyDown],
  );

  useEffect(() => {
    anchorRegistry.notifyLayoutChanged();
  }, [chatCollapsed, anchorRegistry]);

  return (
    <div
      ref={containerRef}
      className={`pr-workspace${dragMode !== "none" ? ` dragging-${dragMode}` : ""}`}
      style={
        {
          "--doc-width": `${documentWidthPct}%`,
          "--chat-height": `${chatHeightPx}px`,
        } as React.CSSProperties
      }
    >
      <div className="pr-primary-pane">{primary}</div>

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize document and sidebar"
        tabIndex={0}
        className={`pr-col-divider${dragMode === "col" || dragMode === "both" ? " active" : ""}`}
        onPointerDown={(e) => startDrag("col", e)}
        onKeyDown={handleColKeyDown}
      />

      <div ref={sidebarRef} className="pr-sidebar-pane">
        <div className="pr-sidebar-top">{secondaryTop}</div>

        {!chatCollapsed && (
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize suggestions and chat panes"
            tabIndex={0}
            className={`pr-row-divider${dragMode === "row" || dragMode === "both" ? " active" : ""}`}
            onPointerDown={(e) => startDrag("row", e)}
            onKeyDown={handleRowKeyDown}
          />
        )}

        <div
          className={`pr-sidebar-bottom${chatCollapsed ? " collapsed" : ""}`}
        >
          {secondaryBottom}
        </div>
      </div>

      {/* Signature 2D Layout Intersection Dot */}
      {!chatCollapsed && (
        <button
          type="button"
          className={`pr-split-dot${dragMode === "both" ? " active" : ""}`}
          style={{
            left: `calc(${documentWidthPct}% + 2.5px)`,
            bottom: `calc(min(${chatHeightPx}px, 72%) + 2.5px)`,
          }}
          title="Drag to resize both document width and chat height (or use arrow keys)"
          aria-label="Resize document width and chat height simultaneously"
          onPointerDown={(e) => startDrag("both", e)}
          onKeyDown={handleIntersectionKeyDown}
        />
      )}

      {overlay}
    </div>
  );
};
