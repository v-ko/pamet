import { makeAutoObservable, observable } from "mobx";
import type { LinkStatus } from "sivkit/peers/peerLink";
import type { SignalingStatus } from "sivkit/peers/xmppSignaling";
import type { PageViewState } from "@/views/page/PageViewState";
import type { Page } from "@/model/Page";
import type { TrackedProjectInfo } from "@/shared/rpcClient";
import type { Pairing } from "./session";
import { ThemePreference } from "@/app/theme";

export type MobileSheet =
  | "none"
  | "projects"
  | "pages"
  | "search"
  | "note-edit"
  | "quick-capture"
  | "settings";

export type ProjectSyncPhase =
  | "idle"
  | "cached"
  | "syncing"
  | "live"
  | "offline"
  | "error";

export class PhoneViewState {
  pairing: Pairing | null = null;
  signalingStatus: SignalingStatus = "offline";
  linkStatus: LinkStatus = "offline";
  rpcReady = false;
  projectSyncPhase: ProjectSyncPhase = "idle";
  projectSyncError: string | null = null;
  lastSyncedAt: number | null = null;

  projects: TrackedProjectInfo[] = [];
  activeProjectId: string | null = null;
  activePageId: string | null = null;
  pages: Page[] = [];
  currentPageVS: PageViewState | null = null;

  activeSheet: MobileSheet = "none";
  editingNoteId: string | null = null;
  selectedNoteId: string | null = null;
  connectFromNoteId: string | null = null;
  pendingFocusNoteId: string | null = null;
  searchQuery = "";

  themePreference: ThemePreference = ThemePreference.Auto;
  toastMessage: string | null = null;
  logs: string[] = [];

  // Tracked per-project last visited page id
  lastPageByProject: Record<string, string> = {};

  // Undo/redo availability flags for toolbar buttons
  canUndo = false;
  canRedo = false;

  constructor() {
    makeAutoObservable(this, {
      currentPageVS: observable.ref,
      pages: observable.shallow,
      projects: observable.shallow,
    });
  }

  get activeProject(): TrackedProjectInfo | null {
    if (!this.activeProjectId) return null;
    return this.projects.find((p) => p.id === this.activeProjectId) ?? null;
  }

  get activePage(): Page | null {
    if (!this.activePageId) return null;
    return this.pages.find((p) => p.id === this.activePageId) ?? null;
  }

  get isConnected(): boolean {
    return this.linkStatus === "connected" && this.projectSyncPhase === "live";
  }

  get isReadOnlyCache(): boolean {
    return this.projectSyncPhase === "cached" || this.projectSyncPhase === "offline";
  }

  pushLog(line: string): void {
    const stamp = new Date().toTimeString().slice(0, 8);
    this.logs.push(`[${stamp}] ${line}`);
    if (this.logs.length > 200) {
      this.logs.splice(0, this.logs.length - 200);
    }
  }
}
