import React from "react";
import { createRoot } from "react-dom/client";
import "@misli/chat-ui/styles.css";
import "./styles/theme-bridge.css";
import "./styles/app.css";
import { AnchorRegistry } from "@shared/view-bridge/AnchorRegistry";
import { HostClient } from "./store/HostClient";
import { ReviewReplicaStore } from "./store/ReviewReplicaStore";
import { LocalReviewViewState } from "./store/LocalReviewViewState";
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

host.onStoreMessages({
  onSnapshot: (msg) => {
    replica.applySnapshot(msg);
    host.saveUiState(local.toPersistedState(msg.session));
    anchorRegistry.notifyLayoutChanged();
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

// Handshake to guarantee fresh snapshot delivery on initial load & VS Code restart
void host.call({ command: "ready" }).catch(() => {
  // Handled when running standalone outside VS Code
});
