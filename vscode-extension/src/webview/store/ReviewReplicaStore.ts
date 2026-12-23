/**
 * Webview SivKit Replica Store & ProjectedViewStates.
 *
 * Uses SivKit's `InMemoryStore` + `registerProjection` + `ProjectedViewState`
 * so the React/MobX UI renders declaratively from replicated session entities
 * with granular invalidations (e.g., Git diff updates only re-render the
 * affected `ReviewBlockViewState`, never the whole Markdown document!).
 */

import { computed, makeObservable, observable } from "mobx";
import { InMemoryStore } from "sivkit/storage/domain-store/InMemoryStore";
import { Delta } from "sivkit/model/Delta";
import { Change } from "sivkit/model/Change";
import { loadFromDict } from "sivkit/model/Entity";
import {
  ProjectedViewState,
  registerProjection,
} from "sivkit/registries/Projection";
import { action } from "sivkit/registries/Action";
import {
  ChatMessageEntity,
  DocumentResource,
  PermissionRequestEntity,
  registerReviewEntities,
  ReviewBlock,
  ReviewSession,
  Suggestion,
  type ChatMessageEntityData,
  type DocumentResourceData,
  type PermissionRequestData,
  type ReviewBlockData,
  type ReviewSessionData,
  type SuggestionData,
} from "@shared/model/entities";
import {
  DOCUMENT_ENTITY_ID,
  parseDocumentTextDelta,
  type DocumentTextDelta,
} from "@shared/model/delta";
import type {
  ResolvedSuggestionMeta,
  StoredSuggestionSpec,
} from "@shared/model/suggestions";
import type {
  AcpAgentPreset,
  DiffHunkView,
  LastAgentRecord,
  LocalAssetMap,
  PermissionOptionView,
  ReaderRequest,
  T3ThreadSummary,
} from "@shared/model/types";
import type {
  StoreDeltaMessage,
  StoreSnapshotMessage,
} from "@shared/model/protocol";
import {
  projectSuggestionsToVisuals,
  type SuggestionVisualProjection,
} from "@shared/view-bridge/SurfaceContracts";
import type { ChatMessage, ChatPart } from "@misli/chat-ui";

registerReviewEntities();

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// ProjectedViewState Subclasses
// ---------------------------------------------------------------------------

export class SessionViewState extends ProjectedViewState {
  @observable.ref data: ReviewSessionData;

  constructor(entity: ReviewSession) {
    super();
    this.data = entity.data();
    makeObservable(this);
  }

  update(entity: ReviewSession): void {
    this.data = entity.data();
  }

  @computed get acpPresets(): AcpAgentPreset[] {
    return safeJsonParse<AcpAgentPreset[]>(this.data.acp_presets_json, []);
  }

  @computed get t3Threads(): T3ThreadSummary[] {
    return safeJsonParse<T3ThreadSummary[]>(this.data.t3_threads_json, []);
  }

  @computed get lastAgent(): LastAgentRecord | null {
    return safeJsonParse<LastAgentRecord | null>(
      this.data.last_agent_json,
      null,
    );
  }

  @computed get pendingRequest(): ReaderRequest | null {
    return safeJsonParse<ReaderRequest | null>(
      this.data.pending_request_json,
      null,
    );
  }
}

export class DocumentViewState extends ProjectedViewState {
  @observable.ref data: DocumentResourceData;

  constructor(entity: DocumentResource) {
    super();
    this.data = entity.data();
    makeObservable(this);
  }

  update(entity: DocumentResource): void {
    this.data = entity.data();
  }

  @computed get localAssets(): LocalAssetMap {
    return safeJsonParse<LocalAssetMap>(this.data.local_assets_json, {
      images: {},
      embeds: {},
    });
  }
}

export class ReviewBlockViewState extends ProjectedViewState {
  @observable.ref data: ReviewBlockData;

  constructor(entity: ReviewBlock) {
    super();
    this.data = entity.data();
    makeObservable(this);
  }

  update(entity: ReviewBlock): void {
    this.data = entity.data();
  }

  @computed get problems(): string[] {
    return safeJsonParse<string[]>(this.data.problems_json, []);
  }

  @computed get notes(): string[] {
    return safeJsonParse<string[]>(this.data.notes_json, []);
  }

  @computed get hunks(): DiffHunkView[] {
    return safeJsonParse<DiffHunkView[]>(this.data.hunks_json, []);
  }
}

export class SuggestionViewState extends ProjectedViewState {
  @observable.ref data: SuggestionData;

  constructor(entity: Suggestion) {
    super();
    this.data = entity.data();
    makeObservable(this);
  }

  update(entity: Suggestion): void {
    this.data = entity.data();
  }

  @computed get spec(): StoredSuggestionSpec {
    return safeJsonParse<StoredSuggestionSpec>(this.data.spec_json, {});
  }

  @computed get delta(): DocumentTextDelta | null {
    return parseDocumentTextDelta(this.data.delta_json);
  }

  @computed get publicId(): string {
    return this.data.suggestion_id || this.data.id;
  }

  @computed get resolved(): ResolvedSuggestionMeta {
    return safeJsonParse<ResolvedSuggestionMeta>(this.data.resolved_json, {
      problems: ["Unresolved suggestion."],
      target: null,
      destination: null,
      sourceSpan: null,
      matched: null,
      sourcePlainText: null,
      movedMarkdown: null,
      anchorLabel: this.data.suggestion_id || this.data.id,
    });
  }

  @computed get hasProblems(): boolean {
    return this.resolved.problems.length > 0;
  }

  @computed get previewMarkdown(): string {
    if (this.data.operation === "move") {
      return this.resolved.movedMarkdown ?? "";
    }
    return this.spec.replacement ?? "";
  }
}

export class ChatMessageViewState extends ProjectedViewState {
  @observable.ref data: ChatMessageEntityData;

  constructor(entity: ChatMessageEntity) {
    super();
    this.data = entity.data();
    makeObservable(this);
  }

  update(entity: ChatMessageEntity): void {
    this.data = entity.data();
  }

  @computed get parts(): ChatPart[] {
    return safeJsonParse<ChatPart[]>(this.data.parts_json, []);
  }

  @computed get plainMarkdown(): string {
    return this.parts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n\n");
  }

  @computed get asChatMessage(): ChatMessage {
    return {
      id: this.data.id,
      role: this.data.role,
      parts: this.parts,
      status: this.data.status,
      createdAt: this.data.created_at,
    };
  }
}

export class PermissionViewState extends ProjectedViewState {
  @observable.ref data: PermissionRequestData;

  constructor(entity: PermissionRequestEntity) {
    super();
    this.data = entity.data();
    makeObservable(this);
  }

  update(entity: PermissionRequestEntity): void {
    this.data = entity.data();
  }

  @computed get options(): PermissionOptionView[] {
    return safeJsonParse<PermissionOptionView[]>(this.data.options_json, []);
  }

  @computed get rawInput(): unknown {
    return safeJsonParse<unknown>(this.data.raw_input_json, null);
  }
}

// ---------------------------------------------------------------------------
// Root Replicated View State + SivKit Projection
// ---------------------------------------------------------------------------

export class ReviewReplicaStore {
  readonly store: InMemoryStore;

  @observable hydrated = false;
  @observable.ref session: SessionViewState | null = null;
  @observable.ref document: DocumentViewState | null = null;
  readonly blocksById = observable.map<string, ReviewBlockViewState>(
    undefined,
    { deep: false },
  );
  readonly suggestionsById = observable.map<string, SuggestionViewState>(
    undefined,
    { deep: false },
  );
  readonly messagesById = observable.map<string, ChatMessageViewState>(
    undefined,
    { deep: false },
  );
  readonly permissionsById = observable.map<string, PermissionViewState>(
    undefined,
    { deep: false },
  );

  private lastSeq = 0;

  constructor() {
    this.store = new InMemoryStore();
    makeObservable(this);

    registerProjection(this.store, (delta, store) => {
      this.projectDelta(delta, store);
    });
  }

  @computed get orderedSuggestions(): SuggestionViewState[] {
    return [...this.suggestionsById.values()].sort(
      (a, b) => a.data.rank - b.data.rank,
    );
  }

  @computed get orderedMessages(): ChatMessageViewState[] {
    return [...this.messagesById.values()].sort(
      (a, b) => a.data.rank - b.data.rank,
    );
  }

  @computed get latestAssistantMessage(): ChatMessageViewState | null {
    const list = this.orderedMessages;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].data.role === "assistant") return list[i];
    }
    return null;
  }

  @computed get pendingPermissions(): PermissionViewState[] {
    return [...this.permissionsById.values()].filter(
      (p) => p.data.status === "pending",
    );
  }

  getBlockByBlockId(blockId: string): ReviewBlockViewState | undefined {
    return this.blocksById.get(`block:${blockId}`);
  }

  computeVisualProjection(
    declinedLocally: readonly string[],
  ): SuggestionVisualProjection {
    const declinedSet = new Set(declinedLocally);
    return projectSuggestionsToVisuals(
      this.orderedSuggestions.map((s) => ({
        id: s.publicId,
        operation: s.data.operation,
        kind: s.data.kind,
        replacement: s.spec.replacement ?? null,
        resolved: s.resolved,
        declinedLocally: declinedSet.has(s.publicId),
      })),
    );
  }

  @action({ name: "replica.applySnapshot", issuer: "service" })
  applySnapshot(msg: StoreSnapshotMessage): void {
    this.lastSeq = msg.seq;
    // Clear existing entities via a clean delete + create delta so projection stays authoritative.
    const deletes = [...this.store.find({})].map((ent) => Change.delete(ent));
    const creates: Change[] = [];
    const seenIds = new Set<string>();
    for (const rec of msg.entities) {
      try {
        const entity = loadFromDict(rec.data as any);
        if (seenIds.has(entity.id)) continue;
        seenIds.add(entity.id);
        creates.push(Change.create(entity));
      } catch (err) {
        console.warn("[PametReview] Skipping malformed snapshot entity:", err);
      }
    }
    if (deletes.length) {
      this.store.applyDelta(Delta.fromChanges(deletes));
    }
    if (creates.length) {
      this.store.applyDelta(Delta.fromChanges(creates));
    }
    this.hydrated = true;
  }

  @action({ name: "replica.applyDelta", issuer: "service" })
  applyDeltaMessage(msg: StoreDeltaMessage): "applied" | "stale" | "resync" {
    if (!this.hydrated) return "resync";
    if (msg.seq <= this.lastSeq) return "stale";
    if (msg.prevSeq !== this.lastSeq) return "resync";
    try {
      const delta = new Delta(msg.delta);
      this.store.applyDelta(delta);
      this.lastSeq = msg.seq;
      return "applied";
    } catch {
      return "resync";
    }
  }

  private projectDelta(delta: Delta, store: InMemoryStore): void {
    for (const change of delta.changes()) {
      const entity = store.findOne({ id: change.entityId });
      if (!entity) {
        // Entity deleted
        if (this.session?.data.id === change.entityId) this.session = null;
        if (change.entityId === DOCUMENT_ENTITY_ID) this.document = null;
        this.blocksById.delete(change.entityId);
        this.suggestionsById.delete(change.entityId);
        this.messagesById.delete(change.entityId);
        this.permissionsById.delete(change.entityId);
        continue;
      }

      if (entity instanceof ReviewSession) {
        if (this.session) this.session.update(entity);
        else this.session = new SessionViewState(entity);
      } else if (entity instanceof DocumentResource) {
        if (this.document) this.document.update(entity);
        else this.document = new DocumentViewState(entity);
      } else if (entity instanceof ReviewBlock) {
        const existing = this.blocksById.get(entity.id);
        if (existing) existing.update(entity);
        else this.blocksById.set(entity.id, new ReviewBlockViewState(entity));
      } else if (entity instanceof Suggestion) {
        const existing = this.suggestionsById.get(entity.id);
        if (existing) existing.update(entity);
        else
          this.suggestionsById.set(entity.id, new SuggestionViewState(entity));
      } else if (entity instanceof ChatMessageEntity) {
        const existing = this.messagesById.get(entity.id);
        if (existing) existing.update(entity);
        else
          this.messagesById.set(entity.id, new ChatMessageViewState(entity));
      } else if (entity instanceof PermissionRequestEntity) {
        const existing = this.permissionsById.get(entity.id);
        if (existing) existing.update(entity);
        else
          this.permissionsById.set(entity.id, new PermissionViewState(entity));
      }
    }
  }
}
