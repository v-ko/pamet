import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const rootDir = __dirname;
const sivkitSrc = fs.realpathSync(
  path.resolve(rootDir, "../../sivkit/typescript/src"),
);
const chatUiSrc = fs.realpathSync(path.resolve(rootDir, "../../chat-ui/src"));
const pametWebSrc = path.resolve(rootDir, "../web-app/src");

export default defineConfig({
  root: path.resolve(rootDir, "src/webview"),
  base: "./",
  plugins: [react()],
  resolve: {
    alias: [
      { find: /^sivkit\/(.*)$/, replacement: `${sivkitSrc}/$1` },
      { find: "@misli/chat-ui/styles.css", replacement: `${chatUiSrc}/styles.css` },
      { find: "@misli/chat-ui", replacement: `${chatUiSrc}/index.ts` },
      { find: "katex", replacement: path.resolve(rootDir, "node_modules/katex") },
      { find: "marked", replacement: path.resolve(rootDir, "node_modules/marked") },
      { find: "mobx", replacement: path.resolve(rootDir, "node_modules/mobx") },
      { find: /^@pamet\/(.*)$/, replacement: `${pametWebSrc}/$1` },
      { find: /^@shared\/(.*)$/, replacement: `${path.resolve(rootDir, "src/shared")}/$1` },
      { find: /^@webview\/(.*)$/, replacement: `${path.resolve(rootDir, "src/webview")}/$1` },
    ],
    dedupe: ["react", "react-dom", "mobx", "mobx-react-lite", "marked"],
  },
  build: {
    outDir: path.resolve(rootDir, "dist/webview"),
    emptyOutDir: true,
    sourcemap: true,
    cssCodeSplit: false,
    rollupOptions: {
      input: path.resolve(rootDir, "src/webview/index.html"),
      output: {
        entryFileNames: "webview.js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: (assetInfo) => {
          if (assetInfo.name?.endsWith(".css")) return "webview.css";
          return "assets/[name]-[hash][extname]";
        },
      },
    },
  },
  server: {
    fs: {
      allow: [rootDir, sivkitSrc, chatUiSrc, pametWebSrc],
    },
  },
});
