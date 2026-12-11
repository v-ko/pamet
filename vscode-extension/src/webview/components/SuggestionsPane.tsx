/**
 * Pamet-styled, Guided-Review-functional Suggestions Pane.
 *
 * Completely decoupled from the Primary Content Surface (Markdown Doc today,
 * Canvas or Table tomorrow):
 * - Renders declarative React `<mark>` highlights inside card bodies (zero DOM mutation!).
 * - Registers `"suggestions"` `AnchorProvider` (`card:sN`) with `AnchorRegistry`.
 * - Calls opaque `onRevealTarget(anchorKey)` instead of hard-coding any surface pane ID.
 * - Includes an optional collapsible **Delta Inspector** (`Δ`) showing the compiled
 *   reversible `<doc_id>@text_edit` splices.
 */

import React, { useEffect, useMemo, useRef } from "react";
import { observer } from "mobx-react-lite";
import {
  classifyRectVisibility,
  domRectToSimple,
  observeDomViewport,
  type AnchorRegistry,
} from "@shared/view-bridge/AnchorRegistry";
import {
  SUGGESTIONS_PANE_ID,
  type CardDecoration,
} from "@shared/view-bridge/SurfaceContracts";
import type {
  ReviewReplicaStore,
  SuggestionViewState,
} from "../store/ReviewReplicaStore";
import type { LocalReviewViewState } from "../store/LocalReviewViewState";
import type { HostClient } from "../store/HostClient";
import { reviewActions, runHostProcedure } from "../store/actions";
import { renderMarkdownToReact } from "./markdownAst";

export interface SuggestionsPaneProps {
  replica: ReviewReplicaStore;
  local: LocalReviewViewState;
  host: HostClient;
  anchorRegistry: AnchorRegistry;
  cardDecorations: Map<string, CardDecoration>;
  onRevealTarget: (targetKey: string) => void;
}

const SuggestionCard: React.FC<{
  suggestion: SuggestionViewState;
  decoration: CardDecoration | undefined;
  replica: ReviewReplicaStore;
  local: LocalReviewViewState;
  host: HostClient;
  onRevealTarget: (targetKey: string) => void;
  registerCardEl: (id: string, el: HTMLElement | null) => void;
}> = observer(
  ({
    suggestion,
    decoration,
    replica,
    local,
    host,
    onRevealTarget,
    registerCardEl,
  }) => {
    const { data, publicId, resolved, delta, previewMarkdown, hasProblems } =
      suggestion;
    const isSelected = local.selectedSuggestionId === publicId;
    const isHovered = local.hoveredSuggestionId === publicId;
    const isInspectingDelta = local.inspectedDeltaIds.has(publicId);
    const acceptKey = `accept:${publicId}`;
    const docDirty = Boolean(replica.document?.data.dirty);

    const renderedBody = useMemo(() => {
      if (!previewMarkdown.trim()) return null;
      return renderMarkdownToReact(
        previewMarkdown,
        {
          localAssets: replica.document?.localAssets,
          onOpenLink: (href) => void host.call({ command: "openLink", href }),
          cardHighlights: decoration?.highlights.length
            ? { spans: decoration.highlights, suggestionId: publicId }
            : undefined,
        },
        { tableRowsOnly: data.operation === "insert-table-rows" },
      );
    }, [
      previewMarkdown,
      data.operation,
      replica.document?.localAssets,
      host,
      decoration,
      publicId,
    ]);

    const opTone =
      data.operation === "move"
        ? "move"
        : data.operation === "replace"
          ? data.kind === "edit"
            ? "edit"
            : "replace"
          : "insert";

    return (
      <article
        ref={(el) => registerCardEl(publicId, el)}
        className={`pr-card ${opTone}${isSelected ? " selected" : ""}${isHovered ? " hovered" : ""}${hasProblems ? " has-problems" : ""}`}
        data-suggestion-id={publicId}
        onMouseEnter={() => reviewActions.setHoveredSuggestion(local, publicId)}
        onMouseLeave={() => reviewActions.setHoveredSuggestion(local, null)}
        onClick={() => reviewActions.toggleSelectedSuggestion(local, publicId)}
      >
        <div className="pr-card-header">
          <span className={`pr-card-id ${opTone}`}>{publicId}</span>
          <button
            type="button"
            className="pr-card-anchor"
            title={`${resolved.anchorLabel} — click to jump in document`}
            onClick={(e) => {
              e.stopPropagation();
              onRevealTarget(decoration?.revealTargetKey ?? `site:${publicId}`);
            }}
          >
            {resolved.anchorLabel}
          </button>
          {delta && (
            <button
              type="button"
              className={`pr-card-delta-btn${isInspectingDelta ? " open" : ""}`}
              title="Inspect compiled reversible <doc>@text_edit delta"
              onClick={(e) => {
                e.stopPropagation();
                reviewActions.toggleDeltaInspector(local, publicId);
              }}
            >
              Δ
            </button>
          )}
        </div>

        {data.note && <div className="pr-card-note">{data.note}</div>}

        {isInspectingDelta && delta && (
          <div
            className="pr-delta-inspector"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="pr-delta-meta">
              <span>
                <code>{delta.docId}@text_edit</code>
              </span>
              <span className="pr-delta-hashes">
                {delta.baseHash.slice(0, 8)} → {delta.nextHash.slice(0, 8)}
              </span>
            </div>
            {delta.forward.map((sp, i) => (
              <div key={i} className="pr-delta-splice">
                <span className="pr-delta-range">
                  [{sp.start}..{sp.end}]
                </span>{" "}
                <span className="pr-delta-del">-{sp.deleted.length}ch</span>{" "}
                <span className="pr-delta-ins">+{sp.inserted.length}ch</span>
              </div>
            ))}
          </div>
        )}

        <div className="pr-card-body">{renderedBody}</div>

        {hasProblems && (
          <ul className="pr-card-problems">
            {resolved.problems.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        )}

        <div
          className="pr-card-actions"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="pr-btn pr-btn-ghost pr-btn-sm"
            onClick={() => reviewActions.declineLocally(local, publicId)}
          >
            Decline
          </button>
          <button
            type="button"
            className="pr-btn pr-btn-primary pr-btn-sm"
            disabled={hasProblems || docDirty || local.isBusy(acceptKey)}
            title={
              docDirty
                ? "Save unsaved Markdown edits first"
                : hasProblems
                  ? "Fix anchor problems before accepting"
                  : `Accept ${publicId}`
            }
            onClick={() =>
              void runHostProcedure(local, acceptKey, () =>
                host.call({
                  command: "acceptSuggestion",
                  id: publicId,
                  baseHash: replica.document?.data.content_hash ?? "",
                }),
              )
            }
          >
            {local.isBusy(acceptKey) ? "Applying…" : "Accept"}
          </button>
        </div>
      </article>
    );
  },
);

export const SuggestionsPane: React.FC<SuggestionsPaneProps> = observer(
  ({
    replica,
    local,
    host,
    anchorRegistry,
    cardDecorations,
    onRevealTarget,
  }) => {
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const cardElsRef = useRef(new Map<string, HTMLElement>());

    const declinedSet = new Set(local.declinedIds);
    const visibleSuggestions = replica.orderedSuggestions.filter(
      (s) => !declinedSet.has(s.publicId),
    );

    const registerCardEl = (id: string, el: HTMLElement | null) => {
      if (el) cardElsRef.current.set(id, el);
      else cardElsRef.current.delete(id);
    };

    useEffect(() => {
      const el = scrollRef.current;
      if (!el) return;
      return anchorRegistry.registerProvider(SUGGESTIONS_PANE_ID, {
        getViewportRect: () => domRectToSimple(el.getBoundingClientRect()),
        measureAnchor: (key) => {
          const id = key.startsWith("card:") ? key.slice(5) : key;
          const card = cardElsRef.current.get(id);
          if (!card) return null;
          const header =
            card.querySelector<HTMLElement>(".pr-card-header") ?? card;
          const rect = domRectToSimple(header.getBoundingClientRect());
          const vp = domRectToSimple(el.getBoundingClientRect());
          return {
            rect,
            visibility: classifyRectVisibility(rect, vp),
            attachSide: "left",
          };
        },
        onLayoutInvalidated: (cb) => observeDomViewport(el, cb),
        revealAnchor: (key) => {
          const id = key.startsWith("card:") ? key.slice(5) : key;
          cardElsRef.current
            .get(id)
            ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        },
      });
    }, [anchorRegistry]);

    useEffect(() => {
      anchorRegistry.notifyLayoutChanged();
    }, [visibleSuggestions.length, local.inspectedDeltaIds.size, anchorRegistry]);

    useEffect(() => {
      const onSelectionChange = () => {
        const container = scrollRef.current;
        if (!container) return;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        if (!container.contains(range.commonAncestorContainer)) return;
        const text = sel.toString().trim();
        if (!text) return;
        const card = (
          range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
            ? (range.commonAncestorContainer as HTMLElement)
            : range.commonAncestorContainer.parentElement
        )?.closest<HTMLElement>("[data-suggestion-id]");
        const sid = card?.dataset.suggestionId;
        reviewActions.setSelectionQuote(local, {
          text: text.slice(0, 1200),
          source: sid ? `suggestion ${sid}` : "suggestions",
          surfaceKind: "suggestion",
        });
      };
      document.addEventListener("selectionchange", onSelectionChange);
      return () =>
        document.removeEventListener("selectionchange", onSelectionChange);
    }, [local]);

    return (
      <section
        ref={scrollRef}
        className="pr-suggestions-pane"
        aria-label="Suggestions"
      >
        <div className="pr-pane-subheader">
          <span>Suggestions</span>
          <span className="pr-count-badge">{visibleSuggestions.length}</span>
        </div>

        {visibleSuggestions.length === 0 ? (
          <div className="pr-empty-ok">
            <div className="pr-ok-badge">OK</div>
            <div className="pr-ok-caption">No pending suggestions</div>
          </div>
        ) : (
          <div className="pr-cards-list">
            {visibleSuggestions.map((s) => (
              <SuggestionCard
                key={s.publicId}
                suggestion={s}
                decoration={cardDecorations.get(s.publicId)}
                replica={replica}
                local={local}
                host={host}
                onRevealTarget={onRevealTarget}
                registerCardEl={registerCardEl}
              />
            ))}
          </div>
        )}
      </section>
    );
  },
);
