import { describe, expect, it } from "vitest";
import {
  applyTextSplices,
  reverseDocumentTextDelta,
} from "@shared/model/delta";
import { rebaseTrackedAnchors, validateSafeRegex } from "@shared/model/anchors";
import {
  checkSuggestion,
  compileSuggestion,
  type StoredSuggestionSpec,
} from "@shared/model/suggestions";

describe("Reversible <doc_id>@text_edit deltas and structural Markdown suggestions", () => {
  it("compiles replace, insert-list-items, insert-table-rows, and move to exact invertible deltas", () => {
    const initialDoc = [
      "# Plan",
      "",
      "Intro paragraph about architecture.",
      "",
      "- Alpha item",
      "- Beta item",
      "",
      "| Name | Role |",
      "| --- | --- |",
      "| Alice | Dev |",
      "",
      "Closing notes.",
      "",
    ].join("\n");

    // 1. Edit replace preserves list/heading markers and compiles to reversible delta
    const editSpec: StoredSuggestionSpec = {
      operation: "replace",
      kind: "edit",
      from: "Intro paragraph about architecture.",
      to: "Intro paragraph about architecture.",
      replacement: "Intro paragraph about declarative architecture.",
      note: "Clarify architecture",
    };
    const editCompiled = compileSuggestion(initialDoc, editSpec);
    expect(editCompiled.meta.problems).toEqual([]);
    expect(editCompiled.delta).not.toBeNull();
    expect(editCompiled.delta!.wire["__doc__@text_edit"]).toBeDefined();

    const afterEdit = applyTextSplices(
      initialDoc,
      editCompiled.delta!.forward,
    );
    expect(afterEdit.document).toContain(
      "Intro paragraph about declarative architecture.",
    );

    // Exact inverse restores original text byte-for-byte
    const reversedEdit = reverseDocumentTextDelta(editCompiled.delta!);
    const undoneEdit = applyTextSplices(
      afterEdit.document,
      reversedEdit.forward,
    );
    expect(undoneEdit.document).toBe(initialDoc);

    // Stale precondition check must reject applying to modified doc
    expect(() =>
      applyTextSplices(
        afterEdit.document.replace("declarative", "mutated"),
        reversedEdit.forward,
      ),
    ).toThrow(/precondition mismatch/i);

    // 2. insert-list-items adds a sibling item cleanly
    const listSpec: StoredSuggestionSpec = {
      operation: "insert-list-items",
      anchor: "Alpha item",
      place: "after",
      replacement: "- Middle item",
    };
    const listCompiled = compileSuggestion(afterEdit.document, listSpec);
    expect(listCompiled.meta.problems).toEqual([]);
    const afterList = applyTextSplices(
      afterEdit.document,
      listCompiled.delta!.forward,
    );
    expect(afterList.document).toContain(
      "- Alpha item\n- Middle item\n- Beta item",
    );

    // 3. insert-table-rows validates column count and appends row cleanly
    const badRow = checkSuggestion({
      operation: "insert-table-rows",
      anchor: "Alice",
      place: "after",
      replacement: "| OnlyOneCol |",
    });
    expect(badRow.problems).toEqual([]);
    const badRowCompiled = compileSuggestion(afterList.document, badRow.input!);
    expect(badRowCompiled.meta.problems[0]).toMatch(/2 columns/);

    const goodRowCompiled = compileSuggestion(afterList.document, {
      operation: "insert-table-rows",
      anchor: "Alice",
      place: "after",
      replacement: "| Bob | Reviewer |",
    });
    expect(goodRowCompiled.meta.problems).toEqual([]);
    const afterTable = applyTextSplices(
      afterList.document,
      goodRowCompiled.delta!.forward,
    );
    expect(afterTable.document).toContain("| Alice | Dev |\n| Bob | Reviewer |");

    // 4. move compiles to a 2-step splice (remove + insert) that is 100% invertible
    const moveCompiled = compileSuggestion(afterTable.document, {
      operation: "move",
      from: "Closing notes.",
      to: "Closing notes.",
      anchor: "# Plan",
      place: "after",
    });
    expect(moveCompiled.meta.problems).toEqual([]);
    expect(moveCompiled.delta!.forward).toHaveLength(2);
    const afterMove = applyTextSplices(
      afterTable.document,
      moveCompiled.delta!.forward,
    );
    expect(afterMove.document.indexOf("Closing notes.")).toBeLessThan(
      afterMove.document.indexOf("Intro paragraph"),
    );
    const undoneMove = applyTextSplices(
      afterMove.document,
      moveCompiled.delta!.reverse,
    );
    expect(undoneMove.document).toBe(afterTable.document);
  });

  it("rebases sibling tracked anchors across edits and rejects ReDoS regex anchors", () => {
    // ReDoS safety checks
    expect(validateSafeRegex("(a+)+").problem).toMatch(/nested quantifiers/i);
    expect(validateSafeRegex("(?=foo)bar").problem).toMatch(/lookaround/i);
    expect(validateSafeRegex("(foo)\\1").problem).toMatch(/backreferences/i);
    expect(validateSafeRegex("^## [A-Za-z]+$").regex).toBeInstanceOf(RegExp);

    const doc = "# Top\n\nFirst paragraph.\n\nSecond paragraph.\n";
    const s1 = compileSuggestion(doc, {
      operation: "replace",
      from: "First paragraph.",
      to: "First paragraph.",
      replacement: "Expanded first paragraph with much more detail.",
    });
    const s2 = compileSuggestion(doc, {
      operation: "replace",
      from: { regex: "Second [a-z]+\\." },
      to: { regex: "Second [a-z]+\\." },
      replacement: "Updated second paragraph.",
    });

    // Apply s1, then rebase s2's tracked anchors through s1's exact edits
    const applied = applyTextSplices(doc, s1.delta!.forward);
    const rebased = rebaseTrackedAnchors(
      s2.tracked!,
      applied.edits,
      applied.document,
    );
    expect(rebased.broken).toBeFalsy();
    const s2After = compileSuggestion(applied.document, {
      operation: "replace",
      from: { regex: "Second [a-z]+\\." },
      to: { regex: "Second [a-z]+\\." },
      replacement: "Updated second paragraph.",
      tracked: rebased,
    });
    expect(s2After.meta.problems).toEqual([]);
    const finalDoc = applyTextSplices(
      applied.document,
      s2After.delta!.forward,
    ).document;
    expect(finalDoc).toContain("Expanded first paragraph");
    expect(finalDoc).toContain("Updated second paragraph.");

    // Unclosed fenced code block replacement must be rejected so it cannot swallow trailing sections
    const unclosed = compileSuggestion(doc, {
      operation: "replace",
      from: "First paragraph.",
      to: "First paragraph.",
      replacement: "```ts\nconst broken = 1;",
    });
    expect(unclosed.delta).toBeNull();
    expect(unclosed.meta.problems[0]).toMatch(/unclosed fenced code block/i);
  });
});
