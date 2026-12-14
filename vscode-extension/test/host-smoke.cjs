"use strict";

// Runs inside the disposable VS Code Extension Host launched by scripts/smoke.cjs.
// Drives the real installed VSIX, VS Code LM tools, Git repo, native stdio ACP agent,
// Streamable HTTP MCP endpoint, and the live Electron webview over CDP.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const execFile = promisify(require("node:child_process").execFile);
const vscode = require("vscode");

const root = process.env.PAMET_REVIEW_SMOKE_ROOT;
const port = process.env.PAMET_REVIEW_SMOKE_PORT;

async function trace(label, value) {
  await fs.appendFile(
    path.join(root, "smoke-trace.log"),
    `${label}${value === undefined ? "" : ` ${JSON.stringify(value)}`}\n`,
  );
}

async function waitFor(task, label, timeout = 25000) {
  const end = Date.now() + timeout;
  let lastError;
  for (;;) {
    try {
      const value = await task();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() > end) {
      const detail = lastError ? ` (last error: ${lastError.message})` : "";
      throw new Error(`Timed out waiting for ${label}${detail}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function connectCdp(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  const contexts = new Set();
  const consoleErrors = [];
  let seq = 0;

  socket.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    const call = msg.id && pending.get(msg.id);
    if (call) {
      pending.delete(msg.id);
      clearTimeout(call.timer);
      if (msg.error) call.reject(new Error(msg.error.message));
      else call.resolve(msg.result);
    }
    if (msg.method === "Runtime.executionContextCreated") {
      contexts.add(msg.params.context.id);
    }
    if (msg.method === "Runtime.executionContextDestroyed") {
      contexts.delete(msg.params.executionContextId);
    }
    if (msg.method === "Runtime.exceptionThrown") {
      const text =
        msg.params?.exceptionDetails?.exception?.description ??
        msg.params?.exceptionDetails?.text ??
        "Uncaught exception";
      consoleErrors.push(text);
    }
  });

  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 8000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  await call("Runtime.enable");

  return {
    contexts,
    consoleErrors,
    close: () => socket.close(),
    async evaluate(expression, contextId) {
      const res = await call("Runtime.evaluate", {
        expression,
        contextId,
        returnByValue: true,
        awaitPromise: true,
      });
      if (res.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description ??
            res.exceptionDetails.text,
        );
      }
      return res.result?.value;
    },
    async drag(selector, contextId, dx, dy) {
      const { result } = await call("Runtime.evaluate", {
        expression: `document.querySelector(${JSON.stringify(selector)})`,
        contextId,
      });
      if (!result?.objectId) {
        throw new Error(`drag: selector not found: ${selector}`);
      }
      try {
        const { model } = await call("DOM.getBoxModel", {
          objectId: result.objectId,
        });
        const x = (model.content[0] + model.content[2]) / 2;
        const y = (model.content[1] + model.content[5]) / 2;
        await call("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x,
          y,
        });
        await call("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: "left",
          buttons: 1,
          clickCount: 1,
        });
        for (const frac of [0.33, 0.67, 1]) {
          await call("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: x + dx * frac,
            y: y + dy * frac,
            button: "left",
            buttons: 1,
          });
        }
        await call("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: x + dx,
          y: y + dy,
          button: "left",
          clickCount: 1,
        });
        await call("Runtime.evaluate", {
          expression: "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))",
          contextId,
          awaitPromise: true,
        });
      } finally {
        await call("Runtime.releaseObject", { objectId: result.objectId });
      }
    },
  };
}

async function git(...args) {
  const { stdout } = await execFile("git", args, { cwd: root, timeout: 15000 });
  return stdout;
}

async function run() {
  assert.ok(root && path.basename(root) === "fixture", "Invalid smoke root");
  const clients = new Map();

  try {
    await trace("START", { vscode: vscode.version, root });

    async function findWebviewContext(probe = "true") {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined);
      if (!res?.ok) return false;
      for (const target of await res.json()) {
        if (
          !target.webSocketDebuggerUrl ||
          !["page", "iframe"].includes(target.type)
        ) {
          continue;
        }
        let client = clients.get(target.id);
        if (!client) {
          client = await connectCdp(target.webSocketDebuggerUrl);
          clients.set(target.id, client);
        }
        for (const contextId of client.contexts) {
          const ok = await client
            .evaluate(
              `Boolean(document.querySelector(".pr-app") && (${probe}))`,
              contextId,
            )
            .catch(() => false);
          if (ok) return { client, contextId };
        }
      }
      return false;
    }

    async function invokeTool(name, input) {
      let done = false;
      const pending = vscode.lm
        .invokeTool(name, { input, toolInvocationToken: undefined })
        .finally(() => {
          done = true;
        });

      await waitFor(async () => {
        if (done) return true;
        // Refresh CDP targets and auto-confirm VS Code tool permission dialogs in disposable window.
        await findWebviewContext("true").catch(() => {});
        for (const client of clients.values()) {
          for (const contextId of client.contexts) {
            await client
              .evaluate(
                `(() => {
                  const dialog = document.querySelector('.monaco-dialog-box');
                  if (!dialog) return;
                  const btn = [...dialog.querySelectorAll('button, [role="button"]')]
                    .find((el) => /^(Allow|Allow Once|Continue|Run Tool)$/i.test((el.textContent || '').trim()));
                  if (btn) btn.click();
                })()`,
                contextId,
              )
              .catch(() => {});
          }
        }
        return false;
      }, `tool ${name}`);

      const result = await pending;
      const part = result.content.find(
        (p) => p instanceof vscode.LanguageModelTextPart,
      );
      assert.ok(part, `Tool ${name} returned no text part`);
      await trace(`TOOL ${name}`, part.value.slice(0, 400));
      return JSON.parse(part.value);
    }

    // 1. Verify all 11 guidedReview_* LM tools and pametReview.* commands registered.
    const expectedTools = [
      "guidedReview_listSessions",
      "guidedReview_openSession",
      "guidedReview_attachT3Thread",
      "guidedReview_waitForFeedback",
      "guidedReview_addSuggestions",
      "guidedReview_moveSuggestions",
      "guidedReview_removeSuggestions",
      "guidedReview_listSuggestions",
      "guidedReview_addComment",
      "guidedReview_readComment",
      "guidedReview_captureCodeChanges",
    ];
    await waitFor(
      () =>
        expectedTools.every((t) =>
          vscode.lm.tools.some((tool) => tool.name === t),
        ),
      "all 11 guidedReview LM tools",
    );
    await waitFor(async () => {
      const commands = await vscode.commands.getCommands(true);
      return [
        "pametReview.openSession",
        "pametReview.openExistingSession",
        "pametReview.openPinnedSession",
        "pametReview.deleteSession",
        "pametReview.connectAcpAgent",
        "pametReview.attachT3Thread",
      ].every((cmd) => commands.includes(cmd));
    }, "pametReview commands registered after activation");
    await trace("CHECK 1_tools_and_commands", { toolCount: expectedTools.length });

    // 2. Open session & capture code changes (modified, deleted, untracked).
    const notesPath = path.join(root, "notes.md");
    const openRes = await invokeTool("guidedReview_openSession", {
      path: notesPath,
    });
    const session = openRes.session;
    assert.ok(session, "openSession returned session name");

    const listRes = await invokeTool("guidedReview_listSessions", {});
    assert.ok(
      Array.isArray(listRes) && listRes.some((s) => s.session === session),
      `listSessions includes opened session: ${JSON.stringify(listRes)}`,
    );

    const capture = await invokeTool("guidedReview_captureCodeChanges", {
      session,
      files: [
        { file: path.join(root, "lib.ts") },
        { file: path.join(root, "nav.ts") },
        { file: path.join(root, "gone.ts") },
        { file: path.join(root, "new.ts") },
      ],
    });
    assert.equal(capture.files.length, 4);
    const libBlock = { id: "lib-smoke", ...capture.files[0].block };
    assert.equal(capture.files[0].inspection.boundaries[0].first.kind, "+");
    assert.equal(
      capture.files[0].inspection.boundaries[0].first.text,
      "// smoke-changed",
    );
    assert.equal(capture.files[2].inspection.boundaries[0].first.kind, "-");
    assert.equal(capture.files[3].inspection.boundaries[0].first.kind, "+");
    await trace("CHECK 2_open_and_capture", {
      session,
      capturedFiles: capture.files.length,
    });

    // 3. Add suggestions: (a) from/to spanning lone fence with review-diff + Mermaid + HTML embed + local SVG,
    //    (b) move suggestion (same-pane move arc), (c) inline edit suggestion.
    const addRes = await invokeTool("guidedReview_addSuggestions", {
      session,
      suggestions: [
        {
          from: "The agent proposes changes through reversible deltas.",
          to: "Old reference to `nav.ts:2` and old footer.",
          replacement: [
            "- The agent proposes changes through reversible deltas.",
            "",
            "## 1. Library Changes",
            "",
            "Check [nav.ts:2](nav.ts:2) and ![diagram](diagram.svg).",
            "",
            "```review-diff",
            JSON.stringify(libBlock),
            "```",
            "",
            "```mermaid",
            "flowchart LR",
            "  Host[Extension Host] --> Webview[React Webview]",
            "```",
            "",
            "```review-html",
            JSON.stringify({ src: "widget.html", title: "Smoke Widget", height: 160 }),
            "```",
            "",
          ].join("\n"),
          note: "Replaces broken fence with review-diff, Mermaid, and HTML embed",
        },
        {
          operation: "move",
          from: "Movable checklist paragraph for arc test.",
          to: "Movable checklist paragraph for arc test.",
          anchor: "End anchor paragraph.",
          place: "before",
          note: "Move checklist above tail",
        },
        {
          kind: "edit",
          from: "End anchor paragraph.",
          to: "End anchor paragraph.",
          replacement: "End anchor paragraph (refined).",
          note: "Inline wording polish",
        },
      ],
    });
    assert.equal(addRes.rejected.length, 0, `Unexpected rejected suggestions: ${JSON.stringify(addRes.rejected)}`);
    assert.equal(addRes.added.length, 3);
    const [s1Id, s2Id, s3Id] = addRes.added;
    const listed = await invokeTool("guidedReview_listSuggestions", { session });
    assert.equal(listed.length, 3);
    await trace("CHECK 3_suggestions_added", { ids: addRes.added });

    // 4. Connect to live Electron Webview via CDP and verify declarative DOM,
    //    delta inspector (Δ), SVG LinkOverlay (cross-pane + same-pane move arc),
    //    and 2D intersection dot resize!
    let wv;
    try {
      wv = await waitFor(
        () =>
          findWebviewContext(
            'document.querySelectorAll(".pr-card").length === 3 && document.querySelectorAll(".pr-link-overlay path.pr-arrow").length >= 2',
          ),
        "webview rendered 3 suggestion cards and LinkOverlay SVG paths",
        20000,
      );
    } catch (err) {
      const diag = [];
      for (const [tid, c] of clients.entries()) {
        for (const cid of c.contexts) {
          const info = await c
            .evaluate(
              `({ href: location.href, hasRoot: Boolean(document.getElementById("root")), hasApp: Boolean(document.querySelector(".pr-app")), cards: document.querySelectorAll(".pr-card").length, arrows: document.querySelectorAll(".pr-link-overlay path.pr-arrow").length, body: (document.body?.innerHTML || "").slice(0, 400) })`,
              cid,
            )
            .catch((e) => ({ evalErr: String(e) }));
          if (info.hasRoot || info.hasApp || String(info.href || "").includes("vscode-webview")) {
            diag.push({ tid, cid, errors: c.consoleErrors, info });
          }
        }
      }
      await trace("WEBVIEW_DIAG", diag);
      throw err;
    }

    const initialMetrics = await wv.client.evaluate(
      `(() => {
        const cards = [...document.querySelectorAll(".pr-card")].map((el) => el.dataset.suggestionId);
        const marks = document.querySelectorAll("mark.pr-mark").length;
        const arrows = [...document.querySelectorAll(".pr-link-overlay path.pr-arrow")].map((p) => ({
          cls: p.getAttribute("class"),
          d: p.getAttribute("d"),
          len: typeof p.getTotalLength === "function" ? p.getTotalLength() : 0,
        }));
        const ws = document.querySelector(".pr-workspace");
        const docWidth = ws ? getComputedStyle(ws).getPropertyValue("--doc-width").trim() : "";
        const chatHeight = ws ? getComputedStyle(ws).getPropertyValue("--chat-height").trim() : "";
        return { cards, marks, arrows, docWidth, chatHeight };
      })()`,
      wv.contextId,
    );
    assert.deepEqual(initialMetrics.cards, [s1Id, s2Id, s3Id]);
    assert.ok(initialMetrics.marks >= 2, "Expected declarative <mark> highlights");
    assert.ok(
      initialMetrics.arrows.some((a) => a.cls.includes("same-pane") && a.cls.includes("move") && a.len > 10),
      `Expected same-pane move-arc SVG path, got: ${JSON.stringify(initialMetrics.arrows)}`,
    );
    assert.ok(
      initialMetrics.arrows.some((a) => !a.cls.includes("same-pane") && a.len > 10),
      `Expected cross-pane connector SVG path, got: ${JSON.stringify(initialMetrics.arrows)}`,
    );

    // Toggle delta inspector (Δ) on s1 and verify `<doc>@text_edit` metadata renders.
    await wv.client.evaluate(
      `document.querySelector('.pr-card[data-suggestion-id="s1"] .pr-card-delta-btn').click()`,
      wv.contextId,
    );
    const deltaText = await waitFor(
      () =>
        wv.client.evaluate(
          `document.querySelector('.pr-card[data-suggestion-id="s1"] .pr-delta-inspector')?.textContent || ""`,
          wv.contextId,
        ),
      "delta inspector panel",
    );
    assert.ok(deltaText.includes("@text_edit"), `Delta inspector missing @text_edit: ${deltaText}`);

    // Drag the 2D split intersection dot and assert both --doc-width and --chat-height change!
    await wv.client.drag(".pr-split-dot", wv.contextId, -60, -40);
    const resizedMetrics = await wv.client.evaluate(
      `(() => {
        const ws = document.querySelector(".pr-workspace");
        return {
          docWidth: getComputedStyle(ws).getPropertyValue("--doc-width").trim(),
          chatHeight: getComputedStyle(ws).getPropertyValue("--chat-height").trim(),
        };
      })()`,
      wv.contextId,
    );
    assert.notEqual(resizedMetrics.docWidth, initialMetrics.docWidth, "2D dot drag should resize --doc-width");
    assert.notEqual(resizedMetrics.chatHeight, initialMetrics.chatHeight, "2D dot drag should resize --chat-height");
    await trace("CHECK 4_webview_dom_overlay_and_2d_dot", {
      cards: initialMetrics.cards,
      arrows: initialMetrics.arrows.length,
      before: { docWidth: initialMetrics.docWidth, chatHeight: initialMetrics.chatHeight },
      after: resizedMetrics,
    });

    // 5. Accept s1 -> verify notes.md updated, review-diff syntax-highlighted (onig.wasm!),
    //    Mermaid <svg> rendered (lazy Vite chunk + CSP!), and HTML embed iframe rendered.
    await wv.client.evaluate(
      `(() => {
        const card = document.querySelector('.pr-card[data-suggestion-id="s1"]');
        const btn = [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === "Accept");
        btn.click();
      })()`,
      wv.contextId,
    );

    const renderedBlocks = await waitFor(
      () =>
        wv.client.evaluate(
          `(() => {
            const diff = document.querySelector('.pr-diff-card[data-block-id="lib-smoke"]');
            const tokens = diff ? diff.querySelectorAll(".pr-diff-code span[style]").length : 0;
            const mermaidSvg = document.querySelector(".pr-mermaid-diagram svg");
            const embedIframe = document.querySelector(".pr-embed-card iframe.pr-embed-frame");
            const cards = [...document.querySelectorAll(".pr-card")].map((el) => el.dataset.suggestionId);
            if (!diff || !mermaidSvg || !embedIframe || cards.includes("s1")) return false;
            return {
              tokens,
              mermaidWidth: mermaidSvg.getBoundingClientRect().width,
              embedOk: (embedIframe.getAttribute("srcdoc") || "").includes("Pamet HTML Embed OK"),
              cards,
            };
          })()`,
          wv.contextId,
        ),
      "accepted s1 renders review-diff + syntax tokens + Mermaid SVG + HTML embed",
      30000,
    );
    assert.ok(renderedBlocks.tokens > 0, "Expected TextMate syntax-highlighted tokens via onig.wasm");
    assert.ok(renderedBlocks.mermaidWidth > 20, "Expected non-zero Mermaid SVG");
    assert.ok(renderedBlocks.embedOk, "Expected sandboxed review-html iframe with widget.html content");
    const notesAfterAccept = await fs.readFile(notesPath, "utf8");
    assert.ok(notesAfterAccept.includes("```review-diff"), "notes.md updated with review-diff");
    await trace("CHECK 5_accept_diff_mermaid_embed", renderedBlocks);

    // 6. Undo -> verifies notes.md reverts and s1 resurrects; Redo -> reapplies cleanly!
    await wv.client.evaluate(
      `document.querySelector('.pr-toolbar button[title^="Undo:"]').click()`,
      wv.contextId,
    );
    await waitFor(
      () =>
        wv.client.evaluate(
          `Boolean(document.querySelector('.pr-card[data-suggestion-id="s1"]'))`,
          wv.contextId,
        ),
      "Undo resurrects s1 card",
    );
    const notesAfterUndo = await fs.readFile(notesPath, "utf8");
    assert.ok(!notesAfterUndo.includes("```review-diff"), "Undo reverted notes.md");

    await wv.client.evaluate(
      `document.querySelector('.pr-toolbar button[title^="Redo:"]').click()`,
      wv.contextId,
    );
    await waitFor(
      () =>
        wv.client.evaluate(
          `Boolean(document.querySelector('.pr-diff-card[data-block-id="lib-smoke"]'))`,
          wv.contextId,
        ),
      "Redo re-applies s1 review-diff card",
    );
    await trace("CHECK 6_undo_redo_roundtrip", { ok: true });

    // 7. Live Git line staging + unstaging + Open source editor navigation.
    await wv.client.evaluate(
      `(() => {
        const card = document.querySelector('.pr-diff-card[data-block-id="lib-smoke"]');
        const btn = [...card.querySelectorAll("button")].find((b) => b.textContent.includes("Approve & stage"));
        btn.click();
      })()`,
      wv.contextId,
    );
    await waitFor(
      () =>
        wv.client.evaluate(
          `Boolean(document.querySelector('.pr-diff-card[data-block-id="lib-smoke"] .pr-diff-badge.staged'))`,
          wv.contextId,
        ),
      "review-diff block staged badge",
    );
    const cachedDiff = await git("diff", "--cached", "--", "lib.ts");
    assert.ok(cachedDiff.includes("+// smoke-changed"), `Expected staged line in git index: ${cachedDiff}`);

    // Remove approval removes the review-approval record from notes.md and restores Approve & stage button.
    await wv.client.evaluate(
      `(() => {
        const card = document.querySelector('.pr-diff-card[data-block-id="lib-smoke"]');
        const btn = [...card.querySelectorAll("button")].find((b) => b.textContent.includes("Remove approval"));
        btn.click();
      })()`,
      wv.contextId,
    );
    await waitFor(
      () =>
        wv.client.evaluate(
          `(() => {
            const card = document.querySelector('.pr-diff-card[data-block-id="lib-smoke"]');
            return Boolean(card && !card.classList.contains("approved") && [...card.querySelectorAll("button")].some((b) => b.textContent.includes("Approve & stage")));
          })()`,
          wv.contextId,
        ),
      "review-diff approval removed in UI",
    );
    const notesAfterUnapprove = await fs.readFile(notesPath, "utf8");
    assert.ok(!notesAfterUnapprove.includes("```review-approval"), "Remove approval stripped review-approval block");

    // Click workspace link [nav.ts:2] in document and verify VS Code opens nav.ts at line 2!
    await wv.client.evaluate(
      `(() => {
        const link = [...document.querySelectorAll(".pr-doc-pane a")].find((a) => a.textContent.includes("nav.ts:2"));
        link.click();
      })()`,
      wv.contextId,
    );
    await waitFor(() => {
      const ed = vscode.window.activeTextEditor;
      return (
        ed &&
        path.basename(ed.document.fileName) === "nav.ts" &&
        ed.selection.active.line === 1
      );
    }, "VS Code opened nav.ts at line 2");
    await trace("CHECK 7_git_staging_and_navigation", { ok: true });

    // 8. Decline s3 -> restorable pill -> send feedback resolving waitForFeedback + comments.
    await wv.client.evaluate(
      `(() => {
        const card = document.querySelector('.pr-card[data-suggestion-id="s3"]');
        const btn = [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === "Decline");
        btn.click();
      })()`,
      wv.contextId,
    );
    await waitFor(
      () =>
        wv.client.evaluate(
          `document.querySelector(".pr-context-pill.declined")?.textContent.includes("s3 declined")`,
          wv.contextId,
        ),
      "declined s3 pill in ChatPane",
    );

    const feedbackPromise = invokeTool("guidedReview_waitForFeedback", {
      session,
      timeoutSeconds: 20,
    });
    // Wait until session shows MCP listening, then submit prompt from ChatPane.
    await waitFor(
      () =>
        wv.client.evaluate(
          `document.querySelector(".pr-agent-pill")?.textContent.includes("MCP listening")`,
          wv.contextId,
        ),
      "MCP listening state",
    );
    // Select text in the document to produce a real selectionQuote pill (exercises structuredClone over MessagePort).
    await wv.client.evaluate(
      `(() => {
        const heading = document.querySelector(".pr-doc-pane h1");
        const range = document.createRange();
        range.selectNodeContents(heading);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
      })()`,
      wv.contextId,
    );
    await waitFor(
      () =>
        wv.client.evaluate(
          `Boolean(document.querySelector(".pr-context-pill.quote"))`,
          wv.contextId,
        ),
      "selection quote pill in ChatPane",
    );
    await wv.client.evaluate(
      `(() => {
        const ta = document.querySelector(".pr-prompt-input");
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(ta, "Looks solid, skip s3.");
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      })()`,
      wv.contextId,
    );
    await wv.client.evaluate(
      `document.querySelector(".pr-composer-btns button").click()`,
      wv.contextId,
    );
    const feedback = await feedbackPromise;
    assert.equal(feedback.session, session);
    const reqEvent = feedback.events.find((e) => e.type === "reader.request");
    assert.ok(reqEvent, `Expected reader.request event in feedback: ${JSON.stringify(feedback.events)}`);
    assert.ok(reqEvent.text.includes("Looks solid, skip s3."));
    assert.ok(reqEvent.selection?.text?.includes("Smoke Review"), `Expected selection quote in feedback: ${JSON.stringify(reqEvent)}`);
    assert.ok(
      feedback.events.some(
        (e) => e.type === "suggestion.declined" && e.suggestion?.id === s3Id,
      ),
      `Expected ${s3Id} suggestion.declined in feedback events: ${JSON.stringify(feedback.events)}`,
    );

    await invokeTool("guidedReview_addComment", {
      session,
      markdown: "Round-trip agent reply.",
    });
    const readBack = await invokeTool("guidedReview_readComment", { session });
    assert.equal(readBack.comment?.markdown, "Round-trip agent reply.");
    await trace("CHECK 8_decline_chat_waitForFeedback_and_comments", {
      eventTypes: feedback.events.map((e) => e.type),
    });

    // 9. Native ACP Agent end-to-end inside VS Code (stdio ACP + MCP HTTP handoff +
    //    workspace-bounded fs/read_text_file + streaming thought/tool/permission + live MCP tool call!).
    await wv.client.evaluate(
      `document.querySelector('.pr-agent-pill-btn').click()`,
      wv.contextId,
    );
    await waitFor(
      () =>
        wv.client.evaluate(
          `Boolean(document.querySelector('.pr-agent-popover'))`,
          wv.contextId,
        ),
      "unified Agent / Thread popover opened",
    );
    await wv.client.evaluate(
      `(() => {
        const block = [...document.querySelectorAll('.pr-acp-endpoint-block')]
          .find((el) => el.textContent.includes('Smoke ACP Agent'));
        const btn = [...block.querySelectorAll('button')]
          .find((b) => b.textContent.trim() === 'Connect');
        btn.click();
      })()`,
      wv.contextId,
    );
    await waitFor(
      () =>
        wv.client.evaluate(
          `document.querySelector(".pr-agent-pill")?.textContent.includes("Smoke ACP Agent connected")`,
          wv.contextId,
        ),
      "ACP agent connected in toolbar",
    );

    // Send a prompt to the connected ACP agent from ChatPane.
    await wv.client.evaluate(
      `(() => {
        const ta = document.querySelector(".pr-prompt-input");
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(ta, "Please propose a polish for session=${session}");
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      })()`,
      wv.contextId,
    );
    await wv.client.evaluate(
      `document.querySelector(".pr-composer-btns button").click()`,
      wv.contextId,
    );

    // Wait for the interactive ACP permission card to appear in ChatPane, then click "Allow once".
    try {
      await waitFor(
        () =>
          wv.client.evaluate(
            `Boolean(document.querySelector(".pr-permission-card"))`,
            wv.contextId,
          ),
        "ACP permission card in ChatPane",
        15000,
      );
    } catch (err) {
      const acpDiag = await wv.client.evaluate(
        `({
          agentPill: document.querySelector(".pr-agent-pill")?.textContent,
          statusError: document.querySelector(".pr-status-error")?.textContent,
          chatHtml: (document.querySelector(".pr-chat-pane")?.innerHTML || "").slice(0, 800),
          draft: document.querySelector(".pr-prompt-input")?.value,
          btnText: document.querySelector(".pr-composer-btns button")?.textContent,
        })`,
        wv.contextId,
      );
      await trace("ACP_DIAG", acpDiag);
      throw err;
    }
    await wv.client.evaluate(
      `(() => {
        const btn = [...document.querySelectorAll(".pr-permission-card button")]
          .find((b) => b.textContent.trim() === "Allow once");
        btn.click();
      })()`,
      wv.contextId,
    );

    // Wait for the ACP agent to call live MCP HTTP guidedReview_addSuggestions AND finish reply!
    const acpFinal = await waitFor(
      () =>
        wv.client.evaluate(
          `(() => {
            const acpCard = [...document.querySelectorAll('.pr-card')].find((el) =>
              (el.textContent || '').includes('First point (updated via ACP+MCP).')
            );
            const chatText = document.querySelector(".pr-chat-pane")?.textContent || "";
            const done = chatText.includes("ACP smoke complete: added") && chatText.includes("via live MCP HTTP.");
            const idle = document.querySelector(".pr-agent-pill")?.textContent.includes("Smoke ACP Agent connected");
            if (!acpCard || !done || !idle) return false;
            return { addedId: acpCard.dataset.suggestionId, done, idle };
          })()`,
          wv.contextId,
        ),
      "ACP agent live MCP suggestion + streamed final reply",
      30000,
    );
    await trace("CHECK 9_acp_stdio_permission_and_mcp_handoff", acpFinal);

    // Disconnect ACP cleanly via unified popover and check zero uncaught webview exceptions.
    await wv.client.evaluate(
      `document.querySelector('.pr-agent-pill-btn').click()`,
      wv.contextId,
    );
    await waitFor(
      () =>
        wv.client.evaluate(
          `Boolean(document.querySelector('.pr-agent-popover'))`,
          wv.contextId,
        ),
      "popover opened for ACP disconnect",
    );
    await wv.client.evaluate(
      `(() => {
        const btn = [...document.querySelectorAll('.pr-agent-popover button')]
          .find((b) => b.textContent.trim() === 'Disconnect');
        if (btn) btn.click();
      })()`,
      wv.contextId,
    );
    await waitFor(
      () =>
        wv.client.evaluate(
          `!document.querySelector(".pr-agent-pill")?.textContent.includes("Smoke ACP Agent")`,
          wv.contextId,
        ),
      "ACP disconnected cleanly",
    );
    assert.deepEqual(
      wv.client.consoleErrors,
      [],
      `Uncaught webview errors: ${JSON.stringify(wv.client.consoleErrors)}`,
    );

    await fs.writeFile(
      path.join(root, "smoke-result.json"),
      JSON.stringify({ ok: true }),
    );
    await trace("FINISHED", { ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    await trace("FAIL", message).catch(() => {});
    await fs
      .writeFile(
        path.join(root, "smoke-result.json"),
        JSON.stringify({ ok: false, error: message }),
      )
      .catch(() => {});
    throw error;
  } finally {
    for (const client of clients.values()) {
      try {
        client.close();
      } catch {}
    }
  }
}

module.exports = { run };
