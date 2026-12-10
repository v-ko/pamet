# Pamet Mobile (Android via `sivkit-webview`)

Lean native Kotlin Android WebView host (`SivkitWebActivity` from `../../../sivkit/android`) serving `web-app/dist-phone` (built from `web-app/src/phone/`) via Gradle's `SyncPhoneWebAssetsTask`, matching Vii Phone's architecture.

## Development (browser)

```bash
# From pamet repo root:
npm run dev:phone
```

## Build & Android Install

```bash
# Build desktop phone-link relay + desktop app (for Pamet Desktop):
npm run build:desktop

# Build mobile web bundle and install debug APK onto a connected Android device:
npm run build:phone
cd phone-app/android
./gradlew installDebug
```

Or use the workspace installer script from `/sync/projects/misli`:

```bash
python3 /sync/projects/misli/pamet-phone-install.py              # build + adb install
python3 /sync/projects/misli/pamet-phone-install.py --build-only # build APK only
```
