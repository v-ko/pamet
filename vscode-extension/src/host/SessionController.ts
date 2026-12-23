/**
 * Authoritative SivKit-backed host controller for a single Guided Review session.
 *
 * Key invariants enforced:
 * - All SivKit entity IDs are cleanly namespaced (`session:<name>`, `__doc__`,
 *   `block:<id>`, `sugg:<id>`, `chat:<id>`, `perm:<epoch>:<seq>`) so no file name
 *   like `s1.md` or ACP reconnect can ever collide in the store.
 * - Document updates and recompiled suggestions are always committed atomically
 *   in a single SivKit Delta — even when a caller rejects a stale hash!
 * - Accept, Undo, and Redo peek history, strictly verify the document content
 *   hash before writing, fail closed on read/dirty errors, commit history only
 *   after disk write succeeds, and restore sibling anchor snapshots on Undo.
 * - Persistence writes and ACP connect/disconnect transitions are strictly
 *   serialized; stale ACP client callbacks are ignored.
 */

import * as fs from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { InMemoryStore } from "sivkit/storage/domain-store/InMemoryStore";
import { Delta } from "sivkit/model/Delta";
import { Change } from "sivkit/model/Change";
import {
  ChatMessageEntity,
  DocumentResource,
  PermissionRequestEntity,
  registerReviewEntities,
  ReviewBlock,
  ReviewSession,
  Suggestion,
} from "@shared/model/entities";
import {
  applyTextSplices,
  DOCUMENT_ENTITY_ID,
  parseDocumentTextDelta,
  type DocumentTextDelta,
} from "@shared/model/delta";
import {
  diffTextEdits,
  rebaseTrackedAnchors,
  type TextEdit,
} from "@shared/model/anchors";
import {
  checkSuggestion,
  compileSuggestion,
  type ResolvedSuggestionMeta,
  type StoredSuggestionSpec,
  type SuggestionKind,
  type SuggestionOperation,
} from "@shared/model/suggestions";
import type {
  AcpAgentPreset,
  AcpStatus,
  AgentState,
  ChatPart,
  LastAgentRecord,
  LocalAssetMap,
  PermissionOptionView,
  ReaderRequest,
  SessionEvent,
  T3Status,
} from "@shared/model/types";
import type { McpCallContext } from "./mcpServer";
import { SessionEventStream } from "./eventStream";
import { WebviewStoreBridge, type WebviewTransport } from "./WebviewStoreBridge";
import {
  collectLocalAssets,
  navigationTargets,
  parseBlocks,
  resolveBlocks,
  setApproval,
  type ParsedBlock,
  type ResolveBlockContext,
} from "./reviewBlocks";
import { stageCores } from "./spans";
import { git } from "./git";
import { sha256Hex } from "./util";
import { AcpClientSession } from "./acp/AcpClientManager";
import type {
  T3BridgeManager,
  T3ThreadStreamUpdate,
} from "./t3/T3BridgeManager";
import { formatReviewPromptForT3 } from "./t3/t3Projection";

registerReviewEntities();

function cloneWith<T extends { copy(): T; replace(patch: any): void }>(
  entity: T,
  patch: Record<string, unknown>,
): T {
  const next = entity.copy();
  next.replace(patch);
  return next;
}

export function sessionEntityId(sessionName: string): string {
  return `session:${sessionName}`;
}

export function suggestionEntityId(publicId: string): string {
  return `sugg:${publicId}`;
}

interface PersistedSuggestionRecord {
  id: string;
  rank: number;
  spec: StoredSuggestionSpec;
  createdAt?: string;
}

interface PersistedChatRecord {
  id: string;
  role: "user" | "assistant" | "system";
  source: "acp" | "t3" | "mcp-comment" | "mcp-request";
  revision: string;
  rank: number;
  parts: ChatPart[];
  status: "running" | "complete" | "error";
  createdAt: string;
}

interface PersistedSessionFile {
  version?: number;
  nextId: number;
  suggestions: PersistedSuggestionRecord[];
  document?: string;
  documentSnapshot?: string;
  pendingEvents?: SessionEvent[];
  comment?: { revision: string; reply: string };
  chat?: PersistedChatRecord[];
  pinned?: boolean;
  t3ThreadId?: string;
  acpBinding?: { agentId: string; sessionId: string };
  lastAgent?: LastAgentRecord;
}

interface UndoEntry {
  label: string;
  delta: DocumentTextDelta;
  suggestionId: string;
  suggestionSpec: StoredSuggestionSpec;
  suggestionRank: number;
  suggestionCreatedAt: string;
  /** Pre-accept specs snapshot of sibling suggestions so Undo un-breaks overlapping anchors. */
  siblingSpecsBefore: Record<string, StoredSuggestionSpec>;
}

interface FeedbackWaiter {
  resolve: (result: FeedbackResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  includeContent: boolean;
}

export interface FeedbackResult {
  session: string;
  document: string;
  events: SessionEvent[];
  suggestions: SuggestionInventoryItem[];
}

export interface SuggestionInventoryItem {
  id: string;
  operation: SuggestionOperation;
  kind: SuggestionKind;
  from?: unknown;
  to?: unknown;
  anchor?: unknown;
  place?: string;
  note?: string;
  replacement?: string;
  problems: string[];
}

export interface SessionHostHooks {
  isDocumentDirty(documentPath: string): boolean;
  allowedRepo(root: string): Promise<boolean>;
  highlightLines?: ResolveBlockContext["highlight"];
  symbolLocation?: ResolveBlockContext["location"];
  resolveImageUri?(documentPath: string, src: string): Promise<string | null>;
  loadHtmlSource?(
    documentPath: string,
    src: string,
  ): Promise<{ content: string; baseUri: string }>;
  ensureMcpUrlForAcp?(): Promise<string | null>;
  getAcpPresets(): Promise<AcpAgentPreset[]>;
  getWorkspaceCwd(documentPath: string): string;
  getWorkspaceRoots?(): string[];
  t3Bridge?: T3BridgeManager;
  onWatchedFilesChanged?(sessionName: string, files: Set<string>): void;
}

export class SessionController {
  readonly store: InMemoryStore;
  readonly bridge: WebviewStoreBridge;

  private readonly sessionDir: string;
  private readonly storePath: string;
  private readonly scratchDocPath: string;
  private readonly rootEntityId: string;
  private documentPath: string;
  private isExternalDoc: boolean;

  private nextId = 1;
  private nextChatRank = 1;
  private documentText = "";
  private documentSnapshot = "";
  private documentRevision = 0;
  private lastAssets: LocalAssetMap = { images: {}, embeds: {} };
  private pinned = false;
  private latestComment: { revision: string; reply: string } | null = null;

  private readonly eventStream = new SessionEventStream();
  private readonly specs = new Map<string, StoredSuggestionSpec>();
  private readonly blockPositions = new Map<
    string,
    { start: number; size: number }
  >();
  private lastParsedBlocks: ParsedBlock[] = [];
  private readonly blockRevisions = new Map<string, number>();
  private readonly blockContentHashes = new Map<string, string>();

  private readonly undoStack: UndoEntry[] = [];
  private readonly redoStack: UndoEntry[] = [];

  private pendingRequest: ReaderRequest | null = null;
  private deliveredRequestId: string | null = null;
  private readonly waiters = new Map<string, FeedbackWaiter>();
  private agentState: AgentState = "away";
  private agentSince = Date.now();

  private acpSession: AcpClientSession | null = null;
  private acpPreset: AcpAgentPreset | null = null;
  private acpStatus: AcpStatus = "disconnected";
  private acpError: string | null = null;
  private acpPresets: AcpAgentPreset[] = [];
  private acpSavedBinding: { agentId: string; sessionId: string } | null = null;
  private activeAssistantMsgId: string | null = null;
  private activeAssistantParts: ChatPart[] = [];

  private t3ThreadId: string | null = null;
  private t3ThreadTitle: string | null = null;
  private t3Status: T3Status = "disconnected";
  private t3Error: string | null = null;
  private t3UnsubThread: (() => void) | null = null;
  private t3UnsubShell: (() => void) | null = null;
  private t3ContextHeaderSent = false;
  private lastAgent: LastAgentRecord | null = null;
  private lastAgentHintDismissed = false;

  private serial: Promise<unknown> = Promise.resolve();
  private saveQueue: Promise<unknown> = Promise.resolve();
  private acpQueue: Promise<unknown> = Promise.resolve();
  private watcher: FSWatcher | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(
    readonly name: string,
    storageRoot: string,
    externalDocumentPath: string | null,
    private readonly hooks: SessionHostHooks,
  ) {
    this.rootEntityId = sessionEntityId(name);
    this.sessionDir = path.join(storageRoot, name);
    this.storePath = path.join(this.sessionDir, "suggestions.json");
    this.scratchDocPath = path.join(this.sessionDir, "document.md");
    this.isExternalDoc = Boolean(externalDocumentPath);
    this.documentPath = externalDocumentPath ?? this.scratchDocPath;

    this.store = new InMemoryStore();
    this.bridge = new WebviewStoreBridge(name, this.store);
  }

  get docPath(): string {
    return this.documentPath;
  }

  get isPinned(): boolean {
    return this.pinned;
  }

  get parsedBlocks(): readonly ParsedBlock[] {
    return this.lastParsedBlocks;
  }

  attachWebview(transport: WebviewTransport): () => void {
    const detach = this.bridge.attach(transport);
    this.bridge.sendSnapshot(transport);
    return detach;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.serial.catch(() => {}).then(fn);
    this.serial = task;
    return task;
  }

  private enqueueAcp<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.acpQueue.catch(() => {}).then(fn);
    this.acpQueue = task;
    return task;
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.sessionDir, { recursive: true });
    this.acpPresets = await this.hooks.getAcpPresets();

    let persisted: PersistedSessionFile | null = null;
    try {
      const raw = await fs.readFile(this.storePath, "utf8");
      persisted = JSON.parse(raw) as PersistedSessionFile;
    } catch {
      persisted = null;
    }

    if (persisted?.document && !this.isExternalDoc) {
      this.documentPath = persisted.document;
      this.isExternalDoc = true;
    }

    if (!this.isExternalDoc) {
      try {
        await fs.access(this.scratchDocPath);
      } catch {
        await fs.writeFile(this.scratchDocPath, "", "utf8");
      }
    }

    this.documentText = await fs.readFile(this.documentPath, "utf8");

    this.nextId = Math.max(1, persisted?.nextId ?? 1);
    this.pinned = Boolean(persisted?.pinned);
    this.acpSavedBinding = persisted?.acpBinding ?? null;
    this.lastAgent = persisted?.lastAgent ?? null;
    if (!this.lastAgent && persisted?.t3ThreadId) {
      const summary = this.hooks.t3Bridge?.getThreadSummary(
        persisted.t3ThreadId,
        this.workspaceRoots(),
      );
      this.lastAgent = {
        kind: "t3",
        label: summary?.title ?? persisted.t3ThreadId,
        threadId: persisted.t3ThreadId,
        lastSeenAt: new Date().toISOString(),
      };
    } else if (!this.lastAgent && persisted?.acpBinding) {
      const presetLabel =
        this.acpPresets.find((p) => p.id === persisted!.acpBinding!.agentId)
          ?.label ?? persisted.acpBinding.agentId;
      this.lastAgent = {
        kind: "acp",
        label: presetLabel,
        agentId: persisted.acpBinding.agentId,
        sessionId: persisted.acpBinding.sessionId,
        lastSeenAt: new Date().toISOString(),
      };
    }
    this.documentSnapshot = persisted?.documentSnapshot ?? this.documentText;
    if (persisted?.pendingEvents?.length) {
      for (const ev of persisted.pendingEvents) this.eventStream.push(ev);
    }
    if (persisted?.comment?.reply) {
      this.latestComment = {
        revision: persisted.comment.revision || crypto.randomUUID(),
        reply: persisted.comment.reply,
      };
    }

    const changes: Change[] = [];
    changes.push(Change.create(this.buildSessionEntity()));
    changes.push(Change.create(this.buildDocumentEntity(this.lastAssets)));

    if (persisted?.chat?.length) {
      const seenChatIds = new Set<string>();
      for (const msg of persisted.chat) {
        if (msg.source === "t3") continue;
        this.nextChatRank = Math.max(this.nextChatRank, msg.rank + 1);
        const id = msg.id.startsWith("chat:") ? msg.id : `chat:${msg.id}`;
        if (seenChatIds.has(id)) continue;
        seenChatIds.add(id);
        changes.push(
          Change.create(
            new ChatMessageEntity({
              id,
              parent_id: this.rootEntityId,
              role: msg.role,
              source: msg.source,
              revision: msg.revision,
              rank: msg.rank,
              parts_json: JSON.stringify(msg.parts),
              status: msg.status === "running" ? "complete" : msg.status,
              created_at: msg.createdAt,
            }),
          ),
        );
      }
    } else if (this.latestComment) {
      changes.push(
        Change.create(
          new ChatMessageEntity({
            id: `chat:comment-${this.latestComment.revision}`,
            parent_id: this.rootEntityId,
            role: "assistant",
            source: "mcp-comment",
            revision: this.latestComment.revision,
            rank: this.nextChatRank++,
            parts_json: JSON.stringify([
              { type: "text", text: this.latestComment.reply },
            ]),
            status: "complete",
            created_at: new Date().toISOString(),
          }),
        ),
      );
    }

    const rawSuggestions = (persisted?.suggestions ?? []) as Array<
      PersistedSuggestionRecord | (StoredSuggestionSpec & { id: string })
    >;
    const docChangedSinceSnapshot = this.documentText !== this.documentSnapshot;
    const externalEdits = docChangedSinceSnapshot
      ? diffTextEdits(this.documentSnapshot, this.documentText)
      : [];

    const seenSuggestionIds = new Set<string>();
    rawSuggestions.forEach((raw, idx) => {
      const publicId = raw.id;
      if (!publicId || seenSuggestionIds.has(publicId)) return;
      seenSuggestionIds.add(publicId);
      const spec: StoredSuggestionSpec =
        "spec" in raw && raw.spec
          ? structuredClone(raw.spec)
          : structuredClone(raw as StoredSuggestionSpec);
      const rank =
        "rank" in raw && typeof raw.rank === "number" ? raw.rank : idx + 1;
      const createdAt =
        "createdAt" in raw && typeof raw.createdAt === "string"
          ? raw.createdAt
          : new Date().toISOString();

      if (docChangedSinceSnapshot && spec.tracked) {
        spec.tracked = rebaseTrackedAnchors(
          spec.tracked,
          externalEdits,
          this.documentText,
        );
      }
      this.specs.set(publicId, spec);
      changes.push(
        Change.create(
          this.buildSuggestionEntity(publicId, spec, rank, createdAt),
        ),
      );
    });
    this.documentSnapshot = this.documentText;

    this.store.applyDelta(Delta.fromChanges(changes));
    await this.refreshBlocksAndAssets();
    await this.savePersisted();
    this.startWatching();

    if (this.hooks.t3Bridge) {
      this.t3UnsubShell = this.hooks.t3Bridge.onStateChange(() => {
        if (this.disposed) return;
        if (this.t3ThreadId) {
          const summary = this.hooks.t3Bridge?.getThreadSummary(
            this.t3ThreadId,
            this.workspaceRoots(),
          );
          if (summary) {
            this.t3ThreadTitle = summary.title;
            if (
              this.lastAgent?.kind === "t3" &&
              this.lastAgent.threadId === this.t3ThreadId &&
              this.lastAgent.label !== summary.title
            ) {
              this.lastAgent = {
                ...this.lastAgent,
                label: summary.title,
              };
            }
          }
        }
        this.syncSessionEntity();
      });
      if (persisted?.t3ThreadId) {
        this.attachT3ThreadInternal(persisted.t3ThreadId, false);
      }
    }
  }

  private startWatching(): void {
    const dir = path.dirname(this.documentPath);
    const base = path.basename(this.documentPath);
    try {
      this.watcher = watch(dir, (_event, filename) => {
        if (this.disposed) return;
        if (filename && filename !== base) return;
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          this.watchTimer = null;
          void this.syncFromDisk();
        }, 120);
      });
    } catch {
      // Directory watching optional on unusual FS
    }
  }

  async syncFromDisk(): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed) return;
      const changed = await this.syncDocumentTextLocked(false);
      if (changed) {
        await this.refreshBlocksAndAssets();
        await this.savePersisted();
      } else {
        const dirty = this.hooks.isDocumentDirty(this.documentPath);
        const currentDoc = this.store.findOne({ id: DOCUMENT_ENTITY_ID }) as
          | DocumentResource
          | undefined;
        if (currentDoc && currentDoc.dirty !== dirty) {
          this.updateEntity(cloneWith(currentDoc, { dirty }));
        }
      }
    });
  }

  async refreshLiveBlocks(): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed) return;
      await this.refreshBlocksAndAssets();
    });
  }

  // -------------------------------------------------------------------------
  // Suggestion CRUD & Compilation (SivKit delta-represented!)
  // -------------------------------------------------------------------------

  async addSuggestions(
    rawItems: unknown[],
    index = 0,
  ): Promise<{
    added: string[];
    rejected: Array<{ index: number; problems: string[] }>;
  }> {
    return this.enqueue(async () => {
      await this.syncDocumentTextLocked(true);
      const added: string[] = [];
      const rejected: Array<{ index: number; problems: string[] }> = [];
      const validSpecs: Array<{ publicId: string; spec: StoredSuggestionSpec }> =
        [];

      for (let i = 0; i < rawItems.length; i++) {
        const checked = checkSuggestion(rawItems[i]);
        if (!checked.input || checked.problems.length) {
          rejected.push({ index: i, problems: checked.problems });
          continue;
        }
        const compiled = compileSuggestion(
          this.documentText,
          checked.input,
          sha256Hex,
        );
        if (!compiled.delta || compiled.meta.problems.length) {
          rejected.push({ index: i, problems: compiled.meta.problems });
          continue;
        }
        const publicId = `s${this.nextId++}`;
        const spec: StoredSuggestionSpec = {
          ...checked.input,
          tracked: compiled.tracked,
        };
        validSpecs.push({ publicId, spec });
        added.push(publicId);
      }

      if (validSpecs.length) {
        const existing = this.sortedSuggestions();
        const clamped = Math.max(0, Math.min(index, existing.length));
        const orderedPublicIds = [
          ...existing.slice(0, clamped).map((s) => s.publicId),
          ...validSpecs.map((v) => v.publicId),
          ...existing.slice(clamped).map((s) => s.publicId),
        ];

        const changes: Change[] = [];
        const createdAt = new Date().toISOString();
        for (const { publicId, spec } of validSpecs) {
          this.specs.set(publicId, spec);
          const rank = orderedPublicIds.indexOf(publicId) + 1;
          changes.push(
            Change.create(
              this.buildSuggestionEntity(publicId, spec, rank, createdAt),
            ),
          );
        }
        for (const old of existing) {
          const newRank = orderedPublicIds.indexOf(old.publicId) + 1;
          if (old.rank !== newRank) {
            changes.push(Change.update(old, cloneWith(old, { rank: newRank })));
          }
        }
        changes.push(this.sessionUpdateChange());
        this.store.applyDelta(Delta.fromChanges(changes));
        await this.savePersisted();
      }

      return { added, rejected };
    });
  }

  async moveSuggestions(
    ids: string[],
    index: number,
  ): Promise<{ order: string[] }> {
    return this.enqueue(async () => {
      if (!ids.length) throw new Error("ids must be non-empty.");
      const seen = new Set<string>();
      const existing = this.sortedSuggestions();
      const byPublicId = new Map(existing.map((s) => [s.publicId, s]));
      for (const id of ids) {
        if (seen.has(id)) throw new Error(`Duplicate suggestion id: ${id}`);
        seen.add(id);
        if (!byPublicId.has(id)) throw new Error(`Unknown suggestion id: ${id}`);
      }
      const remaining = existing.filter((s) => !seen.has(s.publicId));
      const clamped = Math.max(0, Math.min(index, remaining.length));
      const moved = ids.map((id) => byPublicId.get(id)!);
      const nextOrder = [
        ...remaining.slice(0, clamped),
        ...moved,
        ...remaining.slice(clamped),
      ];

      const changes: Change[] = [];
      nextOrder.forEach((ent, i) => {
        const nextRank = i + 1;
        if (ent.rank !== nextRank) {
          changes.push(Change.update(ent, cloneWith(ent, { rank: nextRank })));
        }
      });
      if (changes.length) {
        this.store.applyDelta(Delta.fromChanges(changes));
        await this.savePersisted();
      }
      return { order: nextOrder.map((s) => s.publicId) };
    });
  }

  async removeSuggestions(
    ids: string[],
  ): Promise<{ removed: string[]; unknown: string[] }> {
    return this.enqueue(async () => {
      const removed: string[] = [];
      const unknown: string[] = [];
      const changes: Change[] = [];
      for (const publicId of ids) {
        const ent = this.findSuggestionByPublicId(publicId);
        if (!ent) {
          unknown.push(publicId);
          continue;
        }
        this.specs.delete(publicId);
        changes.push(Change.delete(ent));
        removed.push(publicId);
      }
      if (changes.length) {
        this.eventStream.clearSuggestionWarnings(removed);
        this.store.applyDelta(Delta.fromChanges(changes));
        await this.savePersisted();
      }
      return { removed, unknown };
    });
  }

  async listSuggestions(
    ids?: string[],
    includeContent = true,
  ): Promise<SuggestionInventoryItem[]> {
    return this.enqueue(async () => {
      await this.syncDocumentTextLocked(true);
      return this.buildSuggestionInventory(ids, includeContent);
    });
  }

  // -------------------------------------------------------------------------
  // Accept, Decline, Undo, Redo (Reversible SivKit text_edit deltas!)
  // -------------------------------------------------------------------------

  async acceptSuggestion(
    publicId: string,
    expectedBaseHash: string,
  ): Promise<void> {
    return this.enqueue(async () => {
      if (!expectedBaseHash) {
        throw new Error("Missing document base hash for acceptSuggestion.");
      }
      if (this.hooks.isDocumentDirty(this.documentPath)) {
        throw new Error(
          "Save unsaved edits in the Markdown editor before accepting suggestions.",
        );
      }
      await this.syncDocumentTextLocked(true);
      const currentHash = sha256Hex(this.documentText);
      if (currentHash !== expectedBaseHash) {
        throw new Error(
          "Document changed while accepting suggestion. Please review the refreshed view.",
        );
      }

      const ent = this.findSuggestionByPublicId(publicId);
      const spec = this.specs.get(publicId);
      if (!ent || !spec) {
        throw new Error(`Suggestion ${publicId} no longer exists.`);
      }

      // Use the stored compiled delta directly (verified against live document!)
      const delta = parseDocumentTextDelta(ent.deltaJson);
      if (!delta || delta.baseHash !== currentHash) {
        throw new Error(
          `Suggestion ${publicId} delta is stale or broken against current document.`,
        );
      }

      const applied = applyTextSplices(this.documentText, delta.forward);

      // Re-verify dirty & on-disk content immediately before writing
      if (this.hooks.isDocumentDirty(this.documentPath)) {
        throw new Error("Editor became dirty before writing.");
      }
      const diskNow = await fs.readFile(this.documentPath, "utf8");
      if (sha256Hex(diskNow) !== currentHash) {
        await this.syncDocumentTextLocked(true);
        throw new Error("Document changed on disk before writing.");
      }
      await fs.writeFile(this.documentPath, applied.document, "utf8");

      // Capture sibling anchor snapshot BEFORE rebasing so Undo can restore overlapping anchors!
      const siblingSpecsBefore: Record<string, StoredSuggestionSpec> = {};
      for (const [sid, sSpec] of this.specs) {
        if (sid !== publicId) siblingSpecsBefore[sid] = structuredClone(sSpec);
      }

      this.undoStack.push({
        label: spec.note || `Accept ${publicId}`,
        delta,
        suggestionId: publicId,
        suggestionSpec: structuredClone(spec),
        suggestionRank: ent.rank,
        suggestionCreatedAt: ent._data.created_at,
        siblingSpecsBefore,
      });
      this.redoStack.length = 0;

      // Commit DocumentResource + deleted Suggestion + rebased siblings atomically in one Delta!
      this.documentText = applied.document;
      this.documentSnapshot = applied.document;
      this.documentRevision++;
      this.specs.delete(publicId);
      this.eventStream.push({ type: "suggestion.accepted", id: publicId });
      this.eventStream.clearSuggestionWarnings([publicId]);

      const changes: Change[] = [
        this.documentUpdateChange(),
        Change.delete(ent),
      ];
      this.collectRebaseChanges(applied.edits, changes);
      changes.push(this.sessionUpdateChange());
      this.store.applyDelta(Delta.fromChanges(changes));

      await this.refreshBlocksAndAssets();
      await this.savePersisted();
    });
  }

  async undo(): Promise<void> {
    return this.enqueue(async () => {
      if (this.hooks.isDocumentDirty(this.documentPath)) {
        throw new Error("Save unsaved editor edits before undoing.");
      }
      await this.syncDocumentTextLocked(true);

      // Peek BEFORE popping so failed validation/IO never loses history!
      const entry = this.undoStack.at(-1);
      if (!entry) return;

      const currentHash = sha256Hex(this.documentText);
      if (currentHash !== entry.delta.nextHash) {
        throw new Error(
          "Cannot undo: the document was modified externally after this suggestion was accepted.",
        );
      }

      const applied = applyTextSplices(this.documentText, entry.delta.reverse);

      // Re-verify disk hash right before writing
      const diskNow = await fs.readFile(this.documentPath, "utf8");
      if (sha256Hex(diskNow) !== currentHash) {
        await this.syncDocumentTextLocked(true);
        throw new Error("Document changed on disk before undo write.");
      }
      await fs.writeFile(this.documentPath, applied.document, "utf8");

      // Only mutate undo/redo stacks AFTER disk write succeeds!
      this.undoStack.pop();
      this.redoStack.push(entry);

      this.documentText = applied.document;
      this.documentSnapshot = applied.document;
      this.documentRevision++;

      // Resurrect the accepted Suggestion entity AND restore pre-accept sibling anchors
      this.specs.set(entry.suggestionId, structuredClone(entry.suggestionSpec));
      const resurrected = this.buildSuggestionEntity(
        entry.suggestionId,
        this.specs.get(entry.suggestionId)!,
        entry.suggestionRank,
        entry.suggestionCreatedAt,
      );

      const changes: Change[] = [
        this.documentUpdateChange(),
        Change.create(resurrected),
      ];
      for (const ent of this.sortedSuggestions()) {
        if (ent.publicId === entry.suggestionId) continue;
        const savedBefore = entry.siblingSpecsBefore[ent.publicId];
        if (savedBefore) {
          const restored = structuredClone(savedBefore);
          this.specs.set(ent.publicId, restored);
          const nextEnt = this.buildSuggestionEntity(
            ent.publicId,
            restored,
            ent.rank,
            ent._data.created_at,
          );
          changes.push(Change.update(ent, nextEnt));
        } else {
          this.collectSingleRebaseChange(ent, applied.edits, changes);
        }
      }

      changes.push(this.sessionUpdateChange());
      this.store.applyDelta(Delta.fromChanges(changes));

      await this.refreshBlocksAndAssets();
      await this.savePersisted();
    });
  }

  async redo(): Promise<void> {
    return this.enqueue(async () => {
      if (this.hooks.isDocumentDirty(this.documentPath)) {
        throw new Error("Save unsaved editor edits before redoing.");
      }
      await this.syncDocumentTextLocked(true);

      // Peek BEFORE popping!
      const entry = this.redoStack.at(-1);
      if (!entry) return;

      const currentHash = sha256Hex(this.documentText);
      if (currentHash !== entry.delta.baseHash) {
        throw new Error(
          "Cannot redo: the document was modified externally after undo.",
        );
      }

      const applied = applyTextSplices(this.documentText, entry.delta.forward);

      const diskNow = await fs.readFile(this.documentPath, "utf8");
      if (sha256Hex(diskNow) !== currentHash) {
        await this.syncDocumentTextLocked(true);
        throw new Error("Document changed on disk before redo write.");
      }
      await fs.writeFile(this.documentPath, applied.document, "utf8");

      this.redoStack.pop();
      this.undoStack.push(entry);

      this.documentText = applied.document;
      this.documentSnapshot = applied.document;
      this.documentRevision++;

      const existing = this.findSuggestionByPublicId(entry.suggestionId);
      this.specs.delete(entry.suggestionId);

      const changes: Change[] = [this.documentUpdateChange()];
      if (existing) changes.push(Change.delete(existing));
      this.collectRebaseChanges(applied.edits, changes);
      changes.push(this.sessionUpdateChange());
      this.store.applyDelta(Delta.fromChanges(changes));

      await this.refreshBlocksAndAssets();
      await this.savePersisted();
    });
  }

  async declineSuggestions(ids: string[]): Promise<void> {
    return this.enqueue(async () => {
      const changes: Change[] = [];
      for (const publicId of ids) {
        const ent = this.findSuggestionByPublicId(publicId);
        const spec = this.specs.get(publicId);
        if (!ent || !spec) continue;
        this.specs.delete(publicId);
        changes.push(Change.delete(ent));
        const { tracked: _ignored, ...cleanSpec } = spec;
        this.eventStream.push({
          type: "suggestion.declined",
          suggestion: { id: publicId, ...cleanSpec },
        });
      }
      if (changes.length) {
        this.eventStream.clearSuggestionWarnings(ids);
        this.store.applyDelta(Delta.fromChanges(changes));
        await this.savePersisted();
      }
    });
  }

  // -------------------------------------------------------------------------
  // Comments, Chat & Dual Agent Transport (ACP Push + MCP Waiter)
  // -------------------------------------------------------------------------

  async addComment(
    markdown: string,
  ): Promise<{ revision: string; markdown: string }> {
    return this.enqueue(async () => {
      const clean = markdown.trim();
      if (!clean) throw new Error("Comment markdown must be non-empty.");
      const revision = crypto.randomUUID();
      this.latestComment = { revision, reply: clean };
      const msg = new ChatMessageEntity({
        id: `chat:comment-${revision}`,
        parent_id: this.rootEntityId,
        role: "assistant",
        source: "mcp-comment",
        revision,
        rank: this.nextChatRank++,
        parts_json: JSON.stringify([{ type: "text", text: clean }]),
        status: "complete",
        created_at: new Date().toISOString(),
      });
      this.store.applyDelta(Delta.fromChanges([Change.create(msg)]));
      await this.savePersisted();
      return { revision, markdown: clean };
    });
  }

  async readComment(): Promise<{
    comment: { revision: string; markdown: string } | null;
  }> {
    return this.enqueue(async () => ({
      comment: this.latestComment
        ? {
            revision: this.latestComment.revision,
            markdown: this.latestComment.reply,
          }
        : null,
    }));
  }

  async sendReaderPrompt(request: ReaderRequest): Promise<void> {
    if (request.declined?.length) {
      await this.declineSuggestions(request.declined);
    }

    if (this.t3ThreadId && this.hooks.t3Bridge) {
      await this.pushPromptToT3(request);
      return;
    }

    if (this.acpSession && this.acpStatus === "connecting") {
      throw new Error("ACP agent is still connecting. Wait a moment and try again.");
    }
    if (this.acpSession && this.acpStatus === "ready") {
      await this.pushPromptToAcp(request);
      return;
    }

    return this.enqueue(async () => {
      if (this.pendingRequest) {
        throw new Error(
          "A request is already pending. Cancel it before sending another.",
        );
      }
      this.pendingRequest = request;

      const displayParts = this.formatUserChatDisplay(request);
      const changes: Change[] = [];
      if (displayParts) {
        changes.push(
          Change.create(
            new ChatMessageEntity({
              id: `chat:req-${request.id}`,
              parent_id: this.rootEntityId,
              role: "user",
              source: "mcp-request",
              revision: request.id,
              rank: this.nextChatRank++,
              parts_json: JSON.stringify([{ type: "text", text: displayParts }]),
              status: "complete",
              created_at: new Date().toISOString(),
            }),
          ),
        );
      }
      changes.push(this.sessionUpdateChange());
      this.store.applyDelta(Delta.fromChanges(changes));
      await this.savePersisted();

      this.tryDeliverToWaiter();
    });
  }

  async cancelPrompt(requestId?: string): Promise<void> {
    if (
      this.t3ThreadId &&
      this.hooks.t3Bridge &&
      (this.t3Status === "running" || this.t3Status === "waiting")
    ) {
      await this.hooks.t3Bridge.cancelTurn(this.t3ThreadId);
      return;
    }
    if (this.acpSession && this.acpStatus === "running") {
      await this.acpSession.cancelTurn();
      return;
    }
    return this.enqueue(async () => {
      if (!this.pendingRequest) return;
      if (requestId && this.pendingRequest.id !== requestId) return;
      this.pendingRequest = null;
      this.store.applyDelta(Delta.fromChanges([this.sessionUpdateChange()]));
    });
  }

  waitForFeedback(
    timeoutSeconds: number,
    includeContent: boolean,
    signal?: AbortSignal,
  ): Promise<FeedbackResult> {
    // Allow up to 30 minutes (1800s); default to 30 minutes unless caller overrides.
    const clampedSec = Math.max(1, Math.min(1800, timeoutSeconds || 1800));
    return new Promise<FeedbackResult>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Wait cancelled."));
        return;
      }

      const waiterId = crypto.randomUUID();
      const onAbort = () => {
        const w = this.waiters.get(waiterId);
        if (!w) return;
        clearTimeout(w.timer);
        this.waiters.delete(waiterId);
        this.recomputeAgentState();
        reject(new Error("Wait cancelled."));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        const w = this.waiters.get(waiterId);
        if (!w) return;
        this.waiters.delete(waiterId);
        this.recomputeAgentState();
        resolve({
          session: this.name,
          document: this.documentPath,
          events: [],
          suggestions: this.buildSuggestionInventory(undefined, includeContent),
        });
      }, clampedSec * 1000);

      this.waiters.set(waiterId, {
        resolve: (res) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(res);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
        timer,
        includeContent,
      });

      this.recomputeAgentState();
      this.tryDeliverToWaiter();
    });
  }

  // -------------------------------------------------------------------------
  // T3 Code Local Thread Integration (Zero-Polling Live Mirror + Push)
  // -------------------------------------------------------------------------

  get attachedT3ThreadId(): string | null {
    return this.t3ThreadId;
  }

  async attachT3Thread(threadId: string): Promise<{ threadId: string; title: string }> {
    const cleanId = threadId.trim();
    if (!cleanId) throw new Error("T3 threadId must be non-empty.");
    if (!this.hooks.t3Bridge) {
      throw new Error("Local T3 Code bridge is not available.");
    }
    this.disconnectAcpInternal();
    this.attachT3ThreadInternal(cleanId, true);
    await this.savePersisted();
    return {
      threadId: cleanId,
      title: this.t3ThreadTitle ?? cleanId,
    };
  }

  async detachT3Thread(): Promise<void> {
    this.detachT3Internal();
    await this.savePersisted();
  }

  dismissLastAgentHint(): void {
    if (!this.lastAgentHintDismissed) {
      this.lastAgentHintDismissed = true;
      this.syncSessionEntity();
    }
  }

  /**
   * Called when an external MCP / VS Code LM tool interacts with this session
   * without an attached T3 thread or ACP agent. Automatically records the MCP
   * client identity from `initialize` (`clientInfo`).
   */
  notifyExternalMcpActivity(context?: McpCallContext): void {
    if (this.t3ThreadId || this.acpSession) return;

    let changed = false;
    let shouldPersist = false;
    const now = new Date().toISOString();

    if (context?.clientInfo?.name) {
      const kind = context.source === "vscode-lm" ? "vscode-lm" : "mcp";
      const label = context.clientInfo.name;
      const version = context.clientInfo.version ?? null;
      const identityChanged =
        this.lastAgent?.kind !== kind ||
        this.lastAgent.label !== label ||
        (this.lastAgent.version ?? null) !== version;
      this.lastAgent = {
        kind,
        label,
        version,
        lastSeenAt: now,
      };
      if (identityChanged) {
        this.lastAgentHintDismissed = false;
      }
      changed = true;
      shouldPersist = true;
    } else if (context && !this.lastAgent) {
      const kind = context.source === "vscode-lm" ? "vscode-lm" : "mcp";
      this.lastAgent = {
        kind,
        label: kind === "vscode-lm" ? "VS Code Chat" : "External MCP client",
        lastSeenAt: now,
      };
      this.lastAgentHintDismissed = false;
      changed = true;
      shouldPersist = true;
    }

    if (changed) {
      this.syncSessionEntity();
    }
    if (shouldPersist) {
      void this.savePersisted();
    }
  }

  private attachT3ThreadInternal(threadId: string, persistNeeded: boolean): void {
    void persistNeeded;
    const bridge = this.hooks.t3Bridge;
    if (!bridge) return;
    this.t3UnsubThread?.();
    this.t3UnsubThread = null;
    this.clearT3MessagesAndPermissions();

    const summary = bridge.getThreadSummary(threadId, this.workspaceRoots());
    this.t3ThreadId = threadId;
    this.t3ThreadTitle = summary?.title ?? threadId;
    this.t3Status = bridge.isConnected ? "attached" : "connecting";
    this.t3Error = null;
    this.t3ContextHeaderSent = false;
    this.lastAgent = {
      kind: "t3",
      label: this.t3ThreadTitle,
      threadId,
      lastSeenAt: new Date().toISOString(),
    };
    this.lastAgentHintDismissed = false;
    this.recomputeAgentState();

    this.t3UnsubThread = bridge.subscribeThread(threadId, {
      onUpdate: (update) => {
        if (this.disposed || this.t3ThreadId !== threadId) return;
        this.applyT3StreamUpdate(update);
      },
    });
  }

  private detachT3Internal(): void {
    this.t3UnsubThread?.();
    this.t3UnsubThread = null;
    this.t3ThreadId = null;
    this.t3ThreadTitle = null;
    this.t3Status = "disconnected";
    this.t3Error = null;
    this.t3ContextHeaderSent = false;
    this.clearT3MessagesAndPermissions();
    this.recomputeAgentState();
  }

  private clearT3MessagesAndPermissions(): void {
    const deletes: Change[] = [];
    for (const msg of [...this.store.find({ type: ChatMessageEntity })] as ChatMessageEntity[]) {
      if (msg.source === "t3") deletes.push(Change.delete(msg));
    }
    for (const perm of [...this.store.find({ type: PermissionRequestEntity })] as PermissionRequestEntity[]) {
      if (perm.id.startsWith("perm:t3:")) deletes.push(Change.delete(perm));
    }
    if (deletes.length) {
      this.store.applyDelta(Delta.fromChanges(deletes));
    }
  }

  private applyT3StreamUpdate(update: T3ThreadStreamUpdate): void {
    this.t3ThreadTitle = update.title || this.t3ThreadId;
    this.t3Status = update.status;
    this.t3Error = update.error;
    if (
      this.t3ThreadId &&
      this.lastAgent?.kind === "t3" &&
      this.lastAgent.threadId === this.t3ThreadId &&
      this.t3ThreadTitle &&
      this.lastAgent.label !== this.t3ThreadTitle
    ) {
      this.lastAgent = {
        ...this.lastAgent,
        label: this.t3ThreadTitle,
        lastSeenAt: new Date().toISOString(),
      };
      void this.savePersisted();
    }

    const changes: Change[] = [];
    const desiredMsgIds = new Set<string>();
    const baseRank = 10_000;
    update.messages.forEach((m, idx) => {
      desiredMsgIds.add(m.id);
      const next = new ChatMessageEntity({
        id: m.id,
        parent_id: this.rootEntityId,
        role: m.role,
        source: "t3",
        revision: m.id,
        rank: baseRank + idx,
        parts_json: JSON.stringify(m.parts),
        status: m.status,
        created_at: m.createdAt,
      });
      const existing = this.store.findOne({ id: m.id }) as
        | ChatMessageEntity
        | undefined;
      if (!existing) {
        changes.push(Change.create(next));
      } else if (
        existing._data.parts_json !== next._data.parts_json ||
        existing._data.status !== next._data.status ||
        existing._data.rank !== next._data.rank
      ) {
        changes.push(Change.update(existing, next));
      }
    });
    for (const old of [...this.store.find({ type: ChatMessageEntity })] as ChatMessageEntity[]) {
      if (old.source === "t3" && !desiredMsgIds.has(old.id)) {
        changes.push(Change.delete(old));
      }
    }

    // Reconcile pending T3 permissions
    const desiredPermIds = new Set<string>();
    for (const perm of update.permissions) {
      const entityId = `perm:t3:${perm.requestId}`;
      desiredPermIds.add(entityId);
      const next = new PermissionRequestEntity({
        id: entityId,
        parent_id: this.rootEntityId,
        title: perm.title,
        tool_kind: perm.toolKind,
        raw_input_json: JSON.stringify(perm.rawInput ?? null),
        options_json: JSON.stringify(perm.options),
        status: "pending",
        created_at: new Date().toISOString(),
      });
      const existing = this.store.findOne({ id: entityId }) as
        | PermissionRequestEntity
        | undefined;
      if (!existing) {
        changes.push(Change.create(next));
      } else if (existing._data.title !== next._data.title) {
        changes.push(Change.update(existing, next));
      }
    }
    for (const old of [...this.store.find({ type: PermissionRequestEntity })] as PermissionRequestEntity[]) {
      if (old.id.startsWith("perm:t3:") && !desiredPermIds.has(old.id)) {
        changes.push(Change.delete(old));
      }
    }

    if (changes.length) {
      this.store.applyDelta(Delta.fromChanges(changes));
    }
    this.recomputeAgentState();
  }

  private async pushPromptToT3(request: ReaderRequest): Promise<void> {
    const bridge = this.hooks.t3Bridge;
    const threadId = this.t3ThreadId;
    if (!bridge || !threadId) {
      throw new Error("No T3 thread attached.");
    }
    const outdated = this.collectOutdatedBlocks();
    if (outdated.length) {
      this.eventStream.push({ type: "blocks.outdated", blocks: outdated });
    }
    this.eventStream.push({
      type: "reader.request",
      ...(request.text && { text: request.text }),
      ...(request.selection && {
        selection: {
          text: request.selection.text,
          source: request.selection.source,
        },
      }),
      ...(request.selected && { selected: request.selected }),
    });
    const events = this.eventStream.flush();
    const promptText = formatReviewPromptForT3({
      sessionName: this.name,
      documentPath: this.documentPath,
      events,
      userText: request.text,
      includeContextHeader: !this.t3ContextHeaderSent,
    });
    await bridge.sendPrompt(threadId, promptText);
    this.t3ContextHeaderSent = true;
    await this.savePersisted();
  }

  // -------------------------------------------------------------------------
  // ACP Lifecycle (Serialized, Identity-Gated, Zero Permission Collisions)
  // -------------------------------------------------------------------------

  async refreshAcpPresets(): Promise<void> {
    this.acpPresets = await this.hooks.getAcpPresets();
    this.syncSessionEntity();
  }

  async connectAcp(
    agentId: string,
    targetOrOpts?:
      | import("@agentclientprotocol/sdk").Stream
      | import("@agentclientprotocol/sdk").AgentApp
      | {
          sessionId?: string;
          customTarget?:
            | import("@agentclientprotocol/sdk").Stream
            | import("@agentclientprotocol/sdk").AgentApp;
        },
  ): Promise<string> {
    const isOptsObj =
      targetOrOpts &&
      typeof targetOrOpts === "object" &&
      !("writable" in targetOrOpts) &&
      !("connect" in targetOrOpts);
    const customTarget = isOptsObj
      ? (targetOrOpts as { customTarget?: import("@agentclientprotocol/sdk").Stream | import("@agentclientprotocol/sdk").AgentApp }).customTarget
      : (targetOrOpts as
          | import("@agentclientprotocol/sdk").Stream
          | import("@agentclientprotocol/sdk").AgentApp
          | undefined);
    const requestedSessionId = isOptsObj
      ? (targetOrOpts as { sessionId?: string }).sessionId
      : undefined;

    return this.enqueueAcp(async () => {
      this.detachT3Internal();
      this.disconnectAcpInternal();
      this.acpPresets = await this.hooks.getAcpPresets();
      const preset =
        this.acpPresets.find((p) => p.id === agentId) ??
        (customTarget
          ? { id: agentId, label: agentId, command: agentId, args: [] }
          : undefined);
      if (!preset) {
        throw new Error(`Unknown ACP agent endpoint: ${agentId}`);
      }

      this.acpPreset = preset;
      const mcpUrl = this.hooks.ensureMcpUrlForAcp
        ? await this.hooks.ensureMcpUrlForAcp()
        : null;
      const cwd = this.hooks.getWorkspaceCwd(this.documentPath);

      let clientRef: AcpClientSession | null = null;
      const isCurrent = () => clientRef !== null && this.acpSession === clientRef;

      const resumeId =
        requestedSessionId ??
        (this.acpSavedBinding?.agentId === agentId
          ? this.acpSavedBinding.sessionId
          : undefined);

      const client = new AcpClientSession({
        preset,
        cwd,
        mcpUrl,
        reviewSessionName: this.name,
        documentPath: this.documentPath,
        sessionId: resumeId,
        customTarget,
        callbacks: {
          onStatusChange: (status, error) => {
            if (!isCurrent()) return;
            this.acpStatus = status;
            this.acpError = error ?? null;
            this.recomputeAgentState();
          },
          onSessionReady: (sessionId) => {
            if (!isCurrent()) return;
            this.acpSavedBinding = { agentId: preset.id, sessionId };
            this.lastAgent = {
              kind: "acp",
              label: preset.label,
              agentId: preset.id,
              sessionId,
              lastSeenAt: new Date().toISOString(),
            };
            this.lastAgentHintDismissed = false;
            this.syncSessionEntity();
            void this.savePersisted();
          },
          onUserTextChunk: (text) => {
            if (!isCurrent()) return;
            this.appendReplayedAcpUserText(text);
          },
          onAssistantTextChunk: (text) => {
            if (!isCurrent()) return;
            this.appendAssistantPart({ type: "text", text });
          },
          onAssistantThoughtChunk: (text) => {
            if (!isCurrent()) return;
            this.appendAssistantPart({ type: "reasoning", text });
          },
          onToolCall: (update) => {
            if (!isCurrent()) return;
            this.upsertAssistantToolCall(update);
          },
          onPermissionRequest: (req) => {
            if (!isCurrent()) return;
            this.addPermissionRequest(req);
          },
          onPermissionResolved: (requestId, status) => {
            if (!isCurrent()) return;
            this.updatePermissionStatus(requestId, status);
          },
          onTurnComplete: () => {
            if (!isCurrent()) return;
            this.finalizeAssistantMessage("complete");
          },
        },
      });
      clientRef = client;
      this.acpSession = client;
      return client.connect();
    });
  }

  private appendReplayedAcpUserText(text: string): void {
    const id = `chat:acp-replay-${crypto.randomUUID()}`;
    const ent = new ChatMessageEntity({
      id,
      parent_id: this.rootEntityId,
      role: "user",
      source: "acp",
      revision: id,
      rank: this.nextChatRank++,
      parts_json: JSON.stringify([{ type: "text", text }]),
      status: "complete",
      created_at: new Date().toISOString(),
    });
    this.store.applyDelta(Delta.fromChanges([Change.create(ent)]));
  }

  async disconnectAcp(): Promise<void> {
    return this.enqueueAcp(async () => {
      this.acpSavedBinding = null;
      this.disconnectAcpInternal();
      await this.savePersisted();
    });
  }

  private disconnectAcpInternal(): void {
    const current = this.acpSession;
    this.acpSession = null;
    this.acpPreset = null;
    if (current) {
      current.dispose();
    }
    this.cleanupPermissionsInStore();
    this.acpStatus = "disconnected";
    this.acpError = null;
    this.recomputeAgentState();
  }

  resolvePermission(requestId: string, optionId: string | null): void {
    if (requestId.startsWith("perm:t3:") && this.t3ThreadId && this.hooks.t3Bridge) {
      const rawId = requestId.slice("perm:t3:".length);
      void this.hooks.t3Bridge
        .resolvePermission(this.t3ThreadId, rawId, optionId === "accept")
        .catch(() => {});
      return;
    }
    this.acpSession?.resolvePermission(requestId, optionId);
  }

  private async pushPromptToAcp(request: ReaderRequest): Promise<void> {
    const client = this.acpSession;
    if (!client) throw new Error("ACP session not connected.");

    const outdated = this.collectOutdatedBlocks();
    if (outdated.length) {
      this.eventStream.push({ type: "blocks.outdated", blocks: outdated });
    }
    this.eventStream.push({
      type: "reader.request",
      ...(request.text && { text: request.text }),
      ...(request.selection && {
        selection: {
          text: request.selection.text,
          source: request.selection.source,
        },
      }),
      ...(request.selected && { selected: request.selected }),
    });
    const events = this.eventStream.flush();

    const displayText =
      this.formatUserChatDisplay(request) || "Continue review";
    const userMsg = new ChatMessageEntity({
      id: `chat:user-${request.id}`,
      parent_id: this.rootEntityId,
      role: "user",
      source: "acp",
      revision: request.id,
      rank: this.nextChatRank++,
      parts_json: JSON.stringify([{ type: "text", text: displayText }]),
      status: "complete",
      created_at: new Date().toISOString(),
    });

    const assistantId = `chat:acp-${crypto.randomUUID()}`;
    this.activeAssistantMsgId = assistantId;
    this.activeAssistantParts = [];
    const assistantMsg = new ChatMessageEntity({
      id: assistantId,
      parent_id: this.rootEntityId,
      role: "assistant",
      source: "acp",
      revision: assistantId,
      rank: this.nextChatRank++,
      parts_json: "[]",
      status: "running",
      created_at: new Date().toISOString(),
    });

    this.store.applyDelta(
      Delta.fromChanges([Change.create(userMsg), Change.create(assistantMsg)]),
    );
    await this.savePersisted();

    try {
      await client.sendPrompt({ events, userText: request.text });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendAssistantPart({
        type: "text",
        text: `\n\n_ACP error: ${msg}_`,
      });
      this.finalizeAssistantMessage("error");
      throw err;
    }
  }

  private appendAssistantPart(
    part: { type: "text"; text: string } | { type: "reasoning"; text: string },
  ): void {
    const msgId = this.activeAssistantMsgId;
    if (!msgId) return;
    const last = this.activeAssistantParts.at(-1);
    if (last && last.type === part.type) {
      last.text += part.text;
    } else {
      this.activeAssistantParts.push({ ...part });
    }
    this.syncActiveAssistantMessage("running");
  }

  private upsertAssistantToolCall(update: {
    toolCallId: string;
    toolName?: string;
    argsText?: string;
    result?: string;
    status: "running" | "complete" | "error";
    isError?: boolean;
  }): void {
    const msgId = this.activeAssistantMsgId;
    if (!msgId) return;
    const existing = this.activeAssistantParts.find(
      (p) => p.type === "tool-call" && p.toolCallId === update.toolCallId,
    );
    if (existing && existing.type === "tool-call") {
      if (update.toolName) existing.toolName = update.toolName;
      if (update.argsText !== undefined) existing.argsText = update.argsText;
      if (update.result !== undefined) existing.result = update.result;
      existing.status = update.status;
      existing.isError = update.isError;
    } else {
      this.activeAssistantParts.push({
        type: "tool-call",
        toolCallId: update.toolCallId,
        toolName: update.toolName ?? "tool",
        argsText: update.argsText,
        result: update.result,
        status: update.status,
        isError: update.isError,
      });
    }
    this.syncActiveAssistantMessage("running");
  }

  private syncActiveAssistantMessage(
    status: "running" | "complete" | "error",
  ): void {
    const msgId = this.activeAssistantMsgId;
    if (!msgId) return;
    const existing = this.store.findOne({ id: msgId }) as
      | ChatMessageEntity
      | undefined;
    if (!existing) return;
    const updated = cloneWith(existing, {
      parts_json: JSON.stringify(this.activeAssistantParts),
      status,
    });
    this.updateEntity(updated);
  }

  private finalizeAssistantMessage(status: "complete" | "error"): void {
    if (!this.activeAssistantMsgId) return;
    this.syncActiveAssistantMessage(status);
    const finalText = this.activeAssistantParts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n\n")
      .trim();
    if (finalText) {
      this.latestComment = {
        revision: this.activeAssistantMsgId,
        reply: finalText,
      };
    }
    this.activeAssistantMsgId = null;
    this.activeAssistantParts = [];
    void this.savePersisted();
  }

  private addPermissionRequest(req: {
    requestId: string;
    title: string;
    toolKind: string;
    rawInput: unknown;
    options: PermissionOptionView[];
  }): void {
    const ent = new PermissionRequestEntity({
      id: req.requestId,
      parent_id: this.rootEntityId,
      title: req.title,
      tool_kind: req.toolKind,
      raw_input_json: JSON.stringify(req.rawInput ?? null),
      options_json: JSON.stringify(req.options),
      status: "pending",
      created_at: new Date().toISOString(),
    });
    this.store.applyDelta(Delta.fromChanges([Change.create(ent)]));
  }

  private updatePermissionStatus(
    requestId: string,
    status: "resolved" | "cancelled",
  ): void {
    const ent = this.store.findOne({ id: requestId }) as
      | PermissionRequestEntity
      | undefined;
    if (!ent) return;
    // Remove resolved/cancelled permission entity cleanly from store
    this.store.applyDelta(
      Delta.fromChanges([Change.delete(ent)]),
    );
    void status;
  }

  private cleanupPermissionsInStore(): void {
    const perms = [
      ...this.store.find({ type: PermissionRequestEntity }),
    ] as PermissionRequestEntity[];
    if (perms.length) {
      this.store.applyDelta(
        Delta.fromChanges(perms.map((p) => Change.delete(p))),
      );
    }
  }

  // -------------------------------------------------------------------------
  // Block Approval / Unapproval & Pinning
  // -------------------------------------------------------------------------

  async approveBlock(
    blockId: string,
    expectedFingerprint: string,
  ): Promise<void> {
    return this.enqueue(async () => {
      if (!expectedFingerprint) {
        throw new Error("Missing block fingerprint for approval.");
      }
      if (this.hooks.isDocumentDirty(this.documentPath)) {
        throw new Error(
          "Save unsaved edits in the Markdown editor before approving a code block.",
        );
      }
      await this.syncDocumentTextLocked(true);
      await this.refreshBlocksAndAssets();
      const block = this.lastParsedBlocks.find((b) => b.ref?.id === blockId);
      if (
        !block ||
        !block.diff ||
        !block.cores ||
        !block.groups ||
        block.problems.length
      ) {
        throw new Error(
          `Block ${blockId} cannot be approved (${block?.problems.join("; ") || "not found"}).`,
        );
      }
      if (block.fingerprint !== expectedFingerprint) {
        throw new Error(
          "Code diff changed since it was rendered. Review the updated diff before approving.",
        );
      }
      const snapshotDoc = this.documentText;
      await stageCores(
        block.diff,
        block.cores,
        async () => {
          const liveDoc = await fs.readFile(this.documentPath, "utf8");
          if (liveDoc !== snapshotDoc) {
            throw new Error(
              "Document changed during approval. Nothing was staged.",
            );
          }
        },
        () => {
          if (this.disposed) throw new Error("Session was closed.");
        },
      );

      const updatedDoc = setApproval(this.documentText, blockId, block.groups);
      if (updatedDoc !== this.documentText) {
        try {
          const liveDoc = await fs.readFile(this.documentPath, "utf8");
          if (liveDoc !== snapshotDoc) {
            throw new Error("Document changed on disk right after staging.");
          }
          await fs.writeFile(this.documentPath, updatedDoc, "utf8");
        } catch (err) {
          throw new Error(
            `Lines for ${blockId} were staged in Git, but recording the approval fence failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        const edits = diffTextEdits(this.documentText, updatedDoc);
        this.documentText = updatedDoc;
        this.documentSnapshot = updatedDoc;
        this.documentRevision++;
        const changes: Change[] = [this.documentUpdateChange()];
        this.collectRebaseChanges(edits, changes);
        this.store.applyDelta(Delta.fromChanges(changes));
      }
      await this.refreshBlocksAndAssets();
      await this.savePersisted();
    });
  }

  async unapproveBlock(blockId: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.hooks.isDocumentDirty(this.documentPath)) {
        throw new Error(
          "Save unsaved edits in the Markdown editor before removing approval.",
        );
      }
      await this.syncDocumentTextLocked(true);
      const updatedDoc = setApproval(this.documentText, blockId, undefined);
      if (updatedDoc !== this.documentText) {
        const edits = diffTextEdits(this.documentText, updatedDoc);
        await fs.writeFile(this.documentPath, updatedDoc, "utf8");
        this.documentText = updatedDoc;
        this.documentSnapshot = updatedDoc;
        this.documentRevision++;
        const changes: Change[] = [this.documentUpdateChange()];
        this.collectRebaseChanges(edits, changes);
        this.store.applyDelta(Delta.fromChanges(changes));
      }
      await this.refreshBlocksAndAssets();
      await this.savePersisted();
    });
  }

  async setPinned(pinned: boolean): Promise<void> {
    return this.enqueue(async () => {
      this.pinned = pinned;
      this.store.applyDelta(Delta.fromChanges([this.sessionUpdateChange()]));
      await this.savePersisted();
    });
  }

  findBlockTarget(blockId: string, targetId: string) {
    const block = this.lastParsedBlocks.find((b) => b.ref?.id === blockId);
    if (!block) return undefined;
    const targets = navigationTargets(block);
    const target = targets.find((t) => t.id === targetId) ?? targets[0];
    return { block, target };
  }

  dispose(): void {
    this.disposed = true;
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watcher?.close();
    this.watcher = null;
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Session closed."));
    }
    this.waiters.clear();
    this.t3UnsubShell?.();
    this.t3UnsubShell = null;
    this.t3UnsubThread?.();
    this.t3UnsubThread = null;
    this.disconnectAcpInternal();
    this.bridge.dispose();
  }

  private workspaceRoots(): string[] {
    return (
      this.hooks.getWorkspaceRoots?.() ?? [
        this.hooks.getWorkspaceCwd(this.documentPath),
      ]
    );
  }

  private syncSessionEntity(): void {
    const existing = this.store.findOne({ id: this.rootEntityId });
    if (existing) {
      this.store.applyDelta(Delta.fromChanges([this.sessionUpdateChange()]));
    }
  }

  // -------------------------------------------------------------------------
  // Internal Helpers
  // -------------------------------------------------------------------------

  private sortedSuggestions(): Suggestion[] {
    return ([...this.store.find({ type: Suggestion })] as Suggestion[]).sort(
      (a, b) => a.rank - b.rank,
    );
  }

  private findSuggestionByPublicId(publicId: string): Suggestion | undefined {
    const ent = this.store.findOne({ id: suggestionEntityId(publicId) });
    return ent instanceof Suggestion ? ent : undefined;
  }

  private buildSuggestionEntity(
    publicId: string,
    spec: StoredSuggestionSpec,
    rank: number,
    createdAt: string,
  ): Suggestion {
    const compiled = compileSuggestion(this.documentText, spec, sha256Hex);
    if (compiled.tracked) {
      spec.tracked = compiled.tracked;
    }
    const operation: SuggestionOperation =
      spec.operation ?? (spec.from !== undefined ? "replace" : "insert-block");
    const kind: SuggestionKind = spec.kind ?? "layout";
    return new Suggestion({
      id: suggestionEntityId(publicId),
      parent_id: this.rootEntityId,
      suggestion_id: publicId,
      target_kind: "markdown",
      operation,
      kind,
      rank,
      note: spec.note ?? "",
      spec_json: JSON.stringify(spec),
      delta_json: compiled.delta ? JSON.stringify(compiled.delta) : null,
      resolved_json: JSON.stringify(compiled.meta),
      created_at: createdAt,
    });
  }

  private buildSessionEntity(): ReviewSession {
    const t3Connected = Boolean(this.hooks.t3Bridge?.isConnected);
    const t3Threads = this.hooks.t3Bridge
      ? this.hooks.t3Bridge.listThreads(this.workspaceRoots())
      : [];
    return new ReviewSession({
      id: this.rootEntityId,
      parent_id: "",
      session_name: this.name,
      document_uri: this.documentPath,
      document_name: this.isExternalDoc
        ? path.basename(this.documentPath)
        : `${this.name} (scratch)`,
      next_suggestion_number: this.nextId,
      pinned: this.pinned,
      agent_state: this.agentState,
      agent_since: this.agentSince,
      acp_agent_id: this.acpPreset?.id ?? null,
      acp_agent_label: this.acpPreset?.label ?? null,
      acp_session_id: this.acpSession?.sessionId ?? null,
      acp_status: this.acpStatus,
      acp_error: this.acpError,
      acp_presets_json: JSON.stringify(this.acpPresets),
      t3_connected: t3Connected,
      t3_thread_id: this.t3ThreadId,
      t3_thread_title: this.t3ThreadTitle,
      t3_status: this.t3Status,
      t3_error: this.t3Error,
      t3_threads_json: JSON.stringify(t3Threads),
      last_agent_json: this.lastAgent ? JSON.stringify(this.lastAgent) : null,
      last_agent_hint_dismissed: this.lastAgentHintDismissed,
      pending_request_json: this.pendingRequest
        ? JSON.stringify(this.pendingRequest)
        : null,
      delivered_request_id: this.deliveredRequestId,
      can_undo: this.undoStack.length > 0,
      can_redo: this.redoStack.length > 0,
      undo_label: this.undoStack.at(-1)?.label ?? null,
      redo_label: this.redoStack.at(-1)?.label ?? null,
    });
  }

  private sessionUpdateChange(): Change {
    const old = this.store.findOne({ id: this.rootEntityId }) as ReviewSession;
    return Change.update(old, this.buildSessionEntity());
  }

  private buildDocumentEntity(
    assets: LocalAssetMap,
    dirty?: boolean,
  ): DocumentResource {
    return new DocumentResource({
      id: DOCUMENT_ENTITY_ID,
      parent_id: this.rootEntityId,
      uri: this.documentPath,
      source: this.documentText,
      content_hash: sha256Hex(this.documentText),
      revision: this.documentRevision,
      dirty: dirty ?? this.hooks.isDocumentDirty(this.documentPath),
      local_assets_json: JSON.stringify(assets),
    });
  }

  private documentUpdateChange(): Change {
    const oldDoc = this.store.findOne({
      id: DOCUMENT_ENTITY_ID,
    }) as DocumentResource;
    return Change.update(oldDoc, this.buildDocumentEntity(this.lastAssets));
  }

  private updateEntity(
    next:
      | DocumentResource
      | ReviewBlock
      | ChatMessageEntity
      | PermissionRequestEntity,
  ): void {
    const existing = this.store.findOne({ id: next.id });
    if (!existing) {
      this.store.applyDelta(Delta.fromChanges([Change.create(next)]));
    } else {
      this.store.applyDelta(Delta.fromChanges([Change.update(existing, next)]));
    }
  }

  /**
   * Reads the document from disk and atomically commits `DocumentResource` +
   * rebased `Suggestion`s in a single SivKit Delta so rejected commands never
   * leave the webview replica stale.
   */
  private async syncDocumentTextLocked(failClosed: boolean): Promise<boolean> {
    let text: string;
    try {
      text = await fs.readFile(this.documentPath, "utf8");
    } catch (err) {
      if (failClosed) {
        throw new Error(
          `Failed to read document ${this.documentPath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      return false;
    }
    if (text === this.documentText) return false;

    const edits = diffTextEdits(this.documentText, text);
    this.documentText = text;
    this.documentSnapshot = text;
    this.documentRevision++;

    const changes: Change[] = [this.documentUpdateChange()];
    this.collectRebaseChanges(edits, changes);
    this.store.applyDelta(Delta.fromChanges(changes));
    return true;
  }

  private collectSingleRebaseChange(
    ent: Suggestion,
    edits: readonly TextEdit[],
    changes: Change[],
  ): void {
    const publicId = ent.publicId;
    const spec = this.specs.get(publicId);
    if (!spec) return;
    if (spec.tracked && edits.length) {
      spec.tracked = rebaseTrackedAnchors(
        spec.tracked,
        edits,
        this.documentText,
      );
    }
    const next = this.buildSuggestionEntity(
      publicId,
      spec,
      ent.rank,
      ent._data.created_at,
    );
    const resolved = JSON.parse(
      next._data.resolved_json,
    ) as ResolvedSuggestionMeta;
    if (resolved.problems.length) {
      this.eventStream.push({
        type: "anchor.broken",
        id: publicId,
        problems: resolved.problems,
      });
    }
    changes.push(Change.update(ent, next));
  }

  private collectRebaseChanges(
    edits: readonly TextEdit[],
    changes: Change[],
    skipPublicId?: string,
  ): void {
    for (const ent of this.sortedSuggestions()) {
      if (ent.publicId === skipPublicId) continue;
      this.collectSingleRebaseChange(ent, edits, changes);
    }
  }

  private async refreshBlocksAndAssets(dirtyOverride?: boolean): Promise<void> {
    const dirty = dirtyOverride ?? this.hooks.isDocumentDirty(this.documentPath);
    const assets = await collectLocalAssets(this.documentText, {
      imageUri: this.hooks.resolveImageUri
        ? (src) => this.hooks.resolveImageUri!(this.documentPath, src)
        : undefined,
      htmlSource: this.hooks.loadHtmlSource
        ? (src) => this.hooks.loadHtmlSource!(this.documentPath, src)
        : undefined,
    });
    this.lastAssets = assets;

    const parsed = parseBlocks(this.documentText);
    await resolveBlocks(parsed.blocks, {
      documentPath: this.documentPath,
      allowed: (root) => this.hooks.allowedRepo(root),
      highlight: this.hooks.highlightLines,
      positions: this.blockPositions,
      location: this.hooks.symbolLocation,
    });
    this.lastParsedBlocks = parsed.blocks;

    // Resolve Git metadata paths via git rev-parse --git-path (works in worktrees too!)
    const watched = new Set<string>();
    const gitRootsSeen = new Set<string>();
    for (const b of parsed.blocks) {
      if (!b.root || !b.ref?.file) continue;
      watched.add(path.join(b.root, b.ref.file));
      if (!gitRootsSeen.has(b.root)) {
        gitRootsSeen.add(b.root);
        try {
          const headRel = (
            await git(b.root, ["rev-parse", "--git-path", "HEAD"])
          ).trim();
          const indexRel = (
            await git(b.root, ["rev-parse", "--git-path", "index"])
          ).trim();
          if (headRel) watched.add(path.resolve(b.root, headRel));
          if (indexRel) watched.add(path.resolve(b.root, indexRel));
        } catch {
          watched.add(path.join(b.root, ".git", "HEAD"));
          watched.add(path.join(b.root, ".git", "index"));
        }
      }
    }
    this.hooks.onWatchedFilesChanged?.(this.name, watched);

    const changes: Change[] = [];
    const oldDoc = this.store.findOne({ id: DOCUMENT_ENTITY_ID }) as
      | DocumentResource
      | undefined;
    const nextDoc = this.buildDocumentEntity(assets, dirty);
    if (!oldDoc) {
      changes.push(Change.create(nextDoc));
    } else if (
      oldDoc.source !== nextDoc.source ||
      oldDoc.contentHash !== nextDoc.contentHash ||
      oldDoc.revision !== nextDoc.revision ||
      oldDoc.dirty !== nextDoc.dirty ||
      oldDoc._data.local_assets_json !== nextDoc._data.local_assets_json
    ) {
      changes.push(Change.update(oldDoc, nextDoc));
    }

    const activeBlockEntityIds = new Set<string>();
    parsed.blocks.forEach((b, idx) => {
      const blockId = b.ref?.id ?? `invalid-${idx}`;
      const entityId = `block:${blockId}`;
      activeBlockEntityIds.add(entityId);

      const payloadSig = sha256Hex(
        JSON.stringify([
          b.ref,
          b.invalid ?? null,
          Boolean(b.approved),
          b.stagedStatus ?? "none",
          b.fingerprint ?? "",
          b.problems,
          b.notes,
          b.hunks,
        ]),
      );

      let rev = this.blockRevisions.get(entityId) ?? 1;
      if (this.blockContentHashes.get(entityId) !== payloadSig) {
        if (this.blockContentHashes.has(entityId)) rev++;
        this.blockContentHashes.set(entityId, payloadSig);
        this.blockRevisions.set(entityId, rev);
      }

      const nextBlock = new ReviewBlock({
        id: entityId,
        parent_id: DOCUMENT_ENTITY_ID,
        block_id: blockId,
        repo: b.ref?.repo ?? "",
        file: b.ref?.file ?? "",
        revision: rev,
        fingerprint: b.fingerprint ?? "",
        approved: Boolean(b.approved),
        staged_status: b.stagedStatus ?? "none",
        invalid_reason: b.invalid ?? null,
        problems_json: JSON.stringify(b.problems),
        notes_json: JSON.stringify(b.notes),
        hunks_json: JSON.stringify(b.hunks),
      });

      const oldBlock = this.store.findOne({ id: entityId }) as
        | ReviewBlock
        | undefined;
      if (!oldBlock) {
        changes.push(Change.create(nextBlock));
      } else if (oldBlock._data.revision !== nextBlock._data.revision) {
        changes.push(Change.update(oldBlock, nextBlock));
      }
    });

    for (const oldBlock of this.store.find({ type: ReviewBlock })) {
      if (!activeBlockEntityIds.has(oldBlock.id)) {
        changes.push(Change.delete(oldBlock));
        this.blockContentHashes.delete(oldBlock.id);
        this.blockRevisions.delete(oldBlock.id);
      }
    }

    if (changes.length) {
      this.store.applyDelta(Delta.fromChanges(changes));
    }
  }

  private collectOutdatedBlocks(): {
    id: string;
    file: string;
    problems: string[];
  }[] {
    return this.lastParsedBlocks
      .filter((b) => b.ref && b.problems.length > 0)
      .map((b) => ({
        id: b.ref!.id,
        file: b.ref!.file,
        problems: b.problems,
      }));
  }

  private buildSuggestionInventory(
    ids?: string[],
    includeContent = true,
  ): SuggestionInventoryItem[] {
    const all = this.sortedSuggestions();
    let list = all;
    if (ids !== undefined) {
      const byPublicId = new Map(all.map((s) => [s.publicId, s]));
      for (const id of ids) {
        if (!byPublicId.has(id)) throw new Error(`Unknown suggestion id: ${id}`);
      }
      const wanted = new Set(ids);
      list = all.filter((s) => wanted.has(s.publicId));
    }
    return list.map((ent) => {
      const spec = this.specs.get(ent.publicId) ?? ({} as StoredSuggestionSpec);
      const resolved = JSON.parse(
        ent._data.resolved_json,
      ) as ResolvedSuggestionMeta;
      return {
        id: ent.publicId,
        operation: ent.operation,
        kind: ent.kind,
        ...(spec.from !== undefined && { from: spec.from }),
        ...(spec.to !== undefined && { to: spec.to }),
        ...(spec.anchor !== undefined && { anchor: spec.anchor }),
        ...(spec.place !== undefined && { place: spec.place }),
        ...(spec.note && { note: spec.note }),
        ...(includeContent &&
          spec.replacement !== undefined && { replacement: spec.replacement }),
        problems: resolved.problems,
      };
    });
  }

  private tryDeliverToWaiter(): void {
    if (!this.pendingRequest || this.waiters.size === 0) return;
    const firstKey = this.waiters.keys().next().value;
    if (!firstKey) return;
    const waiter = this.waiters.get(firstKey)!;
    this.waiters.delete(firstKey);
    clearTimeout(waiter.timer);

    const req = this.pendingRequest;
    this.pendingRequest = null;
    this.deliveredRequestId = req.id;

    const outdated = this.collectOutdatedBlocks();
    if (outdated.length) {
      this.eventStream.push({ type: "blocks.outdated", blocks: outdated });
    }
    this.eventStream.push({
      type: "reader.request",
      ...(req.text && { text: req.text }),
      ...(req.selection && {
        selection: { text: req.selection.text, source: req.selection.source },
      }),
      ...(req.selected && { selected: req.selected }),
    });

    const events = this.eventStream.flush();
    this.setAgentState("working");
    void this.savePersisted();

    waiter.resolve({
      session: this.name,
      document: this.documentPath,
      events,
      suggestions: this.buildSuggestionInventory(
        undefined,
        waiter.includeContent,
      ),
    });
  }

  private setAgentState(state: AgentState): void {
    if (this.agentState !== state) {
      this.agentState = state;
      this.agentSince = Date.now();
    }
    const existing = this.store.findOne({ id: this.rootEntityId });
    if (existing) {
      this.store.applyDelta(Delta.fromChanges([this.sessionUpdateChange()]));
    }
  }

  private recomputeAgentState(): void {
    if (this.t3ThreadId) {
      if (this.t3Status === "waiting") {
        this.setAgentState("t3-waiting");
      } else if (this.t3Status === "running") {
        this.setAgentState("t3-running");
      } else {
        this.setAgentState("t3-idle");
      }
      return;
    }
    if (this.acpStatus === "running") {
      this.setAgentState("acp-running");
    } else if (this.acpStatus === "ready") {
      this.setAgentState("acp-idle");
    } else if (this.waiters.size > 0) {
      this.setAgentState("listening");
    } else {
      this.setAgentState("away");
    }
  }

  private formatUserChatDisplay(req: ReaderRequest): string {
    const parts: string[] = [];
    if (req.selected) parts.push(`**Selected:** \`${req.selected}\``);
    if (req.selection) {
      parts.push(
        `> ${req.selection.text.replace(/\n/g, "\n> ")}\n> — *${req.selection.source}*`,
      );
    }
    if (req.text?.trim()) parts.push(req.text.trim());
    return parts.join("\n\n");
  }

  private savePersisted(): Promise<void> {
    const run = async () => {
      if (this.disposed) return;
      const chatMessages = (
        [...this.store.find({ type: ChatMessageEntity })] as ChatMessageEntity[]
      )
        .filter((m) => m.source !== "t3")
        .sort((a, b) => a.rank - b.rank)
        .slice(-80)
        .map((m) => ({
          id: m.id,
          role: m.role,
          source: m.source,
          revision: m.revision,
          rank: m.rank,
          parts: JSON.parse(m._data.parts_json) as ChatPart[],
          status: m.status,
          createdAt: m._data.created_at,
        }));

      const payload: PersistedSessionFile = {
        version: 2,
        nextId: this.nextId,
        suggestions: this.sortedSuggestions().map((ent) => ({
          id: ent.publicId,
          rank: ent.rank,
          spec: this.specs.get(ent.publicId) ?? ({} as StoredSuggestionSpec),
          createdAt: ent._data.created_at,
        })),
        ...(this.isExternalDoc && { document: this.documentPath }),
        documentSnapshot: this.documentSnapshot,
        pendingEvents: this.eventStream.serialize(),
        ...(this.latestComment && { comment: this.latestComment }),
        chat: chatMessages,
        pinned: this.pinned,
        ...(this.t3ThreadId && { t3ThreadId: this.t3ThreadId }),
        ...(this.acpSavedBinding && { acpBinding: this.acpSavedBinding }),
        ...(this.lastAgent && { lastAgent: this.lastAgent }),
      };

      const tmp = `${this.storePath}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
      await fs.rename(tmp, this.storePath);
    };
    const task = this.saveQueue.catch(() => {}).then(run);
    this.saveQueue = task;
    return task;
  }
}

export function getSuggestionDeltaForInspection(
  ent: Suggestion,
): DocumentTextDelta | null {
  return parseDocumentTextDelta(ent.deltaJson);
}
