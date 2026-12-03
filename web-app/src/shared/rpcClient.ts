/**
 * Thin JSON-RPC client for Pamet mobile <-> desktop communication over a
 * chunked RTCDataChannel (or local WebSocket).
 */

import { ChunkedDataChannel, type MinimalDataChannel } from "./chunkedChannel";

export const WS_AUTH_SUBPROTOCOL = "pamet-token";
const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export class RpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

export interface RpcTransport {
  isOpen(): boolean;
  send(text: string): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (text: string) => void): void;
  onClose(cb: () => void): void;
  close(): void;
}

export function chunkedDataChannelRpcTransport(channel: MinimalDataChannel): RpcTransport {
  const wrapped = new ChunkedDataChannel(channel);
  return {
    isOpen: () => wrapped.isOpen,
    send: (text) => wrapped.send(text),
    onOpen: (cb) => {
      wrapped.onOpen = cb;
    },
    onMessage: (cb) => {
      wrapped.onMessage = cb;
    },
    onClose: (cb) => {
      wrapped.onClose = () => cb();
    },
    close: () => wrapped.close(),
  };
}

export interface TrackedProjectInfo {
  id: string;
  title: string;
  uri: string;
  loaded: boolean;
  home_page_id: string | null;
}

export interface OpenProjectResult {
  project_id: string;
  properties: Record<string, unknown> | null;
  page_count: number;
}

export interface FileGetResult {
  path: string;
  mime_type: string;
  size: number;
  data_base64: string;
}

export interface FilePutResult {
  ok: boolean;
  path: string;
  hash: string;
}

type PendingCall = {
  resolve: (result: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface PametRpcClientOptions {
  onOpen?: () => void;
  onClose?: () => void;
}

export class PametRpcClient {
  private readonly transport: RpcTransport;
  private readonly pending = new Map<string, PendingCall>();
  private readonly queued: Array<{ id: string; frame: string }> = [];
  private nextId = 0;
  private closed = false;

  constructor(
    transport: RpcTransport,
    options?: PametRpcClientOptions | (() => void),
  ) {
    this.transport = transport;
    const onOpen = typeof options === "function" ? undefined : options?.onOpen;
    const onClosed = typeof options === "function" ? options : options?.onClose;
    transport.onOpen(() => {
      if (this.closed) return;
      const toSend = this.queued.splice(0, this.queued.length);
      for (const item of toSend) {
        if (!this.pending.has(item.id)) continue;
        try {
          transport.send(item.frame);
        } catch (err) {
          this.closed = true;
          this.rejectAll(new RpcError("send_failed", String(err)));
          onClosed?.();
          return;
        }
      }
      onOpen?.();
    });
    transport.onMessage((raw) => this.handleMessage(raw));
    transport.onClose(() => {
      if (this.closed) return;
      this.closed = true;
      this.queued.length = 0;
      this.rejectAll(new RpcError("disconnected", "RPC channel closed"));
      onClosed?.();
    });
    if (transport.isOpen()) {
      queueMicrotask(() => {
        if (!this.closed) onOpen?.();
      });
    }
  }

  get isOpen(): boolean {
    return !this.closed && this.transport.isOpen();
  }

  call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new RpcError("disconnected", "RPC client is closed"));
    }
    const id = `rpc-${++this.nextId}`;
    const frame = JSON.stringify({ id, method, params });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new RpcError("timeout", `RPC call '${method}' timed out`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (this.transport.isOpen()) {
        try {
          this.transport.send(frame);
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new RpcError("send_failed", String(err)));
        }
      } else {
        this.queued.push({ id, frame });
      }
    });
  }

  ping(): Promise<{ ok: boolean; version: string }> {
    return this.call("ping");
  }

  listProjects(): Promise<{ projects: TrackedProjectInfo[] }> {
    return this.call("projects.list");
  }

  openProject(projectId: string): Promise<OpenProjectResult> {
    return this.call("projects.open", { project_id: projectId });
  }

  getFile(projectId: string, path: string): Promise<FileGetResult> {
    return this.call("files.get", { project_id: projectId, path }, 60_000);
  }

  putFile(
    projectId: string,
    filename: string,
    dataBase64: string,
    path?: string,
  ): Promise<FilePutResult> {
    const params: Record<string, unknown> = {
      project_id: projectId,
      filename,
      data_base64: dataBase64,
    };
    if (path) params.path = path;
    return this.call("files.put", params, 60_000);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queued.length = 0;
    this.rejectAll(new RpcError("disconnected", "RPC client closed"));
    this.transport.close();
  }

  private handleMessage(raw: string): void {
    let parsed: {
      id?: string;
      result?: unknown;
      error?: { code?: string; message?: string };
    };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const id = parsed.id != null ? String(parsed.id) : "";
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    if (parsed.error) {
      entry.reject(
        new RpcError(
          parsed.error.code ?? "internal",
          parsed.error.message ?? "RPC error",
        ),
      );
    } else {
      entry.resolve(parsed.result);
    }
  }

  private rejectAll(err: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}
