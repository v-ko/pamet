/**
 * Thumb-zone floating bottom bar for spatial navigation and quick capture.
 */

import React from "react";
import { observer } from "mobx-react-lite";
import { runInAction } from "mobx";
import type { MobileSyncController } from "../mobileSync";
import { fitPageToViewport, zoomViewportBy } from "../mobileActions";

interface BottomBarProps {
  sync: MobileSyncController;
  onOpenQuickCapture: () => void;
}

export const BottomBar: React.FC<BottomBarProps> = observer(
  ({ sync, onOpenQuickCapture }) => {
    const state = sync.state;
    const pageVS = state.currentPageVS;

    return (
      <nav className="pamet-bottom-bar" aria-label="Canvas controls">
        <div className="pamet-bottom-group">
          <button
            type="button"
            className="pamet-tool-btn"
            disabled={!state.canUndo || state.isReadOnlyCache}
            onClick={() => sync.undo()}
            aria-label="Undo"
            title="Undo"
          >
            ↶
          </button>
          <button
            type="button"
            className="pamet-tool-btn"
            disabled={!state.canRedo || state.isReadOnlyCache}
            onClick={() => sync.redo()}
            aria-label="Redo"
            title="Redo"
          >
            ↷
          </button>
        </div>

        <div className="pamet-bottom-group">
          <button
            type="button"
            className="pamet-tool-btn"
            disabled={!pageVS}
            onClick={() => pageVS && zoomViewportBy(pageVS, 1.3)}
            aria-label="Zoom out"
            title="Zoom out"
          >
            −
          </button>
          <button
            type="button"
            className="pamet-tool-btn pamet-tool-btn--fit"
            disabled={!pageVS}
            onClick={() => pageVS && fitPageToViewport(pageVS)}
            aria-label="Fit page to screen"
            title="Fit page"
          >
            Fit
          </button>
          <button
            type="button"
            className="pamet-tool-btn"
            disabled={!pageVS}
            onClick={() => pageVS && zoomViewportBy(pageVS, 1 / 1.3)}
            aria-label="Zoom in"
            title="Zoom in"
          >
            +
          </button>
        </div>

        <button
          type="button"
          className="pamet-fab"
          disabled={!pageVS || state.isReadOnlyCache}
          onClick={() => {
            runInAction(() => {
              state.selectedNoteId = null;
            });
            onOpenQuickCapture();
          }}
          aria-label="Add note"
          title="Add note"
        >
          ＋
        </button>
      </nav>
    );
  },
);
