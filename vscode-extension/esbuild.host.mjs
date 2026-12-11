import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sivkitSrc = fs.realpathSync(
  path.resolve(__dirname, "../../sivkit/typescript/src"),
);

/** Resolves `sivkit/*` imports directly from the sibling TypeScript source tree. */
const sivkitPlugin = {
  name: "sivkit-source-alias",
  setup(build) {
    build.onResolve({ filter: /^sivkit\// }, (args) => {
      const sub = args.path.slice("sivkit/".length);
      const base = path.join(sivkitSrc, sub);
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { path: candidate };
        }
      }
      return { path: `${base}.ts` };
    });
  },
};

fs.mkdirSync(path.join(__dirname, "dist"), { recursive: true });

await esbuild.build({
  entryPoints: [path.join(__dirname, "src/host/extension.ts")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  mainFields: ["module", "main"],
  outfile: path.join(__dirname, "dist/extension.cjs"),
  sourcemap: true,
  external: ["vscode"],
  plugins: [sivkitPlugin],
  alias: {
    "@shared": path.join(__dirname, "src/shared"),
    "@host": path.join(__dirname, "src/host"),
  },
  loader: {
    ".wasm": "file",
  },
});

// Copy vscode-oniguruma WASM binary next to the host bundle for TextMate highlighting.
const wasmSrc = path.join(__dirname, "node_modules/vscode-oniguruma/release/onig.wasm");
if (fs.existsSync(wasmSrc)) {
  fs.copyFileSync(wasmSrc, path.join(__dirname, "dist/onig.wasm"));
}

console.log("Built host bundle -> dist/extension.cjs");
