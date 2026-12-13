import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

const rootDir = __dirname;
const sivkitSrc = fs.realpathSync(
  path.resolve(rootDir, "../../sivkit/typescript/src"),
);
const chatUiSrc = fs.realpathSync(path.resolve(rootDir, "../../chat-ui/src"));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^sivkit\/(.*)$/, replacement: `${sivkitSrc}/$1` },
      { find: "@misli/chat-ui/styles.css", replacement: `${chatUiSrc}/styles.css` },
      { find: "@misli/chat-ui", replacement: `${chatUiSrc}/index.ts` },
      { find: "katex", replacement: path.resolve(rootDir, "node_modules/katex") },
      { find: "marked", replacement: path.resolve(rootDir, "node_modules/marked") },
      { find: "mobx", replacement: path.resolve(rootDir, "node_modules/mobx") },
      { find: /^@shared\/(.*)$/, replacement: `${path.resolve(rootDir, "src/shared")}/$1` },
      { find: /^@host\/(.*)$/, replacement: `${path.resolve(rootDir, "src/host")}/$1` },
      { find: /^@webview\/(.*)$/, replacement: `${path.resolve(rootDir, "src/webview")}/$1` },
    ],
    dedupe: ["react", "react-dom", "mobx", "mobx-react-lite"],
  },
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    environment: "node",
    testTimeout: 20000,
  },
});
