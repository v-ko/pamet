import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import type { ReviewReplicaStore } from "../store/ReviewReplicaStore";
import type { LocalReviewViewState } from "../store/LocalReviewViewState";
import type { HostClient } from "../store/HostClient";
import { reviewActions, runHostProcedure } from "../store/actions";

export interface ToolbarProps {
  replica: ReviewReplicaStore;
  local: LocalReviewViewState;
  host: HostClient;
}

export const Toolbar: React.FC<ToolbarProps> = observer(
  ({ replica, local, host }) => {
    const session = replica.session;
    const doc = replica.document;
    const presets = session?.acpPresets ?? [];
    const [selectedAgentId, setSelectedAgentId] = useState<string>("");

    if (!session) return null;

    const effectiveAgentId =
      selectedAgentId ||
      session.data.acp_agent_id ||
      presets.find((p) => p.available)?.id ||
      presets[0]?.id ||
      "";

    const isAcpConnected =
      session.data.acp_status === "ready" ||
      session.data.acp_status === "running" ||
      session.data.acp_status === "connecting";

    const agentLabel = (() => {
      if (session.data.acp_status === "connecting") {
        return `${session.data.acp_agent_label ?? "ACP"} connecting…`;
      }
      switch (session.data.agent_state) {
        case "acp-running":
          return `${session.data.acp_agent_label ?? "ACP"} working`;
        case "acp-idle":
          return `${session.data.acp_agent_label ?? "ACP"} connected`;
        case "listening":
          return "MCP listening";
        case "working":
          return "MCP working";
        default:
          return "No agent";
      }
    })();

    const agentTone = (() => {
      if (session.data.acp_status === "connecting") return "working";
      switch (session.data.agent_state) {
        case "acp-running":
        case "working":
          return "working";
        case "acp-idle":
        case "listening":
          return "ready";
        default:
          return "idle";
      }
    })();

    return (
      <header className="pr-toolbar">
        <div className="pr-toolbar-left">
          <span className="pr-brand">Pamet Review</span>
          <span className="pr-doc-name" title={session.data.document_uri}>
            {session.data.document_name}
          </span>
          {doc?.data.dirty && (
            <span
              className="pr-dirty-pill"
              title="This Markdown file has unsaved edits in the VS Code editor"
            >
              Unsaved
            </span>
          )}
        </div>

        <div className="pr-toolbar-center">
          {local.statusError && (
            <span className="pr-status-error" role="alert">
              {local.statusError}
              <button
                type="button"
                className="pr-dismiss-btn"
                onClick={() => reviewActions.setError(local, null)}
                aria-label="Dismiss error"
              >
                ×
              </button>
            </span>
          )}
          {!local.statusError && session.data.acp_error && (
            <span className="pr-status-error" title={session.data.acp_error}>
              ACP: {session.data.acp_error}
            </span>
          )}
        </div>

        <div className="pr-toolbar-right">
          {/* Undo / Redo reversible SivKit text_edit deltas */}
          <div className="pr-btn-group">
            <button
              type="button"
              className="pr-btn pr-btn-ghost"
              disabled={!session.data.can_undo || local.isBusy("undo")}
              title={
                session.data.undo_label
                  ? `Undo: ${session.data.undo_label}`
                  : "Nothing to undo"
              }
              onClick={() =>
                void runHostProcedure(local, "undo", () =>
                  host.call({ command: "undo" }),
                )
              }
            >
              ↶
            </button>
            <button
              type="button"
              className="pr-btn pr-btn-ghost"
              disabled={!session.data.can_redo || local.isBusy("redo")}
              title={
                session.data.redo_label
                  ? `Redo: ${session.data.redo_label}`
                  : "Nothing to redo"
              }
              onClick={() =>
                void runHostProcedure(local, "redo", () =>
                  host.call({ command: "redo" }),
                )
              }
            >
              ↷
            </button>
          </div>

          {/* Native ACP Agent Connector */}
          <div className="pr-acp-controls">
            <span
              className={`pr-agent-pill ${agentTone}`}
              title={`Since ${new Date(session.data.agent_since).toLocaleTimeString()}`}
            >
              <span className="pr-agent-dot" />
              {agentLabel}
            </span>
            {presets.length > 0 && !isAcpConnected && (
              <>
                <select
                  className="pr-select"
                  value={effectiveAgentId}
                  onChange={(e) => setSelectedAgentId(e.target.value)}
                  aria-label="Select ACP agent"
                >
                  {presets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                      {p.available === false ? " (not in PATH)" : ""}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="pr-btn pr-btn-accent"
                  disabled={!effectiveAgentId || local.isBusy("acp")}
                  onClick={() =>
                    void runHostProcedure(local, "acp", () =>
                      host.call({
                        command: "connectAcp",
                        agentId: effectiveAgentId,
                      }),
                    )
                  }
                >
                  {local.isBusy("acp") ? "Connecting…" : "Connect ACP"}
                </button>
              </>
            )}
            {isAcpConnected && (
              <button
                type="button"
                className="pr-btn pr-btn-ghost"
                disabled={local.isBusy("acp")}
                onClick={() =>
                  void runHostProcedure(local, "acp", () =>
                    host.call({ command: "disconnectAcp" }),
                  )
                }
              >
                Disconnect
              </button>
            )}
          </div>

          <label className="pr-pin-toggle" title="Pin this session">
            <input
              type="checkbox"
              checked={session.data.pinned}
              onChange={(e) =>
                void runHostProcedure(local, "pin", () =>
                  host.call({ command: "setPinned", pinned: e.target.checked }),
                )
              }
            />
            <span>Pin</span>
          </label>

          <button
            type="button"
            className="pr-btn"
            onClick={() =>
              void runHostProcedure(local, "openDoc", () =>
                host.call({ command: "openDocument" }),
              )
            }
          >
            Open file
          </button>
        </div>
      </header>
    );
  },
);
