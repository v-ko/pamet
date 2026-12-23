import React, { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import type { AcpSessionSummary, AcpTransportKind } from "@shared/model/types";
import type { ReviewReplicaStore } from "../store/ReviewReplicaStore";
import type { LocalReviewViewState } from "../store/LocalReviewViewState";
import type { HostClient } from "../store/HostClient";
import { reviewActions, runHostProcedure } from "../store/actions";

export interface ToolbarProps {
  replica: ReviewReplicaStore;
  local: LocalReviewViewState;
  host: HostClient;
}

interface AcpSessionProbeState {
  loading: boolean;
  error?: string;
  supportsList?: boolean;
  supportsLoad?: boolean;
  sessions?: AcpSessionSummary[];
}

export const Toolbar: React.FC<ToolbarProps> = observer(
  ({ replica, local, host }) => {
    const session = replica.session;
    const doc = replica.document;
    const presets = session?.acpPresets ?? [];
    const t3Threads = session?.t3Threads ?? [];
    const lastAgent = session?.lastAgent ?? null;

    const [menuOpen, setMenuOpen] = useState(false);
    const [copiedPrompt, setCopiedPrompt] = useState(false);
    const [t3Query, setT3Query] = useState("");
    const [showAddForm, setShowAddForm] = useState(false);
    const [formLabel, setFormLabel] = useState("");
    const [formTransport, setFormTransport] = useState<AcpTransportKind>("stdio");
    const [formCommand, setFormCommand] = useState("");
    const [formArgs, setFormArgs] = useState("");
    const [formUrl, setFormUrl] = useState("");
    const [acpProbes, setAcpProbes] = useState<Record<string, AcpSessionProbeState>>(
      {},
    );
    const popoverRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
      if (!menuOpen) return;
      const onDown = (e: MouseEvent) => {
        if (
          popoverRef.current &&
          !popoverRef.current.contains(e.target as Node)
        ) {
          setMenuOpen(false);
        }
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") setMenuOpen(false);
      };
      document.addEventListener("mousedown", onDown);
      document.addEventListener("keydown", onKey);
      return () => {
        document.removeEventListener("mousedown", onDown);
        document.removeEventListener("keydown", onKey);
      };
    }, [menuOpen]);

    if (!session) return null;

    const isT3Attached = Boolean(session.data.t3_thread_id);
    const isAcpConnected =
      session.data.acp_status === "ready" ||
      session.data.acp_status === "running" ||
      session.data.acp_status === "connecting";

    const agentLabel = (() => {
      if (isT3Attached) {
        const title = session.data.t3_thread_title || session.data.t3_thread_id;
        if (session.data.t3_status === "connecting") return `T3: ${title}…`;
        if (session.data.t3_status === "running") return `T3: ${title} (working)`;
        if (session.data.t3_status === "waiting") return `T3: ${title} (approval)`;
        return `T3: ${title}`;
      }
      if (session.data.acp_status === "connecting") {
        return `${session.data.acp_agent_label ?? "ACP"} connecting…`;
      }
      const mcpClientName =
        lastAgent && (lastAgent.kind === "mcp" || lastAgent.kind === "vscode-lm")
          ? lastAgent.label
          : "MCP";
      switch (session.data.agent_state) {
        case "acp-running":
          return `${session.data.acp_agent_label ?? "ACP"} working`;
        case "acp-idle":
          return `${session.data.acp_agent_label ?? "ACP"} connected`;
        case "listening":
          return `${mcpClientName} listening`;
        case "working":
          return `${mcpClientName} working`;
        default:
          return session.data.t3_connected ? "Attach thread / ACP" : "No agent";
      }
    })();

    const agentTone = (() => {
      if (
        session.data.acp_status === "connecting" ||
        session.data.t3_status === "connecting"
      ) {
        return "working";
      }
      switch (session.data.agent_state) {
        case "t3-running":
        case "t3-waiting":
        case "acp-running":
        case "working":
          return "working";
        case "t3-idle":
        case "acp-idle":
        case "listening":
          return "ready";
        default:
          return "idle";
      }
    })();

    const handleProbeAcpSessions = async (agentId: string) => {
      setAcpProbes((prev) => ({ ...prev, [agentId]: { loading: true } }));
      try {
        const res = await host.call<{
          supportsList: boolean;
          supportsLoad: boolean;
          sessions: AcpSessionSummary[];
        }>({ command: "listAcpSessions", agentId });
        setAcpProbes((prev) => ({
          ...prev,
          [agentId]: {
            loading: false,
            supportsList: res.supportsList,
            supportsLoad: res.supportsLoad,
            sessions: res.sessions,
          },
        }));
      } catch (err) {
        setAcpProbes((prev) => ({
          ...prev,
          [agentId]: {
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          },
        }));
      }
    };

    const handleSaveEndpoint = async (e: React.FormEvent) => {
      e.preventDefault();
      const label = formLabel.trim();
      if (!label) return;
      const args = formArgs
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const saved = await runHostProcedure(local, "saveAcp", () =>
        host.call({
          command: "saveAcpEndpoint",
          endpoint: {
            id: "",
            label,
            transport: formTransport,
            ...(formTransport === "stdio"
              ? { command: formCommand.trim(), args }
              : { url: formUrl.trim() }),
          },
        }),
      );
      if (saved !== undefined) {
        setFormLabel("");
        setFormCommand("");
        setFormArgs("");
        setFormUrl("");
        setShowAddForm(false);
      }
    };

    const bannerError =
      local.statusError ??
      (session.data.t3_error ? `T3: ${session.data.t3_error}` : null) ??
      (session.data.acp_error ? `ACP: ${session.data.acp_error}` : null);

    return (
      <div className="pr-toolbar-wrap">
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

            {/* Unified T3 Thread + Generic ACP Picker */}
            <div className="pr-agent-picker-wrap" ref={popoverRef}>
              <button
                type="button"
                className={`pr-agent-pill pr-agent-pill-btn ${agentTone}`}
                title={
                  lastAgent && !isT3Attached && !isAcpConnected
                    ? `Choose a T3 Code thread or ACP endpoint (last: ${lastAgent.label})`
                    : "Choose a T3 Code thread or configure an ACP endpoint"
                }
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((v) => !v)}
              >
                <span className="pr-agent-dot" />
                <span className="pr-agent-label">{agentLabel}</span>
                <span className="pr-agent-caret">▾</span>
              </button>

              {menuOpen && (
                <div
                  className="pr-agent-popover"
                  role="dialog"
                  aria-label="Connect T3 Thread or ACP Endpoint"
                >
                  {!isT3Attached && !isAcpConnected && lastAgent && (
                    <div className="pr-agent-popover-active">
                      <div className="pr-agent-active-meta">
                        <strong>
                          Last ({lastAgent.kind.toUpperCase()}):{" "}
                          {lastAgent.label}
                        </strong>
                        {lastAgent.version && (
                          <span className="pr-muted-mono">
                            v{lastAgent.version}
                          </span>
                        )}
                      </div>
                      <div className="pr-btn-group">
                        {lastAgent.kind === "acp" && lastAgent.agentId && (
                          <button
                            type="button"
                            className="pr-btn pr-btn-primary pr-btn-sm"
                            disabled={local.isBusy("agent")}
                            onClick={() => {
                              void runHostProcedure(local, "agent", () =>
                                host.call({
                                  command: "connectAcp",
                                  agentId: lastAgent.agentId!,
                                  ...(lastAgent.sessionId && {
                                    sessionId: lastAgent.sessionId,
                                  }),
                                }),
                              ).then((res) => {
                                if (res !== undefined) setMenuOpen(false);
                              });
                            }}
                          >
                            Resume
                          </button>
                        )}
                        {lastAgent.kind === "t3" && lastAgent.threadId && (
                          <button
                            type="button"
                            className="pr-btn pr-btn-primary pr-btn-sm"
                            disabled={
                              !session.data.t3_connected ||
                              local.isBusy("agent")
                            }
                            onClick={() => {
                              void runHostProcedure(local, "agent", () =>
                                host.call({
                                  command: "attachT3Thread",
                                  threadId: lastAgent.threadId!,
                                }),
                              ).then((res) => {
                                if (res !== undefined) setMenuOpen(false);
                              });
                            }}
                          >
                            Attach
                          </button>
                        )}
                        {(lastAgent.kind === "mcp" ||
                          lastAgent.kind === "vscode-lm") && (
                          <button
                            type="button"
                            className="pr-btn pr-btn-sm"
                            onClick={() => {
                              void host
                                .call({ command: "copyReconnectPrompt" })
                                .then(() => {
                                  setCopiedPrompt(true);
                                  setTimeout(() => setCopiedPrompt(false), 1800);
                                });
                            }}
                          >
                            {copiedPrompt ? "Copied" : "Copy prompt"}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {(isT3Attached || isAcpConnected) && (
                    <div className="pr-agent-popover-active">
                      <div className="pr-agent-active-meta">
                        <strong>
                          {isT3Attached
                            ? `T3: ${session.data.t3_thread_title || session.data.t3_thread_id}`
                            : `ACP: ${session.data.acp_agent_label || session.data.acp_agent_id}`}
                        </strong>
                        {!isT3Attached && session.data.acp_session_id && (
                          <span className="pr-muted-mono">
                            {session.data.acp_session_id.slice(0, 14)}
                          </span>
                        )}
                      </div>
                      <div className="pr-btn-group">
                        {isT3Attached && (
                          <button
                            type="button"
                            className="pr-btn pr-btn-sm"
                            onClick={() =>
                              void runHostProcedure(local, "openT3", () =>
                                host.call({ command: "openT3Thread" }),
                              )
                            }
                          >
                            Open in T3
                          </button>
                        )}
                        <button
                          type="button"
                          className="pr-btn pr-btn-ghost pr-btn-sm"
                          disabled={local.isBusy("agent")}
                          onClick={() =>
                            void runHostProcedure(local, "agent", () =>
                              host.call({
                                command: isT3Attached
                                  ? "detachT3Thread"
                                  : "disconnectAcp",
                              }),
                            )
                          }
                        >
                          {isT3Attached ? "Detach" : "Disconnect"}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Section 1: Local T3 Code Threads */}
                  <div className="pr-agent-section">
                    <div className="pr-agent-section-head">
                      <span>T3 Code Threads</span>
                      <span
                        className={`pr-t3-conn-tag ${session.data.t3_connected ? "ok" : ""}`}
                      >
                        {session.data.t3_connected ? "local connected" : "offline"}
                      </span>
                    </div>
                    {!session.data.t3_connected ? (
                      <div className="pr-agent-empty">
                        Local T3 Code server not detected (`~/.t3`).
                      </div>
                    ) : t3Threads.length === 0 ? (
                      <div className="pr-agent-empty">
                        No active T3 threads found.
                      </div>
                    ) : (
                      <>
                        {t3Threads.length > 6 && (
                          <input
                            type="search"
                            className="pr-input pr-t3-filter-input"
                            placeholder="Filter T3 threads…"
                            aria-label="Filter T3 threads"
                            value={t3Query}
                            onChange={(e) => setT3Query(e.target.value)}
                          />
                        )}
                        <div className="pr-agent-list">
                          {(() => {
                            const q = t3Query.trim().toLowerCase();
                            const filtered = q
                              ? t3Threads.filter(
                                  (th) =>
                                    th.title.toLowerCase().includes(q) ||
                                    (th.branch ?? "").toLowerCase().includes(q) ||
                                    th.threadId.toLowerCase().includes(q),
                                )
                              : t3Threads;
                            if (filtered.length === 0) {
                              return (
                                <div className="pr-agent-empty">
                                  No matching T3 threads.
                                </div>
                              );
                            }
                            return filtered.slice(0, 30).map((th) => {
                              const selected =
                                session.data.t3_thread_id === th.threadId;
                              return (
                                <button
                                  key={th.threadId}
                                  type="button"
                                  className={`pr-agent-item${selected ? " active" : ""}`}
                                  disabled={local.isBusy("agent")}
                                  onClick={() => {
                                    void runHostProcedure(local, "agent", () =>
                                      host.call({
                                        command: "attachT3Thread",
                                        threadId: th.threadId,
                                      }),
                                    ).then((res) => {
                                      if (res !== undefined) setMenuOpen(false);
                                    });
                                  }}
                                >
                                  <span
                                    className={`pr-thread-dot ${
                                      th.isWaiting
                                        ? "waiting"
                                        : th.isRunning
                                          ? "running"
                                          : "idle"
                                    }`}
                                  />
                                  <span className="pr-agent-item-title">
                                    {th.title}
                                  </span>
                                  <span className="pr-agent-item-meta">
                                    {th.branch ? th.branch : ""}
                                    {th.workspaceMatch ? " · here" : ""}
                                  </span>
                                </button>
                              );
                            });
                          })()}
                        </div>
                      </>
                    )}
                  </div>

                  {/* Section 2: Generic ACP Endpoints */}
                  <div className="pr-agent-section">
                    <div className="pr-agent-section-head">
                      <span>ACP Endpoints</span>
                      <button
                        type="button"
                        className="pr-link-btn"
                        onClick={() => setShowAddForm((v) => !v)}
                      >
                        {showAddForm ? "Cancel" : "+ Add ACP…"}
                      </button>
                    </div>

                    {showAddForm && (
                      <form
                        className="pr-acp-form"
                        onSubmit={(e) => void handleSaveEndpoint(e)}
                      >
                        <input
                          type="text"
                          className="pr-input"
                          placeholder="Label (e.g. Copilot CLI)"
                          value={formLabel}
                          onChange={(e) => setFormLabel(e.target.value)}
                          required
                        />
                        <div className="pr-acp-transport-row">
                          <label>
                            <input
                              type="radio"
                              name="acpTransport"
                              checked={formTransport === "stdio"}
                              onChange={() => setFormTransport("stdio")}
                            />{" "}
                            Command (stdio)
                          </label>
                          <label>
                            <input
                              type="radio"
                              name="acpTransport"
                              checked={formTransport === "ws"}
                              onChange={() => setFormTransport("ws")}
                            />{" "}
                            WebSocket
                          </label>
                          <label>
                            <input
                              type="radio"
                              name="acpTransport"
                              checked={formTransport === "http"}
                              onChange={() => setFormTransport("http")}
                            />{" "}
                            HTTP
                          </label>
                        </div>
                        {formTransport === "stdio" ? (
                          <div className="pr-acp-cmd-row">
                            <input
                              type="text"
                              className="pr-input"
                              placeholder="Command (e.g. copilot)"
                              value={formCommand}
                              onChange={(e) => setFormCommand(e.target.value)}
                              required
                            />
                            <input
                              type="text"
                              className="pr-input"
                              placeholder="Args (e.g. --acp)"
                              value={formArgs}
                              onChange={(e) => setFormArgs(e.target.value)}
                            />
                          </div>
                        ) : (
                          <input
                            type="text"
                            className="pr-input"
                            placeholder={
                              formTransport === "ws"
                                ? "ws://127.0.0.1:9000/acp"
                                : "http://127.0.0.1:9000/acp"
                            }
                            value={formUrl}
                            onChange={(e) => setFormUrl(e.target.value)}
                            required
                          />
                        )}
                        <div className="pr-acp-form-actions">
                          <button
                            type="submit"
                            className="pr-btn pr-btn-primary pr-btn-sm"
                            disabled={local.isBusy("saveAcp")}
                          >
                            Save endpoint
                          </button>
                        </div>
                      </form>
                    )}

                    {presets.length === 0 ? (
                      <div className="pr-agent-empty">
                        No ACP endpoints configured. Click <strong>+ Add ACP…</strong>{" "}
                        to add any stdio command (e.g. <code>copilot --acp</code>) or
                        WS/HTTP URL.
                      </div>
                    ) : (
                      <div className="pr-agent-list">
                        {presets.map((p) => {
                          const probe = acpProbes[p.id];
                          const desc =
                            p.url?.trim() ||
                            `${p.command ?? ""} ${(p.args ?? []).join(" ")}`.trim();
                          return (
                            <div key={p.id} className="pr-acp-endpoint-block">
                              <div className="pr-acp-endpoint-row">
                                <div className="pr-acp-endpoint-info">
                                  <span className="pr-agent-item-title">
                                    {p.label}
                                  </span>
                                  <span className="pr-muted-mono">{desc}</span>
                                </div>
                                <div className="pr-btn-group">
                                  <button
                                    type="button"
                                    className="pr-btn pr-btn-sm"
                                    disabled={local.isBusy("agent") || p.available === false}
                                    onClick={() => {
                                      void runHostProcedure(local, "agent", () =>
                                        host.call({
                                          command: "connectAcp",
                                          agentId: p.id,
                                        }),
                                      ).then((res) => {
                                        if (res !== undefined) setMenuOpen(false);
                                      });
                                    }}
                                  >
                                    Connect
                                  </button>
                                  <button
                                    type="button"
                                    className="pr-btn pr-btn-ghost pr-btn-sm"
                                    disabled={probe?.loading || p.available === false}
                                    title="List saved sessions on this ACP endpoint"
                                    onClick={() => void handleProbeAcpSessions(p.id)}
                                  >
                                    {probe?.loading ? "…" : "Sessions"}
                                  </button>
                                  <button
                                    type="button"
                                    className="pr-btn pr-btn-ghost pr-btn-sm"
                                    title={`Remove ${p.label}`}
                                    aria-label={`Remove ${p.label}`}
                                    onClick={() =>
                                      void runHostProcedure(local, "saveAcp", () =>
                                        host.call({
                                          command: "removeAcpEndpoint",
                                          agentId: p.id,
                                        }),
                                      )
                                    }
                                  >
                                    ×
                                  </button>
                                </div>
                              </div>

                              {probe && !probe.loading && (
                                <div className="pr-acp-sessions-sub">
                                  {probe.error ? (
                                    <div className="pr-agent-empty">{probe.error}</div>
                                  ) : !probe.supportsList ? (
                                    <div className="pr-agent-empty">
                                      Endpoint does not advertise saved sessions
                                      (<code>session/list</code>).
                                    </div>
                                  ) : !probe.sessions?.length ? (
                                    <div className="pr-agent-empty">
                                      No saved sessions in this workspace.
                                    </div>
                                  ) : (
                                    probe.sessions.slice(0, 10).map((s) => (
                                      <button
                                        key={s.sessionId}
                                        type="button"
                                        className="pr-agent-item"
                                        disabled={local.isBusy("agent")}
                                        onClick={() => {
                                          void runHostProcedure(local, "agent", () =>
                                            host.call({
                                              command: "connectAcp",
                                              agentId: p.id,
                                              sessionId: s.sessionId,
                                            }),
                                          ).then((res) => {
                                            if (res !== undefined) setMenuOpen(false);
                                          });
                                        }}
                                      >
                                        <span className="pr-agent-item-title">
                                          {s.title || s.sessionId}
                                        </span>
                                      </button>
                                    ))
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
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

        {bannerError && (
          <div className="pr-error-banner" role="alert">
            <span className="pr-error-banner-text">{bannerError}</span>
            {local.statusError && (
              <button
                type="button"
                className="pr-dismiss-btn"
                onClick={() => reviewActions.setError(local, null)}
                aria-label="Dismiss error"
              >
                ×
              </button>
            )}
          </div>
        )}
      </div>
    );
  },
);
