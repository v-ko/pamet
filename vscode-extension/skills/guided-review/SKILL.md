---
name: guided-review
description: Collaborate with the reader on a Markdown document or code review inside Pamet Guided Review using delta suggestions, review-diff blocks, T3 Code threads, ACP, or MCP feedback.
---

# Pamet Guided Review

## Workflow

1. **T3 Code thread mode (preferred for T3 agents — zero polling):**
   - Call `t3_thread_configure()` with no arguments to read your own `threadId`.
   - Pass `t3ThreadId` to `guidedReview_openSession({ path, t3ThreadId })` (or attach an existing session via `guidedReview_attachT3Thread({ session, threadId })`).
   - Propose edits with `guidedReview_addSuggestions` (2–3 focused suggestions at a time), explain in your T3 reply (which mirrors live inside VS Code's chat pane), and **end your turn without calling `guidedReview_waitForFeedback`**. The reader's next message + events will be pushed straight into this thread.

2. **ACP mode (zero polling):**
   - When connected directly via a configured ACP endpoint (stdio command like `copilot --acp` or WS/HTTP URL), your session name and document path are provided in your first prompt, and the `guidedReview_*` MCP tools are attached automatically.
   - Propose edits with `guidedReview_addSuggestions` and reply in the ACP chat stream. **Do NOT call `guidedReview_waitForFeedback`**.

3. **External MCP / VS Code LM Tool mode (long-poll fallback):**
   - Call `guidedReview_openSession` (with an absolute `.md` path or omitted for a blank scratch doc) to get the `session` name.
   - Add suggestions with `guidedReview_addSuggestions`, explain with `guidedReview_addComment`, then wait with `guidedReview_waitForFeedback` using **`timeoutSeconds: 1800`** (30 minutes, the default and recommended wait time).

## Suggestion Operations (SivKit Delta-Compiled)

Every suggestion compiles to an exact reversible `<doc_id>@text_edit` splice delta:

- `replace`: `from`, `to`, `replacement`, optional `kind: "layout" | "edit"` (default `"layout"` preserves wording with 8-hue match coloring; `"edit"` shows word-level red/green diff).
- `insert-block`: `anchor` (empty `""` for doc boundary), `place: "before" | "after"`, `replacement`.
- `insert-list-items`: non-empty `anchor` inside a list item, `place`, single-line sibling list items in `replacement`.
- `insert-table-rows`: non-empty `anchor` inside a table row, `place`, headerless equal-width pipe rows in `replacement`.
- `move`: `from`, `to`, `anchor`, `place` (no `replacement`).
- Optional `note`: concise rationale displayed on the card and recorded as the Undo label.

Anchors accept literal Markdown strings or safe linear-time regexes (`{ "regex": "..." }`).

## Code Review Blocks (`review-diff`)

- Use `guidedReview_captureCodeChanges` to capture HEAD-vs-working ranges into rolling-hash spans.
- Embed the returned `{ id, repo, file, spans }` JSON inside a ```` ```review-diff ```` fence via a suggestion.
- Never edit or stage Git files directly on the reader's behalf — the reader clicks **Approve & stage** to atomically stage only that block's lines.
