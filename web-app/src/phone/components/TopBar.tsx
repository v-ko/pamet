/**
 * Compact floating safe-area top bar for Pamet Mobile.
 * Shows current page selector (opens Pages sheet), live sync status badge,
 * quick Search button, and Settings button.
 */

import React from "react";
import { observer } from "mobx-react-lite";
import { runInAction } from "mobx";
import type { MobileSyncController } from "../mobileSync";

interface TopBarProps {
  sync: MobileSyncController;
}

export const TopBar: React.FC<TopBarProps> = observer(({ sync }) => {
  const state = sync.state;
  const statusTone =
    state.projectSyncPhase === "live"
      ? "live"
      : state.projectSyncPhase === "syncing"
        ? "syncing"
        : state.projectSyncPhase === "cached"
          ? "cached"
          : "offline";

  const statusLabel =
    state.projectSyncPhase === "live"
      ? "Live"
      : state.projectSyncPhase === "syncing"
        ? "Syncing"
        : state.projectSyncPhase === "cached"
          ? "Cached"
          : "Offline";

  return (
    <header className="pamet-top-bar">
      <button
        type="button"
        className="pamet-top-page-btn"
        onClick={() =>
          runInAction(() => {
            state.activeSheet = "pages";
          })
        }
        aria-label="Open pages and projects"
      >
        <span className="pamet-top-page-icon" aria-hidden="true">
          ☰
        </span>
        <span className="pamet-top-page-meta">
          <span className="pamet-top-project-name">
            {state.activeProject?.title ?? "Pamet"}
          </span>
          <span className="pamet-top-page-title">
            {state.activePage?.name ?? "Select page"}
          </span>
        </span>
      </button>

      <div className="pamet-top-actions">
        <button
          type="button"
          className={`pamet-status-pill pamet-status-pill--${statusTone}`}
          onClick={() =>
            runInAction(() => {
              state.activeSheet = "settings";
            })
          }
          title={`Sync status: ${statusLabel}`}
        >
          <span className="pamet-status-dot" />
          <span>{statusLabel}</span>
        </button>

        <button
          type="button"
          className="pamet-icon-btn"
          aria-label="Search notes and pages"
          onClick={() =>
            runInAction(() => {
              state.activeSheet = "search";
            })
          }
        >
          ⌕
        </button>

        <button
          type="button"
          className="pamet-icon-btn"
          aria-label="Connection and app settings"
          onClick={() =>
            runInAction(() => {
              state.activeSheet = "settings";
            })
          }
        >
          ⚙
        </button>
      </div>
    </header>
  );
});
