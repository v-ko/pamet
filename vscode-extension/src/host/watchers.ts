import * as path from "node:path";
import type * as vscode from "vscode";

/**
 * Manages VS Code FileSystemWatchers for Git refs/index and referenced source files
 * so live `review-diff` blocks refresh independently when code changes.
 */
export class FileWatchers {
  private readonly watchers = new Map<string, vscode.FileSystemWatcher>();
  private disposed = false;

  constructor(
    private readonly vscodeApi: typeof import("vscode"),
    private readonly onChange: () => void,
  ) {}

  sync(targets: ReadonlySet<string>): void {
    if (this.disposed) return;
    for (const [key, watcher] of this.watchers) {
      if (!targets.has(key)) {
        watcher.dispose();
        this.watchers.delete(key);
      }
    }
    for (const target of targets) {
      if (this.watchers.has(target)) continue;
      const pattern = new this.vscodeApi.RelativePattern(
        path.dirname(target),
        path.basename(target),
      );
      const watcher = this.vscodeApi.workspace.createFileSystemWatcher(pattern);
      watcher.onDidChange(() => this.onChange());
      watcher.onDidCreate(() => this.onChange());
      watcher.onDidDelete(() => this.onChange());
      this.watchers.set(target, watcher);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const watcher of this.watchers.values()) {
      watcher.dispose();
    }
    this.watchers.clear();
  }
}
