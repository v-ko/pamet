# Pamet Mobile (Capacitor Android)

Thin Capacitor wrapper around `web-app/dist-phone` (built from `web-app/src/phone/`), mirroring Vii Phone's architecture.

## Development (browser)

```bash
# From pamet repo root:
npm run dev:phone
```

## Build & Android Sync

```bash
# Build desktop phone-link relay + desktop app (for Pamet Desktop):
npm run build:phone-link
npm run build:desktop

# Build mobile web bundle and sync into Capacitor Android:
cd phone-app
npm install
npx cap add android   # first time only
npm run sync          # builds web-app/dist-phone and syncs Android assets
npm run android       # deploys to connected device / emulator
```
