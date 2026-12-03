/**
 * Mobile sync controller for Pamet Phone.
 *
 * Bridges:
 * - XMPP/WebRTC session (`startPhoneSession`)
 * - Chunked JSON-RPC (`PametRpcClient`) for project listing, opening & image files
 * - Bidirectional per-project WSSS (`WebSocketSyncedStore` over `chunkedSyncTransport`)
 * - Offline-first IndexedDB snapshots (`offlineCache`)
 * - Live projection from `InMemoryStore` into `PhoneViewState` & `PageViewState`
 * - Local undo/redo delta history
 */

import { runInAction } from "mobx";
import { InMemoryStore } from "sivkit/storage/domain-store/InMemoryStore";
import { WebSocketSyncedStore } from "sivkit/storage/sync/WebSocketSyncedStore";
import { dumpToDict, loadFromDict } from "sivkit/model/Entity";
import { Delta } from "sivkit/model/Delta";
import type { Origin } from "sivkit/storage/domain-store/Origin";
import { PAMET_INMEMORY_STORE_CONFIG } from "@/storage/PametStore";
import { Page } from "@/model/Page";
import { Note } from "@/model/Note";
import { Arrow } from "@/model/Arrow";
import { PageViewState } from "@/views/page/PageViewState";
import { pamet } from "@/app/facade";
import { chunkedSyncTransport } from "@/shared/chunkedChannel";
import {
  CONFIG_SYNC_CHANNEL,
  parseProjectChannelLabel,
  RPC_CHANNEL,
} from "@/shared/linkChannels";
import {
  chunkedDataChannelRpcTransport,
  PametRpcClient,
  type TrackedProjectInfo,
} from "@/shared/rpcClient";
import { offlineCache } from "./offlineCache";
import { MobileImageLoader } from "./mobileImageLoader";
import {
  forgetPairing,
  loadPairing,
  type PhoneSessionHandle,
  startPhoneSession,
} from "./session";
import type { PhoneViewState } from "./phoneViewState";

const MAX_UNDO_DEPTH = 60;
const SNAPSHOT_DEBOUNCE_MS = 1200;

export class MobileSyncController {
  readonly state: PhoneViewState;
  readonly projectStore: InMemoryStore;
  readonly configStore: InMemoryStore;
  readonly imageLoader: MobileImageLoader;

  private session: PhoneSessionHandle | null = null;
  private rpcClient: PametRpcClient | null = null;
  private configSync: WebSocketSyncedStore | null = null;
  private projectSync: WebSocketSyncedStore | null = null;
  private projectSyncId: string | null = null;

  private undoStack: Delta[] = [];
  private redoStack: Delta[] = [];
  private isUndoRedoing = false;
  private isHydratingCache = false;

  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly projectStoreListener: (delta: Delta, origin?: Origin) => void;

  constructor(state: PhoneViewState) {
    this.state = state;
    this.projectStore = new InMemoryStore(PAMET_INMEMORY_STORE_CONFIG);
    this.configStore = new InMemoryStore();
    this.imageLoader = new MobileImageLoader();

    // Wire Pamet's global facade store + custom file resolver so DirectRenderer
    // and existing views read directly from our synced mobile store.
    pamet._currentProjectStore = this.projectStore;
    pamet.customFileUrlResolver = (path) => this.imageLoader.resolveOrQueue(path);

    this.projectStoreListener = (delta, origin) =>
      this.onProjectStoreChanges(delta, origin);
    this.projectStore.addOnChangesCallback(this.projectStoreListener);
  }

  get rpc(): PametRpcClient | null {
    return this.rpcClient;
  }

  showToast(message: string, durationMs = 2600): void {
    if (this.toastTimer) clearTimeout(this.toastTimer);
    runInAction(() => {
      this.state.toastMessage = message;
    });
    this.toastTimer = setTimeout(() => {
      runInAction(() => {
        this.state.toastMessage = null;
      });
    }, durationMs);
  }

  /**
   * Boot from IndexedDB cache immediately (offline-first) and start WebRTC
   * signaling if already paired.
   */
  async boot(): Promise<void> {
    const [cachedProjects, nav, savedPairing] = await Promise.all([
      offlineCache.loadProjects(),
      offlineCache.loadNavigationState(),
      Promise.resolve(loadPairing()),
    ]);

    runInAction(() => {
      this.state.pairing = savedPairing;
      this.state.projects = cachedProjects;
      this.state.lastPageByProject = nav.lastPageByProject;
    });

    const initialProjectId =
      nav.lastProjectId ?? cachedProjects[0]?.id ?? null;
    if (initialProjectId) {
      await this.hydrateProjectFromCache(initialProjectId);
    }

    if (savedPairing) {
      this.startSession("");
    }
  }

  pairWithText(pairingText: string): void {
    this.stopSession();
    this.startSession(pairingText);
  }

  unpair(): void {
    this.stopSession();
    forgetPairing();
    this.disposeProjectSync();
    this.projectStore.clear();
    void offlineCache.clearAll();
    runInAction(() => {
      this.state.pairing = null;
      this.state.projects = [];
      this.state.activeProjectId = null;
      this.state.activePageId = null;
      this.state.pages = [];
      this.state.currentPageVS = null;
      this.state.projectSyncPhase = "idle";
      this.state.rpcReady = false;
    });
  }

  reconnect(): void {
    if (this.session) {
      this.session.reconnect();
    } else if (this.state.pairing) {
      this.startSession("");
    }
  }

  private startSession(pairingText: string): void {
    this.stopSession();
    this.session = startPhoneSession(pairingText, {
      log: (line) => runInAction(() => this.state.pushLog(line)),
      onPaired: (pairing) => {
        runInAction(() => {
          this.state.pairing = pairing;
        });
        this.showToast(`Paired with ${pairing.desktop.name}`);
      },
      onSignalingStatus: (status) => {
        runInAction(() => {
          this.state.signalingStatus = status;
        });
      },
      onLinkStatus: (status) => {
        runInAction(() => {
          this.state.linkStatus = status;
          if (status !== "connected") {
            this.state.rpcReady = false;
            if (this.state.activeProjectId && this.state.projectSyncPhase === "live") {
              this.state.projectSyncPhase = "offline";
            }
          }
        });
      },
      onDataChannel: (channel) => this.handleDataChannel(channel),
    });
  }

  private stopSession(): void {
    this.disposeConfigSync();
    this.disposeProjectSync();
    this.disposeRpc();
    this.session?.stop();
    this.session = null;
  }

  private handleDataChannel(channel: RTCDataChannel): void {
    const label = channel.label;
    runInAction(() => this.state.pushLog(`data channel: ${label}`));

    if (label === RPC_CHANNEL) {
      this.attachRpcChannel(channel);
      return;
    }

    if (label === CONFIG_SYNC_CHANNEL) {
      this.attachConfigChannel(channel);
      return;
    }

    const projectId = parseProjectChannelLabel(label);
    if (projectId) {
      this.attachProjectChannel(projectId, channel);
    }
  }

  private attachRpcChannel(channel: RTCDataChannel): void {
    this.disposeRpc();
    const transport = chunkedDataChannelRpcTransport(channel);
    const client = new PametRpcClient(transport);
    this.rpcClient = client;
    this.imageLoader.setRpc(client);

    const onReady = () => {
      if (this.rpcClient !== client) return;
      runInAction(() => {
        this.state.rpcReady = true;
      });
      void this.refreshProjectsFromDesktop();
    };

    if (transport.isOpen()) {
      onReady();
    } else {
      transport.onOpen(onReady);
    }
    transport.onClose(() => {
      if (this.rpcClient !== client) return;
      this.rpcClient = null;
      this.imageLoader.setRpc(null);
      runInAction(() => {
        this.state.rpcReady = false;
      });
    });
  }

  private disposeRpc(): void {
    this.rpcClient?.close();
    this.rpcClient = null;
    this.imageLoader.setRpc(null);
    runInAction(() => {
      this.state.rpcReady = false;
    });
  }

  private attachConfigChannel(channel: RTCDataChannel): void {
    this.disposeConfigSync();
    const sync = new WebSocketSyncedStore({
      role: "receiver",
      transport: chunkedSyncTransport(channel),
      onDisconnected: () => {
        if (this.configSync === sync) {
          runInAction(() => this.state.pushLog("config sync disconnected"));
        }
      },
    });
    sync.setStore(this.configStore);
    this.configSync = sync;
    sync.initialize().catch((err) => {
      runInAction(() => this.state.pushLog(`config sync error: ${err}`));
    });
  }

  private disposeConfigSync(): void {
    this.configSync?.dispose();
    this.configSync = null;
  }

  async refreshProjectsFromDesktop(): Promise<void> {
    if (!this.rpcClient) return;
    try {
      const { projects } = await this.rpcClient.listProjects();
      await offlineCache.saveProjects(projects);
      runInAction(() => {
        this.state.projects = projects;
      });

      const targetId =
        this.state.activeProjectId &&
        projects.some((p) => p.id === this.state.activeProjectId)
          ? this.state.activeProjectId
          : projects[0]?.id ?? null;

      if (targetId) {
        await this.selectProject(targetId);
      }
    } catch (err) {
      runInAction(() => this.state.pushLog(`listProjects failed: ${err}`));
    }
  }

  async selectProject(projectId: string): Promise<void> {
    const switching = this.state.activeProjectId !== projectId;
    if (switching) {
      this.disposeProjectSync();
      this.clearUndoHistory();
      await this.hydrateProjectFromCache(projectId);
      void offlineCache.saveNavigationState(
        projectId,
        this.state.lastPageByProject,
      );
    }

    if (!this.rpcClient || !this.session) {
      return;
    }

    if (this.projectSync && this.projectSyncId === projectId) {
      return;
    }

    runInAction(() => {
      this.state.projectSyncPhase = "syncing";
      this.state.projectSyncError = null;
    });

    try {
      await this.rpcClient.openProject(projectId);
      this.session.openProjectChannel(projectId);
    } catch (err) {
      runInAction(() => {
        this.state.projectSyncPhase = "error";
        this.state.projectSyncError = String(err);
      });
    }
  }

  private async hydrateProjectFromCache(projectId: string): Promise<void> {
    runInAction(() => {
      this.state.activeProjectId = projectId;
    });
    const snapshot = await offlineCache.loadProjectSnapshot(projectId);
    if (this.state.activeProjectId !== projectId) return;

    if (snapshot && snapshot.entities.length > 0) {
      this.isHydratingCache = true;
      try {
        this.projectStore.clear();
        for (const raw of snapshot.entities) {
          try {
            const entity = loadFromDict(raw as any);
            this.projectStore.insertOne(entity);
          } catch {
            // Skip unknown/corrupted cached entities gracefully.
          }
        }
      } finally {
        this.isHydratingCache = false;
      }
      runInAction(() => {
        this.state.lastSyncedAt = snapshot.updatedAt;
        if (this.state.projectSyncPhase !== "live") {
          this.state.projectSyncPhase = "cached";
        }
      });
      this.rebuildPagesAndOpenActive();
    } else {
      this.projectStore.clear();
      runInAction(() => {
        this.state.pages = [];
        this.state.activePageId = null;
        this.state.currentPageVS = null;
      });
    }
  }

  /**
   * Attach a live bidirectional WSSS `WebSocketSyncedStore` for `projectId`.
   * Exposed as a method so unit tests can attach a synthetic data channel too.
   */
  attachProjectChannel(projectId: string, channel: RTCDataChannel): void {
    if (this.state.activeProjectId && this.state.activeProjectId !== projectId) {
      return;
    }
    this.disposeProjectSync();
    this.projectSyncId = projectId;

    const sync = new WebSocketSyncedStore({
      role: "receiver",
      transport: chunkedSyncTransport(channel),
      onDisconnected: () => {
        if (this.projectSync !== sync) return;
        runInAction(() => {
          this.state.projectSyncPhase = "offline";
          this.state.pushLog(`project ${projectId} sync disconnected`);
        });
      },
    });
    sync.setStore(this.projectStore);
    this.projectSync = sync;

    sync.initialize().then(
      () => {
        if (this.projectSync !== sync) return;
        this.clearUndoHistory();
        runInAction(() => {
          this.state.activeProjectId = projectId;
          this.state.projectSyncPhase = "live";
          this.state.projectSyncError = null;
          this.state.lastSyncedAt = Date.now();
          this.state.pushLog(`project ${projectId} synced live`);
        });
        this.rebuildPagesAndOpenActive();
        this.scheduleSnapshotSave();
      },
      (err) => {
        if (this.projectSync !== sync) return;
        runInAction(() => {
          this.state.projectSyncPhase = "error";
          this.state.projectSyncError = String(err);
          this.state.pushLog(`project ${projectId} sync failed: ${err}`);
        });
      },
    );
  }

  private disposeProjectSync(): void {
    this.projectSync?.dispose();
    this.projectSync = null;
    this.projectSyncId = null;
  }

  // -------------------------------------------------------------------------
  // Store -> Mobile ViewState live projection
  // -------------------------------------------------------------------------

  private rebuildPagesAndOpenActive(): void {
    const pages = Array.from(this.projectStore.find({ type: Page })) as Page[];
    pages.sort((a, b) => a.name.localeCompare(b.name));

    const projectId = this.state.activeProjectId;
    const savedPageId = projectId ? this.state.lastPageByProject[projectId] : undefined;
    const projectInfo = this.state.activeProject;

    const targetPage =
      pages.find((p) => p.id === this.state.activePageId) ??
      pages.find((p) => p.id === savedPageId) ??
      pages.find((p) => p.id === projectInfo?.home_page_id) ??
      pages[0] ??
      null;

    runInAction(() => {
      this.state.pages = pages;
    });

    if (targetPage) {
      this.openPage(targetPage.id);
    } else {
      runInAction(() => {
        this.state.activePageId = null;
        this.state.currentPageVS = null;
      });
      this.imageLoader.setContext(this.state.activeProjectId, null);
    }
  }

  openPage(pageId: string): void {
    const page = this.projectStore.findOne({ id: pageId, type: Page }) as Page | undefined;
    if (!page) return;

    const notes = Array.from(
      this.projectStore.find({ parentId: page.id, type: Note }),
    ) as Note[];
    const arrows = Array.from(
      this.projectStore.find({ parentId: page.id, type: Arrow }),
    ) as Arrow[];

    const pageVS = new PageViewState(page, notes, arrows);
    this.imageLoader.setContext(this.state.activeProjectId, pageVS);

    runInAction(() => {
      this.state.activePageId = page.id;
      this.state.currentPageVS = pageVS;
      this.state.selectedNoteId = null;
      this.state.connectFromNoteId = null;
      if (this.state.activeProjectId) {
        this.state.lastPageByProject = {
          ...this.state.lastPageByProject,
          [this.state.activeProjectId]: page.id,
        };
      }
    });

    if (this.state.activeProjectId) {
      void offlineCache.saveNavigationState(
        this.state.activeProjectId,
        this.state.lastPageByProject,
      );
    }
  }

  private onProjectStoreChanges(delta: Delta, origin?: Origin): void {
    const sync = this.projectSync;
    const isRemote = Boolean(sync && origin === sync.origin);
    const isRollback = Boolean(sync && origin === sync.rollbackOrigin);
    const isLocalEdit = !isRemote && !isRollback && !this.isHydratingCache;

    // Forward local edits (including undo/redo) to the desktop WSSS authority
    if (isLocalEdit && sync && this.state.projectSyncPhase === "live" && !delta.isEmpty()) {
      sync.pushDelta(delta).catch((err) => {
        runInAction(() => {
          this.state.pushLog(`pushDelta failed: ${err}`);
        });
        this.showToast("Failed to sync change to desktop");
      });
    }

    // Track local edits for mobile undo/redo
    if (isLocalEdit && !this.isUndoRedoing && this.state.projectSyncPhase === "live") {
      this.pushUndoDelta(delta);
    }

    // Update page list & active PageViewState incrementally
    let pagesChanged = false;
    const currentPageVS = this.state.currentPageVS;
    const activePageId = this.state.activePageId;

    runInAction(() => {
      for (const change of delta.changes()) {
        const entity = this.projectStore.findOne({ id: change.entityId });

        // Handle Page create/update/delete
        const typeName =
          change.forwardComponent?.type_name ?? change.reverseComponent?.type_name;
        if (entity instanceof Page || typeName === "Page") {
          pagesChanged = true;
          if (currentPageVS && change.entityId === activePageId) {
            if (change.isUpdate()) {
              currentPageVS.updateFromChange(change);
            } else if (change.isDelete()) {
              this.state.activePageId = null;
              this.state.currentPageVS = null;
            }
          }
          continue;
        }

        if (!currentPageVS || !activePageId) continue;

        if (change.isCreate() && (entity instanceof Note || entity instanceof Arrow)) {
          if (entity.parentId === activePageId) {
            if (!currentPageVS.viewStateForElementId(entity.id)) {
              currentPageVS.addViewStateForElement(entity);
              if (entity instanceof Note && entity.content.image?.path) {
                this.imageLoader.resolveOrQueue(entity.content.image.path);
              }
            }
          }
        } else if (change.isUpdate()) {
          const existingVS = currentPageVS.viewStateForElementId(change.entityId);
          if (existingVS) {
            existingVS.updateFromChange(change);
            if (entity instanceof Note && entity.content.image?.path) {
              this.imageLoader.resolveOrQueue(entity.content.image.path);
            }
          } else if (
            (entity instanceof Note || entity instanceof Arrow) &&
            entity.parentId === activePageId
          ) {
            currentPageVS.addViewStateForElement(entity);
          }
        } else if (change.isDelete()) {
          const existingVS = currentPageVS.viewStateForElementId(change.entityId);
          if (existingVS) {
            currentPageVS.selectedElementsVS.delete(existingVS);
            currentPageVS.noteViewStatesById.delete(change.entityId);
            currentPageVS.arrowViewStatesById.delete(change.entityId);
            if (this.state.selectedNoteId === change.entityId) {
              this.state.selectedNoteId = null;
            }
          }
        }
      }

      if (currentPageVS) {
        currentPageVS.renderIdx++;
      }
      if (isRemote) {
        this.state.lastSyncedAt = Date.now();
      }
    });

    if (pagesChanged) {
      const pages = Array.from(this.projectStore.find({ type: Page })) as Page[];
      pages.sort((a, b) => a.name.localeCompare(b.name));
      runInAction(() => {
        this.state.pages = pages;
      });
      if (!this.state.activePageId && pages.length > 0) {
        this.openPage(pages[0].id);
      }
    }

    if (this.state.projectSyncPhase === "live") {
      this.scheduleSnapshotSave();
    }
  }

  private scheduleSnapshotSave(): void {
    const projectId = this.state.activeProjectId;
    if (!projectId) return;
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(() => {
      if (this.state.activeProjectId !== projectId) return;
      const entities: Record<string, unknown>[] = [];
      for (const entity of this.projectStore.find({})) {
        entities.push(dumpToDict(entity) as unknown as Record<string, unknown>);
      }
      void offlineCache.saveProjectSnapshot(projectId, entities);
    }, SNAPSHOT_DEBOUNCE_MS);
  }

  // -------------------------------------------------------------------------
  // Local Undo / Redo
  // -------------------------------------------------------------------------

  private pushUndoDelta(delta: Delta): void {
    if (delta.isEmpty()) return;
    this.undoStack.push(delta);
    if (this.undoStack.length > MAX_UNDO_DEPTH) {
      this.undoStack.shift();
    }
    this.redoStack = [];
    this.syncUndoFlags();
  }

  private clearUndoHistory(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.syncUndoFlags();
  }

  private syncUndoFlags(): void {
    runInAction(() => {
      this.state.canUndo = this.undoStack.length > 0;
      this.state.canRedo = this.redoStack.length > 0;
    });
  }

  undo(): boolean {
    const delta = this.undoStack.pop();
    if (!delta) return false;
    this.isUndoRedoing = true;
    try {
      this.projectStore.applyDelta(delta.reversed());
      this.redoStack.push(delta);
    } finally {
      this.isUndoRedoing = false;
      this.syncUndoFlags();
    }
    return true;
  }

  redo(): boolean {
    const delta = this.redoStack.pop();
    if (!delta) return false;
    this.isUndoRedoing = true;
    try {
      this.projectStore.applyDelta(delta);
      this.undoStack.push(delta);
    } finally {
      this.isUndoRedoing = false;
      this.syncUndoFlags();
    }
    return true;
  }

  dispose(): void {
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.projectStore.removeOnChangesCallback(this.projectStoreListener);
    this.stopSession();
    this.imageLoader.dispose();
    pamet.customFileUrlResolver = null;
    pamet._currentProjectStore = null;
  }
}
