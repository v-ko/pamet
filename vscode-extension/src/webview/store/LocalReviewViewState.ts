/**
 * Ephemeral local webview UI state (split ratios, hover/selection, draft prompt,
 * locally declined suggestion IDs, busy guards).
 *
 * Strictly kept out of the SivKit domain store so layout drags and hovers never
 * pollute entity deltas.
 */

import { computed, makeObservable, observable } from "mobx";
import type { SelectionQuote } from "@shared/model/types";
import type { PersistedWebviewUiState } from "./HostClient";

export class LocalReviewViewState {
  @observable documentWidthPct: number;
  @observable chatHeightPx: number;
  @observable chatCollapsed: boolean;
  @observable chatMode: "chat" | "last-reply";
  @observable hoveredSuggestionId: string | null = null;
  @observable selectedSuggestionId: string | null = null;
  @observable.ref declinedIds: string[] = [];
  @observable.ref selectionQuote: SelectionQuote | null = null;
  @observable draftPrompt: string;
  @observable.ref busyKeys = new Set<string>();
  @observable statusError: string | null = null;
  @observable.ref inspectedDeltaIds = new Set<string>();

  constructor(initial: PersistedWebviewUiState = {}) {
    this.documentWidthPct = clamp(initial.documentWidthPct ?? 60, 20, 80);
    this.chatHeightPx = clamp(initial.chatHeightPx ?? 240, 140, 620);
    this.chatCollapsed = Boolean(initial.chatCollapsed ?? false);
    this.chatMode = initial.chatMode ?? "chat";
    this.draftPrompt = initial.draftPrompt ?? "";
    makeObservable(this);
  }

  @computed get activeSuggestionGroupId(): string | null {
    return this.hoveredSuggestionId ?? this.selectedSuggestionId;
  }

  isBusy(key: string): boolean {
    return this.busyKeys.has(key);
  }

  toPersistedState(sessionName?: string): PersistedWebviewUiState {
    return {
      ...(sessionName && { session: sessionName }),
      documentWidthPct: this.documentWidthPct,
      chatHeightPx: this.chatHeightPx,
      chatCollapsed: this.chatCollapsed,
      chatMode: this.chatMode,
      draftPrompt: this.draftPrompt,
    };
  }
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
