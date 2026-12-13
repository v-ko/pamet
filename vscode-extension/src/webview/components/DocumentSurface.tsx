/**
 * Declarative Markdown Document Surface.
 *
 * 100% React-owned DOM (zero imperative text-node splitting or `normalize()`!):
 * - Renders `DocumentResource.source` + `DocumentSiteDecoration[]` purely via
 *   `renderMarkdownToReact()`.
 * - Registers `"document"` `AnchorProvider` with `AnchorRegistry`, resolving
 *   anchors cleanly by `[data-anchor-key="..."]`.
 * - Publishes normalized `SelectionQuote` to `LocalReviewViewState` on text selection.
 */

import React, { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { observer } from "mobx-react-lite";
import {
  classifyRectVisibility,
  domRectToSimple,
  observeDomViewport,
  unionElementRects,
  type AnchorRegistry,
} from "@shared/view-bridge/AnchorRegistry";
import {
  DOCUMENT_PANE_ID,
  type DocumentSiteDecoration,
} from "@shared/view-bridge/SurfaceContracts";
import type { ReviewReplicaStore } from "../store/ReviewReplicaStore";
import type { LocalReviewViewState } from "../store/LocalReviewViewState";
import type { HostClient } from "../store/HostClient";
import { reviewActions, runHostProcedure } from "../store/actions";
import { renderMarkdownToReact, slugifyHeading } from "./markdownAst";
import { ReviewDiffCard } from "./ReviewDiffCard";
import { MermaidBlock } from "./MermaidBlock";
import { HtmlEmbedBlock } from "./HtmlEmbedBlock";

export interface DocumentSurfaceProps {
  replica: ReviewReplicaStore;
  local: LocalReviewViewState;
  host: HostClient;
  anchorRegistry: AnchorRegistry;
  decorations: DocumentSiteDecoration[];
}

export const DocumentSurface: React.FC<DocumentSurfaceProps> = observer(
  ({ replica, local, host, anchorRegistry, decorations }) => {
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const contentRef = useRef<HTMLDivElement | null>(null);
    const doc = replica.document;
    const activeGroupId = local.activeSuggestionGroupId;

    const handleOpenLink = (href: string) => {
      if (href.startsWith("#")) {
        const slug = slugifyHeading(decodeURIComponent(href.slice(1)));
        const target = contentRef.current?.querySelector<HTMLElement>(
          `[id="${CSS.escape(slug)}"]`,
        );
        target?.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      void runHostProcedure(local, `link:${href}`, () =>
        host.call({ command: "openLink", href }),
      );
    };

    const source = doc?.data.source ?? "";
    const localAssets = doc?.localAssets;
    const docDirty = Boolean(doc?.data.dirty);
    const blockIdsKey = Array.from(replica.blocksById.keys()).sort().join(",");

    const renderedBlocks = useMemo(() => {
      if (!source.trim()) {
        return [
          <div key="empty" className="pr-doc-empty">
            <div className="pr-doc-empty-title">Blank review document</div>
            <p>
              Connect an ACP agent in the toolbar or open a Markdown file to
              start reviewing.
            </p>
          </div>,
        ];
      }
      return renderMarkdownToReact(source, {
        localAssets,
        onOpenLink: handleOpenLink,
        docDecorations: decorations,
        onHoverSuggestion: (id) => reviewActions.setHoveredSuggestion(local, id),
        onSelectSuggestion: (id) =>
          reviewActions.toggleSelectedSuggestion(local, id),
        renderReviewDiff: (blockId, _idx, key) => {
          const blockState = replica.getBlockByBlockId(blockId);
          if (!blockState) {
            return (
              <div key={key} className="pr-diff-loading">
                Resolving diff block <code>{blockId}</code>…
              </div>
            );
          }
          return (
            <ReviewDiffCard
              key={key}
              block={blockState}
              local={local}
              host={host}
              docDirty={docDirty}
            />
          );
        },
        renderMermaid: (mmdSource, key) => (
          <MermaidBlock key={key} source={mmdSource} />
        ),
        renderHtmlEmbed: (embedId, key) => {
          const info = localAssets?.embeds[embedId];
          if (!info) {
            return (
              <div key={key} className="pr-embed-error">
                HTML embed unavailable ({embedId})
              </div>
            );
          }
          return <HtmlEmbedBlock key={key} embed={info} />;
        },
      });
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [source, localAssets, docDirty, decorations, blockIdsKey]);

    // Toggle active suggestion classes in-place so hover/selection never
    // re-parses the Markdown AST or destroys active text selections.
    useLayoutEffect(() => {
      const root = contentRef.current;
      if (!root) return;
      for (const el of root.querySelectorAll<HTMLElement>(".pr-covered")) {
        el.classList.toggle(
          "pr-covered-active",
          Boolean(activeGroupId) && el.dataset.suggestionId === activeGroupId,
        );
      }
      for (const el of root.querySelectorAll<HTMLElement>(
        ".pr-site-badge, .pr-insert-marker, .pr-move-marker",
      )) {
        el.classList.toggle(
          "active",
          Boolean(activeGroupId) && el.dataset.suggestionId === activeGroupId,
        );
      }
    }, [activeGroupId, renderedBlocks]);

    useEffect(() => {
      anchorRegistry.notifyLayoutChanged();
    }, [renderedBlocks, anchorRegistry]);

    // Register "document" AnchorProvider with AnchorRegistry
    useEffect(() => {
      const el = scrollRef.current;
      if (!el) return;
      const queryAnchors = (key: string): HTMLElement[] => {
        const root = contentRef.current;
        if (!root) return [];
        return Array.from(
          root.querySelectorAll<HTMLElement>(
            `[data-anchor-key="${CSS.escape(key)}"]`,
          ),
        );
      };
      return anchorRegistry.registerProvider(DOCUMENT_PANE_ID, {
        getViewportRect: () => domRectToSimple(el.getBoundingClientRect()),
        measureAnchor: (key) => {
          const targets = queryAnchors(key);
          if (!targets.length) return null;
          const rect = unionElementRects(targets);
          if (!rect) return null;
          const vp = domRectToSimple(el.getBoundingClientRect());
          return {
            rect,
            visibility: classifyRectVisibility(rect, vp),
            attachSide: "right",
          };
        },
        onLayoutInvalidated: (cb) => observeDomViewport(el, cb),
        revealAnchor: (key, opts) => {
          const first = queryAnchors(key)[0];
          if (!first) return;
          first.scrollIntoView({
            behavior: opts?.behavior ?? "smooth",
            block: "center",
          });
          if (opts?.flash !== false && typeof first.animate === "function") {
            first.animate(
              [
                { outline: "2px solid var(--pr-accent)", outlineOffset: "3px" },
                { outline: "2px solid transparent", outlineOffset: "8px" },
              ],
              { duration: 1200, easing: "ease-out" },
            );
          }
        },
      });
    }, [anchorRegistry]);

    // Publish normalized SelectionQuote when user selects text in the document
    useEffect(() => {
      const onSelectionChange = () => {
        const container = contentRef.current;
        if (!container) return;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        if (!container.contains(range.commonAncestorContainer)) return;
        const text = sel.toString().trim();
        if (!text) return;
        reviewActions.setSelectionQuote(local, {
          text: text.slice(0, 1200),
          source: replica.session?.data.document_name ?? "document",
          surfaceKind: "markdown",
        });
      };
      document.addEventListener("selectionchange", onSelectionChange);
      return () =>
        document.removeEventListener("selectionchange", onSelectionChange);
    }, [local, replica]);

    return (
      <section ref={scrollRef} className="pr-doc-pane" aria-label="Document">
        <article ref={contentRef} className="pr-doc-article">
          {renderedBlocks}
        </article>
      </section>
    );
  },
);
