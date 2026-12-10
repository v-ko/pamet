import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import * as path from 'path';
import * as fs from 'fs';

// https://vitejs.dev/config/
// Support multiple build modes: 'web' (default), 'desktop', 'phone', 'phone-link'
const buildMode = process.env.BUILD_MODE || 'web';
const isDesktop = buildMode === 'desktop';
const isPhone = buildMode === 'phone';
const isPhoneLink = buildMode === 'phone-link';

// Auto-detect local sivkit source for tandem development.
// Falls back to the npm package if the sibling repo isn't present.
const sivkitLocalPath = path.resolve(__dirname, '../sivkit/typescript/src');
const sivkitDev = fs.existsSync(sivkitLocalPath);

const modeRoot = isPhone
  ? path.resolve(__dirname, 'web-app/src/phone')
  : isPhoneLink
    ? path.resolve(__dirname, 'web-app/src/phone-link')
    : path.resolve(__dirname, 'web-app/src');

const modeOutDir = isDesktop
  ? path.resolve(__dirname, 'server/pamet/desktop_app/_web_app_dist')
  : isPhoneLink
    ? path.resolve(__dirname, 'server/pamet/desktop_app/_phone_link_dist')
    : isPhone
      ? path.resolve(__dirname, 'web-app/dist-phone')
      : path.resolve(__dirname, 'web-app/dist');

const modeInput = isPhone
  ? path.resolve(__dirname, 'web-app/src/phone/index.html')
  : isPhoneLink
    ? path.resolve(__dirname, 'web-app/src/phone-link/index.html')
    : path.resolve(__dirname, 'web-app/src/index.html');

export default defineConfig({
  root: modeRoot,
  base: isPhone || isPhoneLink ? './' : '/',
  publicDir: isPhone || isPhoneLink ? false : path.resolve(__dirname, 'web-app/public'),
  build: {
    // 'web' build → web-app/dist (served by the standalone web deployment)
    // 'desktop' build → server/pamet/desktop_app/_web_app_dist (inside Python wheel)
    // 'phone-link' build → server/pamet/desktop_app/_phone_link_dist (headless WebRTC relay)
    // 'phone' build → web-app/dist-phone (bundled into Android app via phone-app/android/)
    outDir: modeOutDir,
    sourcemap: true,
    emptyOutDir: true,
    rollupOptions: {
      input: modeInput,
    }
  },
  worker: {
    // Module workers (SharedWorker / ServiceWorker constructed via
    // `new URL(..., import.meta.url)`) need ES output to support
    // code-splitting their dep graph.
    format: 'es',
  },
  plugins: [
    react(),
  ],
  server: {
    port: 3010,
    // Allow Vite to serve the lib files from the sibling dir
    ...(sivkitDev ? { fs: { allow: [path.resolve(__dirname, '..')] } } : {}),
  },
  resolve: {
    alias: {
      ...(sivkitDev ? { 'sivkit': sivkitLocalPath } : {}),
      '@': path.resolve(__dirname, './web-app/src'),
    },
  },
  define: {
    'import.meta.env.BUILD_MODE': JSON.stringify(buildMode),
  }
})
