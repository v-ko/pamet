// Disposable stdio ACP v1 mock agent used by the desktop VS Code smoke test.
// Exercises full ACP initialize -> session/new (with MCP HTTP handoff) ->
// session/prompt -> fs/read_text_file boundary check -> streaming updates ->
// session/request_permission -> live MCP HTTP tools/call -> final reply.
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

let mcpUrl = null;
let sessionName = "notes";

async function callMcpTool(url, toolName, args) {
  const initResp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", clientInfo: { name: "smoke-acp", version: "1.0.0" } },
    }),
  });
  if (!initResp.ok) {
    throw new Error(`MCP initialize failed: HTTP ${initResp.status}`);
  }
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const payload = await resp.json();
  if (!resp.ok || payload.error || payload.result?.isError) {
    throw new Error(`MCP tools/call failed: ${JSON.stringify(payload)}`);
  }
  const text = payload.result?.content?.[0]?.text ?? "{}";
  return JSON.parse(text);
}

const agent = acp
  .agent({ name: "smoke-acp-agent" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: "smoke-acp-agent", version: "1.0.0" },
    agentCapabilities: {
      mcpCapabilities: { http: true },
    },
  }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    const httpServer = (params.mcpServers ?? []).find(
      (s) => s && s.type === "http" && typeof s.url === "string",
    );
    mcpUrl = httpServer?.url ?? null;
    return { sessionId: "smoke-acp-session-1" };
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const promptText = (params.prompt ?? [])
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");

    const sessionMatch = /session["']?\s*[:=]\s*["']?([a-zA-Z0-9._-]+)/i.exec(promptText);
    if (sessionMatch) sessionName = sessionMatch[1];

    // 1. Verify workspace-bounded fs/read_text_file inside vs outside workspace.
    const inside = await client.request(acp.methods.client.fs.readTextFile, {
      sessionId: params.sessionId,
      path: "notes.md",
    });
    if (!inside?.content?.includes("# Smoke")) {
      throw new Error("Expected notes.md content from fs/read_text_file");
    }
    let outsideRejected = false;
    try {
      await client.request(acp.methods.client.fs.readTextFile, {
        sessionId: params.sessionId,
        path: "/etc/passwd",
      });
    } catch {
      outsideRejected = true;
    }
    if (!outsideRejected) {
      throw new Error("Expected out-of-workspace fs/read_text_file to fail");
    }

    // 2. Stream reasoning + tool call + interactive permission request.
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: {
          type: "text",
          text: "Reviewing notes.md and preparing an ACP-delivered suggestion...",
        },
      },
    });

    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "smoke-tc-1",
        title: "guidedReview_addSuggestions",
        status: "in_progress",
        rawInput: { session: sessionName },
      },
    });

    const permRes = await client.request(
      acp.methods.client.session.requestPermission,
      {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "smoke-tc-1",
          title: "Add ACP smoke suggestion to notes.md",
          kind: "edit",
        },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Reject", kind: "reject_once" },
        ],
      },
    );

    const approved =
      permRes?.outcome?.outcome === "selected" &&
      permRes?.outcome?.optionId === "allow";

    let addedId = null;
    if (approved) {
      if (!mcpUrl) {
        throw new Error("Expected MCP HTTP server URL in ACP session/new");
      }
      const mcpResult = await callMcpTool(mcpUrl, "guidedReview_addSuggestions", {
        session: sessionName,
        suggestions: [
          {
            kind: "edit",
            from: "First point.",
            to: "First point.",
            replacement: "First point (updated via ACP+MCP).",
            note: "Live suggestion pushed from ACP agent via MCP HTTP",
          },
        ],
      });
      addedId = mcpResult?.added?.[0] ?? null;
      if (!addedId) {
        throw new Error(`Expected added suggestion ID from MCP, got: ${JSON.stringify(mcpResult)}`);
      }
    }

    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "smoke-tc-1",
        status: approved ? "completed" : "failed",
        rawOutput: { approved, addedId, mcpHandedOff: Boolean(mcpUrl) },
      },
    });

    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: approved
            ? `ACP smoke complete: added ${addedId} via live MCP HTTP.`
            : "ACP smoke permission was denied.",
        },
      },
    });

    return { stopReason: "end_turn" };
  });

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
agent.connect(stream);
