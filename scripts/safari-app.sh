#!/usr/bin/env bash
# Wrap dist/safari-mv2 in the macOS app Safari needs, and build it for local testing.
#   npm run build:safari        (builds the extension first, then runs this)
#
# Output: dist/safari/Live Limiter.app. Open it once, then in Safari: Settings > Advanced > "Show
# features for web developers", Develop > "Allow Unsigned Extensions" (resets every time Safari
# quits), Settings > Extensions > Live Limiter, and allow it on all websites.
#
# The app is signed ad hoc (no Apple developer account): fine for this Mac, not for anyone else.
# Shipping it means a developer account, a real signing identity and App Store review.
set -euo pipefail
cd "$(dirname "$0")/.."

EXT=dist/safari-mv2
PROJ=dist/safari-xcode
OUT=dist/safari
NAME="Live Limiter"
# Bundle id: change before signing with a real team. Nothing here is registered anywhere.
BUNDLE_ID="invalid.live-limiter.LiveLimiter"

[ -f "$EXT/manifest.json" ] || { echo "build the extension first: npx wxt build -b safari" >&2; exit 1; }

rm -rf "$PROJ"
xcrun safari-web-extension-converter "$EXT" \
  --project-location "$PROJ" --app-name "$NAME" --bundle-identifier "$BUNDLE_ID" \
  --macos-only --swift --copy-resources --no-open --no-prompt --force

xcodebuild -quiet \
  -project "$PROJ/$NAME/$NAME.xcodeproj" \
  -scheme "$NAME" \
  -configuration Release \
  -derivedDataPath "$PROJ/build" \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= \
  build

rm -rf "$OUT" && mkdir -p "$OUT"
cp -R "$PROJ/build/Build/Products/Release/$NAME.app" "$OUT/"
echo "built $OUT/$NAME.app"
