/**
 * Local T3 Code Effect RPC v2 WebSocket client & discovery.
 *
 * Mirrors `vii-assistant/assistant/agents/t3_connection.py` so Pamet Guided Review
 * connects directly to the local T3 Code server with zero cloud relay and zero polling.
 */

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import WebSocket from "ws";

const execFile = promisify(execFileCb);

export const ORCHESTRATION_PROTOCOL_VERSION = "2";
export const T3_TOKEN_SCOPES = ["orchestration:read", "orchestration:operate"] as const;

export interface T3ServerEndpoint {
  origin: string;
  wsOrigin: string;
  pid: number;
  serverVersion: string;
}

export class T3RpcError extends Error {
  constructor(
    message: string,
    public readonly causeDetail?: unknown,
  ) {
    super(message);
    this.name = "T3RpcError";
  }
}

export function defaultT3Home(): string {
  return process.env.T3CODE_HOME?.trim() || path.join(os.homedir(), ".t3");
}

export function defaultT3TokenCachePath(): string {
  const configHome =
    process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  return path.join(configHome, "pamet-guided-review", "t3-session.json");
}

export function readLocalT3EnvironmentId(t3Home?: string): string | null {
  const home = t3Home || defaultT3Home();
  try {
    const raw = fs
      .readFileSync(path.join(home, "userdata", "environment-id"), "utf8")
      .trim();
    return raw || null;
  } catch {
    return null;
  }
}

export function buildT3DesktopUrl(
  threadId: string,
  environmentId: string | null,
): string | null {
  if (!threadId || !environmentId) return null;
  return `t3code://threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function findLocalT3Server(t3Home?: string): T3ServerEndpoint | null {
  const home = t3Home || defaultT3Home();
  const runtimePath = path.join(home, "userdata", "server-runtime.json");
  try {
    const raw = fs.readFileSync(runtimePath, "utf8");
    const data = JSON.parse(raw) as Record<string, unknown>;
    const pid = data.pid;
    const origin = data.origin;
    const version = String(data.serverVersion ?? "");
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof origin !== "string" ||
      !origin
    ) {
      return null;
    }
    if (!isPidAlive(pid)) return null;
    const cleanOrigin = origin.replace(/\/+$/, "");
    const wsOrigin = cleanOrigin
      .replace(/^https:\/\//i, "wss://")
      .replace(/^http:\/\//i, "ws://");
    return {
      origin: cleanOrigin,
      wsOrigin,
      pid,
      serverVersion: version,
    };
  } catch {
    return null;
  }
}

function findT3CliPath(): string | null {
  const envPath = process.env.PATH ?? "";
  const candidates = [
    ...envPath.split(path.delimiter).filter(Boolean).map((d) => path.join(d, "t3")),
    path.join(os.homedir(), ".local", "bin", "t3"),
    path.join(os.homedir(), ".t3", "bin", "t3"),
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export interface T3TokenProviderOptions {
  token?: string;
  cachePath?: string;
  t3Cli?: string;
  t3Home?: string;
}

export class T3TokenProvider {
  private readonly explicitToken?: string;
  private readonly cachePath: string;
  private readonly t3Cli?: string;
  private readonly t3Home?: string;

  constructor(opts: T3TokenProviderOptions = {}) {
    this.explicitToken = opts.token;
    this.cachePath = opts.cachePath ?? defaultT3TokenCachePath();
    this.t3Cli = opts.t3Cli;
    this.t3Home = opts.t3Home;
  }

  get canRefresh(): boolean {
    return !(
      this.explicitToken ||
      process.env.PAMET_T3_TOKEN ||
      process.env.VII_T3_TOKEN
    );
  }

  async getToken(origin: string, forceRefresh = false): Promise<string> {
    if (this.explicitToken) return this.explicitToken;
    const envToken = process.env.PAMET_T3_TOKEN || process.env.VII_T3_TOKEN;
    if (envToken) return envToken;
    if (!forceRefresh) {
      const cached = await this.loadCached(origin);
      if (cached) return cached;
    }
    return this.issueAndCache(origin);
  }

  private async loadCached(origin: string): Promise<string | null> {
    try {
      const raw = await fsp.readFile(this.cachePath, "utf8");
      const data = JSON.parse(raw) as Record<string, unknown>;
      if (data.origin !== origin || typeof data.token !== "string" || !data.token) {
        return null;
      }
      if (typeof data.expiresAt === "string" && data.expiresAt) {
        const expMs = Date.parse(data.expiresAt);
        if (!Number.isFinite(expMs) || expMs <= Date.now() + 5 * 60_000) {
          return null;
        }
      }
      return data.token;
    } catch {
      return null;
    }
  }

  private async issueAndCache(origin: string): Promise<string> {
    const cli = this.t3Cli ?? findT3CliPath();
    if (!cli) {
      throw new Error(
        "t3 CLI not found; install `t3` or set PAMET_T3_TOKEN to connect to T3 Code.",
      );
    }
    const args = ["auth", "session", "issue"];
    if (this.t3Home) {
      args.push("--base-dir", this.t3Home);
    }
    for (const scope of T3_TOKEN_SCOPES) {
      args.push("--scope", scope);
    }
    args.push("--ttl", "30d", "--label", "pamet-guided-review", "--json");
    const { stdout } = await execFile(cli, args, { timeout: 15_000 });
    const issued = JSON.parse(stdout) as {
      token?: unknown;
      sessionId?: unknown;
      expiresAt?: unknown;
    };
    if (typeof issued.token !== "string" || !issued.token) {
      throw new Error("`t3 auth session issue` returned no token.");
    }
    await this.writeCacheAtomic({
      origin,
      sessionId: issued.sessionId ?? null,
      token: issued.token,
      expiresAt: issued.expiresAt ?? null,
    });
    return issued.token;
  }

  private async writeCacheAtomic(payload: Record<string, unknown>): Promise<void> {
    const dir = path.dirname(this.cachePath);
    const tmp = path.join(dir, `.t3-session.${crypto.randomUUID()}.tmp`);
    try {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(tmp, JSON.stringify(payload), {
        encoding: "utf8",
        mode: 0o600,
      });
      await fsp.chmod(tmp, 0o600).catch(() => {});
      await fsp.rename(tmp, this.cachePath);
    } catch {
      await fsp.unlink(tmp).catch(() => {});
    }
  }
}

export type T3StreamValueHandler = (value: unknown) => void | Promise<void>;
export type T3StreamExitHandler = (err: Error | null) => void | Promise<void>;

interface PendingUnary {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface ActiveStream {
  requestId: string;
  onValue: T3StreamValueHandler;
  onExit?: T3StreamExitHandler;
}

export class T3Connection {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly unary = new Map<string, PendingUnary>();
  private readonly streams = new Map<string, ActiveStream>();
  private closedState = true;
  private readonly closeListeners = new Set<(err: Error) => void>();

  constructor(private readonly tokenProvider = new T3TokenProvider()) {}

  get isOpen(): boolean {
    return !this.closedState && this.ws?.readyState === WebSocket.OPEN;
  }

  onClose(listener: (err: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  async connect(endpoint: T3ServerEndpoint): Promise<void> {
    const ticket = await this.mintWsTicket(endpoint.origin);
    const url =
      `${endpoint.wsOrigin}/ws` +
      `?wsTicket=${encodeURIComponent(ticket)}` +
      `&orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`;

    const ws = new WebSocket(url, {
      headers: {
        "x-t3-orchestration-protocol": ORCHESTRATION_PROTOCOL_VERSION,
      },
      maxPayload: 64 * 1024 * 1024,
    });

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ws.off("error", onErr);
        resolve();
      };
      const onErr = (err: Error) => {
        ws.off("open", onOpen);
        reject(err);
      };
      ws.once("open", onOpen);
      ws.once("error", onErr);
    });

    this.ws = ws;
    this.closedState = false;

    ws.on("message", (data) => {
      const raw = typeof data === "string" ? data : data.toString("utf8");
      void this.handleRawFrame(raw);
    });
    ws.on("error", (err) => {
      this.handleTransportClosed(
        err instanceof Error ? err : new Error(String(err)),
      );
    });
    ws.on("close", (code, reason) => {
      const reasonText = reason?.toString("utf8") || `code ${code}`;
      this.handleTransportClosed(
        new Error(`T3 WebSocket closed (${reasonText})`),
      );
    });
  }

  private async mintWsTicket(origin: string): Promise<string> {
    const postTicket = async (bearer: string) => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 10_000);
      try {
        return await fetch(`${origin}/api/auth/websocket-ticket`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bearer}`,
            "x-t3-orchestration-protocol": ORCHESTRATION_PROTOCOL_VERSION,
          },
          signal: ac.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };

    const token = await this.tokenProvider.getToken(origin, false);
    let resp = await postTicket(token);
    if (resp.status === 401 && this.tokenProvider.canRefresh) {
      const refreshed = await this.tokenProvider.getToken(origin, true);
      if (refreshed !== token) {
        resp = await postTicket(refreshed);
      }
    }
    if (!resp.ok) {
      throw new T3RpcError(
        `T3 websocket-ticket HTTP ${resp.status}: ${resp.statusText}`,
      );
    }
    const body = (await resp.json()) as { ticket?: unknown };
    if (typeof body.ticket !== "string" || !body.ticket) {
      throw new T3RpcError("T3 websocket-ticket response missing 'ticket'");
    }
    return body.ticket;
  }

  async request<T = unknown>(
    tag: string,
    payload: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<T> {
    const id = String(this.nextId++);
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      this.unary.set(id, {
        resolve: (val) => {
          done();
          resolve(val as T);
        },
        reject: (err) => {
          done();
          reject(err);
        },
      });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.unary.delete(id)) return;
          reject(new T3RpcError(`T3 RPC '${tag}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      try {
        this.sendFrame({
          _tag: "Request",
          id,
          tag,
          payload,
          headers: [],
        });
      } catch (err) {
        done();
        this.unary.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async subscribe(
    tag: string,
    payload: Record<string, unknown>,
    onValue: T3StreamValueHandler,
    onExit?: T3StreamExitHandler,
  ): Promise<string> {
    const id = String(this.nextId++);
    this.streams.set(id, { requestId: id, onValue, onExit });
    try {
      this.sendFrame({
        _tag: "Request",
        id,
        tag,
        payload,
        headers: [],
      });
    } catch (err) {
      this.streams.delete(id);
      throw err;
    }
    return id;
  }

  async unsubscribe(requestId: string): Promise<void> {
    this.streams.delete(requestId);
    if (!this.isOpen) return;
    try {
      this.sendFrame({ _tag: "Interrupt", requestId });
    } catch {
      // ignore closed socket
    }
  }

  async close(): Promise<void> {
    const ws = this.ws;
    this.ws = null;
    this.closedState = true;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.failAll(new Error("T3 connection closed"));
  }

  private sendFrame(frame: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("T3 connection is not open");
    }
    this.ws.send(JSON.stringify(frame));
  }

  private async handleRawFrame(raw: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const tag = msg._tag;
    if (tag === "Ping") {
      try {
        this.sendFrame({ _tag: "Pong" });
      } catch {
        // ignore
      }
      return;
    }
    if (tag === "Defect") {
      const err = new T3RpcError(
        `T3 RPC connection defect: ${JSON.stringify(msg.defect)}`,
        msg.defect,
      );
      this.handleTransportClosed(err);
      return;
    }

    const reqId = msg.requestId;
    if (reqId === undefined || reqId === null) return;
    const reqKey = String(reqId);

    if (tag === "Chunk") {
      const stream = this.streams.get(reqKey);
      if (!stream) return;
      const values = Array.isArray(msg.values) ? msg.values : [];
      for (const value of values) {
        try {
          await stream.onValue(value);
        } catch {
          // isolate subscriber error
        }
      }
      if (this.streams.has(reqKey) && this.isOpen) {
        try {
          this.sendFrame({ _tag: "Ack", requestId: reqKey });
        } catch {
          // ignore
        }
      }
      return;
    }

    if (tag === "Exit") {
      const exitData = (msg.exit ?? {}) as Record<string, unknown>;
      const exitTag = exitData._tag;
      const pending = this.unary.get(reqKey);
      if (pending) {
        this.unary.delete(reqKey);
        if (exitTag === "Success") {
          pending.resolve(exitData.value);
        } else {
          pending.reject(
            new T3RpcError(
              `T3 RPC ${reqKey} failed: ${JSON.stringify(exitData.cause)}`,
              exitData.cause,
            ),
          );
        }
        return;
      }

      const stream = this.streams.get(reqKey);
      if (stream) {
        this.streams.delete(reqKey);
        const err =
          exitTag === "Success"
            ? null
            : new T3RpcError(
                `T3 stream ${reqKey} failed: ${JSON.stringify(exitData.cause)}`,
                exitData.cause,
              );
        try {
          await stream.onExit?.(err);
        } catch {
          // ignore
        }
      }
    }
  }

  private handleTransportClosed(err: Error): void {
    if (this.closedState) return;
    this.closedState = true;
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.failAll(err);
    for (const listener of [...this.closeListeners]) {
      try {
        listener(err);
      } catch {
        // ignore
      }
    }
  }

  private failAll(err: Error): void {
    for (const pending of this.unary.values()) {
      pending.reject(err);
    }
    this.unary.clear();
    const streams = [...this.streams.values()];
    this.streams.clear();
    for (const stream of streams) {
      try {
        void stream.onExit?.(err);
      } catch {
        // ignore
      }
    }
  }
}
