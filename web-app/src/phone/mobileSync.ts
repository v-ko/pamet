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
  parseProjectChannelLabel,
  RPC_CHANNEL,
} from "@/shared/linkChannels";
import {
  chunkedDataChannelRpcTransport,
  PametRpcClient,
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
  readonly imageLoader: MobileImageLoader;

  private session: PhoneSessionHandle | null = null;
  private rpcClient: PametRpcClient | null = null;
  private projectSync: WebSocketSyncedStore | null = null;
  private projectSyncId: string | null = null;

  private undoStack: Delta[] = [];
  private redoStack: Delta[] = [];
  private isUndoRedoing = false;
  private isHydratingCache = false;
  private isRollingBackPush = false;
  private attachedGlobals = false;
  private projectSwitchGen = 0;

  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly projectStoreListener: (delta: Delta, origin?: Origin) => void;
  private readonly fileUrlResolver: (path: string) => string | null;

  constructor(state: PhoneViewState) {
    this.state = state;
    this.projectStore = new InMemoryStore(PAMET_INMEMORY_STORE_CONFIG);
    this.imageLoader = new MobileImageLoader();

    this.projectStoreListener = (delta, origin) =>
      this.onProjectStoreChanges(delta, origin);
    this.fileUrlResolver = (path) => this.imageLoader.resolveOrQueue(path);
  }

  /**
   * Wire Pamet's global facade store + custom file resolver + store listener.
   * Safe to call repeatedly across React 18 StrictMode mount/unmount/remount cycles.
   */
  private ensureAttached(): void {
    this.imageLoader.resetForBoot();
    pamet._currentProjectStore = this.projectStore;
    pamet.customFileUrlResolver = this.fileUrlResolver;
    if (!this.attachedGlobals) {
      this.projectStore.addOnChangesCallback(this.projectStoreListener);
      this.attachedGlobals = true;
    }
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
    this.ensureAttached();
    const gen = ++this.projectSwitchGen;
    const [cachedProjects, nav, savedPairing] = await Promise.all([
      offlineCache.loadProjects(),
      offlineCache.loadNavigationState(),
      Promise.resolve(loadPairing()),
    ]);
    if (gen !== this.projectSwitchGen) return;

    runInAction(() => {
      this.state.pairing = savedPairing;
      this.state.projects = cachedProjects;
      this.state.lastPageByProject = nav.lastPageByProject;
    });

    const initialProjectId =
      nav.lastProjectId ?? cachedProjects[0]?.id ?? null;
    if (initialProjectId) {
      await this.hydrateProjectFromCache(initialProjectId, gen);
    }
    if (gen !== this.projectSwitchGen) return;

    if (savedPairing) {
      this.startSession("");
    }
  }

  pairWithText(pairingText: string): void {
    this.ensureAttached();
    this.stopSession();
    this.startSession(pairingText);
  }

  unpair(): void {
    this.projectSwitchGen++;
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    this.stopSession();
    forgetPairing();
    this.disposeProjectSync();
    this.imageLoader.setContext(null, null);
    this.imageLoader.clearObjectUrls();
    this.projectStore.clear();
    void offlineCache.clearAll();
    runInAction(() => {
      this.state.pairing = null;
      this.state.projects = [];
      this.state.activeProjectId = null;
      this.state.activePageId = null;
      this.state.pages = [];
      this.state.currentPageVS = null;
      this.state.selectedNoteId = null;
      this.state.editingNoteId = null;
      this.state.connectFromNoteId = null;
      this.state.projectSyncPhase = "idle";
      this.state.rpcReady = false;
    });
  }

  reconnect(): void {
    this.ensureAttached();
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

    const projectId = parseProjectChannelLabel(label);
    if (projectId) {
      this.attachProjectChannel(projectId, channel);
    } else {
      channel.close();
    }
  }

  private attachRpcChannel(channel: RTCDataChannel): void {
    this.disposeRpc();
    const transport = chunkedDataChannelRpcTransport(channel);
    let client: PametRpcClient;
    client = new PametRpcClient(transport, {
      onOpen: () => {
        if (this.rpcClient !== client) return;
        runInAction(() => {
          this.state.rpcReady = true;
        });
        void this.refreshProjectsFromDesktop();
      },
      onClose: () => {
        if (this.rpcClient !== client) return;
        this.rpcClient = null;
        this.imageLoader.setRpc(null);
        runInAction(() => {
          this.state.rpcReady = false;
        });
      },
    });
    this.rpcClient = client;
    this.imageLoader.setRpc(client);
  }

  private disposeRpc(): void {
    this.rpcClient?.close();
    this.rpcClient = null;
    this.imageLoader.setRpc(null);
    runInAction(() => {
      this.state.rpcReady = false;
    });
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
    this.ensureAttached();
    const switching = this.state.activeProjectId !== projectId;
    const gen = switching ? ++this.projectSwitchGen : this.projectSwitchGen;

    if (switching) {
      this.disposeProjectSync();
      this.clearUndoHistory();
      await this.hydrateProjectFromCache(projectId, gen);
      if (gen !== this.projectSwitchGen) return;
      void offlineCache.saveNavigationState(
        projectId,
        this.state.lastPageByProject,
      );
    }

    if (!this.rpcClient || !this.session) {
      return;
    }

    // Only skip opening if this project is ALREADY live or actively syncing cleanly.
    if (
      this.projectSync &&
      this.projectSyncId === projectId &&
      (this.state.projectSyncPhase === "live" || this.state.projectSyncPhase === "syncing")
    ) {
      return;
    }

    if (this.projectSync && this.projectSyncId === projectId) {
      this.disposeProjectSync();
    }

    runInAction(() => {
      this.state.projectSyncPhase = "syncing";
      this.state.projectSyncError = null;
    });

    try {
      await this.rpcClient.openProject(projectId);
      if (gen !== this.projectSwitchGen || this.state.activeProjectId !== projectId) {
        return;
      }
      this.session?.openProjectChannel(projectId);
    } catch (err) {
      if (gen !== this.projectSwitchGen || this.state.activeProjectId !== projectId) {
        return;
      }
      this.disposeProjectSync();
      runInAction(() => {
        this.state.projectSyncPhase = "error";
        this.state.projectSyncError = String(err);
      });
    }
  }

  private async hydrateProjectFromCache(projectId: string, gen?: number): Promise<void> {
    this.imageLoader.setProject(projectId);
    runInAction(() => {
      this.state.activeProjectId = projectId;
    });
    const snapshot = await offlineCache.loadProjectSnapshot(projectId);
    if (
      this.state.activeProjectId !== projectId ||
      (gen !== undefined && gen !== this.projectSwitchGen)
    ) {
      return;
    }

    if (snapshot && snapshot.entities.length > 0) {
      const loadedEntities = [];
      for (const raw of snapshot.entities) {
        try {
          loadedEntities.push(loadFromDict(raw as any));
        } catch {
          // Skip unknown/corrupted cached entities gracefully.
        }
      }
      this.isHydratingCache = true;
      try {
        this.projectStore.clear();
        if (loadedEntities.length > 0) {
          this.projectStore.loadData(loadedEntities);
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
      this.rebuildPagesAndOpenActive({ preserveViewport: false });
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
    this.ensureAttached();
    if (this.state.activeProjectId && this.state.activeProjectId !== projectId) {
      channel.close();
      return;
    }
    this.disposeProjectSync();
    this.projectSyncId = projectId;

    const sync = new WebSocketSyncedStore({
      role: "receiver",
      transport: chunkedSyncTransport(channel),
      onDisconnected: () => {
        if (this.projectSync !== sync) return;
        this.disposeProjectSync();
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
        this.rebuildPagesAndOpenActive({ preserveViewport: true });
        this.scheduleSnapshotSave();
      },
      (err) => {
        if (this.projectSync !== sync) return;
        this.disposeProjectSync();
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

  private rebuildPagesAndOpenActive(options?: { preserveViewport?: boolean }): void {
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
      this.openPage(targetPage.id, {
        force: true,
        preserveViewport: options?.preserveViewport ?? true,
      });
    } else {
      runInAction(() => {
        this.state.activePageId = null;
        this.state.currentPageVS = null;
      });
      this.imageLoader.setContext(this.state.activeProjectId, null);
    }
  }

  openPage(
    pageId: string,
    options?: { force?: boolean; preserveViewport?: boolean },
  ): void {
    const prevPageVS = this.state.currentPageVS;
    const samePage = prevPageVS?.page().id === pageId;
    if (samePage && !options?.force) {
      return;
    }

    const page = this.projectStore.findOne({ id: pageId, type: Page }) as Page | undefined;
    if (!page) return;

    // Ensure imageLoader points at the right project BEFORE PageViewState constructs
    // NoteViewStates and invokes pamet.customFileUrlResolver.
    this.imageLoader.setProject(this.state.activeProjectId);

    const notes = Array.from(
      this.projectStore.find({ parentId: page.id, type: Note }),
    ) as Note[];
    const arrows = Array.from(
      this.projectStore.find({ parentId: page.id, type: Arrow }),
    ) as Arrow[];

    const pageVS = new PageViewState(page, notes, arrows);

    // Preserve camera & selection across reconnects / cached->live upgrades on the same page
    const shouldPreserve =
      Boolean(options?.preserveViewport && samePage && prevPageVS) &&
      (prevPageVS!.noteViewStatesById.size > 0 || notes.length === 0);

    const prevSelectedId = shouldPreserve ? this.state.selectedNoteId : null;
    if (shouldPreserve && prevPageVS) {
      runInAction(() => {
        pageVS.viewportCenter = prevPageVS.viewportCenter;
        pageVS.viewportHeight = prevPageVS.viewportHeight;
        pageVS.viewportGeometry = [...prevPageVS.viewportGeometry] as [
          number,
          number,
          number,
          number,
        ];
        if (prevSelectedId) {
          const nvs = pageVS.noteViewStatesById.get(prevSelectedId);
          if (nvs) pageVS.selectedElementsVS.add(nvs);
        }
      });
    }

    this.imageLoader.setContext(this.state.activeProjectId, pageVS);

    runInAction(() => {
      this.state.activePageId = page.id;
      this.state.currentPageVS = pageVS;
      this.state.selectedNoteId =
        prevSelectedId && pageVS.noteViewStatesById.has(prevSelectedId)
          ? prevSelectedId
          : null;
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
    const isRollback = Boolean(
      this.isRollingBackPush || (sync && origin === sync.rollbackOrigin),
    );
    const isLocalEdit = !isRemote && !isRollback && !this.isHydratingCache;

    // Forward local edits (including undo/redo) to the desktop WSSS authority
    if (isLocalEdit && sync && this.state.projectSyncPhase === "live" && !delta.isEmpty()) {
      sync.pushDelta(delta).catch((err) => {
        runInAction(() => {
          this.state.pushLog(`pushDelta failed: ${err}`);
        });
        // Roll back the unpushed local edit so local state never silently diverges.
        if (this.projectSync === sync && !delta.isEmpty()) {
          this.isRollingBackPush = true;
          try {
            this.projectStore.applyDelta(delta.reversed());
            if (this.undoStack[this.undoStack.length - 1] === delta) {
              this.undoStack.pop();
              this.syncUndoFlags();
            }
          } catch {
            // If rollback fails because of subsequent edits, resync cleanly.
          } finally {
            this.isRollingBackPush = false;
          }
        }
        this.showToast("Failed to sync change to desktop — reverted");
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
            // Handle remote move of a note/arrow OFF the currently open page
            if (
              (entity instanceof Note || entity instanceof Arrow) &&
              entity.parentId !== activePageId
            ) {
              currentPageVS.selectedElementsVS.delete(existingVS);
              currentPageVS.noteViewStatesById.delete(change.entityId);
              currentPageVS.arrowViewStatesById.delete(change.entityId);
              if (this.state.selectedNoteId === change.entityId) {
                this.state.selectedNoteId = null;
              }
              if (this.state.editingNoteId === change.entityId) {
                this.state.editingNoteId = null;
                if (this.state.activeSheet === "note-edit") {
                  this.state.activeSheet = "none";
                }
              }
            } else {
              existingVS.updateFromChange(change);
              if (entity instanceof Note && entity.content.image?.path) {
                this.imageLoader.resolveOrQueue(entity.content.image.path);
              }
            }
          } else if (
            (entity instanceof Note || entity instanceof Arrow) &&
            entity.parentId === activePageId
          ) {
            currentPageVS.addViewStateForElement(entity);
            if (entity instanceof Note && entity.content.image?.path) {
              this.imageLoader.resolveOrQueue(entity.content.image.path);
            }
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
            if (this.state.editingNoteId === change.entityId) {
              this.state.editingNoteId = null;
              if (this.state.activeSheet === "note-edit") {
                this.state.activeSheet = "none";
              }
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
    if (this.state.isReadOnlyCache) {
      this.showToast("Connect to desktop (live sync) to undo");
      return false;
    }
    const delta = this.undoStack[this.undoStack.length - 1];
    if (!delta) return false;
    this.isUndoRedoing = true;
    try {
      this.projectStore.applyDelta(delta.reversed());
      this.undoStack.pop();
      this.redoStack.push(delta);
      return true;
    } catch {
      // Entity was likely modified or deleted remotely; drop stale entry safely.
      this.undoStack.pop();
      this.showToast("Cannot undo — item changed on desktop");
      return false;
    } finally {
      this.isUndoRedoing = false;
      this.syncUndoFlags();
    }
  }

  redo(): boolean {
    if (this.state.isReadOnlyCache) {
      this.showToast("Connect to desktop (live sync) to redo");
      return false;
    }
    const delta = this.redoStack[this.redoStack.length - 1];
    if (!delta) return false;
    this.isUndoRedoing = true;
    try {
      this.projectStore.applyDelta(delta);
      this.redoStack.pop();
      this.undoStack.push(delta);
      return true;
    } catch {
      this.redoStack.pop();
      this.showToast("Cannot redo — item changed on desktop");
      return false;
    } finally {
      this.isUndoRedoing = false;
      this.syncUndoFlags();
    }
  }

  dispose(): void {
    this.projectSwitchGen++;
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.attachedGlobals) {
      this.projectStore.removeOnChangesCallback(this.projectStoreListener);
      this.attachedGlobals = false;
    }
    this.stopSession();
    this.imageLoader.dispose();
    if (pamet.customFileUrlResolver === this.fileUrlResolver) {
      pamet.customFileUrlResolver = null;
    }
    if (pamet._currentProjectStore === this.projectStore) {
      pamet._currentProjectStore = null;
    }
  }
}
