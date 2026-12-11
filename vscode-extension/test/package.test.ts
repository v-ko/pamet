import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const vsce = require("@vscode/vsce") as {
  listFiles: (options: {
    cwd: string;
    dependencies?: boolean;
  }) => Promise<string[]>;
};

const ROOT = path.resolve(__dirname, "..");

describe("VSIX packaging manifest and allowlist", () => {
  it("ships only bundled runtime assets, license, manifest, and skill instructions", async () => {
    const pkg = JSON.parse(
      await fs.readFile(path.join(ROOT, "package.json"), "utf8"),
    ) as {
      version: string;
      license: string;
      main: string;
      contributes?: { chatSkills?: Array<{ path: string }> };
    };
    const lock = JSON.parse(
      await fs.readFile(path.join(ROOT, "package-lock.json"), "utf8"),
    ) as {
      version: string;
      packages: Record<string, { version?: string; license?: string }>;
    };

    const files = await vsce.listFiles({ cwd: ROOT, dependencies: false });
    const included = new Set(files);

    // Every required runtime file is present.
    const required = [
      "package.json",
      "README.md",
      "LICENSE",
      pkg.main.replace(/^\.\//, ""),
      "dist/onig.wasm",
      "dist/webview/index.html",
      "dist/webview/webview.js",
      "dist/webview/webview.css",
      ...(pkg.contributes?.chatSkills ?? []).map((s) =>
        s.path.replace(/^\.\//, ""),
      ),
    ];
    for (const rel of required) {
      expect(included.has(rel), `missing required asset: ${rel}`).toBe(true);
    }

    // Dynamic webview chunks (Mermaid) are included as .js only.
    const chunks = files.filter((f) => f.startsWith("dist/webview/chunks/"));
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((f) => f.endsWith(".js"))).toBe(true);

    // Zero sourcemaps, TypeScript sources, VSIX archives, node_modules, dotfiles, or dev trees.
    for (const file of files) {
      expect(file).not.toMatch(
        /\.(?:map|vsix|[cm]?ts)$|\.review\.md$|\.review\.snapshot\.json/,
      );
      expect(file).not.toMatch(
        /^(?:node_modules|src|test|scripts)\/|(?:^|\/)\.[^/]+/,
      );
    }

    // Bundled host has zero unbundled relative requires and no duplicate SivKit Entity module.
    const hostBundle = await fs.readFile(
      path.join(ROOT, "dist", "extension.cjs"),
      "utf8",
    );
    expect(hostBundle).not.toMatch(/require\(["']\.\//);
    const entityHeaders = hostBundle.match(/^\/\/ .*sivkit\/typescript\/src\/model\/Entity\.ts$/gm) ?? [];
    expect(entityHeaders).toHaveLength(1);

    // Manifest & lockfile metadata stay in sync.
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
    expect(pkg.license).toBe("GPL-3.0-only");
    expect(lock.packages[""].license).toBe(pkg.license);
  });

  it("rejects private, dev, sourcemap, and stray files in an isolated fixture", async () => {
    const cwd = await fs.mkdtemp(
      path.join(os.tmpdir(), "pamet-review-package-test-"),
    );
    try {
      await fs.copyFile(
        path.join(ROOT, ".vscodeignore"),
        path.join(cwd, ".vscodeignore"),
      );

      const expected = [
        "package.json",
        "README.md",
        "LICENSE",
        "dist/extension.cjs",
        "dist/onig.wasm",
        "dist/webview/index.html",
        "dist/webview/webview.js",
        "dist/webview/webview.css",
        "dist/webview/chunks/mermaid-chunk.js",
        "skills/guided-review/SKILL.md",
      ];
      const excluded = [
        "package-lock.json",
        "tsconfig.json",
        "private.txt",
        ".aws/credentials",
        ".vscode/settings.json",
        "src/host/extension.ts",
        "test/package.test.ts",
        "scripts/package.cjs",
        "node_modules/react/index.js",
        "dist/pamet-guided-review-0.1.0.vsix",
        "dist/extension.cjs.map",
        "dist/extension.d.ts",
        "dist/stray.js",
        "dist/webview/webview.js.map",
        "dist/webview/chunks/mermaid-chunk.js.map",
        "dist/webview/chunks/nested/secret.js",
        "dist/webview/private.json",
        "skills/private.txt",
        "skills/other/SKILL.md",
        "skills/guided-review/private.json",
        "skills/guided-review/notes.review.md",
        "skills/guided-review/notes.review.snapshot.json",
      ];

      for (const rel of [...expected, ...excluded]) {
        await fs.mkdir(path.dirname(path.join(cwd, rel)), { recursive: true });
        await fs.writeFile(path.join(cwd, rel), "fixture");
      }
      await fs.writeFile(
        path.join(cwd, "package.json"),
        JSON.stringify({
          name: "pamet-guided-review-fixture",
          version: "0.1.0",
          publisher: "misli-local",
          engines: { vscode: "^1.95.0" },
          main: "./dist/extension.cjs",
          activationEvents: ["onCommand:fixture.open"],
        }),
      );

      const files = await vsce.listFiles({ cwd, dependencies: false });
      expect(files.sort()).toEqual(expected.sort());
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});
