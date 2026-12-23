/**
 * Dual-mode Chat & Comment Pane.
 *
 * - **Chat mode:** Full streaming `@misli/chat-ui` `<ChatThread>` (for native ACP
 *   agents with streaming markdown, collapsible reasoning, tool calls, and
 *   interactive ACP Permission approval cards!).
 * - **Last Reply mode:** Compact Guided-Review-style speech bubble showing only
 *   the latest agent reply/comment.
 * - **Bottom Composer:** Selection quote chip, locally declined suggestion pills
 *   (click × to restore before sending), persistent draft prompt, and
 *   Suggest/Send + Cancel controls.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { ChatThread } from "@misli/chat-ui";
import type { ReviewReplicaStore } from "../store/ReviewReplicaStore";
import type { LocalReviewViewState } from "../store/LocalReviewViewState";
import type { HostClient } from "../store/HostClient";
import {
  reviewActions,
  runHostProcedure,
  sendPromptProcedure,
} from "../store/actions";
import { renderMarkdownToReact } from "./markdownAst";

export interface ChatPaneProps {
  replica: ReviewReplicaStore;
  local: LocalReviewViewState;
  host: HostClient;
}

export const ChatPane: React.FC<ChatPaneProps> = observer(
  ({ replica, local, host }) => {
    const replyRef = useRef<HTMLDivElement | null>(null);
    const session = replica.session;
    const messages = replica.orderedMessages;
    const latestAssistant = replica.latestAssistantMessage;
    const pendingPermissions = replica.pendingPermissions;
    const pendingRequest = session?.pendingRequest ?? null;
    const isT3Attached = Boolean(session?.data.t3_thread_id);
    const isT3Running =
      isT3Attached &&
      (session?.data.t3_status === "running" ||
        session?.data.t3_status === "waiting");
    const isT3Connecting = isT3Attached && session?.data.t3_status === "connecting";
    const isAcpRunning = session?.data.acp_status === "running";
    const isAcpConnecting = session?.data.acp_status === "connecting";
    const isAcpConnected =
      session?.data.acp_status === "ready" ||
      isAcpRunning ||
      isAcpConnecting;
    const isMcpActive =
      session?.data.agent_state === "listening" ||
      session?.data.agent_state === "working";
    // When attached to a T3 thread mid-turn, allow queuing another message alongside Cancel!
    const inputDisabled =
      isAcpRunning ||
      isAcpConnecting ||
      isT3Connecting ||
      Boolean(pendingRequest) ||
      local.isBusy("sendPrompt");
    const canCancel = isAcpRunning || isT3Running || Boolean(pendingRequest);
    const lastAgent = session?.lastAgent ?? null;
    const [copiedReconnect, setCopiedReconnect] = useState(false);

    const showLastAgentHint = Boolean(
      lastAgent &&
        !isT3Attached &&
        !isAcpConnected &&
        !isMcpActive &&
        !session?.data.last_agent_hint_dismissed,
    );

    const chatMessages = useMemo(
      () => messages.map((m) => m.asChatMessage),
      [messages],
    );

    const isDark =
      typeof document !== "undefined" &&
      (document.body.classList.contains("vscode-dark") ||
        document.body.classList.contains("vscode-high-contrast"));

    // Auto-expand when a new ACP permission prompt arrives
    useEffect(() => {
      if (pendingPermissions.length > 0 && local.chatCollapsed) {
        reviewActions.setChatCollapsed(local, false);
        reviewActions.setChatMode(local, "chat");
      }
    }, [pendingPermissions.length, local]);

    // Publish SelectionQuote when user selects text inside the comment reply
    useEffect(() => {
      const onSelectionChange = () => {
        const container = replyRef.current;
        if (!container) return;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        if (!container.contains(range.commonAncestorContainer)) return;
        const text = sel.toString().trim();
        if (!text) return;
        reviewActions.setSelectionQuote(local, {
          text: text.slice(0, 1200),
          source: "agent comment",
          surfaceKind: "chat",
        });
      };
      document.addEventListener("selectionchange", onSelectionChange);
      return () =>
        document.removeEventListener("selectionchange", onSelectionChange);
    }, [local]);

    const handleSend = () => {
      void sendPromptProcedure(host, replica, local);
    };

    const handleCancel = () => {
      void runHostProcedure(local, "cancelPrompt", () =>
        host.call({ command: "cancelPrompt", id: pendingRequest?.id }),
      );
    };

    const sendLabel = isT3Running
      ? "Queue"
      : local.draftPrompt.trim()
        ? "Send"
        : "Suggest";

    return (
      <section className="pr-chat-pane" aria-label="Chat and feedback">
        <div className="pr-chat-header">
          <button
            type="button"
            className="pr-chat-toggle"
            onClick={() => {
              reviewActions.setChatCollapsed(local, !local.chatCollapsed);
              host.saveUiState(local.toPersistedState(session?.data.session_name));
            }}
          >
            <span className="pr-chevron">
              {local.chatCollapsed ? "▸" : "▾"}
            </span>
            <span>Agent Chat</span>
            {messages.length > 0 && (
              <span className="pr-count-badge">{messages.length}</span>
            )}
          </button>

          {!local.chatCollapsed && (
            <div className="pr-chat-mode-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={local.chatMode === "chat"}
                className={`pr-tab-btn${local.chatMode === "chat" ? " active" : ""}`}
                onClick={() => {
                  reviewActions.setChatMode(local, "chat");
                  host.saveUiState(local.toPersistedState(session?.data.session_name));
                }}
              >
                Thread
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={local.chatMode === "last-reply"}
                className={`pr-tab-btn${local.chatMode === "last-reply" ? " active" : ""}`}
                onClick={() => {
                  reviewActions.setChatMode(local, "last-reply");
                  host.saveUiState(local.toPersistedState(session?.data.session_name));
                }}
              >
                Last reply
              </button>
            </div>
          )}
        </div>

        {!local.chatCollapsed && (
          <div ref={replyRef} className="pr-chat-body">
              {showLastAgentHint && lastAgent && (
                <div className="pr-last-agent-banner">
                  <span className="pr-last-agent-text">
                    {lastAgent.kind === "acp" && (
                      <>
                        Continue with ACP agent:{" "}
                        <strong>{lastAgent.label}</strong>
                      </>
                    )}
                    {lastAgent.kind === "t3" && (
                      <>
                        Last T3 thread: <strong>{lastAgent.label}</strong>
                      </>
                    )}
                    {(lastAgent.kind === "mcp" ||
                      lastAgent.kind === "vscode-lm") && (
                      <>
                        Last connected: <strong>{lastAgent.label}</strong>
                        {lastAgent.version ? ` v${lastAgent.version}` : ""} —
                        poke it to reconnect via MCP
                      </>
                    )}
                  </span>
                  <div className="pr-btn-group">
                    {lastAgent.kind === "acp" && lastAgent.agentId && (
                      <button
                        type="button"
                        className="pr-btn pr-btn-primary pr-btn-sm"
                        disabled={local.isBusy("agent")}
                        onClick={() =>
                          void runHostProcedure(local, "agent", () =>
                            host.call({
                              command: "connectAcp",
                              agentId: lastAgent.agentId!,
                              ...(lastAgent.sessionId && {
                                sessionId: lastAgent.sessionId,
                              }),
                            }),
                          )
                        }
                      >
                        Resume
                      </button>
                    )}
                    {lastAgent.kind === "t3" && lastAgent.threadId && (
                      <button
                        type="button"
                        className="pr-btn pr-btn-primary pr-btn-sm"
                        disabled={
                          !session?.data.t3_connected || local.isBusy("agent")
                        }
                        onClick={() =>
                          void runHostProcedure(local, "agent", () =>
                            host.call({
                              command: "attachT3Thread",
                              threadId: lastAgent.threadId!,
                            }),
                          )
                        }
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
                              setCopiedReconnect(true);
                              setTimeout(() => setCopiedReconnect(false), 1800);
                            });
                        }}
                      >
                        {copiedReconnect ? "Copied" : "Copy prompt"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="pr-btn pr-btn-ghost pr-btn-sm"
                      onClick={() =>
                        void host.call({ command: "dismissLastAgentHint" })
                      }
                      aria-label="Dismiss last agent reminder"
                    >
                      ×
                    </button>
                  </div>
                </div>
              )}

              {pendingPermissions.map((perm) => (
                <div key={perm.data.id} className="pr-permission-card">
                  <div className="pr-permission-title">
                    Permission required: <strong>{perm.data.title}</strong>
                  </div>
                  <div className="pr-permission-actions">
                    {perm.options.map((opt) => (
                      <button
                        key={opt.optionId}
                        type="button"
                        className={`pr-btn pr-btn-sm ${
                          opt.kind.startsWith("allow")
                            ? "pr-btn-primary"
                            : "pr-btn-ghost"
                        }`}
                        onClick={() =>
                          void host.call({
                            command: "resolvePermission",
                            requestId: perm.data.id,
                            optionId: opt.optionId,
                          })
                        }
                      >
                        {opt.name}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="pr-btn pr-btn-ghost pr-btn-sm"
                      onClick={() =>
                        void host.call({
                          command: "resolvePermission",
                          requestId: perm.data.id,
                          optionId: null,
                        })
                      }
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ))}

              {local.chatMode === "chat" ? (
                chatMessages.length > 0 ? (
                  <ChatThread
                    messages={chatMessages}
                    theme={isDark ? "dark" : "light"}
                    autoScroll={true}
                    isRunning={isAcpRunning || isT3Running}
                    showComposer={false}
                    canPrompt={false}
                    canCancel={false}
                  />
                ) : (
                  <div className="pr-chat-empty">
                    Attach a local T3 Code thread or configure an ACP endpoint
                    above (zero polling), or send feedback to an external MCP
                    agent.
                  </div>
                )
              ) : latestAssistant ? (
                <div className="pr-last-reply-bubble">
                  {renderMarkdownToReact(latestAssistant.plainMarkdown, {
                    onOpenLink: (href) =>
                      void host.call({ command: "openLink", href }),
                  })}
                </div>
              ) : (
                <div className="pr-chat-empty">No agent reply yet.</div>
              )}
          </div>
        )}

        <div className="pr-composer">
              {(local.selectionQuote ||
                local.selectedSuggestionId ||
                local.declinedIds.length > 0) && (
                <div className="pr-composer-context">
                  {local.selectedSuggestionId && (
                    <span className="pr-context-pill selected">
                      Card {local.selectedSuggestionId}
                      <button
                        type="button"
                        onClick={() =>
                          reviewActions.clearSelectedSuggestion(local)
                        }
                        aria-label="Clear selected card"
                      >
                        ×
                      </button>
                    </span>
                  )}

                  {local.selectionQuote && (
                    <span
                      className="pr-context-pill quote"
                      title={local.selectionQuote.text}
                    >
                      “{local.selectionQuote.text.slice(0, 48)}
                      {local.selectionQuote.text.length > 48 ? "…" : ""}” (
                      {local.selectionQuote.source})
                      <button
                        type="button"
                        onClick={() =>
                          reviewActions.setSelectionQuote(local, null)
                        }
                        aria-label="Clear selection quote"
                      >
                        ×
                      </button>
                    </span>
                  )}

                  {local.declinedIds.map((id) => (
                    <span key={id} className="pr-context-pill declined">
                      {id} declined
                      <button
                        type="button"
                        title={`Restore ${id}`}
                        onClick={() => reviewActions.restoreDeclined(local, id)}
                        aria-label={`Restore ${id}`}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="pr-composer-row">
                <textarea
                  className="pr-prompt-input"
                  rows={2}
                  value={local.draftPrompt}
                  disabled={inputDisabled}
                  placeholder={
                    isT3Attached
                      ? isT3Running
                        ? "Queue next message for T3 thread (Enter to queue)…"
                        : "Message T3 thread (Enter to send, Shift+Enter for newline)…"
                      : session?.data.acp_status === "ready"
                        ? "Message ACP agent (Enter to send, Shift+Enter for newline)…"
                        : "Ask for suggestions or send feedback (Enter to send)…"
                  }
                  onChange={(e) => {
                    reviewActions.setDraftPrompt(local, e.target.value);
                    host.saveUiState(local.toPersistedState(session?.data.session_name));
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      if (!inputDisabled) handleSend();
                    }
                  }}
                />
                <div className="pr-composer-btns">
                  {(!inputDisabled || isT3Running) && (
                    <button
                      type="button"
                      className="pr-btn pr-btn-primary pr-btn-sm"
                      disabled={inputDisabled}
                      onClick={handleSend}
                    >
                      {sendLabel}
                    </button>
                  )}
                  {canCancel && (
                    <button
                      type="button"
                      className="pr-btn pr-btn-danger pr-btn-sm"
                      onClick={handleCancel}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            </div>
      </section>
    );
  },
);
