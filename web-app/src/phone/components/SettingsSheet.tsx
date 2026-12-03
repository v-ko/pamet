/**
 * Settings & connection status bottom sheet for Pamet Mobile.
 */

import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import { runInAction } from "mobx";
import {
  STORAGE_KEY_PREFERENCE,
  ThemePreference,
} from "@/app/theme";
import { pamet } from "@/app/facade";
import { appActions } from "@/actions/app";
import type { MobileSyncController } from "../mobileSync";

interface SettingsSheetProps {
  sync: MobileSyncController;
}

export const SettingsSheet: React.FC<SettingsSheetProps> = observer(
  ({ sync }) => {
    const state = sync.state;
    const [confirmingUnpair, setConfirmingUnpair] = useState(false);
    if (state.activeSheet !== "settings") return null;

    const currentPref = pamet.appViewState.themePreference;

    const close = () => {
      setConfirmingUnpair(false);
      runInAction(() => {
        state.activeSheet = "none";
      });
    };

    const setTheme = (pref: ThemePreference) => {
      const resolved = pamet.themeManager.resolveMode(pref);
      appActions.applyTheme(pamet.appViewState, pref, resolved);
      try {
        localStorage.setItem(STORAGE_KEY_PREFERENCE, pref);
      } catch {
        // ignore storage restrictions
      }
    };

    return (
      <div className="pamet-sheet-backdrop" onClick={close}>
        <section
          className="pamet-sheet pamet-sheet--tall"
          onClick={(e) => e.stopPropagation()}
          aria-label="Settings and connection"
        >
          <div className="pamet-sheet-handle" />
          <header className="pamet-sheet-header">
            <h2>Settings & Link</h2>
            <button type="button" className="pamet-text-btn" onClick={close}>
              Done
            </button>
          </header>

          <div className="pamet-sheet-body pamet-settings-body">
            <section className="pamet-settings-card">
              <h3>Desktop Link</h3>
              <dl className="pamet-kv">
                <dt>Paired Desktop</dt>
                <dd>{state.pairing?.desktop.name ?? "Not paired"}</dd>
                <dt>Signaling</dt>
                <dd>{state.signalingStatus}</dd>
                <dt>WebRTC Link</dt>
                <dd>{state.linkStatus}</dd>
                <dt>Project Sync</dt>
                <dd>{state.projectSyncPhase}</dd>
                {state.lastSyncedAt && (
                  <>
                    <dt>Last Synced</dt>
                    <dd>{new Date(state.lastSyncedAt).toLocaleTimeString()}</dd>
                  </>
                )}
              </dl>
              {state.projectSyncError && (
                <p className="pamet-error-box">{state.projectSyncError}</p>
              )}
              <div className="pamet-btn-row">
                <button
                  type="button"
                  className="pamet-pill-btn pamet-pill-btn--primary"
                  onClick={() => sync.reconnect()}
                >
                  Reconnect
                </button>
                <button
                  type="button"
                  className="pamet-pill-btn"
                  disabled={!state.rpcReady}
                  onClick={() => void sync.refreshProjectsFromDesktop()}
                >
                  Refresh Projects
                </button>
              </div>
            </section>

            <section className="pamet-settings-card">
              <h3>Appearance</h3>
              <div className="pamet-segmented pamet-segmented--full">
                {(
                  [
                    [ThemePreference.Auto, "System"],
                    [ThemePreference.Light, "Light"],
                    [ThemePreference.Dark, "Dark"],
                  ] as const
                ).map(([pref, label]) => (
                  <button
                    key={pref}
                    type="button"
                    className={currentPref === pref ? "is-active" : ""}
                    onClick={() => setTheme(pref)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </section>

            <section className="pamet-settings-card">
              <h3>Gestures</h3>
              <ul className="pamet-tips-list">
                <li><strong>1-finger drag</strong> — pan canvas (with flick inertia)</li>
                <li><strong>2-finger pinch</strong> — zoom &amp; pan around midpoint</li>
                <li><strong>Tap note</strong> — select &amp; show action bar; tap again to edit</li>
                <li><strong>Drag selected note / long-press</strong> — move note</li>
                <li><strong>Corner handle</strong> — resize selected note</li>
                <li><strong>Double-tap empty canvas</strong> — quick-create note here</li>
              </ul>
            </section>

            <section className="pamet-settings-card">
              <h3>Sync Log</h3>
              <pre className="pamet-log-box">
                {state.logs.length > 0 ? state.logs.slice(-20).join("\n") : "(no events yet)"}
              </pre>
            </section>

            <button
              type="button"
              className="pamet-full-btn pamet-full-btn--danger"
              onClick={() => {
                if (!confirmingUnpair) {
                  setConfirmingUnpair(true);
                  return;
                }
                setConfirmingUnpair(false);
                sync.unpair();
              }}
            >
              {confirmingUnpair
                ? "Tap again to confirm unpairing & wiping cache"
                : "Unpair Desktop & Clear Offline Cache"}
            </button>
          </div>
        </section>
      </div>
    );
  },
);
