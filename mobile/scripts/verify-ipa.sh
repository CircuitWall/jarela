#!/usr/bin/env bash
# Checks that an .ipa has the structure AltStore needs and nothing a free Apple account cannot sign.
#
#   scripts/verify-ipa.sh build/Jarela.ipa
set -euo pipefail

ipa="${1:-build/Jarela.ipa}"
[ -f "$ipa" ] || { echo "verify-ipa: $ipa not found" >&2; exit 2; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
unzip -q "$ipa" -d "$work"

fail() { echo "verify-ipa: FAIL: $*" >&2; exit 1; }

apps=("$work"/Payload/*.app)
[ "${#apps[@]}" -eq 1 ] && [ -d "${apps[0]}" ] || fail "expected exactly one Payload/<name>.app"
app="${apps[0]}"
plist="$app/Info.plist"
[ -f "$plist" ] || fail "no Info.plist in the app bundle"

read_key() { /usr/libexec/PlistBuddy -c "Print :$1" "$plist" 2>/dev/null || true; }

executable="$(read_key CFBundleExecutable)"
[ -n "$executable" ] && [ -f "$app/$executable" ] || fail "CFBundleExecutable '$executable' is missing"
[ -n "$(read_key CFBundleIdentifier)" ] || fail "CFBundleIdentifier is empty"
[ "$(read_key CFBundlePackageType)" = "APPL" ] || fail "CFBundlePackageType is not APPL"
[ "$(read_key MinimumOSVersion)" = "17.0" ] || fail "MinimumOSVersion is '$(read_key MinimumOSVersion)', expected 17.0"
[ "$(read_key DTPlatformName)" = "iphoneos" ] || fail "DTPlatformName is '$(read_key DTPlatformName)': this is not a device build"
lipo -archs "$app/$executable" | grep -qw arm64 || fail "executable has no arm64 slice"

# Things a free account cannot sign, or that AltStore would have to strip.
[ ! -e "$app/embedded.mobileprovision" ] || fail "embedded.mobileprovision present"
[ ! -e "$app/_CodeSignature" ] || fail "_CodeSignature present: the build was signed"
[ ! -d "$app/PlugIns" ] && [ ! -d "$app/Extensions" ] || fail "app extensions need their own App IDs"
if codesign -d --entitlements - "$app" >/dev/null 2>&1; then
  entitlements="$(codesign -d --entitlements - --xml "$app" 2>/dev/null || true)"
  [ -z "$entitlements" ] || fail "entitlements are embedded: $entitlements"
fi
for key in aps-environment com.apple.security.application-groups com.apple.developer.associated-domains; do
  if strings -a "$app/$executable" | grep -q "$key"; then fail "executable references the paid capability $key"; fi
done

echo "verify-ipa: OK  $(basename "$app")  id=$(read_key CFBundleIdentifier)  version=$(read_key CFBundleShortVersionString)  min-os=$(read_key MinimumOSVersion)"
