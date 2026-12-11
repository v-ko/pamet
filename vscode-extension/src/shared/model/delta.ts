/**
 * SivKit-aligned reversible text delta contract (`<doc_id>@text_edit`).
 *
 * Aligns with `pamet/planning-docs/markdown-pages-plan.md` and
 * `sivkit/docs/delta-protocol.md` (§ Custom Operations Proposal):
 *
 * A compiled Markdown suggestion is represented as a self-contained, reversible
 * delta envelope:
 *   {
 *     "<doc_id>@text_edit": ["<doc_id>", reverseSplices, forwardSplices],
 *     "<doc_id>":           ["<doc_id>", { content_hash: baseHash }, { content_hash: nextHash }]
 *   }
 *
 * Each splice is applied in sequence (so multi-step edits like `move` = remove + insert
 * are exact, lossless, and 100% invertible by applying `reverseSplices` in sequence).
 */

import type { TextEdit } from "./anchors";

export const DOCUMENT_ENTITY_ID = "__doc__";

export interface TextSplice {
  /** Character offset in the text state immediately before this splice runs. */
  start: number;
  /** Exclusive end character offset in the text state immediately before this splice runs. */
  end: number;
  /** Exact substring removed by this splice (enables exact reversal & precondition checks). */
  deleted: string;
  /** Exact substring inserted by this splice. */
  inserted: string;
}

export type TextEditOpEntry = [
  entityId: string,
  reverse: TextSplice[],
  forward: TextSplice[],
];

export type ContentHashEntry = [
  entityId: string,
  reverse: { content_hash: string },
  forward: { content_hash: string },
];

export interface DocumentTextDelta {
  /** Target document entity ID (e.g. "__doc__"). */
  docId: string;
  /** Hash of the document against which this delta was compiled. */
  baseHash: string;
  /** Hash of the document after applying forward splices. */
  nextHash: string;
  /** Ordered sequence of atomic splices transforming base -> next. */
  forward: TextSplice[];
  /** Ordered sequence of atomic splices transforming next -> base. */
  reverse: TextSplice[];
  /**
   * SivKit wire-format custom-operation delta dictionary:
   *   { "<docId>@text_edit": [docId, reverse, forward],
   *     "<docId>":           [docId, { content_hash: baseHash }, { content_hash: nextHash }] }
   */
  wire: Record<string, TextEditOpEntry | ContentHashEntry>;
}

/**
 * Deterministic lightweight 64-bit hex fingerprint for browser/Node parity without async crypto.
 * (Host can also pass SHA-256 hashes via the `hashFn` parameter.)
 */
export function fnv1a64Hex(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x5bd1e995) >>> 0;
  }
  return (
    h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")
  );
}

/**
 * Builds an exact reversible DocumentTextDelta from a base document and a sequence
 * of forward splices (each expressed relative to the intermediate text produced by prior splices).
 */
export function buildDocumentTextDelta(
  docId: string,
  baseDocument: string,
  steps: ReadonlyArray<{ start: number; end: number; inserted: string }>,
  hashFn: (text: string) => string = fnv1a64Hex,
): { delta: DocumentTextDelta; nextDocument: string; edits: TextEdit[] } {
  const forward: TextSplice[] = [];
  const edits: TextEdit[] = [];
  let current = baseDocument;

  for (const step of steps) {
    if (step.start < 0 || step.end < step.start || step.end > current.length) {
      throw new Error(
        `Invalid splice bounds [${step.start}, ${step.end}] for document length ${current.length}.`,
      );
    }
    const deleted = current.slice(step.start, step.end);
    forward.push({
      start: step.start,
      end: step.end,
      deleted,
      inserted: step.inserted,
    });
    edits.push({
      start: step.start,
      end: step.end,
      newLength: step.inserted.length,
    });
    current =
      current.slice(0, step.start) + step.inserted + current.slice(step.end);
  }

  // Exact inverse: invert each splice and execute in reverse order.
  const reverse: TextSplice[] = [...forward].reverse().map((s) => ({
    start: s.start,
    end: s.start + s.inserted.length,
    deleted: s.inserted,
    inserted: s.deleted,
  }));

  const baseHash = hashFn(baseDocument);
  const nextHash = hashFn(current);
  const wire: Record<string, TextEditOpEntry | ContentHashEntry> = {
    [`${docId}@text_edit`]: [docId, reverse, forward],
    [docId]: [
      docId,
      { content_hash: baseHash },
      { content_hash: nextHash },
    ],
  };

  return {
    delta: { docId, baseHash, nextHash, forward, reverse, wire },
    nextDocument: current,
    edits,
  };
}

/**
 * Applies a splice sequence to `document`, strictly verifying every splice's `deleted`
 * precondition against the live text so stale deltas never corrupt the file.
 */
export function applyTextSplices(
  document: string,
  splices: readonly TextSplice[],
): { document: string; edits: TextEdit[] } {
  let current = document;
  const edits: TextEdit[] = [];
  for (const splice of splices) {
    if (
      splice.start < 0 ||
      splice.end < splice.start ||
      splice.end > current.length
    ) {
      throw new Error(
        `Splice [${splice.start}, ${splice.end}] out of range for document length ${current.length}.`,
      );
    }
    const actual = current.slice(splice.start, splice.end);
    if (actual !== splice.deleted) {
      throw new Error(
        `Text delta precondition mismatch at [${splice.start}, ${splice.end}].`,
      );
    }
    current =
      current.slice(0, splice.start) +
      splice.inserted +
      current.slice(splice.end);
    edits.push({
      start: splice.start,
      end: splice.end,
      newLength: splice.inserted.length,
    });
  }
  return { document: current, edits };
}

/** Returns the exact reversed DocumentTextDelta (for Undo/Redo). */
export function reverseDocumentTextDelta(
  delta: DocumentTextDelta,
): DocumentTextDelta {
  return {
    docId: delta.docId,
    baseHash: delta.nextHash,
    nextHash: delta.baseHash,
    forward: delta.reverse,
    reverse: delta.forward,
    wire: {
      [`${delta.docId}@text_edit`]: [delta.docId, delta.forward, delta.reverse],
      [delta.docId]: [
        delta.docId,
        { content_hash: delta.nextHash },
        { content_hash: delta.baseHash },
      ],
    },
  };
}

export function parseDocumentTextDelta(
  raw: string | null | undefined,
): DocumentTextDelta | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as DocumentTextDelta;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.docId === "string" &&
      Array.isArray(parsed.forward) &&
      Array.isArray(parsed.reverse)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}
