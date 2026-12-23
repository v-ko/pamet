/**
 * SivKit `@entityType` domain entities for a Guided Review session.
 *
 * Design principles:
 * - Strictly follows SivKit's schema-on-write invariant: all top-level EntityData fields
 *   are required (no `undefined`, use `T | null`), shallow (<=3 levels; complex payloads
 *   serialized as JSON strings, matching TriageTree's `Suggestion.delta_json`).
 * - Environment-agnostic: used by BOTH the VS Code extension host's authoritative
 *   `InMemoryStore` AND the webview's replica `InMemoryStore` (and reusable directly
 *   inside Pamet's web-app for Markdown pages later).
 */

import { Entity, type EntityData, entityType } from "sivkit/model/Entity";
import type { AcpStatus, AgentState, StagedStatus, T3Status } from "./types";

// ---------------------------------------------------------------------------
// 1. ReviewSession — session root & runtime coordination state
// ---------------------------------------------------------------------------

export interface ReviewSessionData extends EntityData {
  id: string;
  parent_id: string;
  session_name: string;
  document_uri: string;
  document_name: string;
  next_suggestion_number: number;
  pinned: boolean;
  agent_state: AgentState;
  agent_since: number;
  acp_agent_id: string | null;
  acp_agent_label: string | null;
  acp_session_id: string | null;
  acp_status: AcpStatus;
  acp_error: string | null;
  acp_presets_json: string;
  t3_connected: boolean;
  t3_thread_id: string | null;
  t3_thread_title: string | null;
  t3_status: T3Status;
  t3_error: string | null;
  t3_threads_json: string;
  last_agent_json: string | null;
  last_agent_hint_dismissed: boolean;
  pending_request_json: string | null;
  delivered_request_id: string | null;
  can_undo: boolean;
  can_redo: boolean;
  undo_label: string | null;
  redo_label: string | null;
}

@entityType("ReviewSession")
export class ReviewSession extends Entity<ReviewSessionData> {
  get documentUri(): string {
    return this._data.document_uri;
  }
  get documentName(): string {
    return this._data.document_name;
  }
  get pinned(): boolean {
    return this._data.pinned;
  }
  get agentState(): AgentState {
    return this._data.agent_state;
  }
  get acpStatus(): AcpStatus {
    return this._data.acp_status;
  }
}

// ---------------------------------------------------------------------------
// 2. DocumentResource — clean Markdown source + content hash + local assets
// ---------------------------------------------------------------------------

export interface DocumentResourceData extends EntityData {
  id: string;
  parent_id: string;
  uri: string;
  source: string;
  content_hash: string;
  revision: number;
  dirty: boolean;
  local_assets_json: string;
}

@entityType("DocumentResource")
export class DocumentResource extends Entity<DocumentResourceData> {
  get source(): string {
    return this._data.source;
  }
  get contentHash(): string {
    return this._data.content_hash;
  }
  get revision(): number {
    return this._data.revision;
  }
  get dirty(): boolean {
    return this._data.dirty;
  }
}

// ---------------------------------------------------------------------------
// 3. ReviewBlock — live Git diff integration entity (independent revision!)
// ---------------------------------------------------------------------------

export interface ReviewBlockData extends EntityData {
  id: string;
  parent_id: string;
  block_id: string;
  repo: string;
  file: string;
  revision: number;
  fingerprint: string;
  approved: boolean;
  staged_status: StagedStatus;
  invalid_reason: string | null;
  problems_json: string;
  notes_json: string;
  hunks_json: string;
}

@entityType("ReviewBlock")
export class ReviewBlock extends Entity<ReviewBlockData> {
  get blockId(): string {
    return this._data.block_id;
  }
  get file(): string {
    return this._data.file;
  }
  get approved(): boolean {
    return this._data.approved;
  }
  get fingerprint(): string {
    return this._data.fingerprint;
  }
}

// ---------------------------------------------------------------------------
// 4. Suggestion — delta-represented review proposal
// ---------------------------------------------------------------------------

export type SuggestionTargetKind = "markdown" | "canvas" | "table";
export type SuggestionOperationType =
  | "replace"
  | "insert-block"
  | "insert-list-items"
  | "insert-table-rows"
  | "move";
export type SuggestionKindType = "layout" | "edit";

export interface SuggestionData extends EntityData {
  id: string;
  parent_id: string;
  suggestion_id: string;
  target_kind: SuggestionTargetKind;
  operation: SuggestionOperationType;
  kind: SuggestionKindType;
  rank: number;
  note: string;
  /** High-level author spec (anchors, place, replacement) + runtime tracked offsets. */
  spec_json: string;
  /** Compiled reversible `<doc_id>@text_edit` DocumentTextDelta JSON (or null if broken). */
  delta_json: string | null;
  /** Compiled view-layer resolution metadata (target lines, snippets, moved text, problems). */
  resolved_json: string;
  created_at: string;
}

@entityType("Suggestion")
export class Suggestion extends Entity<SuggestionData> {
  get publicId(): string {
    return this._data.suggestion_id;
  }
  get rank(): number {
    return this._data.rank;
  }
  get operation(): SuggestionOperationType {
    return this._data.operation;
  }
  get kind(): SuggestionKindType {
    return this._data.kind;
  }
  get note(): string {
    return this._data.note;
  }
  get deltaJson(): string | null {
    return this._data.delta_json;
  }
}

// ---------------------------------------------------------------------------
// 5. ChatMessageEntity — ordered ACP / MCP comment & chat stream
// ---------------------------------------------------------------------------

export type ChatRole = "user" | "assistant" | "system";
export type ChatSource = "acp" | "t3" | "mcp-comment" | "mcp-request";
export type ChatMessageStatus = "running" | "complete" | "error";

export interface ChatMessageEntityData extends EntityData {
  id: string;
  parent_id: string;
  role: ChatRole;
  source: ChatSource;
  revision: string;
  rank: number;
  /** JSON-serialized `@misli/chat-ui` `ChatPart[]`. */
  parts_json: string;
  status: ChatMessageStatus;
  created_at: string;
}

@entityType("ChatMessage")
export class ChatMessageEntity extends Entity<ChatMessageEntityData> {
  get role(): ChatRole {
    return this._data.role;
  }
  get source(): ChatSource {
    return this._data.source;
  }
  get rank(): number {
    return this._data.rank;
  }
  get revision(): string {
    return this._data.revision;
  }
  get status(): ChatMessageStatus {
    return this._data.status;
  }
}

// ---------------------------------------------------------------------------
// 6. PermissionRequestEntity — live ACP permission approval prompt
// ---------------------------------------------------------------------------

export interface PermissionRequestData extends EntityData {
  id: string;
  parent_id: string;
  title: string;
  tool_kind: string;
  raw_input_json: string;
  options_json: string;
  status: "pending" | "resolved" | "cancelled";
  created_at: string;
}

@entityType("PermissionRequest")
export class PermissionRequestEntity extends Entity<PermissionRequestData> {
  get title(): string {
    return this._data.title;
  }
  get status(): "pending" | "resolved" | "cancelled" {
    return this._data.status;
  }
}

/**
 * Ensures all entity classes are registered in SivKit's entityLibrary when imported.
 */
export function registerReviewEntities(): void {
  void ReviewSession;
  void DocumentResource;
  void ReviewBlock;
  void Suggestion;
  void ChatMessageEntity;
  void PermissionRequestEntity;
}
