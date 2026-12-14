/**
 * First-class ACP (Agent Client Protocol) Client Manager over stdio.
 *
 * Replaces fragile MCP polling (`waitForFeedback`) with direct, push-based
 * bidirectional agent sessions:
 * - Spawns any ACP-compliant agent subprocess (`opencode acp`, `vii-acp`,
 *   `claude-code-acp`, `codex-acp`, or custom command) over stdio NDJSON.
 * - Passes our local Streamable HTTP MCP server URL inside `session/new`'s
 *   `mcpServers` array so the agent immediately has direct access to all
 *   `guidedReview_*` tools.
 * - Pushes reader feedback, pending session events (accepted/declined/broken),
 *   and text selection quotes straight into `session/prompt` (zero polling!).
 * - Streams `session/update` notifications (`agent_message_chunk`,
 *   `agent_thought_chunk`, `tool_call`, `tool_call_update`) into callback hooks
 *   that project directly into SivKit `ChatMessageEntity`s.
 * - Routes `session/request_permission` to interactive UI permission cards and
 *   supports `session/cancel` and workspace-bounded `fs/read_text_file`.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import WebSocket from "ws";
import * as acp from "@agentclientprotocol/sdk";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import type {
  AcpAgentPreset,
  AcpSessionSummary,
  AcpStatus,
  PermissionOptionView,
  SessionEvent,
} from "@shared/model/types";
import { contained, MAX_TEXT_BYTES } from "../git";
import { inferAcpTransport } from "./presets";

export interface AcpStreamCallbacks {
  onStatusChange(status: AcpStatus, error?: string | null): void;
  onSessionReady(sessionId: string): void;
  onUserTextChunk?(text: string): void;
  onAssistantTextChunk(text: string): void;
  onAssistantThoughtChunk(text: string): void;
  onToolCall(update: {
    toolCallId: string;
    toolName?: string;
    argsText?: string;
    result?: string;
    status: "running" | "complete" | "error";
    isError?: boolean;
  }): void;
  onPermissionRequest(req: {
    requestId: string;
    title: string;
    toolKind: string;
    rawInput: unknown;
    options: PermissionOptionView[];
  }): void;
  onPermissionResolved(
    requestId: string,
    status: "resolved" | "cancelled",
  ): void;
  onTurnComplete(stopReason: string): void;
}

export interface AcpConnectOptions {
  preset: AcpAgentPreset;
  cwd: string;
  mcpUrl?: string | null;
  reviewSessionName: string;
  documentPath: string;
  /** Optional existing ACP sessionId to attach/resume via `session/load`. */
  sessionId?: string;
  callbacks: AcpStreamCallbacks;
  /** Optional pre-built in-process AgentApp or custom Stream (used in tests). */
  customTarget?: acp.Stream | acp.AgentApp;
}

interface PendingPermission {
  resolve: (response: acp.RequestPermissionResponse) => void;
}

function extractTextFromContent(content: unknown): string {
  if (!content || typeof content !== "object") return "";
  const rec = content as Record<string, unknown>;
  if (rec.type === "text" && typeof rec.text === "string") return rec.text;
  if (Array.isArray(content)) {
    return content.map(extractTextFromContent).filter(Boolean).join("\n");
  }
  if (rec.content && typeof rec.content === "object") {
    return extractTextFromContent(rec.content);
  }
  return "";
}

function mapToolStatus(
  status: string | null | undefined,
): "running" | "complete" | "error" {
  if (status === "completed") return "complete";
  if (status === "failed") return "error";
  return "running";
}

export function formatReviewPromptForAcp(input: {
  sessionName: string;
  documentPath: string;
  events: readonly SessionEvent[];
  userText?: string;
  isFirstTurn: boolean;
}): string {
  const lines: string[] = [];
  if (input.isFirstTurn) {
    lines.push(
      `[Pamet Guided Review Context]`,
      `Session: ${input.sessionName}`,
      `Document: ${input.documentPath}`,
      `Use the guidedReview_* MCP tools (addSuggestions, moveSuggestions, removeSuggestions, listSuggestions, captureCodeChanges, addComment) to propose edits directly to this session. Do NOT call guidedReview_waitForFeedback — the reader's next message will be sent to you directly here.`,
      ``,
    );
  }

  const nonRequestEvents = input.events.filter(
    (e) => e.type !== "reader.request",
  );
  const requestEvent = input.events.find((e) => e.type === "reader.request");

  if (nonRequestEvents.length > 0) {
    lines.push(`[Review Events Since Last Turn]`);
    for (const ev of nonRequestEvents) {
      if (ev.type === "suggestion.accepted") {
        lines.push(`- Accepted suggestion ${ev.id}`);
      } else if (ev.type === "suggestion.declined") {
        lines.push(
          `- Declined suggestion ${ev.suggestion.id} (${ev.suggestion.operation ?? "replace"})`,
        );
      } else if (ev.type === "anchor.broken") {
        lines.push(
          `- Broken anchor on ${ev.id}: ${ev.problems.join("; ")}`,
        );
      } else if (ev.type === "anchor.ambiguous") {
        lines.push(
          `- Ambiguous anchor ${ev.field} on ${ev.id} (${ev.matches} matches)`,
        );
      } else if (ev.type === "blocks.outdated") {
        const names = ev.blocks.map((b) => `${b.id} (${b.file})`).join(", ");
        lines.push(`- Outdated review-diff blocks: ${names}`);
      }
    }
    lines.push(``);
  }

  if (requestEvent && requestEvent.type === "reader.request") {
    if (requestEvent.selected) {
      lines.push(`[Selected Suggestion Card: ${requestEvent.selected}]`);
    }
    if (requestEvent.selection) {
      lines.push(
        `[Quoted Selection from ${requestEvent.selection.source}]`,
        `> ${requestEvent.selection.text.replace(/\n/g, "\n> ")}`,
        ``,
      );
    }
  }

  const text = (input.userText ?? "").trim();
  if (text) {
    lines.push(text);
  } else if (nonRequestEvents.length > 0) {
    lines.push(
      `Please review the events above and continue guiding the review (add the next set of suggestions or reply).`,
    );
  } else {
    lines.push(`Please continue the guided review.`);
  }

  return lines.join("\n").trim();
}

export class AcpClientSession {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private connection: acp.ClientConnection | null = null;
  private acpSessionId: string | null = null;
  private status: AcpStatus = "disconnected";
  private closed = false;
  private turnCount = 0;
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private permissionSeq = 0;
  private readonly connectionEpoch = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  private stderrTail = "";

  constructor(private readonly opts: AcpConnectOptions) {}

  get currentStatus(): AcpStatus {
    return this.status;
  }

  get sessionId(): string | null {
    return this.acpSessionId;
  }

  private setStatus(status: AcpStatus, error?: string | null): void {
    this.status = status;
    this.opts.callbacks.onStatusChange(status, error ?? null);
  }

  private terminateWithError(message: string): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelAllPendingPermissions();
    this.cleanupResources();
    this.setStatus("error", message);
  }

  private cleanupResources(): void {
    try {
      this.connection?.close();
    } catch {
      // ignore
    }
    this.connection = null;
    this.acpSessionId = null;
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }

  async connect(): Promise<string> {
    this.closed = false;
    this.setStatus("connecting");
    try {
      const realRoot = await fs.realpath(this.opts.cwd);
      const clientApp = acp
        .client({ name: "pamet-guided-review" })
        .onNotification(acp.methods.client.session.update, ({ params }) => {
          if (!this.closed) this.handleSessionUpdate(params.update);
        })
        .onRequest(
          acp.methods.client.session.requestPermission,
          ({ params }) => {
            return this.handlePermissionRequest(params);
          },
        )
        .onRequest(acp.methods.client.fs.readTextFile, async ({ params }) => {
          const lexicalTarget = path.resolve(realRoot, params.path);
          if (!contained(realRoot, lexicalTarget)) {
            throw acp.RequestError.invalidParams(
              undefined,
              `Read outside workspace root denied: ${params.path}`,
            );
          }
          // Reject symlinks and canonical-path escapes
          let lstat;
          try {
            lstat = await fs.lstat(lexicalTarget);
          } catch {
            throw acp.RequestError.invalidParams(
              undefined,
              `File not found: ${params.path}`,
            );
          }
          if (!lstat.isFile() || lstat.isSymbolicLink()) {
            throw acp.RequestError.invalidParams(
              undefined,
              `Only regular non-symlink files inside workspace can be read: ${params.path}`,
            );
          }
          const realTarget = await fs.realpath(lexicalTarget);
          if (!contained(realRoot, realTarget)) {
            throw acp.RequestError.invalidParams(
              undefined,
              `Read outside workspace root denied: ${params.path}`,
            );
          }
          if (lstat.size > MAX_TEXT_BYTES) {
            throw acp.RequestError.invalidParams(
              undefined,
              `File exceeds 5 MiB limit: ${params.path}`,
            );
          }
          const buf = await fs.readFile(realTarget);
          if (buf.byteLength > MAX_TEXT_BYTES || buf.includes(0)) {
            throw acp.RequestError.invalidParams(
              undefined,
              `Binary or oversized file unsupported: ${params.path}`,
            );
          }
          const raw = new TextDecoder("utf-8", { fatal: true }).decode(buf);
          if (params.line != null || params.limit != null) {
            const lines = raw.split("\n");
            const start = Math.max(0, (params.line ?? 1) - 1);
            const end =
              params.limit != null ? start + params.limit : lines.length;
            return { content: lines.slice(start, end).join("\n") };
          }
          return { content: raw };
        });

      let conn: acp.ClientConnection;
      if (this.opts.customTarget) {
        conn =
          "writable" in this.opts.customTarget
            ? clientApp.connect(this.opts.customTarget)
            : clientApp.connect(this.opts.customTarget);
      } else {
        const transport = inferAcpTransport(this.opts.preset);
        if (transport === "ws") {
          const url = this.opts.preset.url?.trim();
          if (!url) throw new Error("ACP WebSocket endpoint requires a URL.");
          const stream = createWebSocketStream(url, {
            WebSocket: WebSocket as unknown as NonNullable<
              Parameters<typeof createWebSocketStream>[1]
            >["WebSocket"],
            headers: this.opts.preset.headers,
          });
          conn = clientApp.connect(stream);
        } else if (transport === "http") {
          const url = this.opts.preset.url?.trim();
          if (!url) throw new Error("ACP HTTP endpoint requires a URL.");
          const stream = createHttpStream(url, {
            headers: this.opts.preset.headers,
          });
          conn = clientApp.connect(stream);
        } else {
          const command = this.opts.preset.command?.trim();
          if (!command) throw new Error("ACP stdio endpoint requires a command.");
          const proc = spawn(command, this.opts.preset.args ?? [], {
            cwd: realRoot,
            stdio: ["pipe", "pipe", "pipe"],
            env: {
              ...process.env,
              ...(this.opts.preset.env ?? {}),
            },
          });
          this.proc = proc;
          proc.stderr.on("data", (chunk: Buffer) => {
            this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(
              -2000,
            );
          });
          proc.once("exit", (code, signal) => {
            const detail =
              this.stderrTail.trim() ||
              `ACP agent exited (${code ?? signal ?? "unknown"})`;
            this.terminateWithError(detail);
          });
          proc.once("error", (err) => {
            this.terminateWithError(err.message);
          });

          const writable = Writable.toWeb(
            proc.stdin,
          ) as WritableStream<Uint8Array>;
          const readable = Readable.toWeb(
            proc.stdout,
          ) as ReadableStream<Uint8Array>;
          const stream = acp.ndJsonStream(writable, readable);
          conn = clientApp.connect(stream);
        }
      }

      this.connection = conn;

      const initRes = await conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: {
          name: "pamet-guided-review",
          version: "0.1.0",
        },
        clientCapabilities: {
          fs: {
            readTextFile: true,
            writeTextFile: false,
          },
        },
      });

      // Respect advertised ACP agent MCP transport capabilities
      const supportsHttpMcp =
        initRes.agentCapabilities?.mcpCapabilities?.http ?? true;
      const mcpServers: acp.McpServer[] =
        this.opts.mcpUrl && supportsHttpMcp
          ? [
              {
                type: "http",
                name: "guided-review",
                url: this.opts.mcpUrl,
                headers: [],
              },
            ]
          : [];

      const supportsLoadSession = Boolean(
        initRes.agentCapabilities?.loadSession,
      );
      let resolvedSessionId: string | null = null;
      if (this.opts.sessionId && supportsLoadSession) {
        try {
          await conn.agent.request(acp.methods.agent.session.load, {
            sessionId: this.opts.sessionId,
            cwd: realRoot,
            mcpServers,
          });
          resolvedSessionId = this.opts.sessionId;
          // Loaded sessions already have context history
          this.turnCount = 1;
        } catch {
          resolvedSessionId = null;
        }
      }
      if (!resolvedSessionId) {
        const created = await conn.agent.request(acp.methods.agent.session.new, {
          cwd: realRoot,
          mcpServers,
        });
        resolvedSessionId = created.sessionId;
      }

      if (this.closed) {
        throw new Error("ACP connection closed during initialization.");
      }

      this.acpSessionId = resolvedSessionId;
      this.setStatus("ready");
      this.opts.callbacks.onSessionReady(resolvedSessionId);
      return resolvedSessionId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.terminateWithError(msg);
      throw err;
    }
  }

  async sendPrompt(input: {
    events: readonly SessionEvent[];
    userText?: string;
  }): Promise<string> {
    if (this.closed || !this.connection || !this.acpSessionId) {
      throw new Error("ACP session is not connected.");
    }
    if (this.status === "running") {
      throw new Error("ACP agent is already processing a turn.");
    }

    const promptText = formatReviewPromptForAcp({
      sessionName: this.opts.reviewSessionName,
      documentPath: this.opts.documentPath,
      events: input.events,
      userText: input.userText,
      isFirstTurn: this.turnCount === 0,
    });
    this.turnCount++;
    this.setStatus("running");

    try {
      const response = await this.connection.agent.request(
        acp.methods.agent.session.prompt,
        {
          sessionId: this.acpSessionId,
          prompt: [{ type: "text", text: promptText }],
        },
      );
      if (!this.closed) {
        this.setStatus("ready");
        this.opts.callbacks.onTurnComplete(response.stopReason);
      }
      return response.stopReason;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Never revive a dead/closed client back to "ready"!
      if (!this.closed) {
        this.setStatus("ready", msg);
      }
      throw err;
    }
  }

  async cancelTurn(): Promise<void> {
    if (this.closed || !this.connection || !this.acpSessionId) return;
    this.cancelAllPendingPermissions();
    try {
      await this.connection.agent.notify(acp.methods.agent.session.cancel, {
        sessionId: this.acpSessionId,
      });
    } catch {
      // ignore transport errors on cancel
    }
  }

  resolvePermission(requestId: string, optionId: string | null): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return false;
    this.pendingPermissions.delete(requestId);
    if (optionId) {
      pending.resolve({ outcome: { outcome: "selected", optionId } });
      this.opts.callbacks.onPermissionResolved(requestId, "resolved");
    } else {
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.opts.callbacks.onPermissionResolved(requestId, "cancelled");
    }
    return true;
  }

  dispose(): void {
    if (this.closed && this.status === "disconnected") return;
    this.closed = true;
    this.cancelAllPendingPermissions();
    this.cleanupResources();
    this.setStatus("disconnected", null);
  }

  private cancelAllPendingPermissions(): void {
    for (const [id, pending] of this.pendingPermissions) {
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.opts.callbacks.onPermissionResolved(id, "cancelled");
    }
    this.pendingPermissions.clear();
  }

  private handleSessionUpdate(update: acp.SessionUpdate): void {
    if (update.sessionUpdate === "user_message_chunk") {
      const text = extractTextFromContent(update.content);
      if (text) this.opts.callbacks.onUserTextChunk?.(text);
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      const text = extractTextFromContent(update.content);
      if (text) this.opts.callbacks.onAssistantTextChunk(text);
      return;
    }
    if (update.sessionUpdate === "agent_thought_chunk") {
      const text = extractTextFromContent(update.content);
      if (text) this.opts.callbacks.onAssistantThoughtChunk(text);
      return;
    }
    if (update.sessionUpdate === "tool_call") {
      const argsText =
        update.rawInput !== undefined
          ? typeof update.rawInput === "string"
            ? update.rawInput
            : JSON.stringify(update.rawInput, null, 2)
          : undefined;
      const resultText =
        update.rawOutput !== undefined
          ? typeof update.rawOutput === "string"
            ? update.rawOutput
            : JSON.stringify(update.rawOutput, null, 2)
          : extractTextFromContent(update.content) || undefined;
      const status = mapToolStatus(update.status);
      this.opts.callbacks.onToolCall({
        toolCallId: update.toolCallId,
        toolName: update.title ?? update.kind ?? undefined,
        argsText,
        result: resultText,
        status,
        isError: status === "error",
      });
      return;
    }
    if (update.sessionUpdate === "tool_call_update") {
      const argsText =
        update.rawInput !== undefined
          ? typeof update.rawInput === "string"
            ? update.rawInput
            : JSON.stringify(update.rawInput, null, 2)
          : undefined;
      const resultText =
        update.rawOutput !== undefined
          ? typeof update.rawOutput === "string"
            ? update.rawOutput
            : JSON.stringify(update.rawOutput, null, 2)
          : extractTextFromContent(update.content) || undefined;
      const status = mapToolStatus(update.status);
      this.opts.callbacks.onToolCall({
        toolCallId: update.toolCallId,
        toolName: update.title ?? update.kind ?? undefined,
        argsText,
        result: resultText,
        status,
        isError: status === "error",
      });
    }
  }

  private handlePermissionRequest(
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    const requestId = `perm:${this.connectionEpoch}:${++this.permissionSeq}`;
    const options: PermissionOptionView[] = params.options.map((opt) => ({
      optionId: opt.optionId,
      name: opt.name,
      kind: opt.kind,
    }));
    const title = params.toolCall.title ?? params.toolCall.toolCallId ?? "Tool call";
    const toolKind = params.toolCall.kind ?? "other";

    return new Promise<acp.RequestPermissionResponse>((resolve) => {
      this.pendingPermissions.set(requestId, { resolve });
      this.opts.callbacks.onPermissionRequest({
        requestId,
        title,
        toolKind,
        rawInput: params.toolCall.rawInput ?? null,
        options,
      });
    });
  }
}

/**
 * Probes an ACP endpoint (stdio, WS, or HTTP) for saved sessions via `session/list`.
 * Closes the temporary connection cleanly before returning.
 */
export async function probeAcpEndpointSessions(
  preset: AcpAgentPreset,
  cwd: string,
  customTarget?: acp.Stream | acp.AgentApp,
): Promise<{
  supportsList: boolean;
  supportsLoad: boolean;
  sessions: AcpSessionSummary[];
}> {
  const realRoot = await fs.realpath(cwd).catch(() => cwd);
  const clientApp = acp.client({ name: "pamet-guided-review-probe" });
  let proc: ChildProcessWithoutNullStreams | null = null;
  let conn: acp.ClientConnection | null = null;

  try {
    if (customTarget) {
      conn =
        "writable" in customTarget
          ? clientApp.connect(customTarget)
          : clientApp.connect(customTarget);
    } else {
      const transport = inferAcpTransport(preset);
      if (transport === "ws") {
        const url = preset.url?.trim();
        if (!url) throw new Error("ACP WebSocket endpoint requires a URL.");
        conn = clientApp.connect(
          createWebSocketStream(url, {
            WebSocket: WebSocket as unknown as NonNullable<
              Parameters<typeof createWebSocketStream>[1]
            >["WebSocket"],
            headers: preset.headers,
          }),
        );
      } else if (transport === "http") {
        const url = preset.url?.trim();
        if (!url) throw new Error("ACP HTTP endpoint requires a URL.");
        conn = clientApp.connect(
          createHttpStream(url, { headers: preset.headers }),
        );
      } else {
        const command = preset.command?.trim();
        if (!command) throw new Error("ACP stdio endpoint requires a command.");
        proc = spawn(command, preset.args ?? [], {
          cwd: realRoot,
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, ...(preset.env ?? {}) },
        });
        const writable = Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>;
        const readable = Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>;
        conn = clientApp.connect(acp.ndJsonStream(writable, readable));
      }
    }

    const initRes = await conn.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientInfo: { name: "pamet-guided-review", version: "0.1.0" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });

    const supportsLoad = Boolean(initRes.agentCapabilities?.loadSession);
    const supportsList = Boolean(
      initRes.agentCapabilities?.sessionCapabilities?.list,
    );
    if (!supportsList) {
      return { supportsList: false, supportsLoad, sessions: [] };
    }

    const listed = await conn.agent.request(acp.methods.agent.session.list, {
      cwd: realRoot,
    });
    const sessions: AcpSessionSummary[] = (listed.sessions ?? []).map((s) => ({
      sessionId: s.sessionId,
      title: s.title ?? null,
      cwd: s.cwd ?? null,
      updatedAt: s.updatedAt ?? null,
    }));
    return { supportsList: true, supportsLoad, sessions };
  } finally {
    try {
      conn?.close();
    } catch {
      // ignore
    }
    if (proc) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
  }
}
