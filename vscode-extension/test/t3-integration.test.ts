import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import * as acp from "@agentclientprotocol/sdk";
import { T3TokenProvider } from "@host/t3/T3Connection";
import { T3BridgeManager } from "@host/t3/T3BridgeManager";
import { SessionController } from "@host/SessionController";
import { probeAcpEndpointSessions } from "@host/acp/AcpClientManager";
import {
  ChatMessageEntity,
  PermissionRequestEntity,
} from "@shared/model/entities";

async function waitUntil(
  cond: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition.");
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("Local T3 Code Bridge + Generic ACP session/list & session/load", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it("connects to local T3 Effect RPC server, mirrors live chat/permissions, pushes/queues prompts, and restores attachment", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pamet-t3-"));
    const docPath = path.join(tmp, "plan.md");
    await fs.writeFile(docPath, "# Plan\n\nInitial paragraph.\n", "utf8");
    const storageRoot = path.join(tmp, "storage");
    const t3Home = path.join(tmp, "t3home");
    await fs.mkdir(path.join(t3Home, "userdata"), { recursive: true });
    await fs.writeFile(
      path.join(t3Home, "userdata", "environment-id"),
      "env-local-1",
      "utf8",
    );

    const dispatched: Array<Record<string, unknown>> = [];
    const threadStreamSockets = new Map<string, { ws: WebSocket; reqId: string }>();

    const httpServer = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/auth/websocket-ticket") {
        if (req.headers.authorization !== "Bearer test-t3-token") {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ticket: "ticket-abc" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server: httpServer, path: "/ws" });
    wss.on("connection", (ws) => {
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
        if (msg._tag !== "Request") return;
        const reqId = String(msg.id);
        const tag = String(msg.tag);
        const payload = (msg.payload ?? {}) as Record<string, unknown>;

        if (tag === "orchestration.subscribeShell") {
          ws.send(
            JSON.stringify({
              _tag: "Chunk",
              requestId: reqId,
              values: [
                {
                  kind: "snapshot",
                  snapshot: {
                    projects: [{ id: "proj-1", workspaceRoot: tmp }],
                    threads: [
                      {
                        id: "thread-1",
                        title: "Design Reviewer",
                        projectId: "proj-1",
                        branch: "prototype",
                        status: "running",
                        activeRunId: "run-1",
                        updatedAt: "2026-12-14T12:00:00Z",
                      },
                      {
                        id: "thread-2",
                        title: "Older Completed Review",
                        projectId: "proj-1",
                        branch: "master",
                        status: "completed",
                        updatedAt: "2026-12-13T10:00:00Z",
                      },
                      {
                        id: "thread:subagent:abc123",
                        title: "Hidden Subagent",
                        projectId: "proj-1",
                        status: "idle",
                        updatedAt: "2026-12-14T11:00:00Z",
                      },
                      {
                        id: "thread-settled",
                        title: "Settled Thread",
                        projectId: "proj-1",
                        status: "completed",
                        settledAt: "2026-12-14T10:00:00Z",
                        updatedAt: "2026-12-14T10:00:00Z",
                      },
                      {
                        id: "thread-snoozed",
                        title: "Snoozed Thread",
                        projectId: "proj-1",
                        status: "idle",
                        snoozedUntil: "2099-01-01T00:00:00Z",
                        updatedAt: "2026-12-14T09:00:00Z",
                      },
                    ],
                    archivedThreads: [],
                  },
                },
                // Real T3 v0.1.12 emits project-only snapshot patches with empty threads/archivedThreads arrays!
                {
                  kind: "snapshot",
                  resolvedRepositoryIdentityRoots: [tmp],
                  snapshot: {
                    projects: [{ id: "proj-1", workspaceRoot: tmp }],
                    threads: [],
                    archivedThreads: [],
                  },
                },
              ],
            }),
          );
          return;
        }

        if (tag === "orchestration.subscribeThread") {
          const tid = String(payload.threadId);
          threadStreamSockets.set(tid, { ws, reqId });
          ws.send(
            JSON.stringify({
              _tag: "Chunk",
              requestId: reqId,
              values: [
                {
                  kind: "snapshot",
                  projection: {
                    thread: {
                      id: tid,
                      title: "Design Reviewer",
                      status: "running",
                      activeRunId: "run-1",
                    },
                    visibleTurnItems: [
                      {
                        position: 0,
                        item: {
                          id: "u1",
                          type: "user_message",
                          text: "Review plan.md",
                          status: "completed",
                          startedAt: "2026-12-14T12:00:00Z",
                        },
                      },
                      {
                        position: 1,
                        item: {
                          id: "r1",
                          type: "reasoning",
                          text: "Checking section structure",
                          status: "completed",
                        },
                      },
                      {
                        position: 2,
                        item: {
                          id: "a1",
                          type: "assistant_message",
                          text: "Initial review ready.",
                          status: "completed",
                        },
                      },
                    ],
                    runtimeRequests: [
                      {
                        id: "rr-1",
                        status: "pending",
                        title: "Run unit tests",
                        kind: "command",
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }

        if (tag === "orchestration.dispatchCommand") {
          dispatched.push(payload);
          ws.send(
            JSON.stringify({
              _tag: "Exit",
              requestId: reqId,
              exit: { _tag: "Success", value: { ok: true } },
            }),
          );
        }
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
      await fs.rm(tmp, { recursive: true, force: true });
    });

    const bridge = new T3BridgeManager({
      t3Home,
      endpointFinder: () => ({
        origin: `http://127.0.0.1:${port}`,
        wsOrigin: `ws://127.0.0.1:${port}`,
        pid: process.pid,
        serverVersion: "0.1.12",
      }),
      tokenProvider: new T3TokenProvider({ token: "test-t3-token" }),
      retryDelayMs: 100,
    });
    cleanups.push(() => bridge.dispose());
    bridge.start();
    await waitUntil(() => bridge.isConnected);

    // Follow-up project-only snapshot patch (threads: []) must NOT clear threads,
    // and subagent threads must be filtered out.
    expect(bridge.listThreads([tmp]).map((t) => t.threadId)).toEqual([
      "thread-1",
      "thread-2",
    ]);

    const makeSession = () =>
      new SessionController("plan", storageRoot, docPath, {
        isDocumentDirty: () => false,
        allowedRepo: async () => true,
        getAcpPresets: async () => [],
        getWorkspaceCwd: () => tmp,
        getWorkspaceRoots: () => [tmp],
        t3Bridge: bridge,
      });

    const ctrl = makeSession();
    cleanups.push(async () => ctrl.dispose());
    await ctrl.initialize();

    // Attach T3 thread -> live chat messages + permission prompt project into SivKit store
    await ctrl.attachT3Thread("thread-1");
    await waitUntil(() => {
      const msgs = [...ctrl.store.find({ type: ChatMessageEntity })] as ChatMessageEntity[];
      return msgs.some((m) => m.source === "t3");
    });

    const msgs = [...ctrl.store.find({ type: ChatMessageEntity })] as ChatMessageEntity[];
    expect(msgs.filter((m) => m.source === "t3")).toHaveLength(2);
    const perms = [...ctrl.store.find({ type: PermissionRequestEntity })] as PermissionRequestEntity[];
    expect(perms.map((p) => p.id)).toEqual(["perm:t3:rr-1"]);
    expect(bridge.desktopUrlForThread("thread-1")).toBe(
      "t3code://threads/env-local-1/thread-1",
    );

    // Send reader prompt with selection while thread is running -> dispatches queue_after_active
    await ctrl.sendReaderPrompt({
      id: "req-1",
      text: "Tighten the opening.",
      selection: { text: "Initial paragraph.", source: "plan.md", surfaceKind: "markdown" },
    });
    expect(dispatched[0]?.type).toBe("message.dispatch");
    expect(dispatched[0]?.dispatchMode).toEqual({ type: "queue_after_active" });
    expect(String(dispatched[0]?.text)).toContain("Tighten the opening.");
    expect(String(dispatched[0]?.text)).toContain("Initial paragraph.");

    // Resolve T3 permission + cancel running turn
    ctrl.resolvePermission("perm:t3:rr-1", "accept");
    await waitUntil(() =>
      dispatched.some((d) => d.type === "runtime-request.respond"),
    );
    const permCmd = dispatched.find((d) => d.type === "runtime-request.respond");
    expect(permCmd?.decision).toBe("accept");

    await ctrl.cancelPrompt();
    const cancelCmd = dispatched.find((d) => d.type === "run.interrupt");
    expect(cancelCmd?.runId).toBe("run-1");

    // Stream an incremental delta chunk -> updates mirrored assistant message live
    const sub = threadStreamSockets.get("thread-1")!;
    sub.ws.send(
      JSON.stringify({
        _tag: "Chunk",
        requestId: sub.reqId,
        values: [
          {
            kind: "delta",
            type: "turn-item.updated",
            payload: {
              id: "a1",
              type: "assistant_message",
              text: "Initial review ready — updated!",
              status: "completed",
            },
          },
        ],
      }),
    );
    await waitUntil(() => {
      const m = [...ctrl.store.find({ type: ChatMessageEntity })].find(
        (x) => (x as ChatMessageEntity).role === "assistant",
      ) as ChatMessageEntity | undefined;
      return Boolean(m?._data.parts_json.includes("updated!"));
    });

    // Reload session from disk -> t3ThreadId auto-reattaches from persisted suggestions.json
    ctrl.dispose();
    const reloaded = makeSession();
    cleanups.push(async () => reloaded.dispose());
    await reloaded.initialize();
    expect(reloaded.attachedT3ThreadId).toBe("thread-1");
  });

  it("supports generic ACP session/list probing and session/load resumption", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pamet-acp-load-"));
    const docPath = path.join(tmp, "doc.md");
    await fs.writeFile(docPath, "# Doc\n", "utf8");
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    let loadedSessionId: string | null = null;
    const mockAgent = acp
      .agent({ name: "mock-resumable-acp" })
      .onRequest(acp.methods.agent.initialize, async () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {} },
        },
      }))
      .onRequest(acp.methods.agent.session.list, async () => ({
        sessions: [
          {
            sessionId: "saved-sess-42",
            cwd: tmp,
            title: "Previous Copilot review",
          },
        ],
      }))
      .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
        loadedSessionId = params.sessionId;
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: "Earlier user message" },
          },
        });
        return {};
      })
      .onRequest(acp.methods.agent.session.new, async () => ({
        sessionId: "fresh-sess-1",
      }));

    // 1. Probe saved sessions via session/list
    const probed = await probeAcpEndpointSessions(
      { id: "custom-acp", label: "Custom ACP", transport: "stdio", command: "mock", args: [] },
      tmp,
      mockAgent,
    );
    expect(probed.supportsList).toBe(true);
    expect(probed.supportsLoad).toBe(true);
    expect(probed.sessions[0]?.sessionId).toBe("saved-sess-42");

    // 2. Connect with explicit sessionId -> invokes session/load & replays history
    const ctrl = new SessionController("doc", path.join(tmp, "storage"), docPath, {
      isDocumentDirty: () => false,
      allowedRepo: async () => true,
      getAcpPresets: async () => [],
      getWorkspaceCwd: () => tmp,
    });
    cleanups.push(async () => ctrl.dispose());
    await ctrl.initialize();
    const sid = await ctrl.connectAcp("custom-acp", {
      sessionId: "saved-sess-42",
      customTarget: mockAgent,
    });
    expect(sid).toBe("saved-sess-42");
    expect(loadedSessionId).toBe("saved-sess-42");

    const replayed = [...ctrl.store.find({ type: ChatMessageEntity })] as ChatMessageEntity[];
    expect(replayed.some((m) => m._data.parts_json.includes("Earlier user message"))).toBe(
      true,
    );
  });
});
