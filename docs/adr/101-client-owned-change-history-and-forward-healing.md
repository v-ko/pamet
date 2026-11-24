# Client-owned change history engine and forward healing

**Status:** accepted (2026-11-24).

Pamet records an optional full change history per project in a separate VCS repository for time-travel replay and diagnostics. Previously, desktop mode verified and repaired history in Python (`history_integrity.py` + `FullChangeHistoryService`) over SSE routes while web mode ran a separate local check in TypeScript (`HistoryAddon`), causing cross-language drift and divergent behavior.

## Reasoning and trade-offs

- **One TS engine in SivKit over twin Python/TS engines:** Moving replay and healing into SivKit TypeScript (`HistoryIntegrity.ts`) lets desktop and web run identical logic while shrinking the desktop Python backend to a thin serialized SQLite store.
- **Best-effort history, strict deltas:** A broken or unreadable history DB must never block opening or saving a project, yet every stored delta must remain strictly replayable (reverse values match prior state; `snapshot_hash` matches `HashTree`).
- **Forward healing + rerun-match confirmation over truncation:** Truncating on the first fault destroys valid later history. Replaying from root, discarding redundant commits, synthesizing `"History repair"` patches from backward undo, and requiring a fresh rerun to match the user's approved actions in canonical JSON prevents both data loss and stale approvals.
- **Unifying `DesktopHistoryRepo` onto SivKit's `RestApiVcsAdapter`:** Keeping a custom REST client for history duplicated SivKit's VCS adapter while leaving `RestApiVcsAdapter` on a dead full-graph `/repo-update` protocol. Upgrading `RestApiVcsAdapter` to `POST /commits/batch`, `POST /commits`, `POST /update` (`expected_head`), and structured error codes (`409` conflict, `422 history_unreadable`, `426` schema mismatch) benefits both `HistoryAddon` and `ReplayService`.
- **Declarative addon state over imperative tab polling:** `StorageService.publishAddonState` caches the latest state per `(projectId, addon)` and `StorageServiceProxy.loadProject` hydrates it via `getAddonStates`, so late-joining tabs never poke addons imperatively.

## Decisions

1. **Read-only engine in SivKit (`HistoryIntegrity.ts`):** depends only on `HistoryReader`, reads in batches of 200 with macrotask yields and `AbortSignal` support, and returns an `InternalRepoUpdate` for the caller to persist. `server/pamet/storage/history_integrity.py` is deleted.
2. **Unified `HistoryAddon` + `HistoryRepo` seam:** runs in the storage shared worker under a per-project Web Lock (`history-${projectId}`). `LocalHistoryRepo` wraps IndexedDB/InMemory; `DesktopHistoryRepo` is a thin wrapper over `RestApiVcsAdapter` adding only `startNewHistory()`. Startup reconciliation replays only when history head hash differs from project head hash, appending one `"History patch"` commit.
3. **Thin serialized desktop SQLite backend (`FullChangeHistoryService`):** serializes all DB calls via `asyncio.Lock` + `asyncio.to_thread` with drain-on-close, serving `commit_graph`, `get_commits` (`POST /commits/batch`), `append`, `update(update, expected_head)` (clearing snapshot caches first), `start_new_history` (refusing readable DBs), and mandatory `X-Sivkit-Schema-Version` (`426` on mismatch).
4. **Unimplemented follow-ups:** periodic snapshot checkpoints for TS replay on very large histories (20k+ commits), and moving shared-worker/addon runtime states into a declarative SivKit store scope.

## References

- [History diagnostics modal proposal](../../planning-docs/history-diagnostics-modal.proposal.md)
- [SivKit ADR 103 — Entity data model, schema versioning, and unknown-field buffering](../../../sivkit/docs/adr/103-entity-data-model-and-schema-versioning.md)
