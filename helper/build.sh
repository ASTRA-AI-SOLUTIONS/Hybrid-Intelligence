#!/bin/bash
# Builds the audio + transcription helper. Skips the build when the binary is newer than its source.
set -euo pipefail
cd "$(dirname "$0")"

if [[ -x aside-audio && aside-audio -nt main.swift && aside-audio -nt Info.plist ]]; then
  exit 0
fi

echo "Building aside-audio…"
swiftc -O -swift-version 5 main.swift -o aside-audio \
  -framework ScreenCaptureKit -framework Speech -framework AVFoundation -framework CoreMedia \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist
codesign --force --sign - aside-audio
echo "Built helper/aside-audio"
