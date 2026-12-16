# Jarela iOS client. macOS with Xcode only.
.PHONY: test build ipa verify-ipa fixtures clean

# Logic tests for JarelaKit: no simulator needed.
test:
	cd JarelaKit && swift test

# Compile the app for the simulator, unsigned.
build:
	xcodebuild build -project Jarela.xcodeproj -scheme Jarela \
	  -destination 'generic/platform=iOS Simulator' -derivedDataPath build/DerivedData \
	  CODE_SIGNING_ALLOWED=NO

# Unsigned device .ipa for AltStore: build/Jarela.ipa
ipa:
	./scripts/build-ipa.sh

verify-ipa:
	./scripts/verify-ipa.sh build/Jarela.ipa

# Regenerate the Swift test fixtures from the real route handlers (run from the repo root's node_modules).
fixtures:
	cd .. && npx vitest run --config mobile/scripts/vitest.capture.config.mts

clean:
	rm -rf build JarelaKit/.build
