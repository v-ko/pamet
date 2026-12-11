import { describe, expect, it, vi } from "vitest";
import {
  AnchorRegistry,
  classifyRectVisibility,
} from "@shared/view-bridge/AnchorRegistry";
import {
  DOCUMENT_PANE_ID,
  projectSuggestionsToVisuals,
  SUGGESTIONS_PANE_ID,
} from "@shared/view-bridge/SurfaceContracts";
import { compileSuggestion } from "@shared/model/suggestions";

describe("Decoupled View-Bridge (AnchorRegistry + SuggestionVisualProjection)", () => {
  it("projects layout matches, edit word diffs, cross-pane connectors, and move arcs purely without DOM", () => {
    const doc = [
      "# Overview",
      "",
      "The fast fox jumps over the lazy brown dog cleanly.",
      "",
      "Moveable paragraph at the bottom.",
      "",
    ].join("\n");

    const layoutCompiled = compileSuggestion(doc, {
      operation: "replace",
      kind: "layout",
      from: "The fast fox jumps",
      to: "dog cleanly.",
      replacement:
        "- The fast fox jumps\n- over the lazy brown dog cleanly.",
    });

    const editCompiled = compileSuggestion(doc, {
      operation: "replace",
      kind: "edit",
      from: "The fast fox jumps",
      to: "dog cleanly.",
      replacement: "The swift fox leaps over the lazy brown dog cleanly.",
    });

    const moveCompiled = compileSuggestion(doc, {
      operation: "move",
      from: "Moveable paragraph at the bottom.",
      to: "Moveable paragraph at the bottom.",
      anchor: "# Overview",
      place: "after",
    });

    const visuals = projectSuggestionsToVisuals([
      {
        id: "s1",
        operation: "replace",
        kind: "layout",
        replacement:
          "- The fast fox jumps\n- over the lazy brown dog cleanly.",
        resolved: layoutCompiled.meta,
        declinedLocally: false,
      },
      {
        id: "s2",
        operation: "replace",
        kind: "edit",
        replacement: "The swift fox leaps over the lazy brown dog cleanly.",
        resolved: editCompiled.meta,
        declinedLocally: false,
      },
      {
        id: "s3",
        operation: "move",
        kind: "layout",
        replacement: null,
        resolved: moveCompiled.meta,
        declinedLocally: false,
      },
      {
        id: "s4-declined",
        operation: "replace",
        kind: "edit",
        replacement: "Ignored",
        resolved: editCompiled.meta,
        declinedLocally: true,
      },
    ]);

    // Declined suggestion produces no decorations or overlay links
    expect(
      visuals.docDecorations.some((d) => d.suggestionId === "s4-declined"),
    ).toBe(false);

    // Layout suggestion produces matched 8-hue c0..c7 pairs on BOTH doc & card
    const s1Doc = visuals.docDecorations.find((d) => d.suggestionId === "s1")!;
    const s1Card = visuals.cardDecorations.get("s1")!;
    expect(s1Doc.highlights.length).toBeGreaterThan(0);
    expect(s1Doc.highlights[0].tone).toBe("c0");
    expect(s1Card.highlights[0].tone).toBe("c0");

    // Edit suggestion produces red removed spans on doc and green added spans on card
    const s2Doc = visuals.docDecorations.find((d) => d.suggestionId === "s2")!;
    const s2Card = visuals.cardDecorations.get("s2")!;
    expect(s2Doc.highlights.every((h) => h.tone === "removed")).toBe(true);
    expect(s2Card.highlights.every((h) => h.tone === "added")).toBe(true);

    // Move suggestion emits BOTH a cross-pane connector AND a same-pane clipped move arc
    const moveArc = visuals.overlayLinks.find(
      (l) => l.groupId === "s3" && l.routing === "same-pane-arc",
    );
    expect(moveArc).toEqual({
      id: "move-arc:s3",
      groupId: "s3",
      from: { pane: DOCUMENT_PANE_ID, key: "site:s3" },
      to: { pane: DOCUMENT_PANE_ID, key: "dest:s3" },
      kind: "move",
      routing: "same-pane-arc",
      clipPane: DOCUMENT_PANE_ID,
    });

    const crossConn = visuals.overlayLinks.find(
      (l) => l.groupId === "s1" && l.routing === "cross-pane",
    );
    expect(crossConn?.from.pane).toBe(SUGGESTIONS_PANE_ID);
    expect(crossConn?.to.pane).toBe(DOCUMENT_PANE_ID);
  });

  it("coordinates AnchorProvider registration, invalidation, visibility classification, and reveal", () => {
    const registry = new AnchorRegistry();
    const onInvalidate = vi.fn();
    const onReveal = vi.fn();
    let triggerScroll: (() => void) | null = null;

    registry.subscribe(onInvalidate);
    const unreg = registry.registerProvider(DOCUMENT_PANE_ID, {
      getViewportRect: () => ({
        left: 0,
        top: 100,
        right: 500,
        bottom: 600,
        width: 500,
        height: 500,
      }),
      measureAnchor: () => null,
      onLayoutInvalidated: (cb) => {
        triggerScroll = cb;
        return () => {
          triggerScroll = null;
        };
      },
      revealAnchor: onReveal,
    });

    expect(onInvalidate).toHaveBeenCalledTimes(1);
    triggerScroll!();
    expect(onInvalidate).toHaveBeenCalledTimes(2);

    registry.reveal(DOCUMENT_PANE_ID, "site:s1", { flash: true });
    expect(onReveal).toHaveBeenCalledWith("site:s1", { flash: true });

    const vp = {
      left: 0,
      top: 100,
      right: 500,
      bottom: 600,
      width: 500,
      height: 500,
    };
    expect(
      classifyRectVisibility(
        { left: 10, top: 20, right: 100, bottom: 50, width: 90, height: 30 },
        vp,
      ),
    ).toBe("above");
    expect(
      classifyRectVisibility(
        { left: 10, top: 700, right: 100, bottom: 740, width: 90, height: 40 },
        vp,
      ),
    ).toBe("below");
    expect(
      classifyRectVisibility(
        { left: 10, top: 200, right: 100, bottom: 240, width: 90, height: 40 },
        vp,
      ),
    ).toBe("visible");

    unreg();
    expect(registry.getProvider(DOCUMENT_PANE_ID)).toBeUndefined();
  });
});
