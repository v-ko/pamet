import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import { SessionController } from "@host/SessionController";
import { ReviewReplicaStore } from "@webview/store/ReviewReplicaStore";
import type { HostToWebviewMessage } from "@shared/model/protocol";

describe("Native ACP integration (push-based chat, streaming updates, MCP handoff & permissions)", () => {
  it("connects via ACP, passes MCP server URL, streams thoughts/tools/text, handles permissions, and bounds fs reads", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pamet-gr-acp-"));
    const storageRoot = path.join(tmp, "storage");
    const docPath = path.join(tmp, "spec.md");
    await fs.writeFile(docPath, "# Spec\n\nDraft paragraph.\n", "utf8");
    // Create a symlink inside workspace pointing outside to verify symlink escape is denied!
    await fs.symlink("/etc/hostname", path.join(tmp, "escape-link.txt")).catch(() => {});

    let capturedMcpServers: acp.McpServer[] = [];
    let capturedPromptText = "";
    let readInsideResult = "";
    let readOutsideError = "";
    let readSymlinkError = "";

    // Build a real in-process ACP AgentApp speaking full ACP v1 protocol
    const mockAgent = acp
      .agent({ name: "mock-acp-agent" })
      .onRequest(acp.methods.agent.initialize, () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentInfo: { name: "mock-acp-agent", version: "1.0.0" },
        agentCapabilities: {},
      }))
      .onRequest(acp.methods.agent.session.new, ({ params }) => {
        capturedMcpServers = params.mcpServers ?? [];
        return { sessionId: "acp-sess-42" };
      })
      .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
        capturedPromptText = params.prompt
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n");

        // 1. Test client fs/read_text_file inside workspace (allowed) vs outside (denied)
        const fileRes = await client.request(
          acp.methods.client.fs.readTextFile,
          { sessionId: params.sessionId, path: "spec.md" },
        );
        readInsideResult = fileRes.content;
        try {
          await client.request(acp.methods.client.fs.readTextFile, {
            sessionId: params.sessionId,
            path: "/etc/passwd",
          });
        } catch (err) {
          readOutsideError = err instanceof Error ? err.message : String(err);
        }
        try {
          await client.request(acp.methods.client.fs.readTextFile, {
            sessionId: params.sessionId,
            path: "escape-link.txt",
          });
        } catch (err) {
          readSymlinkError = err instanceof Error ? err.message : String(err);
        }

        // 2. Stream reasoning chunk + tool call + permission request + final text chunks
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Checking spec clarity..." },
          },
        });

        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "guidedReview_addSuggestions",
            status: "in_progress",
            rawInput: { session: "spec" },
          },
        });

        const permRes = await client.request(
          acp.methods.client.session.requestPermission,
          {
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: "tc-1",
              title: "Add suggestion to spec.md",
              kind: "edit",
            },
            options: [
              { optionId: "allow", name: "Allow once", kind: "allow_once" },
              { optionId: "deny", name: "Reject", kind: "reject_once" },
            ],
          },
        );

        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status:
              permRes.outcome.outcome === "selected" &&
              permRes.outcome.optionId === "allow"
                ? "completed"
                : "failed",
            rawOutput: { added: ["s1"] },
          },
        });

        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "I added " },
          },
        });
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "suggestion s1." },
          },
        });

        return { stopReason: "end_turn" as const };
      });

    const controller = new SessionController("spec", storageRoot, docPath, {
      isDocumentDirty: () => false,
      allowedRepo: async () => true,
      ensureMcpUrlForAcp: async () => "http://127.0.0.1:45678/mcp",
      getAcpPresets: async () => [
        { id: "mock", label: "Mock ACP", command: "mock", args: [] },
      ],
      getWorkspaceCwd: () => tmp,
    });

    const replica = new ReviewReplicaStore();

    try {
      await controller.initialize();
      controller.attachWebview({
        postMessage: (msg: HostToWebviewMessage) => {
          if (msg.type === "store.snapshot") replica.applySnapshot(msg);
          else if (msg.type === "store.delta") replica.applyDeltaMessage(msg);
        },
      });

      // Connect ACP using our real in-process AgentApp
      const acpSessionId = await controller.connectAcp("mock", mockAgent);
      expect(acpSessionId).toBe("acp-sess-42");
      expect(replica.session?.data.acp_status).toBe("ready");
      expect(capturedMcpServers).toEqual([
        {
          type: "http",
          name: "guided-review",
          url: "http://127.0.0.1:45678/mcp",
          headers: [],
        },
      ]);

      // Send reader prompt (pushes directly to ACP without any waitForFeedback polling!)
      const turnPromise = controller.sendReaderPrompt({
        id: "r1",
        text: "Improve the intro",
        selection: { text: "Draft paragraph.", source: "spec.md" },
      });

      // Wait briefly for the permission request entity to arrive in the webview replica
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const tick = () => {
          if (replica.pendingPermissions.length > 0) return resolve();
          if (Date.now() > deadline)
            return reject(new Error("Timed out waiting for permission request"));
          setTimeout(tick, 15);
        };
        tick();
      });

      const perm = replica.pendingPermissions[0];
      expect(perm.data.title).toBe("Add suggestion to spec.md");
      controller.resolvePermission(perm.data.id, "allow");

      await turnPromise;

      // Verify prompt included review context & quoted selection
      expect(capturedPromptText).toContain("Session: spec");
      expect(capturedPromptText).toContain("Draft paragraph.");
      expect(capturedPromptText).toContain("Improve the intro");

      // Verify workspace fs boundary enforcement (direct outside path + symlink escape!)
      expect(readInsideResult).toContain("Draft paragraph.");
      expect(readOutsideError).toMatch(/outside workspace/i);
      expect(readSymlinkError).toMatch(/symlink|outside workspace/i);

      // Verify streamed assistant message projected cleanly into replica store
      const assistant = replica.latestAssistantMessage;
      expect(assistant).not.toBeNull();
      expect(assistant!.data.status).toBe("complete");
      expect(assistant!.plainMarkdown).toBe("I added suggestion s1.");
      expect(assistant!.parts.some((p) => p.type === "reasoning")).toBe(true);
      expect(
        assistant!.parts.some(
          (p) =>
            p.type === "tool-call" &&
            p.toolName === "guidedReview_addSuggestions" &&
            p.status === "complete",
        ),
      ).toBe(true);
      expect(replica.pendingPermissions).toHaveLength(0);

      // Reconnect ACP and verify a second permission request has zero entity ID collision!
      await controller.connectAcp("mock", mockAgent);
      const turn2 = controller.sendReaderPrompt({ id: "r2", text: "Second turn" });
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const tick = () => {
          if (replica.pendingPermissions.length > 0) return resolve();
          if (Date.now() > deadline)
            return reject(new Error("Timed out waiting for 2nd permission"));
          setTimeout(tick, 15);
        };
        tick();
      });
      controller.resolvePermission(replica.pendingPermissions[0].data.id, "allow");
      await turn2;
      expect(replica.pendingPermissions).toHaveLength(0);
    } finally {
      controller.dispose();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
