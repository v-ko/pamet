/**
 * Typed Host <-> Webview message protocol.
 *
 * Replaces raw HTML push strings with:
 * 1. SivKit Store sync frames (Snapshot + incremental DeltaData)
 * 2. Request/reply command RPC from Webview -> Host
 */

import type { DeltaData } from "sivkit/model/Delta";
import type { AcpAgentPreset, SelectionQuote } from "./types";

/** Serialized entity record in a full store snapshot. */
export interface SerializedEntityRecord {
  typeName: string;
  data: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Host -> Webview Messages
// ---------------------------------------------------------------------------

export interface StoreSnapshotMessage {
  type: "store.snapshot";
  session: string;
  seq: number;
  entities: SerializedEntityRecord[];
}

export interface StoreDeltaMessage {
  type: "store.delta";
  session: string;
  prevSeq: number;
  seq: number;
  delta: DeltaData;
}

export interface CommandReplyMessage {
  type: "reply";
  call: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export type HostToWebviewMessage =
  | StoreSnapshotMessage
  | StoreDeltaMessage
  | CommandReplyMessage;

// ---------------------------------------------------------------------------
// Webview -> Host Messages
// ---------------------------------------------------------------------------

export type WebviewCommandPayload =
  | { command: "ready" }
  | { command: "acceptSuggestion"; id: string; baseHash: string }
  | { command: "declineSuggestions"; ids: string[] }
  | { command: "undo" }
  | { command: "redo" }
  | {
      command: "sendPrompt";
      id: string;
      text?: string;
      selection?: SelectionQuote;
      selectedSuggestionId?: string;
      declinedIds?: string[];
    }
  | { command: "cancelPrompt"; id?: string }
  | { command: "openDocument" }
  | { command: "setPinned"; pinned: boolean }
  | { command: "approveBlock"; blockId: string; fingerprint: string }
  | { command: "unapproveBlock"; blockId: string }
  | { command: "openBlockSource"; blockId: string; targetId: string }
  | { command: "openBlockDiff"; blockId: string; targetId: string }
  | {
      command: "openBlockLine";
      blockId: string;
      side: "old" | "new";
      line: number;
    }
  | { command: "openLink"; href: string }
  | { command: "connectAcp"; agentId: string; sessionId?: string }
  | { command: "disconnectAcp" }
  | { command: "listAcpSessions"; agentId: string }
  | { command: "saveAcpEndpoint"; endpoint: AcpAgentPreset }
  | { command: "removeAcpEndpoint"; agentId: string }
  | { command: "attachT3Thread"; threadId: string }
  | { command: "detachT3Thread" }
  | { command: "openT3Thread"; threadId?: string }
  | { command: "dismissLastAgentHint" }
  | { command: "copyReconnectPrompt" }
  | {
      command: "resolvePermission";
      requestId: string;
      optionId: string | null;
    };

export interface WebviewCommandMessage {
  type: "command";
  call: number;
  payload: WebviewCommandPayload;
}

export type WebviewToHostMessage = WebviewCommandMessage;

export function isWebviewCommandMessage(
  value: unknown,
): value is WebviewCommandMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec.type !== "command") return false;
  if (typeof rec.call !== "number" || !Number.isSafeInteger(rec.call))
    return false;
  const payload = rec.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return false;
  return typeof (payload as Record<string, unknown>).command === "string";
}
