#!/bin/bash
# Builds dist.noindex/Claude Codex Usage.app from the widget engine and card.
# The .noindex suffix keeps this launch copy out of Spotlight. The app you
# actually keep is the one it installs in ~/Applications.
set -euo pipefail
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"

./node_modules/.bin/esbuild app/bootstrap.jsx \
  --bundle \
  --format=iife \
  --platform=browser \
  --outfile=dist/build/app.js \
  --jsx=automatic

rm -rf "$root/dist/Claude Codex Usage.app" "$root/dist/.metadata_never_index"

app="$root/dist.noindex/Claude Codex Usage.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/widget"
cp app/Info.plist "$app/Contents/Info.plist"
cp app/AppIcon.icns "$app/Contents/Resources/AppIcon.icns"
cp app/index.html "$app/Contents/Resources/index.html"
cp dist/build/app.js "$app/Contents/Resources/app.js"
swiftc -O -parse-as-library -o "$app/Contents/MacOS/ClaudeCodexUsage" app/main.swift \
  -framework Cocoa -framework WebKit
rsync -a --exclude cache --exclude node_modules \
  widget/ "$app/Contents/Resources/widget/"
chmod +x "$app/Contents/Resources/widget/run.sh"
codesign --force --sign - "$app"
echo "Built $app"
