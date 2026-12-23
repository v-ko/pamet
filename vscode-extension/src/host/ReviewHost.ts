/**
 * Main VS Code Extension Host orchestrator for Pamet Guided Review.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type * as vscode from "vscode";
import {
  isWebviewCommandMessage,
  type CommandReplyMessage,
  type HostToWebviewMessage,
  type WebviewCommandPayload,
} from "@shared/model/protocol";
import type { AcpAgentPreset, NavigationTargetView } from "@shared/model/types";
import { SessionController, type SessionHostHooks } from "./SessionController";
import { SyntaxHighlighter } from "./syntax";
import { FileWatchers } from "./watchers";
import {
  McpHttpServer,
  type McpCallContext,
  type McpToolDefinition,
  type McpToolHandler,
} from "./mcpServer";
import { DEFAULT_ACP_PRESETS, probeAcpPresets } from "./acp/presets";
import { probeAcpEndpointSessions } from "./acp/AcpClientManager";
import { T3BridgeManager } from "./t3/T3BridgeManager";
import { contained, git } from "./git";
import {
  captureInspection,
  coresOverlap,
  describeCore,
  liveDiff,
  nearbyUncoveredRuns,
  rangeCores,
  repositoryOf,
  splitRunProblems,
  uncoveredCores,
  type Core,
  type FileDiff,
} from "./spans";
import { parseBlocks, resolveBlocks } from "./reviewBlocks";

const VIEW_TYPE = "pametReview.session";
const GIT_SCHEME = "pamet-review-git";
const MAX_HTML_EMBED_BYTES = 256 * 1024;
const SESSION_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

interface SessionListEntry {
  session: string;
  document: string;
  open: boolean;
  pinned: boolean;
}

function slugifySessionName(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/\.(md|markdown)$/i, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return /^[a-z0-9]/.test(base) ? base : `review-${base || "session"}`;
}

export class ReviewHost implements vscode.Disposable {
  private readonly storageRoot: string;
  private readonly sessions = new Map<string, SessionController>();
  private readonly loadingSessions = new Map<string, Promise<SessionController>>();
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private readonly panelDetachers = new Map<string, () => void>();
  private readonly watchedBySession = new Map<string, Set<string>>();
  private readonly highlighter: SyntaxHighlighter;
  private readonly watchers: FileWatchers;
  private readonly t3Bridge: T3BridgeManager;
  private readonly disposables: vscode.Disposable[] = [];
  private mcpServer: McpHttpServer | null = null;
  private opening: Promise<unknown> = Promise.resolve();
  private activeSessionName: string | null = null;

  constructor(
    private readonly vscodeApi: typeof import("vscode"),
    private readonly context: vscode.ExtensionContext,
  ) {
    const baseStorage =
      context.storageUri?.fsPath ??
      path.join(context.globalStorageUri.fsPath, "fallback-workspace");
    this.storageRoot = path.join(baseStorage, "pamet-review");
    this.highlighter = new SyntaxHighlighter(vscodeApi);
    this.watchers = new FileWatchers(vscodeApi, () => {
      for (const session of this.sessions.values()) {
        void session.refreshLiveBlocks();
      }
    });
    this.t3Bridge = new T3BridgeManager();
  }

  async activate(): Promise<void> {
    await fs.mkdir(this.storageRoot, { recursive: true });
    this.t3Bridge.start();

    // Virtual document provider for HEAD content in native vscode.diff views
    this.disposables.push(
      this.vscodeApi.workspace.registerTextDocumentContentProvider(GIT_SCHEME, {
        provideTextDocumentContent: async (uri) => {
          const params = new URLSearchParams(uri.query);
          const root = params.get("root");
          const file = params.get("file");
          const ref = params.get("ref");
          if (!root || !file) return "";
          if (!ref) return "";
          try {
            return await git(root, ["show", `${ref}:${file}`]);
          } catch {
            return "";
          }
        },
      }),
    );

    // Webview panel serializer (cleanly restores panels across VS Code restarts)
    this.disposables.push(
      this.vscodeApi.window.registerWebviewPanelSerializer(VIEW_TYPE, {
        deserializeWebviewPanel: async (panel, state: unknown) => {
          let panelDisposed = false;
          const earlyDispose = panel.onDidDispose(() => {
            panelDisposed = true;
          });
          const sessionName =
            state &&
            typeof state === "object" &&
            typeof (state as Record<string, unknown>).session === "string"
              ? ((state as Record<string, unknown>).session as string)
              : undefined;
          if (!sessionName) {
            earlyDispose.dispose();
            try {
              panel.dispose();
            } catch {
              // already disposed
            }
            return;
          }
          try {
            const controller = await this.getOrLoadSession(sessionName);
            earlyDispose.dispose();
            if (panelDisposed) return;
            // If another live panel was already opened for this session while loading,
            // dispose this duplicate deserialized panel instead of clobbering it.
            const existing = this.panels.get(controller.name);
            if (existing) {
              try {
                existing.reveal(undefined, false);
                panel.dispose();
                return;
              } catch {
                this.detachPanel(controller.name, existing);
              }
            }
            this.bindPanel(controller, panel);
          } catch {
            earlyDispose.dispose();
            if (!panelDisposed) {
              try {
                panel.dispose();
              } catch {
                // already disposed
              }
            }
          }
        },
      }),
    );

    // Track dirty Markdown editors & theme/config changes
    this.disposables.push(
      this.vscodeApi.workspace.onDidChangeTextDocument((e) => {
        for (const s of this.sessions.values()) {
          if (s.docPath === e.document.uri.fsPath) {
            void s.syncFromDisk();
          }
        }
      }),
      this.vscodeApi.workspace.onDidSaveTextDocument((doc) => {
        for (const s of this.sessions.values()) {
          if (s.docPath === doc.uri.fsPath) {
            void s.syncFromDisk();
          }
        }
      }),
      this.vscodeApi.window.onDidChangeActiveColorTheme(() => {
        this.highlighter.invalidate();
        for (const s of this.sessions.values()) {
          void s.refreshLiveBlocks();
        }
      }),
      this.vscodeApi.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration("pametReview.syntaxHighlighting") ||
          e.affectsConfiguration("guidedCodeReview.syntaxHighlighting") ||
          e.affectsConfiguration("workbench.colorTheme") ||
          e.affectsConfiguration("editor.tokenColorCustomizations")
        ) {
          this.highlighter.invalidate();
          for (const s of this.sessions.values()) {
            void s.refreshLiveBlocks();
          }
        }
        if (
          e.affectsConfiguration("pametReview.mcpPort") ||
          e.affectsConfiguration("guidedCodeReview.mcpPort")
        ) {
          void this.configureMcpServer();
        }
        if (e.affectsConfiguration("pametReview.acpAgents")) {
          for (const s of this.sessions.values()) {
            void s.refreshAcpPresets();
          }
        }
      }),
    );

    this.registerCommands();
    this.registerLanguageModelTools();
    await this.configureMcpServer();
  }

  dispose(): void {
    void this.t3Bridge.dispose();
    void this.mcpServer?.stop();
    this.watchers.dispose();
    this.highlighter.dispose();
    for (const detacher of this.panelDetachers.values()) detacher();
    this.panelDetachers.clear();
    for (const panel of this.panels.values()) {
      try {
        panel.dispose();
      } catch {
        // already disposed
      }
    }
    this.panels.clear();
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  private registerCommands(): void {
    this.disposables.push(
      this.vscodeApi.commands.registerCommand(
        "pametReview.openSession",
        async (uri?: vscode.Uri) => {
          const target =
            uri?.fsPath ?? this.activeMarkdownDocumentPath();
          if (target) {
            await this.openSession(target);
            return;
          }
          await this.pickAndOpenSession(false, true);
        },
      ),
      this.vscodeApi.commands.registerCommand(
        "pametReview.openExistingSession",
        async () => {
          await this.pickAndOpenSession(false, false);
        },
      ),
      this.vscodeApi.commands.registerCommand(
        "pametReview.openPinnedSession",
        async () => {
          await this.pickAndOpenSession(true, false);
        },
      ),
      this.vscodeApi.commands.registerCommand(
        "pametReview.deleteSession",
        async () => {
          const entries = await this.listSessions();
          if (!entries.length) {
            void this.vscodeApi.window.showInformationMessage(
              "No Pamet Guided Review sessions found.",
            );
            return;
          }
          const picked = await this.vscodeApi.window.showQuickPick(
            entries.map((e) => ({
              label: `${e.pinned ? "$(pin) " : ""}${e.session}`,
              description: e.document,
              session: e.session,
            })),
            {
              canPickMany: true,
              placeHolder: "Select review sessions to delete (keeps Markdown files)",
            },
          );
          if (!picked?.length) return;
          for (const item of picked) {
            await this.deleteSession(item.session);
          }
        },
      ),
      this.vscodeApi.commands.registerCommand(
        "pametReview.connectAcpAgent",
        async () => {
          const session = this.activeSessionName
            ? this.sessions.get(this.activeSessionName)
            : [...this.sessions.values()][0];
          if (!session) {
            void this.vscodeApi.window.showWarningMessage(
              "Open a Pamet Guided Review session first.",
            );
            return;
          }
          const presets = await this.getConfiguredAcpPresets();
          if (!presets.length) {
            void this.vscodeApi.window.showInformationMessage(
              "No ACP endpoints configured yet. Add one via the Agent picker in the review toolbar or `pametReview.acpAgents` settings.",
            );
            return;
          }
          const picked = await this.vscodeApi.window.showQuickPick(
            presets.map((p) => ({
              label: p.label,
              description:
                p.url?.trim() ||
                `${p.command ?? ""} ${(p.args ?? []).join(" ")}`.trim(),
              detail: p.available ? "Ready" : "Unavailable",
              id: p.id,
            })),
            { placeHolder: "Select an ACP endpoint to connect to this session" },
          );
          if (!picked) return;
          try {
            await session.connectAcp(picked.id);
          } catch (err) {
            void this.vscodeApi.window.showErrorMessage(
              `ACP connect failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
      ),
      this.vscodeApi.commands.registerCommand(
        "pametReview.attachT3Thread",
        async () => {
          const session = this.activeSessionName
            ? this.sessions.get(this.activeSessionName)
            : [...this.sessions.values()][0];
          if (!session) {
            void this.vscodeApi.window.showWarningMessage(
              "Open a Pamet Guided Review session first.",
            );
            return;
          }
          if (!this.t3Bridge.isConnected) {
            void this.vscodeApi.window.showWarningMessage(
              "Local T3 Code server is not connected.",
            );
            return;
          }
          const threads = this.t3Bridge.listThreads(this.getWorkspaceRoots());
          if (!threads.length) {
            void this.vscodeApi.window.showInformationMessage(
              "No active T3 Code threads found.",
            );
            return;
          }
          const picked = await this.vscodeApi.window.showQuickPick(
            threads.map((t) => ({
              label: `${t.isRunning ? "$(sync~spin) " : t.isWaiting ? "$(bell) " : ""}${t.title}`,
              description: [t.branch, t.workspaceMatch ? "workspace" : null]
                .filter(Boolean)
                .join(" · "),
              detail: t.threadId,
              threadId: t.threadId,
            })),
            { placeHolder: "Select a T3 Code thread to attach to this session" },
          );
          if (!picked) return;
          try {
            await session.attachT3Thread(picked.threadId);
          } catch (err) {
            void this.vscodeApi.window.showErrorMessage(
              `Attach T3 thread failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
      ),
    );
  }

  private activeMarkdownDocumentPath(): string | undefined {
    const doc = this.vscodeApi.window.activeTextEditor?.document;
    if (
      doc &&
      doc.uri.scheme === "file" &&
      /\.(md|markdown)$/i.test(doc.uri.fsPath)
    ) {
      return doc.uri.fsPath;
    }
    return undefined;
  }

  private async pickAndOpenSession(
    pinnedOnly: boolean,
    includeNew: boolean,
  ): Promise<void> {
    const all = await this.listSessions();
    const filtered = pinnedOnly ? all.filter((e) => e.pinned) : all;
    const items: Array<vscode.QuickPickItem & { action: string; session?: string }> =
      filtered.map((e) => ({
        label: `${e.pinned ? "$(pin) " : ""}${e.session}`,
        description: e.document,
        action: "open",
        session: e.session,
      }));
    if (includeNew) {
      items.unshift({
        label: "$(add) New blank review session",
        description: "Start a scratch Markdown review session",
        action: "new",
      });
    }
    if (!items.length) {
      void this.vscodeApi.window.showInformationMessage(
        pinnedOnly
          ? "No pinned Pamet Guided Review sessions."
          : "No saved Pamet Guided Review sessions.",
      );
      return;
    }
    const picked = await this.vscodeApi.window.showQuickPick(items, {
      placeHolder: "Choose a Guided Review session",
    });
    if (!picked) return;
    if (picked.action === "new") {
      await this.openSession(undefined);
    } else if (picked.session) {
      const controller = await this.getOrLoadSession(picked.session);
      this.openPanelForSession(controller);
    }
  }

  // -------------------------------------------------------------------------
  // Session Registry & Persistence
  // -------------------------------------------------------------------------

  async listSessions(): Promise<SessionListEntry[]> {
    const entries: SessionListEntry[] = [];
    const seen = new Set<string>();

    for (const [name, controller] of this.sessions) {
      seen.add(name);
      entries.push({
        session: name,
        document: controller.docPath,
        open: this.panels.has(name),
        pinned: controller.isPinned,
      });
    }

    let dirs: string[] = [];
    try {
      dirs = await fs.readdir(this.storageRoot);
    } catch {
      dirs = [];
    }

    for (const dir of dirs) {
      if (seen.has(dir)) continue;
      const jsonPath = path.join(this.storageRoot, dir, "suggestions.json");
      try {
        const parsed = JSON.parse(await fs.readFile(jsonPath, "utf8")) as {
          document?: string;
          pinned?: boolean;
        };
        entries.push({
          session: dir,
          document:
            parsed.document ?? path.join(this.storageRoot, dir, "document.md"),
          open: false,
          pinned: Boolean(parsed.pinned),
        });
      } catch {
        // skip corrupt or partial folders
      }
    }

    return entries.sort((a, b) => a.session.localeCompare(b.session));
  }

  async openSession(
    docPath?: string,
    opts?: {
      t3ThreadId?: string;
      fromExternalMcp?: boolean;
      mcpContext?: McpCallContext;
    },
  ): Promise<{ session: string; document: string; t3ThreadId?: string }> {
    const task = this.opening.catch(() => {}).then(async () => {
      let canonicalPath: string | null = null;
      if (docPath) {
        if (!/\.(md|markdown)$/i.test(docPath)) {
          throw new Error("Guided Review requires a .md or .markdown file.");
        }
        canonicalPath = await fs.realpath(docPath);
        if (!(await this.isPathInWorkspace(canonicalPath))) {
          throw new Error("Document must reside inside the open workspace.");
        }
        // Join existing session for same canonical document path
        const existing = (await this.listSessions()).find(
          (e) => e.document === canonicalPath,
        );
        if (existing) {
          const controller = await this.getOrLoadSession(existing.session);
          this.openPanelForSession(controller);
          if (opts?.t3ThreadId) {
            await controller.attachT3Thread(opts.t3ThreadId);
          } else if (opts?.fromExternalMcp) {
            controller.notifyExternalMcpActivity(opts.mcpContext);
          }
          return {
            session: controller.name,
            document: controller.docPath,
            ...(controller.attachedT3ThreadId && {
              t3ThreadId: controller.attachedT3ThreadId,
            }),
          };
        }
      }

      const existingNames = new Set(
        (await this.listSessions()).map((e) => e.session),
      );
      const baseName = canonicalPath
        ? slugifySessionName(path.basename(canonicalPath))
        : "scratch";
      let name = baseName;
      let suffix = 2;
      while (existingNames.has(name)) {
        name = `${baseName}-${suffix++}`;
      }

      const controller = new SessionController(
        name,
        this.storageRoot,
        canonicalPath,
        this.createSessionHooks(name),
      );
      await controller.initialize();
      this.sessions.set(name, controller);
      this.openPanelForSession(controller);

      if (opts?.t3ThreadId) {
        await controller.attachT3Thread(opts.t3ThreadId);
      } else {
        if (opts?.fromExternalMcp) {
          controller.notifyExternalMcpActivity(opts.mcpContext);
        }
        const defaultAcp = this.vscodeApi.workspace
          .getConfiguration("pametReview")
          .get<string>("defaultAcpAgent", "");
        if (defaultAcp) {
          void controller.connectAcp(defaultAcp).catch(() => {});
        }
      }

      return {
        session: controller.name,
        document: controller.docPath,
        ...(controller.attachedT3ThreadId && {
          t3ThreadId: controller.attachedT3ThreadId,
        }),
      };
    });
    this.opening = task;
    return task;
  }

  private async getOrLoadSession(name: string): Promise<SessionController> {
    if (!SESSION_NAME_PATTERN.test(name)) {
      throw new Error(`Invalid session name: ${name}`);
    }
    const existing = this.sessions.get(name);
    if (existing) return existing;
    const inflight = this.loadingSessions.get(name);
    if (inflight) return inflight;

    const loader = (async () => {
      const jsonPath = path.join(this.storageRoot, name, "suggestions.json");
      let docPath: string | null = null;
      try {
        const parsed = JSON.parse(await fs.readFile(jsonPath, "utf8")) as {
          document?: string;
        };
        if (parsed.document) {
          const canonical = await fs.realpath(parsed.document);
          if (!(await this.isPathInWorkspace(canonical))) {
            throw new Error(
              `Session ${name} document is outside the open workspace.`,
            );
          }
          docPath = canonical;
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes("outside the open")) {
          throw err;
        }
        throw new Error(`Unknown suggestion session: ${name}`);
      }
      const controller = new SessionController(
        name,
        this.storageRoot,
        docPath,
        this.createSessionHooks(name),
      );
      await controller.initialize();
      this.sessions.set(name, controller);
      return controller;
    })();

    this.loadingSessions.set(name, loader);
    try {
      return await loader;
    } finally {
      this.loadingSessions.delete(name);
    }
  }

  private async deleteSession(name: string): Promise<void> {
    this.panelDetachers.get(name)?.();
    this.panelDetachers.delete(name);
    try {
      this.panels.get(name)?.dispose();
    } catch {
      // already disposed
    }
    this.panels.delete(name);
    this.sessions.get(name)?.dispose();
    this.sessions.delete(name);
    this.watchedBySession.delete(name);
    this.syncAllWatchers();
    await fs.rm(path.join(this.storageRoot, name), {
      recursive: true,
      force: true,
    });
  }

  // -------------------------------------------------------------------------
  // Webview Panel & RPC Handling
  // -------------------------------------------------------------------------

  private detachPanel(name: string, panel?: vscode.WebviewPanel): void {
    if (panel && this.panels.get(name) !== panel) return;
    this.panelDetachers.get(name)?.();
    this.panelDetachers.delete(name);
    this.panels.delete(name);
  }

  private safeAsWebviewUri(
    uri: vscode.Uri,
    preferredSessionName?: string,
  ): string | null {
    if (preferredSessionName) {
      const preferred = this.panels.get(preferredSessionName);
      if (preferred) {
        try {
          return preferred.webview.asWebviewUri(uri).toString();
        } catch {
          this.detachPanel(preferredSessionName, preferred);
        }
      }
    }
    for (const [name, panel] of [...this.panels.entries()]) {
      try {
        return panel.webview.asWebviewUri(uri).toString();
      } catch {
        // Panel was disposed without firing our cleanup yet — evict stale entry.
        this.detachPanel(name, panel);
      }
    }
    return null;
  }

  private webviewResourceRoots(): vscode.Uri[] {
    return [
      this.vscodeApi.Uri.file(
        path.join(this.context.extensionPath, "dist", "webview"),
      ),
      ...(this.vscodeApi.workspace.workspaceFolders ?? []).map((f) => f.uri),
    ];
  }

  private openPanelForSession(controller: SessionController): void {
    const existing = this.panels.get(controller.name);
    if (existing) {
      try {
        existing.reveal(undefined, false);
        this.activeSessionName = controller.name;
        return;
      } catch {
        // Panel was disposed — evict stale reference and recreate cleanly.
        this.detachPanel(controller.name, existing);
      }
    }

    const panel = this.vscodeApi.window.createWebviewPanel(
      VIEW_TYPE,
      `Review: ${path.basename(controller.docPath)}`,
      this.vscodeApi.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        enableFindWidget: true,
        localResourceRoots: this.webviewResourceRoots(),
      },
    );

    this.bindPanel(controller, panel);
  }

  private bindPanel(
    controller: SessionController,
    panel: vscode.WebviewPanel,
  ): void {
    const name = controller.name;
    let msgSub: vscode.Disposable | null = null;
    let viewStateSub: vscode.Disposable | null = null;
    let detach: (() => void) | null = null;
    let disposed = false;

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      msgSub?.dispose();
      viewStateSub?.dispose();
      detach?.();
      if (this.panels.get(name) === panel) {
        this.panelDetachers.delete(name);
        this.panels.delete(name);
      }
    };

    try {
      panel.onDidDispose(cleanup);
      panel.title = `Review: ${path.basename(controller.docPath)}`;
      // Ensure restored/deserialized panels always have up-to-date script & resource roots
      // before assigning HTML, otherwise webview.js can fail to load after reloads/upgrades.
      panel.webview.options = {
        enableScripts: true,
        localResourceRoots: this.webviewResourceRoots(),
      };

      const transport = {
        postMessage: (msg: HostToWebviewMessage) => {
          if (disposed) return;
          try {
            return Promise.resolve(panel.webview.postMessage(msg)).catch(() => {
              // panel closed
            });
          } catch {
            cleanup();
            return undefined;
          }
        },
      };

      // Clean up any previous panel registration for this session before replacing,
      // and register message/state listeners BEFORE setting webview.html so an
      // early `ready` handshake from the webview can never be dropped.
      this.detachPanel(name);
      this.panels.set(name, panel);
      this.activeSessionName = name;

      msgSub = panel.webview.onDidReceiveMessage(async (raw: unknown) => {
        if (disposed || !isWebviewCommandMessage(raw)) return;
        const reply: CommandReplyMessage = {
          type: "reply",
          call: raw.call,
          ok: true,
        };
        try {
          reply.result = await this.handleWebviewCommand(
            controller,
            panel,
            raw.payload,
          );
        } catch (err) {
          reply.ok = false;
          reply.error = err instanceof Error ? err.message : String(err);
        }
        if (disposed) return;
        try {
          await panel.webview.postMessage(reply);
        } catch {
          // panel closed
        }
      });

      viewStateSub = panel.onDidChangeViewState(() => {
        if (!disposed && panel.active) this.activeSessionName = name;
      });

      detach = controller.attachWebview(transport);
      this.panelDetachers.set(name, detach);

      panel.webview.html = this.buildWebviewHtml(panel.webview, name);

      // Refresh local assets now that a live webview panel exists to convert workspace URIs!
      void controller.refreshLiveBlocks();
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  private async handleWebviewCommand(
    controller: SessionController,
    panel: vscode.WebviewPanel,
    payload: WebviewCommandPayload,
  ): Promise<unknown> {
    switch (payload.command) {
      case "ready":
        controller.bridge.sendSnapshot({
          postMessage: (msg) => panel.webview.postMessage(msg),
        });
        return { session: controller.name };

      case "acceptSuggestion":
        await controller.acceptSuggestion(payload.id, payload.baseHash);
        return { accepted: payload.id };

      case "declineSuggestions":
        await controller.declineSuggestions(payload.ids);
        return { declined: payload.ids };

      case "undo":
        await controller.undo();
        return { ok: true };

      case "redo":
        await controller.redo();
        return { ok: true };

      case "sendPrompt":
        await controller.sendReaderPrompt({
          id: payload.id,
          text: payload.text,
          selection: payload.selection,
          selected: payload.selectedSuggestionId,
          declined: payload.declinedIds,
        });
        return { ok: true };

      case "cancelPrompt":
        await controller.cancelPrompt(payload.id);
        return { ok: true };

      case "openDocument": {
        const doc = await this.vscodeApi.workspace.openTextDocument(
          this.vscodeApi.Uri.file(controller.docPath),
        );
        await this.vscodeApi.window.showTextDocument(doc, {
          preview: false,
          viewColumn: panel.viewColumn ?? this.vscodeApi.ViewColumn.Active,
        });
        return { ok: true };
      }

      case "setPinned":
        await controller.setPinned(payload.pinned);
        return { pinned: payload.pinned };

      case "approveBlock":
        await controller.approveBlock(payload.blockId, payload.fingerprint);
        return { approved: payload.blockId };

      case "unapproveBlock":
        await controller.unapproveBlock(payload.blockId);
        return { unapproved: payload.blockId };

      case "openBlockSource":
        await this.navigateBlock(
          controller,
          payload.blockId,
          payload.targetId,
          "source",
          panel.viewColumn,
        );
        return { ok: true };

      case "openBlockDiff":
        await this.navigateBlock(
          controller,
          payload.blockId,
          payload.targetId,
          "diff",
          panel.viewColumn,
        );
        return { ok: true };

      case "openBlockLine":
        await this.navigateBlockLine(
          controller,
          payload.blockId,
          payload.side,
          payload.line,
          panel.viewColumn,
        );
        return { ok: true };

      case "openLink":
        await this.openLink(controller.docPath, payload.href, panel.viewColumn);
        return { ok: true };

      case "connectAcp": {
        const sessionId = await controller.connectAcp(
          payload.agentId,
          payload.sessionId ? { sessionId: payload.sessionId } : undefined,
        );
        return { sessionId };
      }

      case "disconnectAcp":
        await controller.disconnectAcp();
        return { ok: true };

      case "listAcpSessions": {
        const presets = await this.getConfiguredAcpPresets();
        const preset = presets.find((p) => p.id === payload.agentId);
        if (!preset) {
          throw new Error(`Unknown ACP endpoint: ${payload.agentId}`);
        }
        const cwd =
          this.vscodeApi.workspace.getWorkspaceFolder(
            this.vscodeApi.Uri.file(controller.docPath),
          )?.uri.fsPath ??
          this.vscodeApi.workspace.workspaceFolders?.[0]?.uri.fsPath ??
          path.dirname(controller.docPath);
        return probeAcpEndpointSessions(preset, cwd);
      }

      case "saveAcpEndpoint":
        return this.saveAcpEndpoint(payload.endpoint);

      case "removeAcpEndpoint":
        return this.removeAcpEndpoint(payload.agentId);

      case "attachT3Thread":
        return controller.attachT3Thread(payload.threadId);

      case "detachT3Thread":
        await controller.detachT3Thread();
        return { ok: true };

      case "openT3Thread": {
        const tid = payload.threadId || controller.attachedT3ThreadId;
        if (!tid) throw new Error("No T3 thread selected.");
        const url = this.t3Bridge.desktopUrlForThread(tid);
        if (!url) throw new Error("Local T3 environment ID is unavailable.");
        await this.vscodeApi.env.openExternal(this.vscodeApi.Uri.parse(url));
        return { url };
      }

      case "dismissLastAgentHint":
        controller.dismissLastAgentHint();
        return { ok: true };

      case "copyReconnectPrompt": {
        const prompt = `Reconnect to Pamet Guided Review session "${controller.name}" (${controller.docPath}) using guidedReview_openSession and guidedReview_waitForFeedback.`;
        await this.vscodeApi.env.clipboard.writeText(prompt);
        return { prompt };
      }

      case "resolvePermission":
        controller.resolvePermission(payload.requestId, payload.optionId);
        return { ok: true };
    }
  }

  private buildWebviewHtml(
    webview: vscode.Webview,
    sessionName: string,
  ): string {
    const distDir = path.join(this.context.extensionPath, "dist", "webview");
    const scriptUri = webview.asWebviewUri(
      this.vscodeApi.Uri.file(path.join(distDir, "webview.js")),
    );
    const styleUri = webview.asWebviewUri(
      this.vscodeApi.Uri.file(path.join(distDir, "webview.css")),
    );
    const nonce = crypto.randomBytes(16).toString("base64");
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} https: data: blob:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}' ${webview.cspSource}`,
      `frame-src ${webview.cspSource} blob: data:`,
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Pamet Guided Review</title>
  <link rel="stylesheet" href="${styleUri}" />
</head>
<body data-session="${sessionName.replace(/"/g, "&quot;")}">
  <div id="root"></div>
  <script nonce="${nonce}" type="module" src="${scriptUri}"></script>
</body>
</html>`;
  }

  // -------------------------------------------------------------------------
  // Navigation, Symbols, Assets & Workspace Security
  // -------------------------------------------------------------------------

  private async navigateBlock(
    controller: SessionController,
    blockId: string,
    targetId: string,
    mode: "source" | "diff",
    viewColumn?: vscode.ViewColumn,
  ): Promise<void> {
    const found = controller.findBlockTarget(blockId, targetId);
    if (!found?.block.root || !found.block.ref) return;
    const line =
      mode === "diff"
        ? (found.target?.next?.[0] ??
          found.target?.old?.[0] ??
          found.target?.workingLine ??
          1)
        : (found.target?.workingLine ?? 1);
    await this.openSourceOrDiff(
      found.block.root,
      found.block.ref.file,
      found.block.diff?.head ?? null,
      mode,
      line,
      viewColumn,
    );
  }

  private async navigateBlockLine(
    controller: SessionController,
    blockId: string,
    side: "old" | "new",
    line: number,
    viewColumn?: vscode.ViewColumn,
  ): Promise<void> {
    const block = controller.parsedBlocks.find((b) => b.ref?.id === blockId);
    if (!block?.root || !block.ref) return;
    await this.openSourceOrDiff(
      block.root,
      block.ref.file,
      block.diff?.head ?? null,
      side === "old" ? "diff" : "source",
      line,
      viewColumn,
    );
  }

  private async openSourceOrDiff(
    root: string,
    file: string,
    head: string | null,
    mode: "source" | "diff",
    line: number,
    viewColumn?: vscode.ViewColumn,
  ): Promise<void> {
    const fullPath = path.join(root, file);
    const workingUri = this.vscodeApi.Uri.file(fullPath);
    const pos = new this.vscodeApi.Position(Math.max(0, line - 1), 0);
    const selection = new this.vscodeApi.Range(pos, pos);
    const targetColumn = viewColumn ?? this.vscodeApi.ViewColumn.Active;

    if (mode === "source") {
      const doc = await this.vscodeApi.workspace.openTextDocument(workingUri);
      const editor = await this.vscodeApi.window.showTextDocument(doc, {
        viewColumn: targetColumn,
        selection,
        preview: true,
      });
      editor.revealRange(
        selection,
        this.vscodeApi.TextEditorRevealType.InCenter,
      );
      return;
    }

    const headUri = this.vscodeApi.Uri.parse(
      `${GIT_SCHEME}:/${encodeURIComponent(file)}?root=${encodeURIComponent(root)}&file=${encodeURIComponent(file)}&ref=${encodeURIComponent(head ?? "")}`,
    );
    await this.vscodeApi.commands.executeCommand(
      "vscode.diff",
      headUri,
      workingUri,
      `${file} (HEAD ↔ Working)`,
      {
        viewColumn: targetColumn,
        selection,
        preview: true,
      },
    );
  }

  private async openLink(
    docPath: string,
    href: string,
    viewColumn?: vscode.ViewColumn,
  ): Promise<void> {
    const trimmed = href.trim();
    if (/^(?:https?:|mailto:)/i.test(trimmed)) {
      await this.vscodeApi.env.openExternal(
        this.vscodeApi.Uri.parse(trimmed),
      );
      return;
    }

    // Parse file:line:col, file:line, or file#L10 BEFORE rejecting `:` as a URI scheme!
    let filePart = trimmed;
    let lineNum: number | undefined;
    const hashMatch = /^([^#]+)#L(\d+)$/i.exec(filePart);
    if (hashMatch) {
      filePart = hashMatch[1];
      lineNum = Number(hashMatch[2]);
    } else {
      const lineColMatch = /^(.+?):(\d+)(?::(\d+))?$/.exec(filePart);
      if (lineColMatch && !/^[a-z][a-z0-9+.-]*:\/\//i.test(filePart)) {
        filePart = lineColMatch[1];
        lineNum = Number(lineColMatch[2]);
      }
    }

    if (/^[a-z][a-z0-9+.-]*:/i.test(filePart)) {
      throw new Error(`Blocked unsafe link scheme: ${trimmed}`);
    }

    const resolved = path.resolve(path.dirname(docPath), filePart);
    const real = await fs.realpath(resolved);
    if (!(await this.isPathInWorkspace(real))) {
      throw new Error("Linked file is outside the trusted workspace.");
    }
    const doc = await this.vscodeApi.workspace.openTextDocument(
      this.vscodeApi.Uri.file(real),
    );
    const line = Math.max(0, (lineNum ?? 1) - 1);
    const range = new this.vscodeApi.Range(line, 0, line, 0);
    await this.vscodeApi.window.showTextDocument(doc, {
      viewColumn: viewColumn ?? this.vscodeApi.ViewColumn.Active,
      selection: range,
    });
  }

  private async isPathInWorkspace(targetPath: string): Promise<boolean> {
    const folders = this.vscodeApi.workspace.workspaceFolders ?? [];
    if (!folders.length) return false;
    const realTarget = await fs.realpath(targetPath).catch(() => targetPath);
    for (const folder of folders) {
      const realRoot = await fs
        .realpath(folder.uri.fsPath)
        .catch(() => folder.uri.fsPath);
      if (contained(realRoot, realTarget)) return true;
    }
    return false;
  }

  private async resolveSymbolLocation(
    diff: FileDiff,
    target: NavigationTargetView,
  ): Promise<string | undefined> {
    const uri = this.vscodeApi.Uri.file(path.join(diff.root, diff.file));
    const line = Math.max(0, target.workingLine - 1);
    // Bound symbol lookup so booting language servers at VS Code startup
    // can never block session initialization or panel deserialization.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let symbols:
      | Array<vscode.DocumentSymbol | vscode.SymbolInformation>
      | undefined;
    try {
      symbols = await Promise.race([
        Promise.resolve(
          this.vscodeApi.commands.executeCommand<
            Array<vscode.DocumentSymbol | vscode.SymbolInformation>
          >("vscode.executeDocumentSymbolProvider", uri),
        ),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 1200);
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!symbols?.length) return undefined;

    const findDeepest = (
      list: vscode.DocumentSymbol[],
      prefix: string[],
    ): string | undefined => {
      for (const sym of list) {
        if (sym.range.start.line <= line && sym.range.end.line >= line) {
          const next = [...prefix, sym.name];
          return findDeepest(sym.children ?? [], next) ?? next.join(".");
        }
      }
      return undefined;
    };

    const first = symbols[0];
    if ("range" in first) {
      const found = findDeepest(symbols as vscode.DocumentSymbol[], []);
      if (found) return found;
    }
    return undefined;
  }

  private createSessionHooks(sessionName: string): SessionHostHooks {
    return {
      isDocumentDirty: (docPath) =>
        this.vscodeApi.workspace.textDocuments.some(
          (d) => d.uri.fsPath === docPath && d.isDirty,
        ),
      allowedRepo: (root) => this.isPathInWorkspace(root),
      highlightLines: (file, text, wanted) =>
        this.highlighter.highlightLines(file, text, wanted),
      symbolLocation: (diff, target) => this.resolveSymbolLocation(diff, target),
      resolveImageUri: async (docPath, src) => {
        const resolved = path.resolve(path.dirname(docPath), src);
        try {
          const real = await fs.realpath(resolved);
          if (!(await this.isPathInWorkspace(real))) return null;
          return this.safeAsWebviewUri(
            this.vscodeApi.Uri.file(real),
            sessionName,
          );
        } catch {
          return null;
        }
      },
      loadHtmlSource: async (docPath, src) => {
        const resolved = path.resolve(path.dirname(docPath), src);
        const real = await fs.realpath(resolved);
        if (!(await this.isPathInWorkspace(real))) {
          throw new Error("HTML embed escapes workspace.");
        }
        const stat = await fs.stat(real);
        if (!stat.isFile() || stat.size > MAX_HTML_EMBED_BYTES) {
          throw new Error("HTML embed must be a regular file <= 256 KiB.");
        }
        const content = await fs.readFile(real, "utf8");
        const rawBase = this.safeAsWebviewUri(
          this.vscodeApi.Uri.file(path.dirname(real)),
          sessionName,
        );
        const baseUri = rawBase ? `${rawBase}/` : "";
        return { content, baseUri };
      },
      ensureMcpUrlForAcp: async () => {
        if (!this.mcpServer) {
          this.mcpServer = this.createMcpServer();
        }
        if (!this.mcpServer.url) {
          const configuredPort = this.getConfiguredMcpPort();
          await this.mcpServer.start(configuredPort);
        }
        return this.mcpServer.url;
      },
      getAcpPresets: () => this.getConfiguredAcpPresets(),
      getWorkspaceCwd: (docPath) =>
        this.vscodeApi.workspace.getWorkspaceFolder(
          this.vscodeApi.Uri.file(docPath),
        )?.uri.fsPath ??
        this.vscodeApi.workspace.workspaceFolders?.[0]?.uri.fsPath ??
        path.dirname(docPath),
      getWorkspaceRoots: () => this.getWorkspaceRoots(),
      t3Bridge: this.t3Bridge,
      onWatchedFilesChanged: (sessionName, files) => {
        this.watchedBySession.set(sessionName, files);
        this.syncAllWatchers();
      },
    };
  }

  private syncAllWatchers(): void {
    const merged = new Set<string>();
    for (const set of this.watchedBySession.values()) {
      for (const f of set) merged.add(f);
    }
    this.watchers.sync(merged);
  }

  private getConfiguredMcpPort(): number {
    const p1 = this.vscodeApi.workspace
      .getConfiguration("pametReview")
      .get<number>("mcpPort", 0);
    if (p1 > 0) return p1;
    return this.vscodeApi.workspace
      .getConfiguration("guidedCodeReview")
      .get<number>("mcpPort", 0);
  }

  private getWorkspaceRoots(): string[] {
    return (this.vscodeApi.workspace.workspaceFolders ?? []).map(
      (f) => f.uri.fsPath,
    );
  }

  private async getConfiguredAcpPresets(): Promise<AcpAgentPreset[]> {
    const configured = this.vscodeApi.workspace
      .getConfiguration("pametReview")
      .get<AcpAgentPreset[]>("acpAgents", DEFAULT_ACP_PRESETS);
    return probeAcpPresets(Array.isArray(configured) ? configured : []);
  }

  private async saveAcpEndpoint(
    endpoint: AcpAgentPreset,
  ): Promise<{ presets: AcpAgentPreset[] }> {
    const label = (endpoint.label || "").trim();
    const transport =
      endpoint.transport ??
      (endpoint.url?.trim()
        ? /^wss?:\/\//i.test(endpoint.url.trim())
          ? "ws"
          : "http"
        : "stdio");
    if (!label) throw new Error("ACP endpoint label is required.");
    if (transport === "stdio" && !endpoint.command?.trim()) {
      throw new Error("ACP stdio command is required.");
    }
    if (transport !== "stdio" && !endpoint.url?.trim()) {
      throw new Error("ACP endpoint URL is required.");
    }
    const id =
      endpoint.id?.trim() ||
      label
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "") ||
      `acp-${Date.now().toString(36)}`;
    const clean: AcpAgentPreset = {
      id,
      label,
      transport,
      ...(transport === "stdio"
        ? {
            command: endpoint.command!.trim(),
            args: Array.isArray(endpoint.args)
              ? endpoint.args.map((a) => String(a)).filter(Boolean)
              : [],
          }
        : { url: endpoint.url!.trim() }),
      ...(endpoint.headers && Object.keys(endpoint.headers).length
        ? { headers: endpoint.headers }
        : {}),
      ...(endpoint.env && Object.keys(endpoint.env).length
        ? { env: endpoint.env }
        : {}),
    };

    const cfg = this.vscodeApi.workspace.getConfiguration("pametReview");
    const existing = cfg.get<AcpAgentPreset[]>("acpAgents", []);
    const next = [
      ...(Array.isArray(existing) ? existing.filter((e) => e.id !== id) : []),
      clean,
    ];
    await cfg.update(
      "acpAgents",
      next,
      this.vscodeApi.ConfigurationTarget.Global,
    );
    const probed = await probeAcpPresets(next);
    for (const s of this.sessions.values()) {
      await s.refreshAcpPresets();
    }
    return { presets: probed };
  }

  private async removeAcpEndpoint(
    agentId: string,
  ): Promise<{ presets: AcpAgentPreset[] }> {
    const cfg = this.vscodeApi.workspace.getConfiguration("pametReview");
    const existing = cfg.get<AcpAgentPreset[]>("acpAgents", []);
    const next = Array.isArray(existing)
      ? existing.filter((e) => e.id !== agentId)
      : [];
    await cfg.update(
      "acpAgents",
      next,
      this.vscodeApi.ConfigurationTarget.Global,
    );
    const probed = await probeAcpPresets(next);
    for (const s of this.sessions.values()) {
      await s.refreshAcpPresets();
    }
    return { presets: probed };
  }

  // -------------------------------------------------------------------------
  // Shared 11 Agent Tools (VS Code LM Tools + Streamable HTTP MCP Server)
  // -------------------------------------------------------------------------

  private buildToolHandlers(): Map<string, McpToolHandler> {
    const map = new Map<string, McpToolHandler>();

    map.set("guidedReview_listSessions", async () => this.listSessions());

    map.set("guidedReview_openSession", async (args, _signal, context) => {
      const p = typeof args.path === "string" ? args.path : undefined;
      const t3ThreadId =
        typeof args.t3ThreadId === "string" && args.t3ThreadId.trim()
          ? args.t3ThreadId.trim()
          : undefined;
      return this.openSession(p, {
        t3ThreadId,
        fromExternalMcp: true,
        mcpContext: context,
      });
    });

    map.set("guidedReview_attachT3Thread", async (args) => {
      const session = await this.getOrLoadSession(String(args.session ?? ""));
      const threadId = String(args.threadId ?? "").trim();
      if (!threadId) throw new Error("threadId is required.");
      return session.attachT3Thread(threadId);
    });

    map.set("guidedReview_waitForFeedback", async (args, signal, context) => {
      const session = await this.getOrLoadSession(String(args.session ?? ""));
      session.notifyExternalMcpActivity(context);
      const timeoutSeconds =
        typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : 1800;
      const includeContent = Boolean(args.includeContent);
      return session.waitForFeedback(timeoutSeconds, includeContent, signal);
    });

    map.set("guidedReview_addSuggestions", async (args, _signal, context) => {
      const session = await this.getOrLoadSession(String(args.session ?? ""));
      session.notifyExternalMcpActivity(context);
      const list = Array.isArray(args.suggestions) ? args.suggestions : [];
      const index = typeof args.index === "number" ? args.index : 0;
      return session.addSuggestions(list, index);
    });

    map.set("guidedReview_moveSuggestions", async (args, _signal, context) => {
      const session = await this.getOrLoadSession(String(args.session ?? ""));
      session.notifyExternalMcpActivity(context);
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
      const index = typeof args.index === "number" ? args.index : 0;
      return session.moveSuggestions(ids, index);
    });

    map.set("guidedReview_removeSuggestions", async (args, _signal, context) => {
      const session = await this.getOrLoadSession(String(args.session ?? ""));
      session.notifyExternalMcpActivity(context);
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
      return session.removeSuggestions(ids);
    });

    map.set("guidedReview_listSuggestions", async (args, _signal, context) => {
      const session = await this.getOrLoadSession(String(args.session ?? ""));
      session.notifyExternalMcpActivity(context);
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : undefined;
      const includeContent =
        args.includeContent === undefined ? true : Boolean(args.includeContent);
      return session.listSuggestions(ids, includeContent);
    });

    map.set("guidedReview_addComment", async (args, _signal, context) => {
      const session = await this.getOrLoadSession(String(args.session ?? ""));
      session.notifyExternalMcpActivity(context);
      return session.addComment(String(args.markdown ?? ""));
    });

    map.set("guidedReview_readComment", async (args, _signal, context) => {
      const session = await this.getOrLoadSession(String(args.session ?? ""));
      session.notifyExternalMcpActivity(context);
      return session.readComment();
    });

    map.set("guidedReview_captureCodeChanges", async (args, _signal, context) => {
      const session = await this.getOrLoadSession(String(args.session ?? ""));
      session.notifyExternalMcpActivity(context);
      const files = Array.isArray(args.files)
        ? (args.files as Array<{ file: string; ranges?: string[] }>)
        : [];
      const replaceBlockId =
        typeof args.block === "string" ? args.block : undefined;
      return this.captureCodeChanges(session, files, replaceBlockId);
    });

    return map;
  }

  private async captureCodeChanges(
    session: SessionController,
    files: Array<{ file: string; ranges?: string[] }>,
    replaceBlockId?: string,
  ): Promise<unknown> {
    await session.syncFromDisk();
    const docText = await fs.readFile(session.docPath, "utf8");
    const parsed = parseBlocks(docText);
    await resolveBlocks(parsed.blocks, {
      documentPath: session.docPath,
      allowed: (root) => this.isPathInWorkspace(root),
    });

    const results: unknown[] = [];
    for (const item of files) {
      let absFile: string;
      try {
        try {
          absFile = await fs.realpath(item.file);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          // Support deleted tracked files by canonicalizing the nearest existing parent directory
          const parentReal = await fs.realpath(path.dirname(item.file));
          absFile = path.join(parentReal, path.basename(item.file));
        }
      } catch (err) {
        results.push({
          file: item.file,
          problems: [err instanceof Error ? err.message : String(err)],
        });
        continue;
      }
      if (!(await this.isPathInWorkspace(absFile))) {
        results.push({
          file: item.file,
          problems: ["File is outside the open workspace."],
        });
        continue;
      }
      const root = await repositoryOf(absFile);
      if (!(await this.isPathInWorkspace(root))) {
        results.push({
          file: item.file,
          problems: ["Repository is outside the open workspace."],
        });
        continue;
      }
      const relFile = path.relative(root, absFile).split(path.sep).join("/");
      const relRepo =
        path.relative(path.dirname(session.docPath), root) || ".";
      const diff = await liveDiff(root, relFile);

      const covered: Core[] = [];
      for (const b of parsed.blocks) {
        if (b.ref?.id === replaceBlockId) continue;
        if (b.root === root && b.ref?.file === relFile && b.cores) {
          covered.push(...b.cores);
        }
      }

      let cores: Core[];
      const problems: string[] = [];
      if (item.ranges?.length) {
        const res = rangeCores(diff, item.ranges);
        cores = res.cores;
        problems.push(...res.problems);
      } else {
        cores = uncoveredCores(diff, covered);
        if (!cores.length) {
          results.push({ file: relFile, covered: true });
          continue;
        }
      }

      for (const c of cores) {
        if (covered.some((existing) => coresOverlap(existing, c, diff))) {
          problems.push(
            `Captured range (${describeCore(diff, c)}) overlaps an existing review-diff block in this document.`,
          );
        }
      }
      problems.push(...splitRunProblems(diff, cores));

      const spans = [];
      for (const c of cores) {
        const sp = diff.span(c);
        if (!sp) {
          problems.push(`Could not find unique context for ${describeCore(diff, c)}.`);
        } else {
          spans.push(sp);
        }
      }

      const notes: string[] = [];
      const nearby = nearbyUncoveredRuns(diff, cores, covered);
      if (nearby.length) {
        notes.push(
          `Nearby uncovered change runs: ${nearby.map((r) => describeCore(diff, r)).join("; ")}`,
        );
      }

      if (problems.length || !spans.length) {
        results.push({ file: relFile, problems, ...(notes.length && { notes }) });
        continue;
      }

      results.push({
        file: relFile,
        block: { repo: relRepo, file: relFile, spans },
        shows: cores.map((c) => describeCore(diff, c)),
        inspection: captureInspection(diff, spans, cores),
        ...(notes.length && { notes }),
      });
    }

    return { files: results };
  }

  private getManifestTools(): McpToolDefinition[] {
    const manifest = this.context.extension.packageJSON as {
      contributes?: {
        languageModelTools?: Array<{
          name: string;
          modelDescription?: string;
          userDescription?: string;
          inputSchema?: Record<string, unknown>;
        }>;
      };
    };
    return (manifest.contributes?.languageModelTools ?? []).map((t) => ({
      name: t.name,
      description: t.modelDescription ?? t.userDescription ?? t.name,
      inputSchema: t.inputSchema ?? { type: "object", properties: {} },
    }));
  }

  private registerLanguageModelTools(): void {
    const lm = this.vscodeApi.lm;
    if (!lm?.registerTool) return;
    const handlers = this.buildToolHandlers();
    for (const [name, handler] of handlers) {
      this.disposables.push(
        lm.registerTool(name, {
          invoke: async (options, token) => {
            const controller = new AbortController();
            const sub = token.onCancellationRequested(() => controller.abort());
            try {
              const result = await handler(
                (options.input ?? {}) as Record<string, unknown>,
                controller.signal,
                { source: "vscode-lm", clientInfo: { name: "VS Code Chat" } },
              );
              return new this.vscodeApi.LanguageModelToolResult([
                new this.vscodeApi.LanguageModelTextPart(
                  typeof result === "string"
                    ? result
                    : JSON.stringify(result, null, 2),
                ),
              ]);
            } finally {
              sub.dispose();
            }
          },
        }),
      );
    }
  }

  private createMcpServer(): McpHttpServer {
    const version =
      (this.context.extension.packageJSON as { version?: string }).version ??
      "0.1.0";
    return new McpHttpServer(
      { name: "pamet-guided-review", version },
      this.getManifestTools(),
      this.buildToolHandlers(),
    );
  }

  private async configureMcpServer(): Promise<void> {
    const port = this.getConfiguredMcpPort();
    if (!this.vscodeApi.workspace.isTrusted) {
      await this.mcpServer?.stop();
      return;
    }
    if (port > 0) {
      if (!this.mcpServer) this.mcpServer = this.createMcpServer();
      await this.mcpServer.start(port);
    }
  }
}
