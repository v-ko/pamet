import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { git } from "@host/git";
import {
  liveDiff,
  rangeCores,
  splitRunProblems,
  stageCores,
  staged,
} from "@host/spans";
import { parseBlocks, resolveBlocks, setApproval } from "@host/reviewBlocks";

describe("Live Git diff spans, partial-hunk staging, and approval fences", () => {
  it("captures independent hunks, flags split runs, and stages only the approved hunk atomically", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "pamet-gr-git-"));
    try {
      await git(repo, ["init", "-q"]);
      await git(repo, ["config", "user.email", "test@example.com"]);
      await git(repo, ["config", "user.name", "Test User"]);
      await git(repo, ["config", "core.autocrlf", "false"]);

      const file = "app.ts";
      const baseLines = [
        "export function alpha() {",
        "  return 1;",
        "}",
        "",
        "// spacer 1",
        "// spacer 2",
        "// spacer 3",
        "// spacer 4",
        "",
        "export function beta() {",
        "  return 2;",
        "}",
        "",
      ];
      await fs.writeFile(path.join(repo, file), baseLines.join("\n"), "utf8");
      await git(repo, ["add", file]);
      await git(repo, ["commit", "-q", "-m", "initial"]);

      // Edit BOTH alpha (hunk 1) and beta (hunk 2) in working tree
      const workingLines = [
        "export function alpha() {",
        "  const x = 10;",
        "  return x + 1;",
        "}",
        "",
        "// spacer 1",
        "// spacer 2",
        "// spacer 3",
        "// spacer 4",
        "",
        "export function beta() {",
        "  return 200;",
        "}",
        "",
      ];
      await fs.writeFile(path.join(repo, file), workingLines.join("\n"), "utf8");

      const diff = await liveDiff(repo, file);

      // Partial range splitting a contiguous change run is caught by splitRunProblems
      const splitCapture = rangeCores(diff, ["2"]);
      expect(splitRunProblems(diff, splitCapture.cores).length).toBeGreaterThan(
        0,
      );

      // Full capture of hunk 1 (lines 2-3) is clean and produces a unique rolling-hash span
      const hunk1 = rangeCores(diff, ["2-3"]);
      expect(hunk1.problems).toEqual([]);
      expect(splitRunProblems(diff, hunk1.cores)).toEqual([]);
      const span1 = diff.span(hunk1.cores[0]);
      expect(span1).toBeDefined();

      // Build review document with review-diff fence and resolve it
      const docPath = path.join(repo, "review.md");
      const reviewMd = [
        "# Code Review",
        "",
        "```review-diff",
        JSON.stringify({ id: "hunk-alpha", repo: ".", file, spans: [span1] }),
        "```",
        "",
      ].join("\n");
      await fs.writeFile(docPath, reviewMd, "utf8");

      const parsed = parseBlocks(reviewMd);
      await resolveBlocks(parsed.blocks, {
        documentPath: docPath,
        allowed: async () => true,
      });
      const block = parsed.blocks[0];
      expect(block.problems).toEqual([]);
      expect(block.hunks).toHaveLength(1);
      expect(await staged(diff, block.cores!)).toBe(false);

      // Approve & atomically stage ONLY hunk 1
      await stageCores(diff, block.cores!, async () => {});
      expect(await staged(diff, block.cores!)).toBe(true);

      // Verify Git index contains alpha's change but NOT beta's change!
      const stagedContent = await git(repo, ["show", `:${file}`]);
      expect(stagedContent).toContain("const x = 10;");
      expect(stagedContent).toContain("return 2;");
      expect(stagedContent).not.toContain("return 200;");

      // Verify approval fence insertion & removal
      const approvedMd = setApproval(reviewMd, "hunk-alpha", block.groups);
      expect(approvedMd).toContain("```diff");
      const unapprovedMd = setApproval(approvedMd, "hunk-alpha", undefined);
      expect(unapprovedMd).toBe(reviewMd);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });
});
