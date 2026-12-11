/**
 * Declarative `review-diff` and `review-html` resolution on the host.
 *
 * Produces structured data (`DiffHunkView[]`, `StagedStatus`, `LocalAssetMap`)
 * stored directly inside SivKit `ReviewBlock` and `DocumentResource` entities —
 * NO host-generated HTML strings!
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import MarkdownIt from "markdown-it";
import { filePath } from "./git";
import { sha256Hex } from "./util";
import {
  blockFingerprint,
  blockLines,
  liveDiff,
  repositoryOf,
  staged,
  type Core,
  type DiffLine,
  type DiffSpan,
  type FileDiff,
} from "./spans";
import type {
  DiffHunkView,
  DiffLineView,
  HighlightedToken,
  LocalAssetMap,
  LocalHtmlEmbedInfo,
  NavigationTargetView,
  StagedStatus,
} from "@shared/model/types";

type Token = ReturnType<InstanceType<typeof MarkdownIt>["parse"]>[number];
type Lines = [number, number];

const md = new MarkdownIt({ html: false, linkify: false, breaks: false });

export interface BlockRef {
  id: string;
  repo: string;
  file: string;
  spans: DiffSpan[];
}

export interface ParsedBlock {
  token: number;
  fence: Lines;
  indent: string;
  ref?: BlockRef;
  invalid?: string;
  approved?: { text: string; fence: Lines };
  root?: string;
  diff?: FileDiff;
  cores?: Core[];
  groups?: DiffLine[][];
  fingerprint?: string;
  stagedStatus?: StagedStatus;
  problems: string[];
  notes: string[];
  hunks: DiffHunkView[];
}

export interface ResolveBlockContext {
  documentPath: string;
  allowed(root: string): Promise<boolean>;
  highlight?(
    file: string,
    text: string | null,
    wanted: Set<number>,
  ): Promise<Map<number, HighlightedToken[]>>;
  positions?: Map<string, { start: number; size: number }>;
  location?(
    diff: FileDiff,
    target: NavigationTargetView,
  ): Promise<string | undefined>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isSafeInt = (value: unknown, min: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min;

export function decodeBlockRef(value: unknown): BlockRef {
  if (!isRecord(value)) throw new Error("Expected a JSON object.");
  const { id, repo, file, spans } = value;
  if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id))
    throw new Error("id must be 1-64 letters, digits, _ or -.");
  if (typeof repo !== "string" || !repo || repo.includes("\0"))
    throw new Error("repo must be the repository path.");
  filePath(file);
  if (!Array.isArray(spans) || !spans.length || spans.length > 50)
    throw new Error("spans must list 1-50 spans.");
  return {
    id,
    repo,
    file: file as string,
    spans: spans.map((span) => {
      if (
        !isRecord(span) ||
        !isSafeInt(span.before, 0) ||
        !isSafeInt(span.lines, 1) ||
        !isSafeInt(span.after, 0) ||
        typeof span.hash !== "string" ||
        !/^[0-9a-f]{16}$/.test(span.hash)
      )
        throw new Error("Each span needs before, lines, after and hash.");
      return {
        before: span.before,
        lines: span.lines,
        after: span.after,
        hash: span.hash,
      };
    }),
  };
}

export function parseBlocks(markdown: string): {
  tokens: Token[];
  blocks: ParsedBlock[];
} {
  const tokens = md.parse(markdown, {});
  const lines = markdown.split("\n");
  const blocks: ParsedBlock[] = [];
  const ids = new Set<string>();
  tokens.forEach((token, index) => {
    if (token.type !== "fence" || token.info.trim() !== "review-diff") return;
    const fence = token.map as Lines;
    const block: ParsedBlock = {
      token: index,
      fence,
      indent: /^\s*/.exec(lines[fence[0]])![0],
      problems: [],
      notes: [],
      hunks: [],
    };
    try {
      if (!/^\s*(```|~~~)/.test(lines[fence[0]]))
        throw new Error("Code blocks inside quotes are not supported.");
      block.ref = decodeBlockRef(JSON.parse(token.content));
      if (ids.has(block.ref.id))
        throw new Error(`Another block has the id ${block.ref.id}.`);
      ids.add(block.ref.id);
    } catch (error) {
      block.ref = undefined;
      block.invalid = (error as Error).message;
    }
    const next = tokens[index + 1];
    if (next?.type === "fence" && next.info.trim() === "diff")
      block.approved = { text: next.content, fence: next.map as Lines };
    blocks.push(block);
  });
  return { tokens, blocks };
}

export function approvalFence(groups: DiffLine[][], indent: string): string {
  const body = groups.flatMap((group) => [
    "@@",
    ...group.flatMap((line) =>
      line.eol
        ? [line.kind + line.text]
        : [line.kind + line.text, "\\ No newline at end of file"],
    ),
  ]);
  const longest = Math.max(
    0,
    ...body.map((line) => /^\s*(`*)/.exec(line)![1].length),
  );
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return [`${ticks}diff`, ...body, ticks]
    .map((line) => indent + line)
    .join("\n");
}

export function setApproval(
  markdown: string,
  id: string,
  groups: DiffLine[][] | undefined,
): string {
  const block = parseBlocks(markdown).blocks.find((b) => b.ref?.id === id);
  if (!block) throw new Error(`The document has no block ${id}.`);
  const lines = markdown.split("\n");
  if (groups) {
    if (block.approved) return markdown;
    lines.splice(block.fence[1], 0, approvalFence(groups, block.indent));
  } else {
    if (!block.approved) return markdown;
    lines.splice(
      block.approved.fence[0],
      block.approved.fence[1] - block.approved.fence[0],
    );
  }
  return lines.join("\n");
}

export function navigationTargets(block: ParsedBlock): NavigationTargetView[] {
  if (
    !block.ref ||
    !block.diff ||
    !block.cores ||
    !block.groups ||
    block.problems.length
  )
    return [];
  if (block.approved) {
    const fence = approvalFence(block.groups, "");
    const recorded = fence.split("\n").slice(1, -1).join("\n") + "\n";
    if (recorded !== block.approved.text) return [];
  }
  const diff = block.diff;
  const targets: NavigationTargetView[] = [];
  for (const [index, [start, end]] of block.cores.entries()) {
    let group = 0;
    for (let first = start; first <= end; first++) {
      if (diff.lines[first].kind === " ") continue;
      let last = first;
      while (last < end) {
        if (diff.lines[last + 1].kind !== " ") {
          last++;
          continue;
        }
        let nextChange = last + 1;
        while (nextChange <= end && diff.lines[nextChange].kind === " ")
          nextChange++;
        if (nextChange <= end && nextChange - last - 1 <= 2) {
          last = nextChange;
          continue;
        }
        break;
      }
      const changes = diff.lines.slice(first, last + 1);
      const old = changes.flatMap((line) =>
        line.kind === "-" ? [line.old!] : [],
      );
      const next = changes.flatMap((line) =>
        line.kind === "+" ? [line.new!] : [],
      );
      const following = diff.lines
        .slice(last + 1)
        .find((line) => line.new !== undefined)?.new;
      const preceding = diff.lines
        .slice(0, first)
        .reverse()
        .find((line) => line.new !== undefined)?.new;
      targets.push({
        id: sha256Hex(JSON.stringify([index, block.ref.spans[index], group++])),
        ...(old.length && { old: [old[0], old.at(-1)!] as [number, number] }),
        ...(next.length && {
          next: [next[0], next.at(-1)!] as [number, number],
        }),
        workingLine: next[0] ?? following ?? (preceding ?? 0) + 1,
      });
      first = last;
    }
  }
  return targets;
}

function parseApprovedFenceHunks(text: string): DiffHunkView[] {
  const hunks: DiffHunkView[] = [];
  let current: DiffLineView[] = [];
  for (const raw of text.split("\n")) {
    if (raw === "@@") {
      if (current.length) {
        hunks.push({
          header: "@@",
          oldStart: 0,
          oldCount: 0,
          newStart: 0,
          newCount: 0,
          lines: current,
        });
        current = [];
      }
      continue;
    }
    if (raw.startsWith("\\")) {
      if (current.length) current[current.length - 1].eol = false;
      continue;
    }
    if (!raw) continue;
    const ch = raw[0];
    if (ch === "+" || ch === "-" || ch === " ") {
      current.push({ kind: ch, text: raw.slice(1), eol: true });
    }
  }
  if (current.length) {
    hunks.push({
      header: "@@",
      oldStart: 0,
      oldCount: 0,
      newStart: 0,
      newCount: 0,
      lines: current,
    });
  }
  return hunks;
}

export async function resolveBlocks(
  blocks: ParsedBlock[],
  context: ResolveBlockContext,
): Promise<void> {
  const diffs = new Map<string, Promise<FileDiff>>();
  const folder = path.dirname(context.documentPath);

  for (const block of blocks) {
    const ref = block.ref;
    if (!ref) continue;
    try {
      const root = await fs.realpath(path.resolve(folder, ref.repo));
      if ((await repositoryOf(root)) !== root)
        throw new Error("repo must point at the repository root.");
      if (!(await context.allowed(root)))
        throw new Error("The repository is outside the open workspace.");
      block.root = root;
      const key = `${root}\0${ref.file}`;
      if (!diffs.has(key)) diffs.set(key, liveDiff(root, ref.file));
      block.diff = await diffs.get(key)!;
    } catch (error) {
      block.problems.push((error as Error).message);
      if (block.approved) {
        block.hunks = parseApprovedFenceHunks(block.approved.text);
        block.stagedStatus = "unverified";
      }
      continue;
    }
    const diff = block.diff;
    const runs: { start: number; length: number }[] = [];
    const cores: Core[] = [];
    ref.spans.forEach((span, k) => {
      const found = diff.locate(span);
      if ("problem" in found) {
        block.problems.push(`Span ${k + 1}: ${found.problem}`);
        return;
      }
      runs.push({
        start: found.start,
        length: span.before + span.lines + span.after,
      });
      cores.push(found.core);
      const posKey = `${context.documentPath}\0${ref.id}\0${k}`;
      const last = context.positions?.get(posKey);
      const size = diff.lines.length;
      if (
        last &&
        Math.abs(found.start - last.start) > Math.abs(size - last.size)
      ) {
        block.notes.push(
          `Span ${k + 1} moved further than the code around it changed. Check that it shows the intended change.`,
        );
      }
      context.positions?.set(posKey, { start: found.start, size });
    });

    if (block.problems.length) {
      if (block.approved) {
        block.hunks = parseApprovedFenceHunks(block.approved.text);
        block.stagedStatus = "unverified";
      }
      continue;
    }

    block.cores = cores;
    block.groups = blockLines(diff, runs, cores);
    block.fingerprint = blockFingerprint(diff, block.groups);

    if (block.approved) {
      try {
        const isStaged = await staged(diff, cores);
        block.stagedStatus = isStaged ? "staged" : "unstaged";
      } catch {
        block.stagedStatus = "unverified";
      }
    } else {
      block.stagedStatus = "none";
    }

    // Highlight wanted lines using host TextMate highlighter (structured tokens!)
    const wantedOld = new Set<number>();
    const wantedNew = new Set<number>();
    for (const group of block.groups) {
      for (const line of group) {
        if (line.kind === "-" && line.old !== undefined)
          wantedOld.add(line.old);
        else if (line.new !== undefined) wantedNew.add(line.new);
        else if (line.old !== undefined) wantedOld.add(line.old);
      }
    }
    const [oldTokens, newTokens] = context.highlight
      ? await Promise.all([
          context.highlight(ref.file, diff.base, wantedOld),
          context.highlight(ref.file, diff.working, wantedNew),
        ])
      : [new Map<number, HighlightedToken[]>(), new Map<number, HighlightedToken[]>()];

    const targets = navigationTargets(block);
    const hunks: DiffHunkView[] = [];
    for (let gi = 0; gi < block.groups.length; gi++) {
      const group = block.groups[gi];
      const oldNums = group.flatMap((l) =>
        l.old !== undefined ? [l.old] : [],
      );
      const newNums = group.flatMap((l) =>
        l.new !== undefined ? [l.new] : [],
      );
      const oldStart = oldNums[0] ?? 0;
      const oldCount = oldNums.length;
      const newStart = newNums[0] ?? 0;
      const newCount = newNums.length;
      const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;

      // Match best navigation target for this hunk
      const target =
        targets.find(
          (t) =>
            (t.next &&
              newNums.length &&
              t.next[0] >= newStart &&
              t.next[0] <= newNums.at(-1)!) ||
            (t.old &&
              oldNums.length &&
              t.old[0] >= oldStart &&
              t.old[0] <= oldNums.at(-1)!),
        ) ?? targets[gi];

      let symbolLabel: string | undefined;
      if (target && context.location) {
        try {
          symbolLabel = await context.location(diff, target);
        } catch {
          symbolLabel = undefined;
        }
      }

      const lines: DiffLineView[] = group.map((line) => {
        const tokens =
          line.kind === "-"
            ? line.old !== undefined
              ? oldTokens.get(line.old)
              : undefined
            : line.new !== undefined
              ? newTokens.get(line.new)
              : line.old !== undefined
                ? oldTokens.get(line.old)
                : undefined;
        return {
          kind: line.kind,
          text: line.text,
          eol: line.eol,
          ...(line.old !== undefined && { old: line.old }),
          ...(line.new !== undefined && { new: line.new }),
          ...(tokens && { tokens }),
        };
      });

      hunks.push({
        header,
        oldStart,
        oldCount,
        newStart,
        newCount,
        ...(symbolLabel && { symbolLabel }),
        ...(target && { target }),
        lines,
      });
    }
    block.hunks = hunks;
  }
}

/**
 * Extracts workspace-local image URIs and `review-html` embed payloads so the
 * browser can render them completely declaratively.
 */
export async function collectLocalAssets(
  markdown: string,
  resolvers: {
    imageUri?(src: string): Promise<string | null>;
    htmlSource?(src: string): Promise<{ content: string; baseUri: string }>;
  },
): Promise<LocalAssetMap> {
  const images: Record<string, string | null> = {};
  const embeds: Record<string, LocalHtmlEmbedInfo> = {};
  const tokens = md.parse(markdown, {});

  const walkTokens = (list: Token[]) => {
    for (const token of list) {
      if (token.type === "image") {
        const src = token.attrGet("src") ?? "";
        if (src && !/^(?:https?:|data:)/i.test(src) && !(src in images)) {
          images[src] = null;
        }
      }
      if (token.children) walkTokens(token.children);
    }
  };
  walkTokens(tokens);

  if (resolvers.imageUri) {
    for (const src of Object.keys(images)) {
      try {
        images[src] = await resolvers.imageUri(src);
      } catch {
        images[src] = null;
      }
    }
  }

  let embedIndex = 0;
  for (const token of tokens) {
    if (token.type !== "fence" || token.info.trim() !== "review-html") continue;
    const id = `embed-${embedIndex++}`;
    try {
      const parsed = JSON.parse(token.content) as Record<string, unknown>;
      const src = typeof parsed.src === "string" ? parsed.src : "";
      const title =
        typeof parsed.title === "string" && parsed.title.trim()
          ? parsed.title.trim()
          : src || "HTML Embed";
      const height =
        typeof parsed.height === "number" &&
        Number.isFinite(parsed.height) &&
        parsed.height >= 80 &&
        parsed.height <= 4000
          ? Math.round(parsed.height)
          : undefined;
      if (!src) {
        embeds[id] = { id, src: "", title, error: "review-html needs a src path." };
        continue;
      }
      if (!resolvers.htmlSource) {
        embeds[id] = { id, src, title, height, error: "HTML embed loader unavailable." };
        continue;
      }
      const loaded = await resolvers.htmlSource(src);
      embeds[id] = {
        id,
        src,
        title,
        height,
        content: loaded.content,
        baseUri: loaded.baseUri,
      };
    } catch (err) {
      embeds[id] = {
        id,
        src: "",
        title: "HTML Embed",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return { images, embeds };
}
