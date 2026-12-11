/**
 * Decoupled SVG Connector & Move-Arc Overlay.
 *
 * Reads geometry exclusively through `AnchorRegistry` (`AnchorProvider`s) —
 * never inspects sibling pane DOM structures!
 *
 * Features:
 * - Cross-pane monotonic quadratic curves from suggestion cards -> doc sites
 * - Cleanly clipped dashed rays toward viewport edges when targets are off-screen
 * - Clipped parabolic move arcs inside the document pane for `move` suggestions
 * - Fast-path hover/selection highlight toggle (zero geometry recomputation!)
 */

import React, { useEffect, useRef } from "react";
import type {
  AnchorGeometry,
  AnchorRegistry,
  OverlayLink,
  OverlayLinkKind,
  SimpleRect,
} from "@shared/view-bridge/AnchorRegistry";

const SVG_NS = "http://www.w3.org/2000/svg";

const MARKER_KINDS: readonly OverlayLinkKind[] = [
  "replace",
  "edit",
  "insert",
  "move",
  "canvas-link",
  "table-link",
];

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function anchorX(
  geom: AnchorGeometry,
  fallbackSide: "left" | "right" | "center",
  rootLeft: number,
  vp: SimpleRect | null,
): number {
  const r = geom.rect;
  const side = geom.attachSide ?? fallbackSide;
  if (!r) {
    if (!vp) return 0;
    if (side === "left") return vp.left - rootLeft + 4;
    if (side === "right") return vp.right - rootLeft - 4;
    return (vp.left + vp.right) / 2 - rootLeft;
  }
  const raw =
    side === "left"
      ? r.left - rootLeft
      : side === "right"
        ? r.right - rootLeft
        : (r.left + r.right) / 2 - rootLeft;
  if (!vp) return raw;
  return clamp(raw, vp.left - rootLeft + 4, vp.right - rootLeft - 4);
}

export interface LinkOverlayProps {
  registry: AnchorRegistry;
  containerRef: React.RefObject<HTMLDivElement>;
  links: OverlayLink[];
  activeGroupId: string | null;
}

export const LinkOverlay: React.FC<LinkOverlayProps> = ({
  registry,
  containerRef,
  links,
  activeGroupId,
}) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const rafRef = useRef<number>(0);
  const linksRef = useRef(links);
  const activeRef = useRef(activeGroupId);
  linksRef.current = links;
  activeRef.current = activeGroupId;

  // Fast-path hover/selection highlight without re-measuring DOM geometry
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    for (const path of svg.querySelectorAll<SVGPathElement>("path[data-group]")) {
      path.classList.toggle(
        "active",
        Boolean(activeGroupId && path.dataset.group === activeGroupId),
      );
    }
  }, [activeGroupId]);

  useEffect(() => {
    const container = containerRef.current;
    const svg = svgRef.current;
    if (!container || !svg) return;

    const draw = () => {
      const rootRect = container.getBoundingClientRect();
      if (rootRect.width <= 0 || rootRect.height <= 0) {
        svg.replaceChildren();
        return;
      }
      svg.setAttribute("viewBox", `0 0 ${rootRect.width} ${rootRect.height}`);

      const currentLinks = linksRef.current;
      if (currentLinks.length === 0) {
        svg.replaceChildren();
        return;
      }

      const defs = svgEl("defs");
      for (const kind of MARKER_KINDS) {
        const marker = svgEl("marker", {
          id: `pr-head-${kind}`,
          viewBox: "0 0 8 8",
          refX: 7,
          refY: 4,
          markerWidth: 6.5,
          markerHeight: 6.5,
          orient: "auto-start-reverse",
        });
        marker.append(
          svgEl("path", {
            d: "M 0 1 L 7 4 L 0 7 z",
            class: `pr-arrow-head ${kind}`,
          }),
        );
        defs.append(marker);
      }

      const clipPaneIds = new Set<string>();
      for (const link of currentLinks) {
        if (link.clipPane) clipPaneIds.add(link.clipPane);
      }
      for (const paneId of clipPaneIds) {
        const vp = registry.getProvider(paneId)?.getViewportRect();
        if (!vp) continue;
        const clip = svgEl("clipPath", { id: `pr-clip-${paneId}` });
        clip.append(
          svgEl("rect", {
            x: vp.left - rootRect.left,
            y: vp.top - rootRect.top,
            width: Math.max(0, vp.width),
            height: Math.max(0, vp.height),
          }),
        );
        defs.append(clip);
      }

      const samePaneGroups = new Map<string, SVGGElement>();
      const connGroup = svgEl("g");
      const activeGroup = activeRef.current;

      for (const link of currentLinks) {
        const fromProvider = registry.getProvider(link.from.pane);
        const toProvider = registry.getProvider(link.to.pane);
        if (!fromProvider || !toProvider) continue;

        const fromVp = fromProvider.getViewportRect();
        const toVp = toProvider.getViewportRect();
        if (!fromVp || !toVp || fromVp.width <= 0 || toVp.width <= 0) continue;

        const fromGeom = fromProvider.measureAnchor(link.from.key);
        const toGeom = toProvider.measureAnchor(link.to.key);
        if (!fromGeom || !toGeom) continue;

        const isActive = Boolean(activeGroup && link.groupId === activeGroup);

        if (link.routing === "same-pane-arc") {
          if (!fromGeom.rect || !toGeom.rect) continue;
          const vpLeft = toVp.left - rootRect.left;
          const vpRight = toVp.right - rootRect.left;
          const vpTop = toVp.top - rootRect.top;
          const vpBottom = toVp.bottom - rootRect.top;

          const sx = clamp(
            (fromGeom.rect.left + fromGeom.rect.right) / 2 - rootRect.left,
            vpLeft + 16,
            vpRight - 16,
          );
          const sy =
            (fromGeom.rect.top + fromGeom.rect.bottom) / 2 - rootRect.top;
          const dx = clamp(
            (toGeom.rect.left + toGeom.rect.right) / 2 - rootRect.left,
            vpLeft + 16,
            vpRight - 16,
          );
          const dy =
            (toGeom.rect.top + toGeom.rect.bottom) / 2 - rootRect.top;

          if (Math.max(sy, dy) < vpTop - 40 || Math.min(sy, dy) > vpBottom + 40)
            continue;

          const spanY = Math.abs(dy - sy);
          const bow = clamp(spanY * 0.35, 28, (vpRight - vpLeft) * 0.32);
          const midX = (vpLeft + vpRight) / 2;
          const cx = clamp(
            Math.max(sx, dx, midX) + bow,
            vpLeft + 24,
            vpRight - 10,
          );
          const cy = (sy + dy) / 2;
          const d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)}, ${dx.toFixed(1)} ${dy.toFixed(1)}`;

          const clipKey = link.clipPane ?? link.to.pane;
          let g = samePaneGroups.get(clipKey);
          if (!g) {
            g = svgEl("g", { "clip-path": `url(#pr-clip-${clipKey})` });
            samePaneGroups.set(clipKey, g);
          }
          g.append(
            svgEl("path", {
              d,
              class: `pr-arrow ${link.kind} same-pane${isActive ? " active" : ""}`,
              "data-group": link.groupId,
              "marker-end": `url(#pr-head-${link.kind})`,
            }),
          );
          continue;
        }

        // Cross-pane connector
        if (fromGeom.visibility !== "visible" || !fromGeom.rect) continue;

        const x1 = anchorX(fromGeom, "left", rootRect.left, fromVp);
        const y1 = clamp(
          (fromGeom.rect.top + fromGeom.rect.bottom) / 2 - rootRect.top,
          fromVp.top - rootRect.top + 6,
          fromVp.bottom - rootRect.top - 6,
        );

        const toVpTop = toVp.top - rootRect.top;
        const toVpBottom = toVp.bottom - rootRect.top;
        const toVpLeft = toVp.left - rootRect.left;
        const toVpRight = toVp.right - rootRect.left;

        if (
          (toGeom.visibility === "visible" ||
            toGeom.visibility === "collapsed") &&
          toGeom.rect
        ) {
          const x2 = anchorX(toGeom, "right", rootRect.left, toVp);
          const y2 = clamp(
            (toGeom.rect.top + toGeom.rect.bottom) / 2 - rootRect.top,
            toVpTop + 4,
            toVpBottom - 4,
          );
          const cx = (x1 + x2) / 2;
          const cy = y1;
          const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
          const cls = [
            "pr-arrow",
            link.kind,
            toGeom.visibility === "collapsed" ? "dashed" : "",
            isActive ? "active" : "",
          ]
            .filter(Boolean)
            .join(" ");
          connGroup.append(
            svgEl("path", {
              d,
              class: cls,
              "data-group": link.groupId,
              "marker-end": `url(#pr-head-${link.kind})`,
            }),
          );
        } else {
          // Clip cleanly against vertical (above/below) AND horizontal (left/right) viewport edges
          const rawX2 = toGeom.rect
            ? anchorX(toGeom, "center", rootRect.left, toVp)
            : toGeom.visibility === "left"
              ? toVpLeft - 40
              : toGeom.visibility === "right"
                ? toVpRight + 40
                : (toVpLeft + toVpRight) / 2;
          const rawY2 = toGeom.rect
            ? (toGeom.rect.top + toGeom.rect.bottom) / 2 - rootRect.top
            : toGeom.visibility === "above"
              ? toVpTop - 40
              : toGeom.visibility === "below"
                ? toVpBottom + 40
                : (toVpTop + toVpBottom) / 2;

          let clipX: number;
          let clipY: number;
          if (toGeom.visibility === "left" || toGeom.visibility === "right") {
            clipX =
              toGeom.visibility === "left" ? toVpLeft + 3 : toVpRight - 3;
            const t =
              rawX2 !== x1 ? clamp((clipX - x1) / (rawX2 - x1), 0.05, 1) : 1;
            clipY = clamp(y1 + (rawY2 - y1) * t, toVpTop + 8, toVpBottom - 8);
          } else {
            clipY =
              toGeom.visibility === "above" || rawY2 < toVpTop
                ? toVpTop + 3
                : toVpBottom - 3;
            const t =
              rawY2 !== y1 ? clamp((clipY - y1) / (rawY2 - y1), 0.05, 1) : 1;
            clipX = clamp(
              x1 + (rawX2 - x1) * t,
              toVpLeft + 8,
              toVpRight - 8,
            );
          }
          const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${clipX.toFixed(1)} ${clipY.toFixed(1)}`;
          connGroup.append(
            svgEl("path", {
              d,
              class: `pr-arrow ${link.kind} clipped${isActive ? " active" : ""}`,
              "data-group": link.groupId,
            }),
          );
        }
      }

      svg.replaceChildren(defs, ...samePaneGroups.values(), connGroup);
    };

    const scheduleDraw = () => {
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        draw();
      });
    };

    scheduleDraw();
    const unsub = registry.subscribe(scheduleDraw);
    window.addEventListener("resize", scheduleDraw, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleDraw);
      ro.observe(container);
    }

    return () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      unsub();
      window.removeEventListener("resize", scheduleDraw);
      ro?.disconnect();
    };
  }, [registry, containerRef, links]);

  return <svg ref={svgRef} className="pr-link-overlay" aria-hidden="true" />;
};
