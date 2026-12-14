/**
 * Shared host-level manager for the local T3 Code server.
 *
 * Maintains a single persistent Effect RPC connection (`orchestration.subscribeShell`)
 * with automatic reconnect, exposes workspace-sorted thread summaries to all open
 * review sessions, and multiplexes per-thread live projections (`orchestration.subscribeThread`).
 */

import * as crypto from "node:crypto";
import type { T3Status, T3ThreadSummary } from "@shared/model/types";
import {
  T3Connection,
  T3TokenProvider,
  buildT3DesktopUrl,
  findLocalT3Server,
  readLocalT3EnvironmentId,
  type T3ServerEndpoint,
} from "./T3Connection";
import {
  applyT3ThreadDelta,
  deriveT3ThreadSummary,
  extractT3PendingPermissions,
  isActiveT3Thread,
  isSubagentT3Thread,
  mapT3ProjectionToChatMessages,
  type MappedT3ChatMessage,
  type MappedT3Permission,
} from "./t3Projection";

export interface T3ThreadStreamUpdate {
  threadId: string;
  title: string;
  status: T3Status;
  error: string | null;
  messages: MappedT3ChatMessage[];
  permissions: MappedT3Permission[];
}

export interface T3ThreadStreamCallbacks {
  onUpdate(update: T3ThreadStreamUpdate): void;
}

interface ThreadSubscription {
  id: string;
  threadId: string;
  callbacks: T3ThreadStreamCallbacks;
  projection: Record<string, unknown>;
  streamId: string | null;
  closed: boolean;
}

export interface T3BridgeManagerOptions {
  t3Home?: string;
  endpointFinder?: () => T3ServerEndpoint | null;
  tokenProvider?: T3TokenProvider;
  retryDelayMs?: number;
}

export class T3BridgeManager {
  private readonly t3Home?: string;
  private readonly endpointFinder: () => T3ServerEndpoint | null;
  private readonly tokenProvider: T3TokenProvider;
  private readonly retryDelayMs: number;

  private conn: T3Connection | null = null;
  private connected = false;
  private environmentId: string | null = null;
  private disposed = false;
  private started = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly projects = new Map<string, Record<string, unknown>>();
  private readonly threads = new Map<string, Record<string, unknown>>();
  private readonly threadSubs = new Map<string, ThreadSubscription>();
  private readonly stateListeners = new Set<() => void>();

  constructor(opts: T3BridgeManagerOptions = {}) {
    this.t3Home = opts.t3Home;
    this.endpointFinder =
      opts.endpointFinder ?? (() => findLocalT3Server(this.t3Home));
    this.tokenProvider =
      opts.tokenProvider ?? new T3TokenProvider({ t3Home: this.t3Home });
    this.retryDelayMs = opts.retryDelayMs ?? 3000;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get currentEnvironmentId(): string | null {
    return this.environmentId ?? readLocalT3EnvironmentId(this.t3Home);
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.environmentId = readLocalT3EnvironmentId(this.t3Home);
    void this.connectOnce();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const sub of this.threadSubs.values()) {
      sub.closed = true;
    }
    this.threadSubs.clear();
    this.stateListeners.clear();
    const conn = this.conn;
    this.conn = null;
    this.connected = false;
    if (conn) await conn.close();
  }

  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private emitStateChanged(): void {
    for (const listener of [...this.stateListeners]) {
      try {
        listener();
      } catch {
        // isolate
      }
    }
  }

  private projectRootsMap(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [id, proj] of this.projects.entries()) {
      const root = proj.workspaceRoot ?? proj.path ?? proj.root;
      if (typeof root === "string" && root.trim()) {
        out.set(id, root.trim());
      }
    }
    return out;
  }

  listThreads(workspaceRoots: readonly string[] = []): T3ThreadSummary[] {
    const projectRoots = this.projectRootsMap();
    const summaries: T3ThreadSummary[] = [];
    for (const thread of this.threads.values()) {
      if (!isActiveT3Thread(thread) || isSubagentT3Thread(thread)) continue;
      summaries.push(deriveT3ThreadSummary(thread, projectRoots, workspaceRoots));
    }
    summaries.sort((a, b) => {
      if (Boolean(a.workspaceMatch) !== Boolean(b.workspaceMatch)) {
        return a.workspaceMatch ? -1 : 1;
      }
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      const aTime = a.updatedAt ? Date.parse(a.updatedAt) : 0;
      const bTime = b.updatedAt ? Date.parse(b.updatedAt) : 0;
      if (aTime !== bTime) return bTime - aTime;
      return a.title.localeCompare(b.title);
    });
    return summaries;
  }

  getThreadSummary(
    threadId: string,
    workspaceRoots: readonly string[] = [],
  ): T3ThreadSummary | null {
    const thread = this.threads.get(threadId);
    if (!thread) return null;
    return deriveT3ThreadSummary(thread, this.projectRootsMap(), workspaceRoots);
  }

  /**
   * Returns the single currently-running non-subagent T3 thread matching this workspace,
   * or null if 0 or >1 threads are running (avoids ambiguous auto-suggestions).
   */
  findSingleRunningWorkspaceThread(
    workspaceRoots: readonly string[],
  ): T3ThreadSummary | null {
    if (!this.connected) return null;
    const all = this.listThreads(workspaceRoots);
    const matchingRunning = all.filter((t) => t.isRunning && t.workspaceMatch);
    if (matchingRunning.length === 1) return matchingRunning[0];
    if (matchingRunning.length > 1) return null;
    const anyRunning = all.filter((t) => t.isRunning);
    return anyRunning.length === 1 ? anyRunning[0] : null;
  }

  desktopUrlForThread(threadId: string): string | null {
    return buildT3DesktopUrl(threadId, this.currentEnvironmentId);
  }

  /**
   * Subscribes to live chat messages, status, and permissions of one T3 thread.
   * Automatically re-subscribes if the local T3 server reconnects.
   */
  subscribeThread(
    threadId: string,
    callbacks: T3ThreadStreamCallbacks,
  ): () => void {
    const id = crypto.randomUUID();
    const sub: ThreadSubscription = {
      id,
      threadId,
      callbacks,
      projection: {},
      streamId: null,
      closed: false,
    };
    this.threadSubs.set(id, sub);
    if (this.conn?.isOpen && this.connected) {
      void this.attachThreadSubscription(this.conn, sub);
    } else {
      callbacks.onUpdate({
        threadId,
        title: this.getThreadSummary(threadId)?.title ?? threadId,
        status: "connecting",
        error: this.connected
          ? null
          : "Waiting for local T3 Code server connection…",
        messages: [],
        permissions: [],
      });
    }
    return () => {
      sub.closed = true;
      this.threadSubs.delete(id);
      const streamId = sub.streamId;
      sub.streamId = null;
      if (streamId && this.conn?.isOpen) {
        void this.conn.unsubscribe(streamId);
      }
    };
  }

  async sendPrompt(threadId: string, text: string): Promise<string> {
    const conn = this.requireConnection();
    const clean = text.trim();
    if (!clean) throw new Error("Prompt text must not be empty.");
    const commandId = crypto.randomUUID();
    const messageId = crypto.randomUUID();
    const thread = this.threads.get(threadId);
    const dispatchMode = thread?.activeRunId
      ? { type: "queue_after_active" }
      : { type: "start_immediately" };
    await conn.request("orchestration.dispatchCommand", {
      type: "message.dispatch",
      commandId,
      threadId,
      messageId,
      text: clean,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode,
    });
    return commandId;
  }

  async cancelTurn(threadId: string): Promise<void> {
    const conn = this.requireConnection();
    const thread = this.threads.get(threadId);
    const runId =
      (typeof thread?.activeRunId === "string" && thread.activeRunId) ||
      (typeof thread?.latestRunId === "string" && thread.latestRunId) ||
      null;
    if (!runId) return;
    await conn.request("orchestration.dispatchCommand", {
      type: "run.interrupt",
      commandId: crypto.randomUUID(),
      threadId,
      runId,
    });
  }

  async resolvePermission(
    threadId: string,
    requestId: string,
    accepted: boolean,
    note = "",
  ): Promise<void> {
    const conn = this.requireConnection();
    const cmd: Record<string, unknown> = {
      type: "runtime-request.respond",
      commandId: crypto.randomUUID(),
      threadId,
      requestId,
      decision: accepted ? "accept" : "decline",
    };
    const trimmed = note.trim();
    const thread = this.threads.get(threadId);
    const pending =
      thread?.pendingRuntimeRequest &&
      typeof thread.pendingRuntimeRequest === "object"
        ? (thread.pendingRuntimeRequest as Record<string, unknown>)
        : null;
    if (!accepted && trimmed && pending?.supportsFeedback !== false) {
      cmd.feedback = trimmed;
    }
    await conn.request("orchestration.dispatchCommand", cmd);
  }

  private requireConnection(): T3Connection {
    if (!this.conn || !this.conn.isOpen || !this.connected) {
      throw new Error("Not connected to the local T3 Code server.");
    }
    return this.conn;
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce();
    }, this.retryDelayMs);
  }

  private async connectOnce(): Promise<void> {
    if (this.disposed) return;
    this.environmentId =
      readLocalT3EnvironmentId(this.t3Home) ?? this.environmentId;
    const endpoint = this.endpointFinder();
    if (!endpoint) {
      this.scheduleReconnect();
      return;
    }

    const conn = new T3Connection(this.tokenProvider);
    try {
      await conn.connect(endpoint);
      if (this.disposed) {
        await conn.close();
        return;
      }
      this.conn = conn;

      conn.onClose(() => {
        if (this.conn !== conn) return;
        this.conn = null;
        const wasConnected = this.connected;
        this.connected = false;
        for (const sub of this.threadSubs.values()) {
          sub.streamId = null;
          if (!sub.closed) {
            sub.callbacks.onUpdate({
              threadId: sub.threadId,
              title: this.getThreadSummary(sub.threadId)?.title ?? sub.threadId,
              status: "connecting",
              error: "Disconnected from local T3 Code server — reconnecting…",
              messages: mapT3ProjectionToChatMessages(sub.projection),
              permissions: [],
            });
          }
        }
        if (wasConnected) this.emitStateChanged();
        this.scheduleReconnect();
      });

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error("Timed out waiting for T3 shell snapshot."));
          }
        }, 15_000);

        const done = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };

        void conn
          .subscribe(
            "orchestration.subscribeShell",
            {},
            (value) => {
              if (!value || typeof value !== "object") return;
              const rec = value as Record<string, unknown>;
              const kind = rec.kind;
              if (
                kind === "snapshot" &&
                rec.snapshot &&
                typeof rec.snapshot === "object"
              ) {
                const snap = rec.snapshot as Record<string, unknown>;
                const isProjectOnly =
                  "resolvedRepositoryIdentityRoots" in rec &&
                  !Array.isArray(snap.threads) &&
                  !Array.isArray(snap.archivedThreads);
                this.applyShellSnapshot(snap, isProjectOnly);
                done();
              } else if (kind === "events" && Array.isArray(rec.events)) {
                for (const ev of rec.events) {
                  if (ev && typeof ev === "object") {
                    this.applyShellEvent(ev as Record<string, unknown>);
                  }
                }
              } else {
                this.applyShellEvent(rec);
              }
            },
            (err) => {
              done(err ?? new Error("T3 shell stream closed"));
            },
          )
          .catch((err) => done(err instanceof Error ? err : new Error(String(err))));
      });

      if (this.disposed || this.conn !== conn) {
        await conn.close();
        return;
      }

      this.connected = true;
      this.emitStateChanged();

      // Re-attach any active per-thread subscriptions
      for (const sub of this.threadSubs.values()) {
        if (!sub.closed) {
          void this.attachThreadSubscription(conn, sub);
        }
      }
    } catch {
      await conn.close().catch(() => {});
      if (this.conn === conn) {
        this.conn = null;
        this.connected = false;
      }
      this.scheduleReconnect();
    }
  }

  private async attachThreadSubscription(
    conn: T3Connection,
    sub: ThreadSubscription,
  ): Promise<void> {
    if (sub.closed || !conn.isOpen) return;
    try {
      const streamId = await conn.subscribe(
        "orchestration.subscribeThread",
        { threadId: sub.threadId },
        (value) => {
          if (sub.closed || !value || typeof value !== "object") return;
          const rec = value as Record<string, unknown>;
          const kind = rec.kind;
          let changed = false;
          if (
            kind === "snapshot" &&
            rec.projection &&
            typeof rec.projection === "object"
          ) {
            for (const k of Object.keys(sub.projection)) delete sub.projection[k];
            Object.assign(
              sub.projection,
              rec.projection as Record<string, unknown>,
            );
            changed = true;
          } else if (kind === "delta" || kind === "event") {
            changed = applyT3ThreadDelta(sub.projection, rec);
          } else if (kind === "events" && Array.isArray(rec.events)) {
            for (const ev of rec.events) {
              if (ev && typeof ev === "object") {
                changed =
                  applyT3ThreadDelta(
                    sub.projection,
                    ev as Record<string, unknown>,
                  ) || changed;
              }
            }
          }
          if (!changed) return;
          this.pushThreadSubUpdate(sub);
        },
        (err) => {
          if (sub.closed) return;
          sub.streamId = null;
          sub.callbacks.onUpdate({
            threadId: sub.threadId,
            title: this.getThreadSummary(sub.threadId)?.title ?? sub.threadId,
            status: err ? "error" : "disconnected",
            error: err ? err.message : "T3 thread stream ended.",
            messages: mapT3ProjectionToChatMessages(sub.projection),
            permissions: [],
          });
        },
      );
      if (sub.closed) {
        await conn.unsubscribe(streamId);
        return;
      }
      sub.streamId = streamId;
    } catch (err) {
      if (sub.closed) return;
      sub.callbacks.onUpdate({
        threadId: sub.threadId,
        title: this.getThreadSummary(sub.threadId)?.title ?? sub.threadId,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
        messages: mapT3ProjectionToChatMessages(sub.projection),
        permissions: [],
      });
    }
  }

  private pushThreadSubUpdate(sub: ThreadSubscription): void {
    const shellThread = this.threads.get(sub.threadId);
    const projThread =
      sub.projection.thread && typeof sub.projection.thread === "object"
        ? (sub.projection.thread as Record<string, unknown>)
        : undefined;
    const merged: Record<string, unknown> = {
      id: sub.threadId,
      ...(shellThread ?? {}),
      ...(projThread ?? {}),
    };
    const permissions = extractT3PendingPermissions(sub.projection, shellThread);
    const rawStatus = String(merged.status ?? "idle").toLowerCase();
    let status: T3Status = "attached";
    if (permissions.length > 0 || rawStatus === "waiting") {
      status = "waiting";
    } else if (
      rawStatus === "running" ||
      rawStatus === "starting" ||
      rawStatus === "preparing" ||
      rawStatus === "queued"
    ) {
      status = "running";
    } else if (rawStatus === "failed") {
      status = "error";
    }
    const title = String(merged.title ?? sub.threadId);
    sub.callbacks.onUpdate({
      threadId: sub.threadId,
      title,
      status,
      error: status === "error" ? "Last T3 run failed." : null,
      messages: mapT3ProjectionToChatMessages(sub.projection),
      permissions,
    });
  }

  private applyShellSnapshot(
    snapshot: Record<string, unknown>,
    projectsOnly: boolean,
  ): void {
    if (Array.isArray(snapshot.projects)) {
      for (const proj of snapshot.projects) {
        if (proj && typeof proj === "object" && (proj as Record<string, unknown>).id) {
          const rec = proj as Record<string, unknown>;
          this.projects.set(String(rec.id), rec);
        }
      }
    }
    if (projectsOnly) {
      this.emitStateChanged();
      return;
    }
    this.threads.clear();
    const buckets = [snapshot.threads, snapshot.archivedThreads];
    for (const bucket of buckets) {
      if (!Array.isArray(bucket)) continue;
      for (const item of bucket) {
        if (item && typeof item === "object" && (item as Record<string, unknown>).id) {
          const rec = item as Record<string, unknown>;
          if (rec.deletedAt == null) {
            this.threads.set(String(rec.id), rec);
          }
        }
      }
    }
    this.emitStateChanged();
  }

  private applyShellEvent(payload: Record<string, unknown>): void {
    const kind = String(payload.kind ?? "");
    const event =
      payload.event && typeof payload.event === "object"
        ? (payload.event as Record<string, unknown>)
        : payload;

    const proj =
      (payload.project && typeof payload.project === "object"
        ? (payload.project as Record<string, unknown>)
        : null) ??
      (event.project && typeof event.project === "object"
        ? (event.project as Record<string, unknown>)
        : null);
    if (proj?.id) {
      this.projects.set(String(proj.id), proj);
      if (kind === "project.updated") {
        this.emitStateChanged();
        return;
      }
    }
    if (kind === "project.removed") {
      const pid = String(payload.projectId ?? event.projectId ?? "");
      if (pid) {
        this.projects.delete(pid);
        this.emitStateChanged();
      }
      return;
    }
    if (kind === "thread.removed") {
      const removedId = String(payload.threadId ?? event.threadId ?? "");
      if (removedId) {
        this.threads.delete(removedId);
        this.emitStateChanged();
      }
      return;
    }
    const thread =
      (payload.thread && typeof payload.thread === "object"
        ? (payload.thread as Record<string, unknown>)
        : null) ??
      (event.thread && typeof event.thread === "object"
        ? (event.thread as Record<string, unknown>)
        : null);
    if (thread?.id) {
      const tid = String(thread.id);
      if (thread.deletedAt != null) {
        this.threads.delete(tid);
      } else {
        this.threads.set(tid, thread);
      }
      this.emitStateChanged();
      for (const sub of this.threadSubs.values()) {
        if (!sub.closed && sub.threadId === tid) {
          this.pushThreadSubUpdate(sub);
        }
      }
    }
  }
}
