// @vitest-environment jsdom
import React from "react";
import { isObservable, observable } from "mobx";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { AnchorRegistry } from "@shared/view-bridge/AnchorRegistry";
import { ReviewReplicaStore } from "@webview/store/ReviewReplicaStore";
import { LocalReviewViewState } from "@webview/store/LocalReviewViewState";
import { HostClient } from "@webview/store/HostClient";
import { reviewActions, sendPromptProcedure } from "@webview/store/actions";
import { App } from "@webview/components/App";
import { compileSuggestion } from "@shared/model/suggestions";
import { DOCUMENT_ENTITY_ID, fnv1a64Hex } from "@shared/model/delta";

describe("Declarative Webview UI (SplitLayout + 2D dot + Document + Delta Cards + Chat)", () => {
  it("renders replicated session, toggles delta inspector, handles decline/restore, and exposes the 2D split dot", async () => {
    const replica = new ReviewReplicaStore();
    const local = new LocalReviewViewState({
      documentWidthPct: 60,
      chatHeightPx: 220,
      chatCollapsed: false,
      chatMode: "chat",
    });
    const registry = new AnchorRegistry();
    const callSpy = vi.fn().mockResolvedValue({ ok: true });
    const fakeHost = {
      call: callSpy,
      loadUiState: () => ({}),
      saveUiState: vi.fn(),
      onStoreMessages: vi.fn(),
      dispose: vi.fn(),
    } as unknown as HostClient;

    const docSource = "# Architecture\n\nOriginal architecture paragraph.\n";
    const compiled = compileSuggestion(docSource, {
      operation: "replace",
      kind: "edit",
      from: "Original architecture paragraph.",
      to: "Original architecture paragraph.",
      replacement: "Declarative SivKit architecture paragraph.",
      note: "Reflect SivKit rewrite",
    });

    replica.applySnapshot({
      type: "store.snapshot",
      session: "arch",
      seq: 1,
      entities: [
        {
          typeName: "ReviewSession",
          data: {
            id: "session:arch",
            parent_id: "",
            type_name: "ReviewSession",
            session_name: "arch",
            document_uri: "/workspace/arch.md",
            document_name: "arch.md",
            next_suggestion_number: 2,
            pinned: false,
            agent_state: "acp-idle",
            agent_since: Date.now(),
            acp_agent_id: "opencode",
            acp_agent_label: "OpenCode (ACP)",
            acp_session_id: "sess-1",
            acp_status: "ready",
            acp_error: null,
            acp_presets_json: JSON.stringify([
              { id: "copilot", label: "Copilot CLI", transport: "stdio", command: "copilot", args: ["--acp"], available: true },
            ]),
            t3_connected: true,
            t3_thread_id: null,
            t3_thread_title: null,
            t3_status: "disconnected",
            t3_error: null,
            t3_threads_json: JSON.stringify([
              {
                threadId: "t3-thread-1",
                title: "Architecture review",
                status: "idle",
                isRunning: false,
                isWaiting: false,
                branch: "prototype",
                workspaceMatch: true,
              },
            ]),
            last_agent_json: null,
            last_agent_hint_dismissed: false,
            pending_request_json: null,
            delivered_request_id: null,
            can_undo: false,
            can_redo: false,
            undo_label: null,
            redo_label: null,
          },
        },
        {
          typeName: "DocumentResource",
          data: {
            id: DOCUMENT_ENTITY_ID,
            parent_id: "arch",
            type_name: "DocumentResource",
            uri: "/workspace/arch.md",
            source: docSource,
            content_hash: fnv1a64Hex(docSource),
            revision: 1,
            dirty: false,
            local_assets_json: JSON.stringify({ images: {}, embeds: {} }),
          },
        },
        {
          typeName: "Suggestion",
          data: {
            id: "sugg:s1",
            parent_id: "session:arch",
            type_name: "Suggestion",
            suggestion_id: "s1",
            target_kind: "markdown",
            operation: "replace",
            kind: "edit",
            rank: 1,
            note: "Reflect SivKit rewrite",
            spec_json: JSON.stringify({
              operation: "replace",
              kind: "edit",
              from: "Original architecture paragraph.",
              to: "Original architecture paragraph.",
              replacement: "Declarative SivKit architecture paragraph.",
              note: "Reflect SivKit rewrite",
            }),
            delta_json: JSON.stringify(compiled.delta),
            resolved_json: JSON.stringify(compiled.meta),
            created_at: new Date().toISOString(),
          },
        },
        {
          typeName: "ChatMessage",
          data: {
            id: "msg-1",
            parent_id: "arch",
            type_name: "ChatMessage",
            role: "assistant",
            source: "acp",
            revision: "rev-1",
            rank: 1,
            parts_json: JSON.stringify([
              { type: "text", text: "Ready to review **arch.md**." },
            ]),
            status: "complete",
            created_at: new Date().toISOString(),
          },
        },
      {
        typeName: "UnknownCorruptEntity",
        data: { id: "bad-1", type_name: "DoesNotExist" },
      },
      ],
    });

    render(
      <App
        replica={replica}
        local={local}
        host={fakeHost}
        anchorRegistry={registry}
      />,
    );

    // ProjectedViewState follows Pamet/SivKit convention: plain immutable data via observable.ref
    expect(isObservable(replica.session!.data)).toBe(false);
    expect(isObservable(replica.document!.data)).toBe(false);

    // Document renders declaratively and 2D split intersection dot is mounted
    expect(screen.getByText("Architecture")).toBeTruthy();
    const coveredPara = document.querySelector<HTMLElement>(".pr-covered");
    expect(coveredPara).toBeTruthy();
    // Hovering a suggestion toggles active class in-place without rebuilding the Markdown DOM node
    act(() => reviewActions.setHoveredSuggestion(local, "s1"));
    expect(document.querySelector<HTMLElement>(".pr-covered")).toBe(coveredPara);
    expect(coveredPara?.classList.contains("pr-covered-active")).toBe(true);
    act(() => reviewActions.setHoveredSuggestion(local, null));
    expect(coveredPara?.classList.contains("pr-covered-active")).toBe(false);

    const splitDot = screen.getByLabelText(
      "Resize document width and chat height simultaneously",
    );
    expect(splitDot).toBeTruthy();
    fireEvent.keyDown(splitDot, { key: "ArrowRight" });
    expect(local.documentWidthPct).toBe(62);

    // Collapsing Agent Chat hides the chat body but keeps the prompt composer visible
    fireEvent.click(screen.getByRole("button", { name: /Agent Chat/i }));
    expect(local.chatCollapsed).toBe(true);
    expect(document.querySelector(".pr-chat-body")).toBeNull();
    expect(document.querySelector(".pr-prompt-input")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Agent Chat/i }));
    expect(local.chatCollapsed).toBe(false);
    expect(document.querySelector(".pr-chat-body")).toBeTruthy();

    // Suggestion card renders with note and inspectable reversible delta (Δ)
    expect(screen.getByText("Reflect SivKit rewrite")).toBeTruthy();
    fireEvent.click(screen.getByTitle(/Inspect compiled reversible/i));
    expect(screen.getByText("__doc__@text_edit")).toBeTruthy();

    // Decline hides card into a restorable pill; clicking × restores the card
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(screen.getByText("OK")).toBeTruthy();
    expect(screen.getByText("s1 declined")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Restore s1"));
    expect(screen.getByText("Reflect SivKit rewrite")).toBeTruthy();

    // Accept dispatches RPC to host with exact content hash
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(callSpy).toHaveBeenCalledWith({
      command: "acceptSuggestion",
      id: "s1",
      baseHash: fnv1a64Hex(docSource),
    });

    // Updating a decorated Markdown paragraph must NEVER crash React reconciliation!
    const updatedSource = "# Architecture\n\nDeclarative SivKit architecture paragraph.\n";
    act(() => {
      replica.applySnapshot({
        type: "store.snapshot",
        session: "arch",
        seq: 2,
        entities: [
          {
            typeName: "ReviewSession",
            data: {
              id: "session:arch",
              parent_id: "",
              type_name: "ReviewSession",
              session_name: "arch",
              document_uri: "/workspace/arch.md",
              document_name: "arch.md",
              next_suggestion_number: 2,
              pinned: false,
              agent_state: "acp-idle",
              agent_since: Date.now(),
              acp_agent_id: "opencode",
              acp_agent_label: "OpenCode (ACP)",
              acp_session_id: "sess-1",
              acp_status: "ready",
              acp_error: null,
              acp_presets_json: "[]",
              t3_connected: false,
              t3_thread_id: null,
              t3_thread_title: null,
              t3_status: "disconnected",
              t3_error: null,
              t3_threads_json: "[]",
              last_agent_json: null,
              last_agent_hint_dismissed: false,
              pending_request_json: null,
              delivered_request_id: null,
              can_undo: true,
              can_redo: false,
              undo_label: "Reflect SivKit rewrite",
              redo_label: null,
            },
          },
          {
            typeName: "DocumentResource",
            data: {
              id: DOCUMENT_ENTITY_ID,
              parent_id: "session:arch",
              type_name: "DocumentResource",
              uri: "/workspace/arch.md",
              source: updatedSource,
              content_hash: fnv1a64Hex(updatedSource),
              revision: 2,
              dirty: false,
              local_assets_json: JSON.stringify({ images: {}, embeds: {} }),
            },
          },
        ],
      });
    });
    expect(
      screen.getByText("Declarative SivKit architecture paragraph."),
    ).toBeTruthy();

    // Sending a prompt with a selectionQuote + declined IDs must pass structuredClone
    // (MessagePort.postMessage throws DataCloneError if any MobX Proxy leaks through).
    const posted: unknown[] = [];
    const origAcquire = (globalThis as Record<string, unknown>).acquireVsCodeApi;
    (globalThis as Record<string, unknown>).acquireVsCodeApi = () => ({
      postMessage(msg: unknown) {
        const cloned = structuredClone(msg) as { call: number };
        posted.push(cloned);
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              data: { type: "reply", call: cloned.call, ok: true, result: { ok: true } },
            }),
          );
        });
      },
      getState: () => ({}),
      setState(state: unknown) {
        structuredClone(state);
      },
    });
    try {
      const realHost = new HostClient();
      reviewActions.setDraftPrompt(local, "Tighten this section");
      // Even if a deep MobX observable object leaks into a payload or UI state,
      // HostClient's JSON boundary strips proxies before postMessage / setState.
      const proxyQuote = observable({
        text: "Declarative SivKit architecture",
        source: "document",
        surfaceKind: "markdown" as const,
      });
      reviewActions.setSelectionQuote(local, proxyQuote);
      await sendPromptProcedure(realHost, replica, local);
      expect(posted).toHaveLength(1);
      realHost.saveUiState(observable({ documentWidthPct: 62, chatCollapsed: false }));
      realHost.dispose();
    } finally {
      (globalThis as Record<string, unknown>).acquireVsCodeApi = origAcquire;
    }
  });

  it("renders ACP Resume and MCP poke reminder + Copy prompt banners", async () => {
    const replica = new ReviewReplicaStore();
    const local = new LocalReviewViewState({
      documentWidthPct: 60,
      chatHeightPx: 240,
      chatCollapsed: false,
      chatMode: "chat",
    });
    const registry = new AnchorRegistry();
    const callSpy = vi.fn().mockResolvedValue({ ok: true });
    const fakeHost = {
      call: callSpy,
      loadUiState: () => ({}),
      saveUiState: vi.fn(),
      onStoreMessages: vi.fn(),
      dispose: vi.fn(),
    } as unknown as HostClient;

    const docSource = "# Plan\n\nBody.\n";
    const applySession = (seq: number, overrides: Record<string, unknown>) => {
      replica.applySnapshot({
        type: "store.snapshot",
        session: "plan",
        seq,
        entities: [
          {
            typeName: "ReviewSession",
            data: {
              id: "session:plan",
              parent_id: "",
              type_name: "ReviewSession",
              session_name: "plan",
              document_uri: "/workspace/plan.md",
              document_name: "plan.md",
              next_suggestion_number: 1,
              pinned: false,
              agent_state: "away",
              agent_since: Date.now(),
              acp_agent_id: null,
              acp_agent_label: null,
              acp_session_id: null,
              acp_status: "disconnected",
              acp_error: null,
              acp_presets_json: "[]",
              t3_connected: true,
              t3_thread_id: null,
              t3_thread_title: null,
              t3_status: "disconnected",
              t3_error: null,
              t3_threads_json: "[]",
              last_agent_json: null,
              last_agent_hint_dismissed: false,
              pending_request_json: null,
              delivered_request_id: null,
              can_undo: false,
              can_redo: false,
              undo_label: null,
              redo_label: null,
              ...overrides,
            },
          },
          {
            typeName: "DocumentResource",
            data: {
              id: DOCUMENT_ENTITY_ID,
              parent_id: "session:plan",
              type_name: "DocumentResource",
              uri: "/workspace/plan.md",
              source: docSource,
              content_hash: fnv1a64Hex(docSource),
              revision: 1,
              dirty: false,
              local_assets_json: JSON.stringify({ images: {}, embeds: {} }),
            },
          },
        ],
      });
    };

    // 1. ACP resume banner
    applySession(1, {
      last_agent_json: JSON.stringify({
        kind: "acp",
        label: "Copilot CLI",
        agentId: "copilot",
        sessionId: "sess-42",
        lastSeenAt: new Date().toISOString(),
      }),
    });

    render(
      <App
        replica={replica}
        local={local}
        host={fakeHost}
        anchorRegistry={registry}
      />,
    );

    expect(screen.getByText(/Continue with ACP agent:/i)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    });
    expect(callSpy).toHaveBeenCalledWith({
      command: "connectAcp",
      agentId: "copilot",
      sessionId: "sess-42",
    });

    // 2. External MCP reminder banner + Copy prompt + Dismiss
    act(() => {
      applySession(2, {
        last_agent_json: JSON.stringify({
          kind: "mcp",
          label: "claude-code",
          version: "2.1.0",
          lastSeenAt: new Date().toISOString(),
        }),
      });
    });
    expect(screen.getByText(/claude-code/i)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
    });
    expect(callSpy).toHaveBeenCalledWith({ command: "copyReconnectPrompt" });
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Dismiss last agent reminder"));
    });
    expect(callSpy).toHaveBeenCalledWith({ command: "dismissLastAgentHint" });
  });
});
