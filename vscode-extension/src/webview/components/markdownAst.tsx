/**
 * 100% Declarative `markdown-it` AST -> React renderer.
 *
 * - Renders Markdown blocks, inline formatting, `<ReviewDiffCard>`, `<MermaidBlock>`,
 *   and `<HtmlEmbedBlock>` purely as React elements.
 * - Renders decoupled suggestion decorations (`DocumentSiteDecoration[]` and card
 *   `HighlightSpan[]`) directly as React `<mark>` spans, `.pr-covered` classes,
 *   clickable site badges, and insert/move markers — ZERO imperative DOM mutation
 *   or `normalize()`, eliminating React reconciliation errors!
 */

import React from "react";
import MarkdownIt from "markdown-it";
import { parseTableRows } from "@shared/model/suggestions";
import type { LocalAssetMap } from "@shared/model/types";
import type {
  DocumentSiteDecoration,
  HighlightSpan,
} from "@shared/view-bridge/SurfaceContracts";
import { findQuote } from "@shared/view-bridge/match";

type MdToken = ReturnType<InstanceType<typeof MarkdownIt>["parse"]>[number];

const md = new MarkdownIt({ html: false, linkify: false, breaks: false });

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("#")) return true;
  if (/^(?:https?:|mailto:)/i.test(trimmed)) return true;
  // Allow relative workspace file paths including `file.ts:10` / `file.ts:10:4`
  if (/^.+?:\d+(?::\d+)?$/.test(trimmed) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return true;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false;
  return true;
}

export interface InlineHighlightCursor {
  spans: readonly HighlightSpan[];
  suggestionId: string;
  baseOffset: number;
  cursor: number;
}

export interface MarkdownRenderHooks {
  localAssets?: LocalAssetMap;
  onOpenLink?: (href: string) => void;
  renderReviewDiff?: (
    blockId: string,
    fenceIndex: number,
    key: string,
  ) => React.ReactNode;
  renderMermaid?: (source: string, key: string) => React.ReactNode;
  renderHtmlEmbed?: (embedId: string, key: string) => React.ReactNode;
  /** Optional card-level highlights applied declaratively across rendered plain text. */
  cardHighlights?: {
    spans: readonly HighlightSpan[];
    suggestionId: string;
  };
  /** Optional document-level site decorations applied declaratively to blocks. */
  docDecorations?: readonly DocumentSiteDecoration[];
  activeSuggestionId?: string | null;
  onHoverSuggestion?: (id: string | null) => void;
  onSelectSuggestion?: (id: string) => void;
}

/** Splits `text` into plain strings and React `<mark>` elements based on active highlight cursor. */
function renderHighlightedText(
  text: string,
  hl: InlineHighlightCursor | undefined,
  keyPrefix: string,
): React.ReactNode {
  if (!hl || !hl.spans.length || !text.length) return text;
  const segStart = hl.cursor;
  const segEnd = segStart + text.length;
  hl.cursor = segEnd;

  const overlapping = hl.spans
    .map((s) => ({
      start: Math.max(segStart, hl.baseOffset + s.start),
      end: Math.min(segEnd, hl.baseOffset + s.end),
      tone: s.tone,
    }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start);

  if (!overlapping.length) return text;

  const nodes: React.ReactNode[] = [];
  let pos = segStart;
  overlapping.forEach((span, idx) => {
    const clampedStart = Math.max(pos, span.start);
    if (clampedStart > pos) {
      nodes.push(text.slice(pos - segStart, clampedStart - segStart));
    }
    if (span.end > clampedStart) {
      nodes.push(
        <mark
          key={`${keyPrefix}-m-${idx}`}
          className={`pr-mark ${span.tone}`}
          data-suggestion-id={hl.suggestionId}
        >
          {text.slice(clampedStart - segStart, span.end - segStart)}
        </mark>,
      );
      pos = span.end;
    }
  });
  if (pos < segEnd) {
    nodes.push(text.slice(pos - segStart));
  }
  return nodes;
}

function extractInlinePlainText(tokens: MdToken[]): string {
  const parts: string[] = [];
  const walk = (list: MdToken[]) => {
    for (const tok of list) {
      if (tok.type === "text" || tok.type === "code_inline") {
        parts.push(tok.content);
      } else if (tok.type === "softbreak" || tok.type === "hardbreak") {
        parts.push(" ");
      } else if (tok.children) {
        walk(tok.children);
      }
    }
  };
  walk(tokens);
  return parts.join("");
}

function renderInlineTokens(
  tokens: MdToken[] | null | undefined,
  hooks: MarkdownRenderHooks,
  hl: InlineHighlightCursor | undefined,
  keyPrefix: string,
): React.ReactNode[] {
  if (!tokens?.length) return [];
  const out: React.ReactNode[] = [];
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    const key = `${keyPrefix}-${i}`;

    if (tok.type === "text") {
      out.push(
        <React.Fragment key={key}>
          {renderHighlightedText(tok.content, hl, key)}
        </React.Fragment>,
      );
      i++;
      continue;
    }
    if (tok.type === "softbreak") {
      if (hl) hl.cursor += 1;
      out.push("\n");
      i++;
      continue;
    }
    if (tok.type === "hardbreak") {
      if (hl) hl.cursor += 1;
      out.push(<br key={key} />);
      i++;
      continue;
    }
    if (tok.type === "code_inline") {
      out.push(
        <code key={key}>
          {renderHighlightedText(tok.content, hl, key)}
        </code>,
      );
      i++;
      continue;
    }
    if (tok.type === "image") {
      const rawSrc = tok.attrGet("src") ?? "";
      const alt =
        tok.content || tok.children?.map((c) => c.content).join("") || "";
      const isRemote = /^(?:https?:|data:)/i.test(rawSrc);
      const resolvedSrc = isRemote
        ? rawSrc
        : (hooks.localAssets?.images[rawSrc] ?? null);
      if (resolvedSrc) {
        out.push(
          <img
            key={key}
            src={resolvedSrc}
            alt={alt}
            className="pr-md-image"
            loading="lazy"
          />,
        );
      } else {
        out.push(
          <span key={key} className="pr-md-image-missing">
            [Image unavailable: {alt || rawSrc}]
          </span>,
        );
      }
      i++;
      continue;
    }

    if (tok.nesting === 1) {
      const closeIdx = findMatchingClose(tokens, i);
      const children = renderInlineTokens(
        tokens.slice(i + 1, closeIdx),
        hooks,
        hl,
        key,
      );
      if (tok.type === "link_open") {
        const href = tok.attrGet("href") ?? "";
        const title = tok.attrGet("title") ?? undefined;
        if (isSafeHref(href)) {
          out.push(
            <a
              key={key}
              href={href}
              title={title}
              className="pr-md-link"
              onClick={(e) => {
                e.preventDefault();
                hooks.onOpenLink?.(href);
              }}
            >
              {children}
            </a>,
          );
        } else {
          out.push(
            <span
              key={key}
              className="pr-md-unsafe-link"
              title="Blocked link scheme"
            >
              {children}
            </span>,
          );
        }
      } else if (tok.type === "strong_open") {
        out.push(<strong key={key}>{children}</strong>);
      } else if (tok.type === "em_open") {
        out.push(<em key={key}>{children}</em>);
      } else if (tok.type === "s_open") {
        out.push(<del key={key}>{children}</del>);
      } else {
        out.push(<React.Fragment key={key}>{children}</React.Fragment>);
      }
      i = closeIdx + 1;
      continue;
    }

    i++;
  }
  return out;
}

function findMatchingClose(tokens: MdToken[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    depth += tokens[i].nesting;
    if (depth === 0) return i;
  }
  return tokens.length - 1;
}

function plainHeadingText(tokens: MdToken[]): string {
  return tokens
    .flatMap((t) =>
      t.type === "inline" && t.children
        ? t.children.map((c) => c.content)
        : [t.content],
    )
    .join("");
}

function renderMarkerEl(
  deco: DocumentSiteDecoration,
  hooks: MarkdownRenderHooks,
  key: string,
  boundary = false,
): React.ReactNode {
  const isActive = hooks.activeSuggestionId === deco.suggestionId;
  const cls = [
    deco.markerKind === "move-dest" ? "pr-move-marker" : "pr-insert-marker",
    boundary ? "boundary" : "",
    isActive ? "active" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const Tag = boundary ? "div" : "span";
  return (
    <Tag
      key={key}
      className={cls}
      data-anchor-key={deco.anchorKey}
      data-suggestion-id={deco.suggestionId}
      onMouseEnter={() => hooks.onHoverSuggestion?.(deco.suggestionId)}
      onMouseLeave={() => hooks.onHoverSuggestion?.(null)}
      onClick={(e) => {
        e.stopPropagation();
        hooks.onSelectSuggestion?.(deco.suggestionId);
      }}
    >
      {deco.badge}
    </Tag>
  );
}

function renderSiteBadge(
  deco: DocumentSiteDecoration,
  hooks: MarkdownRenderHooks,
  key: string,
): React.ReactNode {
  const isActive = hooks.activeSuggestionId === deco.suggestionId;
  const cls = [
    "pr-site-badge",
    deco.operation === "move" ? "move" : deco.kind,
    isActive ? "active" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <span
      key={key}
      className={cls}
      data-suggestion-id={deco.suggestionId}
      title={`Suggestion ${deco.suggestionId}`}
      onMouseEnter={() => hooks.onHoverSuggestion?.(deco.suggestionId)}
      onMouseLeave={() => hooks.onHoverSuggestion?.(null)}
      onClick={(e) => {
        e.stopPropagation();
        hooks.onSelectSuggestion?.(deco.suggestionId);
      }}
    >
      {deco.badge}
    </span>
  );
}

interface DecorationTracker {
  badged: Set<string>;
  placedMarkers: Set<string>;
  highlighted: Set<string>;
}

function renderBlockTokens(
  tokens: MdToken[],
  hooks: MarkdownRenderHooks,
  counters: { reviewDiff: number; htmlEmbed: number },
  tracker: DecorationTracker,
  inheritedHl: InlineHighlightCursor | undefined,
  keyPrefix: string,
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let i = 0;

  const isLeafBlockType = (type: string) =>
    type === "heading_open" ||
    type === "paragraph_open" ||
    type === "list_item_open" ||
    type === "tr_open" ||
    type === "fence" ||
    type === "code_block" ||
    type === "hr";

  const matchingDecorationsFor = (
    map: [number, number] | null,
    isContainer: boolean,
  ) => {
    if (!map || !hooks.docDecorations?.length) return [];
    const [s, e] = map;
    return hooks.docDecorations.filter((d) => {
      if (d.boundary) return false;
      if (isContainer && !d.structural) return false;
      return s < d.endLine && e > d.startLine;
    });
  };

  while (i < tokens.length) {
    const tok = tokens[i];
    const key = `${keyPrefix}-${i}`;
    const lineAttrs: Record<string, number> = tok.map
      ? { "data-line-start": tok.map[0], "data-line-end": tok.map[1] }
      : {};

    if (tok.type === "fence" || tok.type === "code_block") {
      const info = tok.info.trim();
      const prev = tokens[i - 1];
      if (
        tok.type === "fence" &&
        info === "diff" &&
        prev?.type === "fence" &&
        prev.info.trim() === "review-diff"
      ) {
        i++;
        continue;
      }

      const decos = matchingDecorationsFor(tok.map, false);
      const beforeMarkers = decos
        .filter(
          (d) =>
            d.markerKind &&
            d.place === "before" &&
            !tracker.placedMarkers.has(d.anchorKey),
        )
        .map((d) => {
          tracker.placedMarkers.add(d.anchorKey);
          return renderMarkerEl(d, hooks, `${key}-pre-${d.anchorKey}`);
        });
      const afterMarkers = decos
        .filter(
          (d) =>
            d.markerKind &&
            d.place !== "before" &&
            !tracker.placedMarkers.has(d.anchorKey),
        )
        .map((d) => {
          tracker.placedMarkers.add(d.anchorKey);
          return renderMarkerEl(d, hooks, `${key}-post-${d.anchorKey}`);
        });
      const cover = decos.find((d) => !d.markerKind);
      const coverCls = cover
        ? [
            "pr-covered",
            cover.operation === "move" ? "pr-covered-move" : "",
            hooks.activeSuggestionId === cover.suggestionId
              ? "pr-covered-active"
              : "",
          ]
            .filter(Boolean)
            .join(" ")
        : "";
      const anchorAttr = cover
        ? {
            "data-anchor-key": cover.anchorKey,
            "data-suggestion-id": cover.suggestionId,
          }
        : {};

      let body: React.ReactNode;
      if (
        tok.type === "fence" &&
        info === "review-diff" &&
        hooks.renderReviewDiff
      ) {
        const idx = counters.reviewDiff++;
        let blockId = `invalid-${idx}`;
        try {
          const parsed = JSON.parse(tok.content) as { id?: unknown };
          if (typeof parsed.id === "string" && parsed.id) blockId = parsed.id;
        } catch {
          // keep invalid id
        }
        body = hooks.renderReviewDiff(blockId, idx, key);
      } else if (
        tok.type === "fence" &&
        info === "mermaid" &&
        hooks.renderMermaid
      ) {
        body = hooks.renderMermaid(tok.content, key);
      } else if (
        tok.type === "fence" &&
        info === "review-html" &&
        hooks.renderHtmlEmbed
      ) {
        const embedId = `embed-${counters.htmlEmbed++}`;
        body = hooks.renderHtmlEmbed(embedId, key);
      } else {
        body = (
          <pre className="pr-md-pre">
            <code className={info ? `language-${info}` : undefined}>
              {tok.content}
            </code>
          </pre>
        );
      }

      if (beforeMarkers.length) out.push(...beforeMarkers);
      out.push(
        <div
          key={key}
          className={`pr-block-wrap${coverCls ? ` ${coverCls}` : ""}`}
          {...lineAttrs}
          {...anchorAttr}
        >
          {cover && !tracker.badged.has(cover.anchorKey)
            ? (() => {
                tracker.badged.add(cover.anchorKey);
                return renderSiteBadge(cover, hooks, `${key}-badge`);
              })()
            : null}
          {body}
        </div>,
      );
      if (afterMarkers.length) out.push(...afterMarkers);
      i++;
      continue;
    }

    if (tok.type === "hr") {
      out.push(<hr key={key} {...lineAttrs} />);
      i++;
      continue;
    }

    if (tok.type === "inline") {
      out.push(
        <React.Fragment key={key}>
          {renderInlineTokens(tok.children, hooks, inheritedHl, key)}
        </React.Fragment>,
      );
      i++;
      continue;
    }

    if (tok.nesting === 1) {
      const closeIdx = findMatchingClose(tokens, i);
      const innerTokens = tokens.slice(i + 1, closeIdx);
      const isLeaf = isLeafBlockType(tok.type);
      const decos = matchingDecorationsFor(tok.map, !isLeaf);

      const beforeMarkers = decos
        .filter(
          (d) =>
            d.markerKind &&
            d.place === "before" &&
            !tracker.placedMarkers.has(d.anchorKey),
        )
        .map((d) => {
          tracker.placedMarkers.add(d.anchorKey);
          return renderMarkerEl(d, hooks, `${key}-pre-${d.anchorKey}`);
        });
      const afterMarkers = decos
        .filter(
          (d) =>
            d.markerKind &&
            d.place !== "before" &&
            !tracker.placedMarkers.has(d.anchorKey),
        )
        .map((d) => {
          tracker.placedMarkers.add(d.anchorKey);
          return renderMarkerEl(d, hooks, `${key}-post-${d.anchorKey}`);
        });

      const cover = isLeaf ? decos.find((d) => !d.markerKind) : undefined;
      const coverCls = cover
        ? [
            "pr-covered",
            cover.operation === "move" ? "pr-covered-move" : "",
            hooks.activeSuggestionId === cover.suggestionId
              ? "pr-covered-active"
              : "",
          ]
            .filter(Boolean)
            .join(" ")
        : undefined;
      const anchorAttr = cover
        ? {
            "data-anchor-key": cover.anchorKey,
            "data-suggestion-id": cover.suggestionId,
          }
        : {};

      // Build declarative inline highlight cursor for this leaf block if it has highlights
      let blockHl: InlineHighlightCursor | undefined = inheritedHl;
      if (
        cover &&
        cover.highlights.length > 0 &&
        !tracker.highlighted.has(cover.anchorKey)
      ) {
        tracker.highlighted.add(cover.anchorKey);
        const blockText = extractInlinePlainText(innerTokens);
        let baseOffset = 0;
        if (cover.matchedFrom) {
          const found = findQuote(blockText, cover.matchedFrom, 0);
          if (found) baseOffset = found[0];
        }
        blockHl = {
          spans: cover.highlights,
          suggestionId: cover.suggestionId,
          baseOffset,
          cursor: 0,
        };
      }

      const badge =
        cover && !tracker.badged.has(cover.anchorKey)
          ? (() => {
              tracker.badged.add(cover.anchorKey);
              return renderSiteBadge(cover, hooks, `${key}-badge`);
            })()
          : null;

      const children = renderBlockTokens(
        innerTokens,
        hooks,
        counters,
        tracker,
        blockHl,
        key,
      );

      if (beforeMarkers.length) out.push(...beforeMarkers);

      switch (tok.type) {
        case "heading_open": {
          const Tag = (tok.tag || "h2") as
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6";
          const slug = slugifyHeading(plainHeadingText(innerTokens));
          out.push(
            <Tag
              key={key}
              id={slug || undefined}
              className={coverCls}
              {...lineAttrs}
              {...anchorAttr}
            >
              {badge}
              {children}
            </Tag>,
          );
          break;
        }
        case "paragraph_open":
          if (tok.hidden) {
            out.push(
              <React.Fragment key={key}>
                {badge}
                {children}
              </React.Fragment>,
            );
          } else {
            out.push(
              <p key={key} className={coverCls} {...lineAttrs} {...anchorAttr}>
                {badge}
                {children}
              </p>,
            );
          }
          break;
        case "blockquote_open":
          out.push(
            <blockquote key={key} {...lineAttrs}>
              {children}
            </blockquote>,
          );
          break;
        case "bullet_list_open":
          out.push(
            <ul key={key} {...lineAttrs}>
              {children}
            </ul>,
          );
          break;
        case "ordered_list_open": {
          const startAttr = tok.attrGet("start");
          out.push(
            <ol
              key={key}
              start={startAttr ? Number(startAttr) : undefined}
              {...lineAttrs}
            >
              {children}
            </ol>,
          );
          break;
        }
        case "list_item_open":
          out.push(
            <li key={key} className={coverCls} {...lineAttrs} {...anchorAttr}>
              {badge}
              {children}
            </li>,
          );
          break;
        case "table_open":
          out.push(
            <div key={key} className="pr-md-table-wrap" {...lineAttrs}>
              <table>{children}</table>
            </div>,
          );
          break;
        case "thead_open":
          out.push(<thead key={key}>{children}</thead>);
          break;
        case "tbody_open":
          out.push(<tbody key={key}>{children}</tbody>);
          break;
        case "tr_open":
          out.push(
            <tr key={key} className={coverCls} {...lineAttrs} {...anchorAttr}>
              {children}
            </tr>,
          );
          break;
        case "th_open":
          out.push(<th key={key}>{children}</th>);
          break;
        case "td_open":
          out.push(<td key={key}>{children}</td>);
          break;
        default:
          out.push(
            <div key={key} className={coverCls} {...lineAttrs} {...anchorAttr}>
              {badge}
              {children}
            </div>,
          );
      }

      if (afterMarkers.length) out.push(...afterMarkers);
      i = closeIdx + 1;
      continue;
    }

    i++;
  }

  return out;
}

export function renderMarkdownToReact(
  markdown: string,
  hooks: MarkdownRenderHooks = {},
  options?: { tableRowsOnly?: boolean },
): React.ReactNode[] {
  let tokens: MdToken[];
  if (options?.tableRowsOnly) {
    try {
      tokens = parseTableRows(markdown);
    } catch {
      tokens = md.parse(markdown, {});
    }
  } else {
    tokens = md.parse(markdown, {});
  }

  const cardHl: InlineHighlightCursor | undefined = hooks.cardHighlights?.spans
    .length
    ? {
        spans: hooks.cardHighlights.spans,
        suggestionId: hooks.cardHighlights.suggestionId,
        baseOffset: 0,
        cursor: 0,
      }
    : undefined;

  const tracker: DecorationTracker = {
    badged: new Set(),
    placedMarkers: new Set(),
    highlighted: new Set(),
  };

  const startBoundaries = (hooks.docDecorations ?? [])
    .filter((d) => d.boundary === "start")
    .map((d) => renderMarkerEl(d, hooks, `bound-start-${d.anchorKey}`, true));
  const endBoundaries = (hooks.docDecorations ?? [])
    .filter((d) => d.boundary === "end")
    .map((d) => renderMarkerEl(d, hooks, `bound-end-${d.anchorKey}`, true));

  const body = renderBlockTokens(
    tokens,
    hooks,
    { reviewDiff: 0, htmlEmbed: 0 },
    tracker,
    cardHl,
    "md",
  );

  return [...startBoundaries, ...body, ...endBoundaries];
}
