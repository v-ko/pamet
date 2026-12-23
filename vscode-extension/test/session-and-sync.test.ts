import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { SessionController } from "@host/SessionController";
import { McpHttpServer, type McpToolHandler } from "@host/mcpServer";
import { ReviewReplicaStore } from "@webview/store/ReviewReplicaStore";
import type { HostToWebviewMessage } from "@shared/model/protocol";

describe("SivKit SessionController, Webview Replica Sync, Undo/Redo & MCP HTTP", () => {
  it("syncs host SivKit store to webview replica, supports reversible Accept/Undo/Redo, and serves MCP", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pamet-gr-session-"));
    const storageRoot = path.join(tmp, "storage");
    const docPath = path.join(tmp, "design.md");
    const originalDoc = "# Design\n\nOriginal sentence.\n\nFooter.\n";
    await fs.writeFile(docPath, originalDoc, "utf8");

    // Name the session "s1" deliberately to verify entity IDs never collide with suggestion "s1"!
    const controller = new SessionController(
      "s1",
      storageRoot,
      docPath,
      {
        isDocumentDirty: () => false,
        allowedRepo: async () => true,
        getAcpPresets: async () => [],
        getWorkspaceCwd: () => tmp,
      },
    );

    const replica = new ReviewReplicaStore();
    const mcp = new McpHttpServer(
      { name: "pamet-guided-review-test", version: "0.1.0" },
      [
        {
          name: "guidedReview_listSuggestions",
          description: "List suggestions",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "guidedReview_addComment",
          description: "Add comment",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      new Map<string, McpToolHandler>([
        [
          "guidedReview_listSuggestions",
          async () => controller.listSuggestions(),
        ],
        [
          "guidedReview_addComment",
          async (args) => controller.addComment(String(args.markdown ?? "")),
        ],
      ]),
    );

    try {
      await controller.initialize();

      // Attach webview replica via WebviewStoreBridge
      controller.attachWebview({
        postMessage: (msg: HostToWebviewMessage) => {
          if (msg.type === "store.snapshot") replica.applySnapshot(msg);
          else if (msg.type === "store.delta") replica.applyDeltaMessage(msg);
        },
      });

      expect(replica.hydrated).toBe(true);
      expect(replica.document?.data.source).toBe(originalDoc);

      // 1. Add two suggestions (including an overlapping one on the same sentence) + reorder
      const added = await controller.addSuggestions([
        {
          operation: "replace",
          kind: "edit",
          from: "Original sentence.",
          to: "Original sentence.",
          replacement: "Improved sentence.",
          note: "Sharpen wording",
        },
        {
          operation: "insert-block",
          anchor: "Footer.",
          place: "after",
          replacement: "## Appendix",
        },
        {
          operation: "replace",
          kind: "edit",
          from: "Original sentence.",
          to: "Original sentence.",
          replacement: "Alternative phrasing.",
        },
      ]);
      expect(added.added).toEqual(["s1", "s2", "s3"]);
      expect(replica.orderedSuggestions.map((s) => s.publicId)).toEqual([
        "s1",
        "s2",
        "s3",
      ]);

      await controller.moveSuggestions(["s2"], 0);
      expect(replica.orderedSuggestions.map((s) => s.publicId)).toEqual([
        "s2",
        "s1",
        "s3",
      ]);

      // 2. Accept s1 -> updates disk, removes s1, marks overlapping s3 broken, enables Undo
      await controller.acceptSuggestion("s1", replica.document!.data.content_hash);
      expect(await fs.readFile(docPath, "utf8")).toContain("Improved sentence.");
      expect(replica.orderedSuggestions.map((s) => s.publicId)).toEqual(["s2", "s3"]);
      expect(
        replica.orderedSuggestions.find((s) => s.publicId === "s3")!.hasProblems,
      ).toBe(true);
      expect(replica.session?.data.can_undo).toBe(true);

      // 2b. External edit makes Undo reject WITHOUT losing history AND syncs replica to disk!
      const externalDoc = "# Design\n\nImproved sentence.\n\nExternal edit.\n";
      await fs.writeFile(docPath, externalDoc, "utf8");
      await expect(controller.undo()).rejects.toThrow(/modified externally/i);
      expect(replica.document?.data.source).toBe(externalDoc);
      expect(replica.session?.data.can_undo).toBe(true);

      // Restore expected post-s1 doc so Undo succeeds and un-breaks overlapping s3!
      await fs.writeFile(
        docPath,
        "# Design\n\nImproved sentence.\n\nFooter.\n",
        "utf8",
      );
      await controller.undo();
      expect(await fs.readFile(docPath, "utf8")).toBe(originalDoc);
      expect(replica.orderedSuggestions.map((s) => s.publicId)).toEqual([
        "s2",
        "s1",
        "s3",
      ]);
      expect(
        replica.orderedSuggestions.find((s) => s.publicId === "s3")!.hasProblems,
      ).toBe(false);
      expect(replica.session?.data.can_redo).toBe(true);

      // 4. Redo -> re-applies s1 cleanly
      await controller.redo();
      expect(await fs.readFile(docPath, "utf8")).toContain("Improved sentence.");
      expect(replica.orderedSuggestions.map((s) => s.publicId)).toEqual(["s2", "s3"]);

      // 5. MCP HTTP server: CSRF Origin check + tools/call + live sync of addComment
      const port = await mcp.start(0);
      const url = `http://127.0.0.1:${port}/mcp`;

      const csrfRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(csrfRes.status).toBe(403);

      const commentRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "guidedReview_addComment",
            arguments: { markdown: "Looks solid!" },
          },
        }),
      });
      expect(commentRes.status).toBe(200);
      expect(replica.latestAssistantMessage?.plainMarkdown).toBe("Looks solid!");

      // 6. waitForFeedback wakes immediately when reader sends feedback with declined s2 & s3
      const waitPromise = controller.waitForFeedback(5, false);
      await controller.sendReaderPrompt({
        id: "req-1",
        text: "Skip appendix please",
        declined: ["s2", "s3"],
      });
      const feedback = await waitPromise;
      expect(feedback.events.map((e) => e.type)).toContain("suggestion.accepted");
      expect(feedback.events.map((e) => e.type)).toContain("suggestion.declined");
      expect(feedback.events.at(-1)?.type).toBe("reader.request");
      expect(replica.orderedSuggestions).toHaveLength(0);
    } finally {
      await mcp.stop();
      controller.dispose();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("automatically tracks MCP clientInfo per session, persists lastAgent across reload, and migrates saved ACP bindings", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pamet-gr-agent-id-"));
    const storageRoot = path.join(tmp, "storage");
    const docPath = path.join(tmp, "notes.md");
    await fs.writeFile(docPath, "# Notes\n\nHello.\n", "utf8");

    const controller = new SessionController("notes", storageRoot, docPath, {
      isDocumentDirty: () => false,
      allowedRepo: async () => true,
      getAcpPresets: async () => [
        {
          id: "copilot",
          label: "Copilot CLI",
          transport: "stdio",
          command: "copilot",
          args: ["--acp"],
          available: true,
        },
      ],
      getWorkspaceCwd: () => tmp,
    });

    const mcp = new McpHttpServer(
      { name: "pamet-guided-review-test", version: "0.1.0" },
      [
        {
          name: "guidedReview_addComment",
          description: "Add comment",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      new Map<string, McpToolHandler>([
        [
          "guidedReview_addComment",
          async (args, _signal, context) => {
            controller.notifyExternalMcpActivity(context);
            return controller.addComment(String(args.markdown ?? ""));
          },
        ],
      ]),
    );

    const replica = new ReviewReplicaStore();

    try {
      await controller.initialize();
      controller.attachWebview({
        postMessage: (msg: HostToWebviewMessage) => {
          if (msg.type === "store.snapshot") replica.applySnapshot(msg);
          else if (msg.type === "store.delta") replica.applyDeltaMessage(msg);
        },
      });

      const port = await mcp.start(0);
      const url = `http://127.0.0.1:${port}/mcp`;

      // Client A initializes with clientInfo and receives an Mcp-Session-Id header
      const initA = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            clientInfo: { name: "claude-code", version: "2.1.0" },
          },
        }),
      });
      expect(initA.status).toBe(200);
      const sidA = initA.headers.get("mcp-session-id");
      expect(sidA).toBeTruthy();

      // Client B initializes separately with a different clientInfo
      const initB = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            clientInfo: { name: "codex-cli", version: "0.9.5" },
          },
        }),
      });
      const sidB = initB.headers.get("mcp-session-id");
      expect(sidB).toBeTruthy();
      expect(sidB).not.toBe(sidA);

      // Tool call with Client A's Mcp-Session-Id attributes to claude-code (NOT codex-cli!)
      const callA = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Mcp-Session-Id": sidA!,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "guidedReview_addComment",
            arguments: { markdown: "From Claude" },
          },
        }),
      });
      expect(callA.status).toBe(200);
      expect(replica.session?.lastAgent?.kind).toBe("mcp");
      expect(replica.session?.lastAgent?.label).toBe("claude-code");
      expect(replica.session?.lastAgent?.version).toBe("2.1.0");

      // Dismissing hides the reminder; switching to Client B resurfaces it automatically
      controller.dismissLastAgentHint();
      expect(replica.session?.data.last_agent_hint_dismissed).toBe(true);

      const callB = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Mcp-Session-Id": sidB!,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "guidedReview_addComment",
            arguments: { markdown: "From Codex" },
          },
        }),
      });
      expect(callB.status).toBe(200);
      expect(replica.session?.lastAgent?.label).toBe("codex-cli");
      expect(replica.session?.data.last_agent_hint_dismissed).toBe(false);

      // DELETE cleans up session cleanly with 200
      const delRes = await fetch(url, {
        method: "DELETE",
        headers: { "Mcp-Session-Id": sidA! },
      });
      expect(delRes.status).toBe(200);

      // Wait briefly for persisted write and reload in a fresh SessionController
      await controller.setPinned(true);
      controller.dispose();

      const reloaded = new SessionController("notes", storageRoot, docPath, {
        isDocumentDirty: () => false,
        allowedRepo: async () => true,
        getAcpPresets: async () => [],
        getWorkspaceCwd: () => tmp,
      });
      try {
        await reloaded.initialize();
        const replica2 = new ReviewReplicaStore();
        reloaded.attachWebview({
          postMessage: (msg: HostToWebviewMessage) => {
            if (msg.type === "store.snapshot") replica2.applySnapshot(msg);
            else if (msg.type === "store.delta") replica2.applyDeltaMessage(msg);
          },
        });
        expect(replica2.session?.lastAgent?.kind).toBe("mcp");
        expect(replica2.session?.lastAgent?.label).toBe("codex-cli");
      } finally {
        reloaded.dispose();
      }

      // Legacy session with only acpBinding (no lastAgent) synthesizes an ACP resume hint on load
      const legacyDir = path.join(storageRoot, "legacy-acp");
      await fs.mkdir(legacyDir, { recursive: true });
      await fs.writeFile(
        path.join(legacyDir, "suggestions.json"),
        JSON.stringify({
          version: 2,
          nextId: 1,
          suggestions: [],
          document: docPath,
          acpBinding: { agentId: "copilot", sessionId: "acp-sess-99" },
        }),
        "utf8",
      );
      const legacyCtrl = new SessionController(
        "legacy-acp",
        storageRoot,
        docPath,
        {
          isDocumentDirty: () => false,
          allowedRepo: async () => true,
          getAcpPresets: async () => [
            {
              id: "copilot",
              label: "Copilot CLI",
              transport: "stdio",
              command: "copilot",
              args: ["--acp"],
              available: true,
            },
          ],
          getWorkspaceCwd: () => tmp,
        },
      );
      try {
        await legacyCtrl.initialize();
        const replica3 = new ReviewReplicaStore();
        legacyCtrl.attachWebview({
          postMessage: (msg: HostToWebviewMessage) => {
            if (msg.type === "store.snapshot") replica3.applySnapshot(msg);
            else if (msg.type === "store.delta") replica3.applyDeltaMessage(msg);
          },
        });
        expect(replica3.session?.lastAgent).toMatchObject({
          kind: "acp",
          label: "Copilot CLI",
          agentId: "copilot",
          sessionId: "acp-sess-99",
        });
      } finally {
        legacyCtrl.dispose();
      }
    } finally {
      await mcp.stop();
      controller.dispose();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
