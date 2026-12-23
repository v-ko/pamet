/**
 * Pure mappers & delta reducers for T3 Code Orchestration V2 payloads.
 *
 * Mirrors `vii-assistant`'s `t3_mapper.py` + `t3_backend.py` projection logic,
 * projecting directly into Pamet Guided Review's `ChatPart[]`, permission prompts,
 * and `T3ThreadSummary` view models.
 */

import * as path from "node:path";
import type {
  ChatPart,
  PermissionOptionView,
  SessionEvent,
  T3ThreadSummary,
} from "@shared/model/types";
import type { ChatMessageStatus, ChatRole } from "@shared/model/entities";

const RUNNING_STATUSES = new Set([
  "running",
  "starting",
  "preparing",
  "queued",
]);

const TOOL_ITEM_TYPES = new Set([
  "command_execution",
  "dynamic_tool",
  "mcp_tool_call",
  "tool_call",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);

export interface MappedT3ChatMessage {
  id: string;
  role: ChatRole;
  parts: ChatPart[];
  status: ChatMessageStatus;
  createdAt: string;
}

export interface MappedT3Permission {
  requestId: string;
  title: string;
  toolKind: string;
  rawInput: unknown;
  options: PermissionOptionView[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function isSubagentT3Thread(thread: Record<string, unknown>): boolean {
  const id = String(thread.id ?? "");
  if (
    id.startsWith("thread:delegated-task:") ||
    id.startsWith("thread:subagent:")
  ) {
    return true;
  }
  if (thread.relationshipToParent === "subagent") return true;
  if (thread.parentThreadId && thread.relationshipToParent !== "fork") {
    return true;
  }
  const lineage = asRecord(thread.lineage);
  return lineage?.relationshipToParent === "subagent";
}

export function isActiveT3Thread(thread: Record<string, unknown>): boolean {
  if (thread.archivedAt != null || thread.deletedAt != null) return false;
  if (typeof thread.settledAt === "string" && thread.settledAt.trim()) {
    const settledMs = Date.parse(thread.settledAt);
    const unsettledMs =
      typeof thread.unsettledAt === "string" && thread.unsettledAt.trim()
        ? Date.parse(thread.unsettledAt)
        : NaN;
    if (
      !Number.isFinite(unsettledMs) ||
      !Number.isFinite(settledMs) ||
      settledMs >= unsettledMs
    ) {
      return false;
    }
  }
  if (typeof thread.snoozedUntil === "string" && thread.snoozedUntil.trim()) {
    const snoozedUntilMs = Date.parse(thread.snoozedUntil);
    if (!Number.isFinite(snoozedUntilMs) || snoozedUntilMs > Date.now()) {
      return false;
    }
  }
  return true;
}

export function mapT3PendingPermission(
  runtimeRequest: unknown,
): MappedT3Permission | null {
  const req = asRecord(runtimeRequest);
  if (!req) return null;
  const reqId = req.id ?? req.requestId;
  if (!reqId) return null;
  const status = String(req.status ?? "pending").toLowerCase();
  if (!["pending", "waiting", "open", ""].includes(status)) return null;
  const title = String(
    req.title ??
      req.summary ??
      req.message ??
      req.toolName ??
      req.kind ??
      "Permission requested",
  );
  return {
    requestId: String(reqId),
    title,
    toolKind: String(req.kind ?? req.toolName ?? "t3"),
    rawInput: req.input ?? req.arguments ?? req,
    options: [
      { optionId: "accept", name: "Allow", kind: "allow_once" },
      { optionId: "decline", name: "Decline", kind: "reject_once" },
    ],
  };
}

function pathsMatchWorkspace(
  candidate: string | null | undefined,
  workspaceRoots: readonly string[],
): boolean {
  if (!candidate || !workspaceRoots.length) return false;
  const normCand = path.resolve(candidate);
  for (const root of workspaceRoots) {
    const normRoot = path.resolve(root);
    if (
      normCand === normRoot ||
      normCand.startsWith(normRoot + path.sep) ||
      normRoot.startsWith(normCand + path.sep)
    ) {
      return true;
    }
  }
  return false;
}

export function deriveT3ThreadSummary(
  thread: Record<string, unknown>,
  projectRoots: ReadonlyMap<string, string>,
  workspaceRoots: readonly string[],
): T3ThreadSummary {
  const threadId = String(thread.id ?? "");
  const rawStatus = String(thread.status ?? "idle").toLowerCase();
  const hasPending = mapT3PendingPermission(thread.pendingRuntimeRequest) !== null;
  const isRunning = RUNNING_STATUSES.has(rawStatus);
  const isWaiting = hasPending || rawStatus === "waiting";
  const projectId =
    typeof thread.projectId === "string" && thread.projectId.trim()
      ? thread.projectId.trim()
      : null;
  const worktreePath =
    typeof thread.worktreePath === "string" && thread.worktreePath.trim()
      ? thread.worktreePath.trim()
      : null;
  const branch =
    typeof thread.branch === "string" && thread.branch.trim()
      ? thread.branch.trim()
      : null;
  const projectRoot = projectId ? projectRoots.get(projectId) : undefined;
  const workspaceMatch =
    pathsMatchWorkspace(worktreePath, workspaceRoots) ||
    pathsMatchWorkspace(projectRoot, workspaceRoots);
  const updatedAt =
    typeof thread.updatedAt === "string"
      ? thread.updatedAt
      : typeof thread.latestRunCompletedAt === "string"
        ? thread.latestRunCompletedAt
        : typeof thread.createdAt === "string"
          ? thread.createdAt
          : null;

  return {
    threadId,
    title: String(thread.title ?? "New thread"),
    status: rawStatus,
    isRunning,
    isWaiting,
    branch,
    worktreePath,
    projectId,
    workspaceMatch,
    updatedAt,
  };
}

function upsertById(
  items: Record<string, unknown>[],
  entry: Record<string, unknown>,
): void {
  const entryId = entry.id;
  if (!entryId) return;
  const idx = items.findIndex((it) => it && it.id === entryId);
  if (idx >= 0) items[idx] = entry;
  else items.push(entry);
}

function upsertVisibleItem(
  visibleItems: Record<string, unknown>[],
  item: Record<string, unknown>,
): void {
  const itemId = item.id;
  if (!itemId) return;
  let maxPos = -1;
  for (const entry of visibleItems) {
    if (typeof entry.position === "number" && entry.position > maxPos) {
      maxPos = entry.position;
    }
    const existing = asRecord(entry.item);
    if (existing?.id === itemId || entry.sourceItemId === itemId) {
      entry.item = item;
      return;
    }
  }
  visibleItems.push({
    position: maxPos + 1,
    visibility: "local",
    sourceItemId: itemId,
    item,
  });
}

function ensureArray(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown>[] {
  if (!Array.isArray(obj[key])) obj[key] = [];
  return obj[key] as Record<string, unknown>[];
}

export function applyT3ThreadDelta(
  projection: Record<string, unknown>,
  payload: Record<string, unknown>,
): boolean {
  const fullProj = asRecord(payload.projection);
  if (fullProj) {
    for (const k of Object.keys(projection)) delete projection[k];
    Object.assign(projection, fullProj);
    return true;
  }

  const event = asRecord(payload.event) ?? payload;
  let changed = false;

  const evType = String(event.type ?? "");
  const evPayload = asRecord(event.payload);
  if (evPayload) {
    if (evType.startsWith("turn-item.") && evPayload.id) {
      upsertById(ensureArray(projection, "turnItems"), evPayload);
      if (Array.isArray(projection.visibleTurnItems)) {
        upsertVisibleItem(
          projection.visibleTurnItems as Record<string, unknown>[],
          evPayload,
        );
      }
      changed = true;
    } else if (evType.startsWith("run.") && evPayload.id) {
      upsertById(ensureArray(projection, "runs"), evPayload);
      changed = true;
    } else if (evType.startsWith("message.") && evPayload.id) {
      upsertById(ensureArray(projection, "messages"), evPayload);
      changed = true;
    } else if (evType.startsWith("runtime-request.") && evPayload.id) {
      upsertById(ensureArray(projection, "runtimeRequests"), evPayload);
      changed = true;
    } else if (evType === "thread.updated") {
      projection.thread = evPayload;
      changed = true;
    }
  }

  const directRun = asRecord(event.run);
  if (directRun) {
    upsertById(ensureArray(projection, "runs"), directRun);
    changed = true;
  }
  const directTurnItem = asRecord(event.turnItem);
  if (directTurnItem) {
    upsertById(ensureArray(projection, "turnItems"), directTurnItem);
    if (Array.isArray(projection.visibleTurnItems)) {
      upsertVisibleItem(
        projection.visibleTurnItems as Record<string, unknown>[],
        directTurnItem,
      );
    }
    changed = true;
  }
  const directMessage = asRecord(event.message);
  if (directMessage) {
    upsertById(ensureArray(projection, "messages"), directMessage);
    changed = true;
  }

  const deltaSource = evPayload ?? event;
  const deltaText = deltaSource.delta ?? deltaSource.textDelta;
  const targetId =
    deltaSource.itemId ?? deltaSource.turnItemId ?? deltaSource.messageId;
  if (typeof deltaText === "string" && targetId) {
    const targetStr = String(targetId);
    for (const item of ensureArray(projection, "turnItems")) {
      if (
        String(item.id) === targetStr ||
        String(item.messageId) === targetStr
      ) {
        item.text = String(item.text ?? "") + deltaText;
        if (deltaSource.status) item.status = deltaSource.status;
        return true;
      }
    }
    for (const msg of ensureArray(projection, "messages")) {
      if (String(msg.id) === targetStr) {
        msg.text = String(msg.text ?? "") + deltaText;
        return true;
      }
    }
  }

  return changed;
}

function mapToolName(item: Record<string, unknown>): string {
  return String(
    item.toolName ?? item.name ?? item.type ?? item.title ?? "tool",
  );
}

function mapToolArgsText(item: Record<string, unknown>): string {
  const itemType = String(item.type ?? "");
  let raw: unknown;
  if (item.input !== undefined && item.input !== null) {
    raw =
      typeof item.input === "string"
        ? itemType === "command_execution"
          ? { command: item.input }
          : { input: item.input }
        : item.input;
  } else if (item.arguments !== undefined && item.arguments !== null) {
    if (typeof item.arguments === "string") {
      try {
        JSON.parse(item.arguments);
        return item.arguments;
      } catch {
        raw = { arguments: item.arguments };
      }
    } else {
      raw = item.arguments;
    }
  } else if ("fileName" in item) {
    raw = { fileName: item.fileName };
  } else if ("pattern" in item) {
    raw = { pattern: item.pattern };
  } else if ("prompt" in item) {
    raw = { prompt: item.prompt, driver: item.driver };
  } else {
    raw = {};
  }
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

function mapToolResultText(item: Record<string, unknown>): string | undefined {
  for (const key of ["output", "result", "error", "summary"]) {
    const val = item[key];
    if (val !== undefined && val !== null && val !== "") {
      const str = typeof val === "string" ? val : JSON.stringify(val);
      return str.length > 4000 ? `${str.slice(0, 4000)}\n… [truncated]` : str;
    }
  }
  if (item.exitCode !== undefined && item.exitCode !== null) {
    return `exitCode=${String(item.exitCode)}`;
  }
  if (item.fileName && item.status === "completed") {
    return `Updated ${String(item.fileName)}`;
  }
  if (
    item.status === "completed" ||
    item.status === "failed" ||
    item.status === "interrupted"
  ) {
    return String(item.title ?? item.status);
  }
  return undefined;
}

function mapToolStatus(
  item: Record<string, unknown>,
): "running" | "complete" | "error" {
  const val = String(item.status ?? "pending").toLowerCase();
  if (val === "completed" || val === "done" || val === "complete") {
    return "complete";
  }
  if (
    val === "failed" ||
    val === "error" ||
    val === "denied" ||
    val === "declined" ||
    val === "rejected"
  ) {
    return "error";
  }
  return "running";
}

function mapMessageStatus(item: Record<string, unknown>): ChatMessageStatus {
  if (item.streaming === true) return "running";
  const val = String(item.status ?? "complete").toLowerCase();
  if (val === "running" || val === "streaming" || val === "in_progress") {
    return "running";
  }
  if (val === "failed" || val === "error") return "error";
  return "complete";
}

function collectOrderedItems(projection: Record<string, unknown>): {
  ordered: { seq: number; item: Record<string, unknown> }[];
  excludedMessageIds: Set<string>;
} {
  const rawTurnItems = (
    Array.isArray(projection.turnItems) ? projection.turnItems : []
  ).filter((it): it is Record<string, unknown> => asRecord(it) !== null);

  if (Array.isArray(projection.visibleTurnItems)) {
    const byId = new Map<string, { seq: number; item: Record<string, unknown> }>();
    projection.visibleTurnItems.forEach((rawEntry, idx) => {
      const entry = asRecord(rawEntry);
      if (!entry) return;
      const item = asRecord(entry.item);
      if (!item) return;
      const seq = typeof entry.position === "number" ? entry.position : idx;
      const itemId = String(item.id ?? entry.sourceItemId ?? `visible-${idx}`);
      byId.set(itemId, { seq, item });
    });
    const excludedMessageIds = new Set<string>();
    for (const it of rawTurnItems) {
      if (it.messageId && !byId.has(String(it.id ?? ""))) {
        excludedMessageIds.add(String(it.messageId));
      }
    }
    const ordered = [...byId.values()].sort(
      (a, b) =>
        a.seq - b.seq || String(a.item.id ?? "").localeCompare(String(b.item.id ?? "")),
    );
    return { ordered, excludedMessageIds };
  }

  const ordered = rawTurnItems
    .map((item, idx) => ({
      seq: typeof item.ordinal === "number" ? item.ordinal : idx,
      item,
    }))
    .sort(
      (a, b) =>
        a.seq - b.seq || String(a.item.id ?? "").localeCompare(String(b.item.id ?? "")),
    );
  return { ordered, excludedMessageIds: new Set() };
}

/**
 * Projects a T3 thread projection into grouped `@misli/chat-ui` messages
 * (grouping consecutive assistant reasoning/tool-calls/text into one assistant bubble).
 */
export function mapT3ProjectionToChatMessages(
  projection: Record<string, unknown>,
): MappedT3ChatMessage[] {
  const { ordered, excludedMessageIds } = collectOrderedItems(projection);
  const seenMessageIds = new Set<string>(excludedMessageIds);
  const messages: MappedT3ChatMessage[] = [];

  const ensureAssistantBubble = (
    id: string,
    createdAt: string,
  ): MappedT3ChatMessage => {
    const prev = messages.at(-1);
    if (prev && prev.role === "assistant") return prev;
    const bubble: MappedT3ChatMessage = {
      id: `chat:t3-${id}`,
      role: "assistant",
      parts: [],
      status: "complete",
      createdAt,
    };
    messages.push(bubble);
    return bubble;
  };

  for (let idx = 0; idx < ordered.length; idx++) {
    const item = ordered[idx].item;
    const itemId = String(item.id ?? `item-${idx}`);
    const itemType = String(item.type ?? "");
    const createdAt = String(
      item.startedAt ?? item.updatedAt ?? new Date().toISOString(),
    );
    const msgId = item.messageId ? String(item.messageId) : null;

    if (itemType === "user_message") {
      if (msgId) seenMessageIds.add(msgId);
      const text = String(item.text ?? "");
      if (!text.trim()) continue;
      messages.push({
        id: `chat:t3-${itemId}`,
        role: "user",
        parts: [{ type: "text", text }],
        status: mapMessageStatus(item),
        createdAt,
      });
    } else if (itemType === "assistant_message") {
      if (msgId) seenMessageIds.add(msgId);
      const text = String(item.text ?? "");
      const status = mapMessageStatus(item);
      if (!text && status !== "running") continue;
      const bubble = ensureAssistantBubble(itemId, createdAt);
      if (text) bubble.parts.push({ type: "text", text });
      if (status === "running") bubble.status = "running";
      else if (status === "error" && bubble.status !== "running") {
        bubble.status = "error";
      }
    } else if (itemType === "reasoning") {
      const text = String(item.text ?? "");
      if (!text.trim()) continue;
      const bubble = ensureAssistantBubble(itemId, createdAt);
      bubble.parts.push({ type: "reasoning", text });
      if (mapMessageStatus(item) === "running") bubble.status = "running";
    } else if (TOOL_ITEM_TYPES.has(itemType)) {
      const bubble = ensureAssistantBubble(itemId, createdAt);
      const status = mapToolStatus(item);
      const result = mapToolResultText(item);
      const exitCode = item.exitCode;
      const isError =
        status === "error" || (typeof exitCode === "number" && exitCode !== 0);
      bubble.parts.push({
        type: "tool-call",
        toolCallId: itemId,
        toolName: mapToolName(item),
        argsText: mapToolArgsText(item),
        result,
        isError,
        status,
      });
      if (status === "running") bubble.status = "running";
    } else if (itemType === "error") {
      const failure = asRecord(item.failure);
      const errMsg = String(
        failure?.message ?? item.title ?? item.message ?? "Error",
      );
      const bubble = ensureAssistantBubble(itemId, createdAt);
      bubble.parts.push({ type: "text", text: `_Error: ${errMsg}_` });
      bubble.status = "error";
    }
  }

  // Fallback for standalone messages not mirrored in turnItems
  const standalone = Array.isArray(projection.messages)
    ? projection.messages
    : [];
  for (const rawMsg of standalone) {
    const msg = asRecord(rawMsg);
    if (!msg?.id) continue;
    const mid = String(msg.id);
    if (seenMessageIds.has(mid)) continue;
    seenMessageIds.add(mid);
    const text = String(msg.text ?? "");
    if (!text.trim() && !msg.streaming) continue;
    const role: ChatRole =
      msg.role === "user" || msg.role === "system" ? msg.role : "assistant";
    messages.push({
      id: `chat:t3-${mid}`,
      role,
      parts: [{ type: "text", text }],
      status: msg.streaming ? "running" : "complete",
      createdAt: String(msg.createdAt ?? new Date().toISOString()),
    });
  }

  return messages;
}

export function extractT3PendingPermissions(
  projection: Record<string, unknown>,
  shellThread?: Record<string, unknown>,
): MappedT3Permission[] {
  const out: MappedT3Permission[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown) => {
    const mapped = mapT3PendingPermission(raw);
    if (!mapped || seen.has(mapped.requestId)) return;
    seen.add(mapped.requestId);
    out.push(mapped);
  };
  const projThread = asRecord(projection.thread);
  add(projThread?.pendingRuntimeRequest);
  add(shellThread?.pendingRuntimeRequest);
  if (Array.isArray(projection.runtimeRequests)) {
    for (const req of projection.runtimeRequests) add(req);
  }
  return out;
}

export function formatReviewPromptForT3(input: {
  sessionName: string;
  documentPath: string;
  events: readonly SessionEvent[];
  userText?: string;
  includeContextHeader: boolean;
}): string {
  const lines: string[] = [];
  if (input.includeContextHeader) {
    lines.push(
      `[Pamet Guided Review — T3 Thread Attached]`,
      `Session: ${input.sessionName}`,
      `Document: ${input.documentPath}`,
      `Use the guidedReview_* MCP tools (addSuggestions, moveSuggestions, removeSuggestions, listSuggestions, captureCodeChanges, addComment) to respond directly to this session. Do NOT call guidedReview_waitForFeedback — the reader's next message will be sent to this thread automatically.`,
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
        lines.push(`- Broken anchor on ${ev.id}: ${ev.problems.join("; ")}`);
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
