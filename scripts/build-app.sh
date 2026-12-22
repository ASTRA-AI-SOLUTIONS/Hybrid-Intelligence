#!/bin/bash
# Installs Aside.
#
#   1. Copies the app's code to ~/Library/Application Support/Aside/app   (every run)
#   2. Builds dist/Aside-darwin-<arch>/Aside.app, a small fixed launcher     (only when it must change)
#
# The launcher is deliberately left untouched between updates: macOS ties the Screen Recording and
# Microphone permissions to the exact signed app, so re-signing it would make macOS forget them.
set -euo pipefail
cd "$(dirname "$0")/.."

bash helper/build.sh

CODE="$HOME/Library/Application Support/Aside/app"
mkdir -p "$CODE/helper" "$CODE/node_modules"
rsync -a --delete main renderer "$CODE/"
rsync -a --delete node_modules/marked node_modules/dompurify "$CODE/node_modules/"
cp package.json "$CODE/package.json"
cp helper/aside-audio "$CODE/helper/aside-audio"
echo "Code installed in $CODE"

ARCH="$(uname -m)"; [[ "$ARCH" == "x86_64" ]] && ARCH="x64"
APP="dist/Aside-darwin-$ARCH/Aside.app"
ELECTRON_VERSION="$(node -p "require('./node_modules/electron/package.json').version")"
STAMP="$(cat shell/stub.js shell/package.json build/Info.extend.plist | shasum | cut -d' ' -f1)-$ELECTRON_VERSION"

if [[ -d "$APP" && -f "$APP/Contents/Resources/aside-shell-stamp" && "$(cat "$APP/Contents/Resources/aside-shell-stamp")" == "$STAMP" && "${1:-}" != "--force" ]]; then
  echo "Launcher unchanged: $APP (permissions are kept)"
  exit 0
fi

npx electron-packager shell Aside \
  --platform=darwin --arch="$ARCH" --electron-version="$ELECTRON_VERSION" \
  --out=dist --overwrite \
  --app-bundle-id=local.aside.app \
  --extend-info=build/Info.extend.plist
echo "$STAMP" > "$APP/Contents/Resources/aside-shell-stamp"
# Local (ad-hoc) signature: enough for macOS to run it and remember its permissions on this Mac.
codesign --force --deep --sign - "$APP"
codesign --verify --deep "$APP"
echo
echo "Built a new launcher: $APP"
echo "macOS will ask for the Screen Recording and Microphone permissions once more."
