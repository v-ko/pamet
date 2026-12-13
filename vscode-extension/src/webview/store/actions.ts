/**
 * SivKit `@action` mutations for `LocalReviewViewState` and async host procedures.
 */

import { action } from "sivkit/registries/Action";
import type { SelectionQuote } from "@shared/model/types";
import type { LocalReviewViewState } from "./LocalReviewViewState";
import type { HostClient } from "./HostClient";
import type { ReviewReplicaStore } from "./ReviewReplicaStore";

class ReviewUiActions {
  @action
  setSplitSizes(
    state: LocalReviewViewState,
    documentWidthPct?: number,
    chatHeightPx?: number,
  ): void {
    if (documentWidthPct !== undefined) {
      state.documentWidthPct = Math.max(20, Math.min(80, documentWidthPct));
    }
    if (chatHeightPx !== undefined) {
      state.chatHeightPx = Math.max(140, Math.min(680, chatHeightPx));
    }
  }

  @action
  setChatCollapsed(state: LocalReviewViewState, collapsed: boolean): void {
    state.chatCollapsed = collapsed;
  }

  @action
  setChatMode(state: LocalReviewViewState, mode: "chat" | "last-reply"): void {
    state.chatMode = mode;
    if (state.chatCollapsed) state.chatCollapsed = false;
  }

  @action
  setHoveredSuggestion(state: LocalReviewViewState, id: string | null): void {
    state.hoveredSuggestionId = id;
  }

  @action
  toggleSelectedSuggestion(state: LocalReviewViewState, id: string): void {
    state.selectedSuggestionId = state.selectedSuggestionId === id ? null : id;
  }

  @action
  clearSelectedSuggestion(state: LocalReviewViewState): void {
    state.selectedSuggestionId = null;
  }

  @action
  declineLocally(state: LocalReviewViewState, id: string): void {
    if (!state.declinedIds.includes(id)) {
      state.declinedIds = [...state.declinedIds, id];
    }
    if (state.selectedSuggestionId === id) state.selectedSuggestionId = null;
    if (state.hoveredSuggestionId === id) state.hoveredSuggestionId = null;
  }

  @action
  restoreDeclined(state: LocalReviewViewState, id: string): void {
    state.declinedIds = state.declinedIds.filter((x) => x !== id);
  }

  @action
  clearDeclined(state: LocalReviewViewState): void {
    state.declinedIds = [];
  }

  @action
  setSelectionQuote(
    state: LocalReviewViewState,
    quote: SelectionQuote | null,
  ): void {
    state.selectionQuote = quote;
  }

  @action
  setDraftPrompt(state: LocalReviewViewState, text: string): void {
    state.draftPrompt = text;
  }

  @action
  toggleDeltaInspector(state: LocalReviewViewState, id: string): void {
    const next = new Set(state.inspectedDeltaIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    state.inspectedDeltaIds = next;
  }

  @action
  setBusy(state: LocalReviewViewState, key: string, busy: boolean): void {
    const next = new Set(state.busyKeys);
    if (busy) next.add(key);
    else next.delete(key);
    state.busyKeys = next;
  }

  @action
  setError(state: LocalReviewViewState, message: string | null): void {
    state.statusError = message;
  }
}

export const reviewActions = new ReviewUiActions();

/** Helper running an async host RPC with busy guard and clean error surfacing. */
export async function runHostProcedure<T>(
  local: LocalReviewViewState,
  busyKey: string,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  if (local.isBusy(busyKey)) return undefined;
  reviewActions.setError(local, null);
  reviewActions.setBusy(local, busyKey, true);
  try {
    return await fn();
  } catch (err) {
    reviewActions.setError(
      local,
      err instanceof Error ? err.message : String(err),
    );
    return undefined;
  } finally {
    reviewActions.setBusy(local, busyKey, false);
  }
}

export async function sendPromptProcedure(
  host: HostClient,
  replica: ReviewReplicaStore,
  local: LocalReviewViewState,
): Promise<void> {
  const id = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const text = local.draftPrompt.trim() || undefined;
  const selection = local.selectionQuote
    ? {
        text: local.selectionQuote.text,
        source: local.selectionQuote.source,
        surfaceKind: local.selectionQuote.surfaceKind,
      }
    : undefined;
  const selectedSuggestionId = local.selectedSuggestionId ?? undefined;
  const declinedIds = local.declinedIds.length ? [...local.declinedIds] : undefined;

  const res = await runHostProcedure(local, "sendPrompt", () =>
    host.call({
      command: "sendPrompt",
      id,
      text,
      selection,
      selectedSuggestionId,
      declinedIds,
    }),
  );

  if (res !== undefined) {
    reviewActions.setDraftPrompt(local, "");
    reviewActions.setSelectionQuote(local, null);
    reviewActions.clearSelectedSuggestion(local);
    reviewActions.clearDeclined(local);
    host.saveUiState(local.toPersistedState(replica.session?.data.session_name));
  }
}
