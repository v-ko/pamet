export interface Span {
  start: number;
  end: number;
}

/**
 * An anchor in the raw Markdown document: either a literal text match (Markdown syntax allowed)
 * or a regex from the safe linear-time subset. Empty string "" targets the document boundary.
 */
export type Anchor = string | { regex: string };

export type Place = "before" | "after";

/**
 * Runtime-resolved positions for a suggestion's anchors, shifted as the document changes.
 */
export interface TrackedAnchors {
  from?: Span;
  to?: Span;
  anchor?: Span;
  /** Set when an empty anchor targets the document start or end. */
  boundary?: "start" | "end";
  /** True if a document edit overlapped/corrupted one of the tracked spans. */
  broken?: boolean;
}

export interface TextEdit {
  start: number;
  end: number;
  newLength: number;
}

const MAX_REGEX_LENGTH = 256;
const MAX_GROUP_DEPTH = 4;
const MAX_QUANTIFIER_BOUND = 100;

export function isAnchor(value: unknown): value is Anchor {
  if (typeof value === "string") return true;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === "regex" &&
    typeof (value as { regex: unknown }).regex === "string"
  );
}

export function isEmptyAnchor(anchor: Anchor | undefined): boolean {
  if (anchor === undefined) return true;
  return typeof anchor === "string" ? anchor.length === 0 : false;
}

export function formatAnchor(anchor: Anchor): string {
  return typeof anchor === "string" ? anchor : `/${anchor.regex}/`;
}

/**
 * Validates that a regex pattern belongs to a ReDoS-safe subset:
 * - non-empty, <= 256 chars
 * - no backreferences (\1-\9, \k<...>)
 * - no lookaround assertions ((?=, (?!, (?<=, (?<!)
 * - no nested quantifiers (a quantified group containing any quantifier)
 * - bounded repetition counts (<= 100) and nesting depth (<= 4)
 */
export function validateSafeRegex(pattern: string): {
  regex?: RegExp;
  problem?: string;
} {
  if (!pattern) return { problem: "Regex anchor pattern must not be empty." };
  if (pattern.length > MAX_REGEX_LENGTH)
    return {
      problem: `Regex anchor exceeds ${MAX_REGEX_LENGTH} characters.`,
    };

  const groupHasQuantifier: boolean[] = [];
  let inClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined)
        return { problem: "Invalid regex anchor: trailing backslash." };
      if (!inClass && (/[1-9]/.test(next) || next === "k"))
        return {
          problem: "Regex anchors do not allow backreferences.",
        };
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      if (groupHasQuantifier.length >= MAX_GROUP_DEPTH)
        return {
          problem: `Regex anchor exceeds maximum group depth of ${MAX_GROUP_DEPTH}.`,
        };
      if (pattern[i + 1] === "?") {
        const rest = pattern.slice(i + 2);
        if (
          rest.startsWith("=") ||
          rest.startsWith("!") ||
          rest.startsWith("<=") ||
          rest.startsWith("<!")
        )
          return {
            problem: "Regex anchors do not allow lookaround assertions.",
          };
        const header = /^\?(?::|<[^>]+>|[ims-]+:)/.exec(pattern.slice(i + 1));
        if (header) i += header[0].length;
        else i++;
      }
      groupHasQuantifier.push(false);
      continue;
    }
    if (ch === ")") {
      const innerHadQuantifier = groupHasQuantifier.pop() ?? false;
      const quant = readQuantifier(pattern, i + 1);
      if (quant.problem) return { problem: quant.problem };
      if (quant.length > 0) {
        if (innerHadQuantifier)
          return {
            problem:
              "Regex anchors do not allow nested quantifiers (quantified group containing a quantifier).",
          };
        if (groupHasQuantifier.length > 0)
          groupHasQuantifier[groupHasQuantifier.length - 1] = true;
        i += quant.length;
      } else if (innerHadQuantifier && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      continue;
    }
    if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      const quant = readQuantifier(pattern, i);
      if (quant.problem) return { problem: quant.problem };
      if (quant.length > 0) {
        if (groupHasQuantifier.length > 0)
          groupHasQuantifier[groupHasQuantifier.length - 1] = true;
        i += quant.length - 1;
      }
    }
  }

  try {
    const regex = new RegExp(pattern, "gm");
    return { regex };
  } catch (error) {
    return {
      problem: `Invalid regex anchor: ${(error as Error).message}`,
    };
  }
}

function readQuantifier(
  pattern: string,
  at: number,
): { length: number; problem?: string } {
  const ch = pattern[at];
  if (ch === "*" || ch === "+" || ch === "?") {
    const lazy = pattern[at + 1] === "?" ? 1 : 0;
    return { length: 1 + lazy };
  }
  if (ch === "{") {
    const match = /^\{(\d+)(?:,(\d*))?\}(\??)/.exec(pattern.slice(at));
    if (!match) return { length: 0 };
    const min = Number.parseInt(match[1], 10);
    const max = match[2] ? Number.parseInt(match[2], 10) : min;
    if (min > MAX_QUANTIFIER_BOUND || max > MAX_QUANTIFIER_BOUND)
      return {
        length: match[0].length,
        problem: `Regex quantifier bound exceeds ${MAX_QUANTIFIER_BOUND}.`,
      };
    return { length: match[0].length };
  }
  return { length: 0 };
}

/** Finds all non-empty matches of an anchor in document starting at or after fromOffset. */
export function findAnchorMatches(
  document: string,
  anchor: Anchor,
  fromOffset = 0,
): { spans: Span[]; problem?: string } {
  if (typeof anchor === "string") {
    if (!anchor) return { spans: [] };
    const spans: Span[] = [];
    for (
      let start = document.indexOf(anchor, fromOffset);
      start !== -1;
      start = document.indexOf(anchor, start + 1)
    ) {
      spans.push({ start, end: start + anchor.length });
    }
    return { spans };
  }
  const { regex, problem } = validateSafeRegex(anchor.regex);
  if (!regex) return { spans: [], problem };
  regex.lastIndex = fromOffset;
  const spans: Span[] = [];
  for (let m = regex.exec(document); m !== null; m = regex.exec(document)) {
    if (m[0].length === 0) {
      regex.lastIndex = m.index + 1;
      continue;
    }
    spans.push({ start: m.index, end: m.index + m[0].length });
  }
  return { spans };
}

export function uniqueAnchor(
  document: string,
  anchor: Anchor,
  name: string,
): Span | string {
  const { spans, problem } = findAnchorMatches(document, anchor, 0);
  if (problem) return `${name}: ${problem}`;
  if (spans.length === 1) return spans[0];
  const label = formatAnchor(anchor);
  return spans.length
    ? `${name} occurs ${spans.length} times, use a more specific anchor: "${label}"`
    : `${name} not found: "${label}"`;
}

/**
 * Computes a minimal edit transforming oldText into newText via prefix/suffix trim.
 */
export function diffTextEdits(oldText: string, newText: string): TextEdit[] {
  if (oldText === newText) return [];
  let prefix = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (
    prefix < minLen &&
    oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)
  )
    prefix++;
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldText.charCodeAt(oldEnd - 1) === newText.charCodeAt(newEnd - 1)
  ) {
    oldEnd--;
    newEnd--;
  }
  return [{ start: prefix, end: oldEnd, newLength: newEnd - prefix }];
}

/**
 * Maps a single span through a sequence of text edits (applied in order).
 * Returns undefined if an edit overlapped the interior of the span (corrupting it).
 */
export function rebaseSpan(
  span: Span,
  edits: readonly TextEdit[],
): Span | undefined {
  let { start, end } = span;
  for (const edit of edits) {
    const delta = edit.newLength - (edit.end - edit.start);
    if (edit.end <= start) {
      start += delta;
      end += delta;
    } else if (edit.start >= end) {
      // Edit is strictly after this span; no change.
    } else {
      return undefined;
    }
  }
  return { start, end };
}

/**
 * Rebases all tracked anchor spans for a suggestion through document edits.
 */
export function rebaseTrackedAnchors(
  tracked: TrackedAnchors,
  edits: readonly TextEdit[],
  newDocument: string,
): TrackedAnchors {
  if (tracked.broken) return tracked;
  const next: TrackedAnchors = {};
  if (tracked.boundary) {
    next.boundary = tracked.boundary;
    const at = tracked.boundary === "start" ? 0 : newDocument.trimEnd().length;
    next.anchor = { start: at, end: at };
  }
  if (tracked.from) {
    const moved = rebaseSpan(tracked.from, edits);
    if (!moved) return { ...tracked, broken: true };
    next.from = moved;
  }
  if (tracked.to) {
    const moved = rebaseSpan(tracked.to, edits);
    if (!moved) return { ...tracked, broken: true };
    next.to = moved;
  }
  if (tracked.anchor && !tracked.boundary) {
    const moved = rebaseSpan(tracked.anchor, edits);
    if (!moved) return { ...tracked, broken: true };
    next.anchor = moved;
  }
  return next;
}
