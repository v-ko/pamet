import React from "react";
import { createRoot } from "react-dom/client";
import "@misli/chat-ui/styles.css";
import "./styles/theme-bridge.css";
import "./styles/app.css";
import { AnchorRegistry } from "@shared/view-bridge/AnchorRegistry";
import { HostClient } from "./store/HostClient";
import { ReviewReplicaStore } from "./store/ReviewReplicaStore";
import { LocalReviewViewState } from "./store/LocalReviewViewState";
import { reviewActions } from "./store/actions";
import { App } from "./components/App";

const host = new HostClient();
const replica = new ReviewReplicaStore();
const persistedUi = host.loadUiState();
const local = new LocalReviewViewState(persistedUi);
const anchorRegistry = new AnchorRegistry();

const initialSession = document.body.dataset.session;
if (initialSession && persistedUi.session !== initialSession) {
  host.saveUiState({ session: initialSession });
}

let readyRetryTimer: number | null = null;
let readyInFlight = false;

const stopReadyRetry = () => {
  if (readyRetryTimer !== null) {
    window.clearInterval(readyRetryTimer);
    readyRetryTimer = null;
  }
};

const sendReady = () => {
  if (replica.hydrated || readyInFlight) return;
  readyInFlight = true;
  void host
    .call({ command: "ready" }, { timeoutMs: 1500 })
    .catch(() => {
      // Host may still be attaching during startup/reload; retry timer handles it.
    })
    .finally(() => {
      readyInFlight = false;
    });
};

host.onStoreMessages({
  onSnapshot: (msg) => {
    try {
      replica.applySnapshot(msg);
      stopReadyRetry();
      reviewActions.setError(local, null);
      host.saveUiState(local.toPersistedState(msg.session));
      anchorRegistry.notifyLayoutChanged();
    } catch (err) {
      reviewActions.setError(
        local,
        `Failed to load review snapshot: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  },
  onDelta: (msg) => {
    const status = replica.applyDeltaMessage(msg);
    if (status === "applied") {
      anchorRegistry.notifyLayoutChanged();
    } else if (status === "resync") {
      void host.call({ command: "ready" }).catch(() => {});
    }
  },
});

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App
        replica={replica}
        local={local}
        host={host}
        anchorRegistry={anchorRegistry}
      />
    </React.StrictMode>,
  );
}

// Resilient handshake: retry until the initial snapshot hydrates so startup/reload
// races between webview boot and host deserialization can never leave the page stuck.
sendReady();
readyRetryTimer = window.setInterval(() => {
  if (replica.hydrated) {
    stopReadyRetry();
    return;
  }
  sendReady();
}, 600);
window.addEventListener("focus", () => {
  if (!replica.hydrated) sendReady();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !replica.hydrated) sendReady();
});
