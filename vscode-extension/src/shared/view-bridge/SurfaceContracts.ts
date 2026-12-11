/**
 * Decoupled View-Layer Contracts & Pure Visual Projection.
 *
 * Separates the Content Surface (Markdown Doc today; Canvas or Spreadsheet tomorrow)
 * from the Suggestions Pane and LinkOverlay:
 *
 *   [Domain Suggestions + Document Source]
 *                     │
 *                     ▼  projectSuggestionsToVisuals()  (pure!)
 *     ┌───────────────┼────────────────┐
 *     ▼               ▼                ▼
 * DocDecorations  CardDecorations  OverlayLinks[]
 *     │               │                │
 *     ▼               ▼                ▼
 * DocumentSurface SuggestionsPane  LinkOverlay (+ AnchorRegistry)
 *
 * No pane ever reaches into another pane's DOM or internal state.
 */

import type { ResolvedSuggestionMeta, SuggestionKind, SuggestionOperation } from "../model/suggestions";
import type { OverlayLink, OverlayLinkKind } from "./AnchorRegistry";
import { diffText, matchText } from "./match";
import { plainTextSnippet } from "../model/suggestions";

export const DOCUMENT_PANE_ID = "document";
export const SUGGESTIONS_PANE_ID = "suggestions";

export interface HighlightSpan {
  start: number;
  end: number;
  /** CSS tone class: "c0".."c7" for layout match pairs, "removed" or "added" for edit diffs. */
  tone: string;
}

export interface DocumentSiteDecoration {
  suggestionId: string;
  operation: SuggestionOperation;
  kind: SuggestionKind;
  /** Zero-based [startLine, endLine) in raw Markdown source. */
  startLine: number;
  endLine: number;
  structural: boolean;
  /** Exact character span in raw Markdown source (for source-offset anchoring). */
  sourceSpan: { start: number; end: number } | null;
  /** Plain-text snippets for inline quote highlighting inside the target block. */
  matchedFrom?: string;
  matchedTo?: string;
  matchedAnchor?: string;
  /** Relative highlight spans within the covered target plain text. */
  highlights: HighlightSpan[];
  /** For insert / move-destination markers. */
  markerKind?: "insert" | "move-dest";
  place?: "before" | "after";
  boundary?: "start" | "end";
  /** Anchor key registered with AnchorRegistry ("site:s1" or "dest:s1"). */
  anchorKey: string;
  /** Badge label shown in document ("s1", "+s1", "→s1"). */
  badge: string;
}

export interface CardDecoration {
  suggestionId: string;
  /** Relative highlight spans within the card body's rendered plain text. */
  highlights: HighlightSpan[];
  /** Anchor key registered with AnchorRegistry ("card:s1"). */
  cardAnchorKey: string;
  /** Target anchor key in the primary content surface to reveal on click. */
  revealTargetKey: string;
}

export interface ProjectedSuggestionInput {
  id: string;
  operation: SuggestionOperation;
  kind: SuggestionKind;
  replacement: string | null;
  resolved: ResolvedSuggestionMeta;
  declinedLocally: boolean;
}

export interface SuggestionVisualProjection {
  docDecorations: DocumentSiteDecoration[];
  cardDecorations: Map<string, CardDecoration>;
  overlayLinks: OverlayLink[];
}

function linkKindFor(
  operation: SuggestionOperation,
  kind: SuggestionKind,
): OverlayLinkKind {
  if (operation === "move") return "move";
  if (operation === "replace") return kind === "edit" ? "edit" : "replace";
  return "insert";
}

/**
 * Pure projection from active suggestions to surface decorations, card highlights,
 * and declarative cross-pane / same-pane OverlayLinks.
 */
export function projectSuggestionsToVisuals(
  suggestions: readonly ProjectedSuggestionInput[],
  primaryPaneId: string = DOCUMENT_PANE_ID,
  suggestionsPaneId: string = SUGGESTIONS_PANE_ID,
): SuggestionVisualProjection {
  const docDecorations: DocumentSiteDecoration[] = [];
  const cardDecorations = new Map<string, CardDecoration>();
  const overlayLinks: OverlayLink[] = [];

  for (const s of suggestions) {
    if (s.declinedLocally) continue;
    const { resolved } = s;
    const cardAnchorKey = `card:${s.id}`;
    const siteAnchorKey = `site:${s.id}`;
    const destAnchorKey = `dest:${s.id}`;

    if (resolved.problems.length > 0 || !resolved.target) {
      cardDecorations.set(s.id, {
        suggestionId: s.id,
        highlights: [],
        cardAnchorKey,
        revealTargetKey: siteAnchorKey,
      });
      continue;
    }

    const docHighlights: HighlightSpan[] = [];
    const cardHighlights: HighlightSpan[] = [];

    if (s.operation === "replace" && resolved.sourcePlainText && s.replacement) {
      const targetPlain = plainTextSnippet(s.replacement);
      if (s.kind === "edit") {
        const diff = diffText(resolved.sourcePlainText, targetPlain);
        for (const [start, end] of diff.removed) {
          docHighlights.push({ start, end, tone: "removed" });
        }
        for (const [start, end] of diff.added) {
          cardHighlights.push({ start, end, tone: "added" });
        }
      } else {
        const matches = matchText(resolved.sourcePlainText, targetPlain);
        matches.forEach((m, index) => {
          const tone = `c${index % 8}`;
          docHighlights.push({ start: m.source[0], end: m.source[1], tone });
          cardHighlights.push({ start: m.target[0], end: m.target[1], tone });
        });
      }
    }

    const isInsert =
      s.operation === "insert-block" ||
      s.operation === "insert-list-items" ||
      s.operation === "insert-table-rows";

    docDecorations.push({
      suggestionId: s.id,
      operation: s.operation,
      kind: s.kind,
      startLine: resolved.target.startLine,
      endLine: resolved.target.endLine,
      structural: Boolean(resolved.target.structural),
      sourceSpan: resolved.sourceSpan,
      matchedFrom: resolved.matched?.from,
      matchedTo: resolved.matched?.to,
      matchedAnchor: resolved.matched?.anchor,
      highlights: docHighlights,
      markerKind: isInsert ? "insert" : undefined,
      place: resolved.target.place,
      boundary: resolved.target.boundary,
      anchorKey: siteAnchorKey,
      badge: isInsert ? `+${s.id}` : s.id,
    });

    if (s.operation === "move" && resolved.destination) {
      docDecorations.push({
        suggestionId: s.id,
        operation: s.operation,
        kind: s.kind,
        startLine: resolved.destination.startLine,
        endLine: resolved.destination.endLine,
        structural: Boolean(resolved.destination.structural),
        sourceSpan: null,
        matchedAnchor: resolved.matched?.anchor,
        highlights: [],
        markerKind: "move-dest",
        place: resolved.destination.place,
        boundary: resolved.destination.boundary,
        anchorKey: destAnchorKey,
        badge: `→${s.id}`,
      });

      // Same-pane parabolic move arc inside the document surface.
      overlayLinks.push({
        id: `move-arc:${s.id}`,
        groupId: s.id,
        from: { pane: primaryPaneId, key: siteAnchorKey },
        to: { pane: primaryPaneId, key: destAnchorKey },
        kind: "move",
        routing: "same-pane-arc",
        clipPane: primaryPaneId,
      });
    }

    // Cross-pane connector from suggestion card -> primary surface anchor.
    overlayLinks.push({
      id: `conn:${s.id}`,
      groupId: s.id,
      from: { pane: suggestionsPaneId, key: cardAnchorKey },
      to: { pane: primaryPaneId, key: siteAnchorKey },
      kind: linkKindFor(s.operation, s.kind),
      routing: "cross-pane",
    });

    cardDecorations.set(s.id, {
      suggestionId: s.id,
      highlights: cardHighlights,
      cardAnchorKey,
      revealTargetKey: siteAnchorKey,
    });
  }

  return { docDecorations, cardDecorations, overlayLinks };
}
