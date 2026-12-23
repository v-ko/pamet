/**
 * Shared value types used across host, webview, and future Pamet Markdown pages.
 */

export type AgentState =
  | "away"
  | "listening"
  | "working"
  | "acp-idle"
  | "acp-running"
  | "t3-idle"
  | "t3-running"
  | "t3-waiting";

export type AcpStatus =
  | "disconnected"
  | "connecting"
  | "ready"
  | "running"
  | "error";

export type T3Status =
  | "disconnected"
  | "connecting"
  | "attached"
  | "running"
  | "waiting"
  | "error";

export type StagedStatus = "staged" | "unstaged" | "unverified" | "none";

export type AcpTransportKind = "stdio" | "ws" | "http";

export interface AcpAgentPreset {
  id: string;
  label: string;
  transport?: AcpTransportKind;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  available?: boolean;
}

export interface AcpSessionSummary {
  sessionId: string;
  title?: string | null;
  cwd?: string | null;
  updatedAt?: string | null;
}

export interface T3ThreadSummary {
  threadId: string;
  title: string;
  status: string;
  isRunning: boolean;
  isWaiting: boolean;
  branch?: string | null;
  worktreePath?: string | null;
  projectId?: string | null;
  workspaceMatch?: boolean;
  updatedAt?: string | null;
}

export type LastAgentKind = "acp" | "t3" | "mcp" | "vscode-lm";

export interface LastAgentRecord {
  kind: LastAgentKind;
  label: string;
  version?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  threadId?: string | null;
  lastSeenAt: string;
}

export interface SelectionQuote {
  text: string;
  source: string;
  surfaceKind?: "markdown" | "suggestion" | "chat" | "canvas" | "table";
}

export interface ReaderRequest {
  id: string;
  text?: string;
  selection?: SelectionQuote;
  selected?: string;
  declined?: string[];
}

export interface HighlightedToken {
  text: string;
  color?: string;
  italic?: boolean;
  bold?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

export interface DiffLineView {
  kind: " " | "-" | "+";
  text: string;
  eol: boolean;
  old?: number;
  new?: number;
  tokens?: HighlightedToken[];
}

export interface NavigationTargetView {
  id: string;
  old?: [number, number];
  next?: [number, number];
  workingLine: number;
  label?: string;
}

export interface DiffHunkView {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  symbolLabel?: string;
  target?: NavigationTargetView;
  lines: DiffLineView[];
}

export interface LocalHtmlEmbedInfo {
  id: string;
  src: string;
  title: string;
  height?: number;
  content?: string;
  baseUri?: string;
  error?: string;
}

export interface LocalAssetMap {
  /** Relative or raw markdown image src -> resolved webview URI (or null if unavailable). */
  images: Record<string, string | null>;
  /** Keyed by canonical review-html fence index or src -> embed descriptor. */
  embeds: Record<string, LocalHtmlEmbedInfo>;
}

export interface PermissionOptionView {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface SuggestionSummaryEvent {
  id: string;
  operation?: string;
  kind?: string;
  from?: unknown;
  to?: unknown;
  anchor?: unknown;
  place?: string;
  replacement?: string;
  note?: string;
}

export type SessionEvent =
  | { type: "suggestion.accepted"; id: string }
  | { type: "suggestion.declined"; suggestion: SuggestionSummaryEvent }
  | { type: "anchor.ambiguous"; id: string; field: string; matches: number }
  | { type: "anchor.broken"; id: string; problems: string[] }
  | {
      type: "blocks.outdated";
      blocks: { id: string; file: string; problems: string[] }[];
    }
  | {
      type: "reader.request";
      text?: string;
      selection?: { text: string; source: string };
      selected?: string;
    };

/** Structurally compatible with `@misli/chat-ui` `ChatPart`. */
export type ChatPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool-call";
      toolCallId?: string;
      toolName: string;
      argsText?: string;
      result?: string;
      isError?: boolean;
      status?: "running" | "complete" | "error";
    }
  | {
      type: "image";
      src: string;
      mime?: string;
      alt?: string;
      width?: number;
      height?: number;
    };
