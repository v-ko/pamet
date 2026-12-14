/**
 * Typed async RPC & store-sync transport between the Webview and VS Code Extension Host.
 */

import { toJS } from "mobx";
import type {
  HostToWebviewMessage,
  StoreDeltaMessage,
  StoreSnapshotMessage,
  WebviewCommandPayload,
} from "@shared/model/protocol";

export interface VsCodeApi {
  postMessage(message: unknown): void;
  getState<T = unknown>(): T | undefined;
  setState<T = unknown>(state: T): void;
}

declare global {
  function acquireVsCodeApi(): VsCodeApi;
}

export interface PersistedWebviewUiState {
  session?: string;
  documentWidthPct?: number;
  chatHeightPx?: number;
  chatCollapsed?: boolean;
  chatMode?: "chat" | "last-reply";
  draftPrompt?: string;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * Unwraps MobX proxies and strips any non-JSON values (functions, Symbols,
 * class prototypes) so VS Code's MessagePort structured clone can never throw
 * `DataCloneError`.
 */
function cloneForPostMessage<T>(value: T): T {
  const unwrapped = toJS(value);
  const serialized = JSON.stringify(unwrapped);
  return serialized === undefined ? (undefined as T) : (JSON.parse(serialized) as T);
}

export class HostClient {
  private readonly vscode: VsCodeApi | null;
  private callSeq = 0;
  private readonly pending = new Map<number, PendingCall>();
  private snapshotHandler: ((msg: StoreSnapshotMessage) => void) | null = null;
  private deltaHandler: ((msg: StoreDeltaMessage) => void) | null = null;

  constructor() {
    this.vscode =
      typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
    if (typeof window !== "undefined") {
      window.addEventListener("message", this.onMessage);
    }
  }

  private readonly onMessage = (event: MessageEvent): void => {
    const msg = event.data as HostToWebviewMessage | undefined;
    if (!msg || typeof msg !== "object" || !("type" in msg)) return;

    if (msg.type === "store.snapshot") {
      this.snapshotHandler?.(msg);
      return;
    }
    if (msg.type === "store.delta") {
      this.deltaHandler?.(msg);
      return;
    }
    if (msg.type === "reply") {
      const pending = this.pending.get(msg.call);
      if (!pending) return;
      this.pending.delete(msg.call);
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new Error(msg.error || "Host command failed."));
    }
  };

  onStoreMessages(handlers: {
    onSnapshot: (msg: StoreSnapshotMessage) => void;
    onDelta: (msg: StoreDeltaMessage) => void;
  }): void {
    this.snapshotHandler = handlers.onSnapshot;
    this.deltaHandler = handlers.onDelta;
  }

  call<T = unknown>(
    payload: WebviewCommandPayload,
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    if (!this.vscode) {
      return Promise.reject(new Error("VS Code webview API unavailable."));
    }
    const call = ++this.callSeq;
    const plainPayload = cloneForPostMessage(payload);
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      this.pending.set(call, {
        resolve: (value) => {
          cleanup();
          resolve(value as T);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      if (opts?.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.delete(call)) return;
          reject(new Error(`Host command '${payload.command}' timed out.`));
        }, opts.timeoutMs);
      }
      try {
        this.vscode!.postMessage({ type: "command", call, payload: plainPayload });
      } catch (err) {
        cleanup();
        this.pending.delete(call);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  loadUiState(): PersistedWebviewUiState {
    try {
      const state = this.vscode?.getState<PersistedWebviewUiState>();
      if (state && typeof state === "object") return state;
    } catch {
      // ignore
    }
    return {};
  }

  saveUiState(patch: PersistedWebviewUiState): void {
    try {
      const current = this.loadUiState();
      this.vscode?.setState(cloneForPostMessage({ ...current, ...patch }));
    } catch {
      // ignore
    }
  }

  dispose(): void {
    if (typeof window !== "undefined") {
      window.removeEventListener("message", this.onMessage);
    }
    for (const p of this.pending.values()) {
      p.reject(new Error("HostClient disposed."));
    }
    this.pending.clear();
  }
}
