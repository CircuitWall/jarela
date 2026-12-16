#!/usr/bin/env bash
# Builds an UNSIGNED Jarela.ipa for sideloading with AltStore (or any tool that re-signs).
#
#   make -C mobile ipa        ->  mobile/build/Jarela.ipa
#
# No team, no certificate and no provisioning profile are involved: AltStore signs the
# app with your own Apple ID when you install it. Xcode itself is only used to compile.
set -euo pipefail

cd "$(dirname "$0")/.."
build=build
archive="$build/Jarela.xcarchive"
ipa="$build/Jarela.ipa"

rm -rf "$archive" "$build/ipa" "$ipa"

xcodebuild archive \
  -project Jarela.xcodeproj \
  -scheme Jarela \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "$archive" \
  -derivedDataPath "$build/DerivedData" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  DEVELOPMENT_TEAM=""

app="$archive/Products/Applications/Jarela.app"
if [ ! -d "$app" ]; then
  echo "build-ipa: archive did not produce $app" >&2
  exit 1
fi

mkdir -p "$build/ipa/Payload"
cp -R "$app" "$build/ipa/Payload/"
# An .ipa is a zip with Payload/<name>.app at the top level. -y keeps symlinks, -X drops extra file attributes.
(cd "$build/ipa" && zip -qryX "../Jarela.ipa" Payload)

./scripts/verify-ipa.sh "$ipa"
echo "build-ipa: $ipa"
