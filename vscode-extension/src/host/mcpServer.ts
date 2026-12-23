/**
 * Localhost-only Streamable HTTP MCP server (`127.0.0.1`).
 *
 * Serves the 10 Guided Review tools both to:
 * 1. Native ACP agents (passed automatically in `session/new` `mcpServers` over an ephemeral or configured port)
 * 2. External MCP clients (Antigravity, Claude, Codex, T3 Code) with SSE keepalives for long waits.
 */

import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpClientInfo {
  name: string;
  version?: string;
}

export interface McpCallContext {
  source: "mcp" | "vscode-lm";
  sessionId?: string;
  clientInfo?: McpClientInfo;
}

export type McpToolHandler = (
  args: Record<string, unknown>,
  signal: AbortSignal,
  context?: McpCallContext,
) => Promise<unknown>;

const MAX_TRACKED_SESSIONS = 128;

function parseClientInfo(raw: unknown): McpClientInfo | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  if (!name) return undefined;
  const version =
    typeof rec.version === "string" && rec.version.trim()
      ? rec.version.trim()
      : undefined;
  return version ? { name, version } : { name };
}

const SUPPORTED_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.split(":")[0]?.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

export class McpHttpServer {
  private server: http.Server | null = null;
  private boundPort = 0;
  private startPromise: Promise<number> | null = null;
  private readonly inFlight = new Map<string, AbortController>();
  private readonly sessions = new Map<
    string,
    { clientInfo?: McpClientInfo; lastSeenAt: number }
  >();
  private lastInitializedClient: McpClientInfo | null = null;

  constructor(
    private readonly serverInfo: { name: string; version: string },
    private readonly tools: McpToolDefinition[],
    private readonly handlers: Map<string, McpToolHandler>,
  ) {}

  get port(): number {
    return this.boundPort;
  }

  get url(): string | null {
    return this.boundPort > 0
      ? `http://127.0.0.1:${this.boundPort}/mcp`
      : null;
  }

  async start(port = 0): Promise<number> {
    if (this.startPromise) {
      const existingPort = await this.startPromise;
      if (port === 0 || port === existingPort) return existingPort;
      await this.stop();
    }
    if (this.server) {
      if (port === 0 || port === this.boundPort) return this.boundPort;
      await this.stop();
    }

    this.startPromise = (async () => {
      const server = http.createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      // Disable Node's 300s default requestTimeout so long (up to 30-min) SSE waitForFeedback
      // requests stay alive cleanly until the reader responds or the timeout elapses.
      server.requestTimeout = 0;

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });

      this.server = server;
      const addr = server.address() as AddressInfo;
      this.boundPort = addr.port;
      return this.boundPort;
    })();

    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async stop(): Promise<void> {
    for (const controller of this.inFlight.values()) {
      controller.abort();
    }
    this.inFlight.clear();
    this.sessions.clear();
    this.lastInitializedClient = null;
    const server = this.server;
    this.server = null;
    this.boundPort = 0;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handleHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    // Reject browser CSRF / DNS-rebinding attempts.
    if (req.headers.origin) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Origin header not allowed." }));
      return;
    }
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Only loopback Host is allowed." }));
      return;
    }

    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    if (req.method === "DELETE") {
      const sid =
        typeof req.headers["mcp-session-id"] === "string"
          ? req.headers["mcp-session-id"].trim()
          : "";
      if (sid) this.sessions.delete(sid);
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    let rawBody = "";
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_BODY_BYTES) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Payload too large" }));
          return;
        }
        rawBody += buf.toString("utf8");
      }
    } catch {
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      this.sendJsonRpc(res, null, undefined, {
        code: -32700,
        message: "Parse error",
      });
      return;
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      this.sendJsonRpc(res, null, undefined, {
        code: -32600,
        message: "Invalid JSON-RPC request",
      });
      return;
    }

    const rpc = payload as {
      jsonrpc?: unknown;
      id?: string | number | null;
      method?: unknown;
      params?: Record<string, unknown>;
    };
    const id = rpc.id ?? null;
    const isNotification = !("id" in rpc);

    if (rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
      this.sendJsonRpc(res, id, undefined, {
        code: -32600,
        message: "Invalid JSON-RPC 2.0 envelope",
      });
      return;
    }

    if (rpc.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }

    const rawSessionId =
      typeof req.headers["mcp-session-id"] === "string" &&
      req.headers["mcp-session-id"].trim()
        ? req.headers["mcp-session-id"].trim()
        : undefined;
    const clientKey = rawSessionId ?? "default";

    if (rpc.method === "notifications/cancelled") {
      const targetId = rpc.params?.requestId as string | number | undefined;
      if (targetId !== undefined) {
        this.inFlight.get(`${clientKey}\0${targetId}`)?.abort();
      }
      res.writeHead(202);
      res.end();
      return;
    }

    if (rpc.method === "initialize") {
      const requested = String(rpc.params?.protocolVersion ?? "2025-03-26");
      const protocolVersion = SUPPORTED_VERSIONS.has(requested)
        ? requested
        : "2025-03-26";
      const clientInfo = parseClientInfo(rpc.params?.clientInfo);
      const sessionId = rawSessionId ?? crypto.randomUUID();
      if (
        !this.sessions.has(sessionId) &&
        this.sessions.size >= MAX_TRACKED_SESSIONS
      ) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey) this.sessions.delete(oldestKey);
      }
      this.sessions.set(sessionId, {
        clientInfo,
        lastSeenAt: Date.now(),
      });
      if (clientInfo) {
        this.lastInitializedClient = clientInfo;
      }
      this.sendJsonRpc(
        res,
        id,
        {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: this.serverInfo,
        },
        undefined,
        { "Mcp-Session-Id": sessionId },
      );
      return;
    }

    if (rpc.method === "ping") {
      this.sendJsonRpc(res, id, {});
      return;
    }

    if (rpc.method === "tools/list") {
      this.sendJsonRpc(res, id, { tools: this.tools });
      return;
    }

    if (rpc.method === "tools/call") {
      const name = String(rpc.params?.name ?? "");
      const args =
        (rpc.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const handler = this.handlers.get(name);
      if (!handler) {
        this.sendJsonRpc(res, id, undefined, {
          code: -32601,
          message: `Unknown tool: ${name}`,
        });
        return;
      }

      const controller = new AbortController();
      const flightKey = id !== null ? `${clientKey}\0${id}` : null;
      if (flightKey) this.inFlight.set(flightKey, controller);

      // Use SSE streaming with periodic keepalives for waitForFeedback when client accepts SSE,
      // preventing HTTP client header timeouts on long waits!
      const acceptsSse = (req.headers.accept ?? "").includes(
        "text/event-stream",
      );
      const useSse = acceptsSse && name === "guidedReview_waitForFeedback";
      let keepaliveTimer: NodeJS.Timeout | undefined;
      // Listen on `res.close` (not `req.close`, which fires once the POST body finishes reading!)
      res.once("close", () => {
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = undefined;
        }
        if (!res.writableEnded) controller.abort();
      });
      if (useSse) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        keepaliveTimer = setInterval(() => {
          if (!res.writableEnded) res.write(": keepalive\n\n");
        }, 15000);
      }

      const trackedSession = rawSessionId
        ? this.sessions.get(rawSessionId)
        : undefined;
      if (trackedSession) trackedSession.lastSeenAt = Date.now();
      const clientInfo = rawSessionId
        ? trackedSession?.clientInfo
        : (this.lastInitializedClient ?? undefined);
      const callContext: McpCallContext = {
        source: "mcp",
        ...(rawSessionId && { sessionId: rawSessionId }),
        ...(clientInfo && { clientInfo }),
      };

      try {
        const result = await handler(args, controller.signal, callContext);
        const toolPayload = {
          content: [
            {
              type: "text",
              text:
                typeof result === "string"
                  ? result
                  : JSON.stringify(result, null, 2),
            },
          ],
          isError: false,
        };
        if (useSse) {
          if (!res.writableEnded) {
            res.write(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: toolPayload })}\n\n`,
            );
            res.end();
          }
        } else if (!isNotification) {
          this.sendJsonRpc(res, id, toolPayload);
        } else {
          res.writeHead(202);
          res.end();
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const toolErrorPayload = {
          content: [{ type: "text", text: message }],
          isError: true,
        };
        if (useSse) {
          if (!res.writableEnded) {
            res.write(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: toolErrorPayload })}\n\n`,
            );
            res.end();
          }
        } else {
          this.sendJsonRpc(res, id, toolErrorPayload);
        }
      } finally {
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        if (flightKey && this.inFlight.get(flightKey) === controller) {
          this.inFlight.delete(flightKey);
        }
      }
      return;
    }

    this.sendJsonRpc(res, id, undefined, {
      code: -32601,
      message: `Method not found: ${rpc.method}`,
    });
  }

  private sendJsonRpc(
    res: http.ServerResponse,
    id: string | number | null,
    result?: unknown,
    error?: { code: number; message: string },
    extraHeaders?: Record<string, string>,
  ): void {
    if (res.writableEnded) return;
    const body = error
      ? { jsonrpc: "2.0", id, error }
      : { jsonrpc: "2.0", id, result };
    res.writeHead(200, {
      "Content-Type": "application/json",
      ...extraHeaders,
    });
    res.end(JSON.stringify(body));
  }
}
