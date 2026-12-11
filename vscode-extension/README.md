# Pamet Guided Review (VS Code Extension)

Declarative rewrite of Guided Review inside the Pamet repository (`pamet/vscode-extension/`), built on **SivKit**, **React + MobX**, **`@misli/chat-ui`**, and native **ACP (Agent Client Protocol)** integration.

## Architecture

### 1. SivKit Authoritative Store → Webview Replica (`src/shared/model/`)
Each review session owns an authoritative SivKit `InMemoryStore` on the VS Code extension host, synchronized via snapshot + incremental `DeltaData` (`WebviewStoreBridge`) to a webview `ReviewReplicaStore` using SivKit `registerProjection` and `ProjectedViewState`:
- `ReviewSession` — session metadata, ACP connection state, Undo/Redo flags, pending feedback.
- `DocumentResource` — raw Markdown source (`source`, `content_hash`, `revision`, `dirty`, `local_assets_json`) keeping `.md` files clean on disk with zero embedded block IDs.
- `ReviewBlock` — live Git `review-diff` integration entities with **independent revisions** and structured TextMate token spans (zero host-generated HTML strings).
- `Suggestion` — delta-represented proposals storing both the high-level anchor spec (`spec_json`, rebased automatically across external edits) and the compiled reversible `<doc_id>@text_edit` splice delta (`delta_json`) + view metadata (`resolved_json`). Accepting and undoing apply exact forward/reverse splices and resurrect the `Suggestion` entity on Undo.
- `ChatMessageEntity` & `PermissionRequestEntity` — ordered chat stream powering both full streaming ACP chat (`@misli/chat-ui`) and compact Last Reply view.

### 2. Decoupled View-Layer Architecture (`src/shared/view-bridge/`)
Designed to generalize from Markdown today to Pamet Canvases and Spreadsheets later:
- **`AnchorRegistry`**: surface-agnostic spatial registry (`AnchorProvider`s for `"document"` and `"suggestions"`).
- **`SuggestionVisualProjection`**: pure function compiling active suggestions into `DocumentSiteDecoration[]`, `CardDecoration`, and declarative `OverlayLink[]` (cross-pane suggestion connectors + clipped same-pane `move` arcs).
- **`SplitWorkspaceLayout`**: functional 3-pane split layout with Guided Review's 2D intersection adjust dot.

### 3. Native ACP Client + Full MCP Compatibility (`src/host/acp/`, `src/host/mcpServer.ts`)
- Connects directly over stdio NDJSON (`@agentclientprotocol/sdk`) to any ACP-compliant agent (`opencode acp`, `vii-acp`, `claude-code-acp`, `codex-acp`, or custom presets in `pametReview.acpAgents`).
- Automatically passes the local Streamable HTTP MCP server URL inside `session/new` (`mcpServers`), giving the ACP agent immediate access to all 10 `guidedReview_*` tools.
- Pushes reader feedback, accepted/declined events, and quoted selections straight into `session/prompt` (no polling!).
- Retains full backwards compatibility with VS Code Language Model Tools and external Streamable HTTP MCP clients (with SSE keepalives on `waitForFeedback`).

## Scripts

```bash
npm install
npm run check    # TypeScript strict check (host + webview)
npm run build    # Bundle host (dist/extension.cjs) + webview (dist/webview/)
npm test         # Vitest unit, integration, and VSIX allowlist test suite
npm run package  # Clean build + package dist/pamet-guided-review-<ver>.vsix
npm run smoke    # Package VSIX and run full disposable desktop VS Code smoke test
npm run verify   # Run check + test + smoke end-to-end
```
