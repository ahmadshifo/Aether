#!/usr/bin/env bash
# Run on a Mac after npm ci. The resulting device IPA must be signed on installation.
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  echo 'This script needs macOS and Xcode (the GitHub workflow supplies them).' >&2
  exit 1
fi
cd "$(dirname "$0")/.."
root="$PWD"
out="$root/.runtime/ios-sideload"
mkdir -p "$out"
if [[ -e "$out/Payload" || -e "$out/Aether-development-unsigned.ipa" ]]; then
  echo 'Build output already exists. Use a fresh checkout/output directory.' >&2
  exit 1
fi

xcodebuild -version
node --version
pod --version
# Run the same C++ sampler that the ARKit capture controller compiles into the app.
xcrun --sdk macosx clang++ -std=c++17 -Wall -Wextra -Werror \
  modules/aether-depth/ios/tests/DepthSamplesTest.cpp -o "$out/depth-samples-test"
"$out/depth-samples-test"
xcrun swiftc modules/aether-audio/ios/VoiceWav.swift modules/aether-audio/ios/VoicePlayback.swift modules/aether-audio/ios/tests/VoiceWavTests.swift -o "$out/voice-wav-test"
"$out/voice-wav-test"
# Reproduce deferred hardware notifications after an engine is retired. Keep the
# helper in strict Swift concurrency mode so callback payloads stay off the queue.
xcrun swiftc -swift-version 6 -warnings-as-errors modules/aether-audio/ios/AudioConfigurationMonitor.swift modules/aether-audio/ios/tests/AudioConfigurationTests.swift -o "$out/audio-notification-test"
"$out/audio-notification-test"
node scripts/expo.mjs prebuild --platform ios --no-install

# These overrides belong only to this development binary. The regular app config
# stays HTTPS-first. Camera's microphonePermission:false removes the microphone
# usage key during prebuild even though speech recognition needs it.
python3 - <<'PY'
from pathlib import Path
import plistlib

info = Path('ios/Aether/Info.plist')
with info.open('rb') as stream:
    data = plistlib.load(stream)
data['NSMicrophoneUsageDescription'] = 'Aether listens to spoken questions and, if enabled, for Hey Aether while the app is open.'
data['NSSpeechRecognitionUsageDescription'] = 'Aether uses system speech recognition to transcribe your questions.'
data['NSLocalNetworkUsageDescription'] = 'Aether connects to the app server and camera stream on your local network.'
# IP-based Metro and the private-LAN HTTP server need this in the dev binary.
# App endpoint validation still restricts user-configured HTTP origins to private hosts.
data['NSAppTransportSecurity'] = {'NSAllowsArbitraryLoads': True}
with info.open('wb') as stream:
    plistlib.dump(data, stream)
PY

(cd ios && pod install)
# Debug includes expo-dev-client and connects to Metro on the Windows laptop.
# Build for iphoneos/arm64, never the simulator; Sideloadly signs the app/frameworks.
xcodebuild \
  -workspace ios/Aether.xcworkspace \
  -scheme Aether \
  -configuration Debug \
  -sdk iphoneos \
  -destination 'generic/platform=iOS' \
  -derivedDataPath "$out/DerivedData" \
  -jobs 2 \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY= \
  DEVELOPMENT_TEAM= \
  ARCHS=arm64 \
  ONLY_ACTIVE_ARCH=YES \
  COMPILER_INDEX_STORE_ENABLE=NO \
  build 2>&1 | tee "$out/xcodebuild.log"

app="$out/DerivedData/Build/Products/Debug-iphoneos/Aether.app"
test -d "$app"
python3 - "$app" <<'PY'
import plistlib
import re
import subprocess
import sys
from pathlib import Path

app = Path(sys.argv[1])
with (app / 'Info.plist').open('rb') as stream:
    info = plistlib.load(stream)
assert 'iPhoneOS' in info['CFBundleSupportedPlatforms'], 'Not a physical-device build'
assert info.get('NSMicrophoneUsageDescription'), 'Microphone permission text missing'
assert info.get('NSSpeechRecognitionUsageDescription'), 'Speech permission text missing'
arch = subprocess.check_output(['lipo', '-archs', str(app / info['CFBundleExecutable'])], text=True)
assert 'arm64' in arch.split(), f'Wrong device architecture: {arch}'
# Recent Xcode Debug builds put the application code in Aether.debug.dylib.
# A stripped symbol table can omit class names; Objective-C class metadata remains.
def contains_depth_module(binary):
    symbols = subprocess.run(['xcrun', 'nm', '-U', '-j', str(binary)], capture_output=True).stdout
    if b'_OBJC_CLASS_$_AetherDepth' in symbols.splitlines():
        return True
    metadata = subprocess.run(['xcrun', 'otool', '-ov', str(binary)], capture_output=True).stdout
    return re.search(rb'^[ \t]*name[ \t]+0x[0-9a-fA-F]+[^\r\n]*[ \t]AetherDepth[ \t]*$',
                     metadata, re.MULTILINE) is not None

images = [*app.glob('*.debug.dylib'), app / info['CFBundleExecutable']]
assert any(contains_depth_module(image) for image in images), 'AetherDepth native class missing from the device build'
print(f"Device app: {info['CFBundleIdentifier']}; architecture: {arch.strip()}; AetherDepth linked.")
PY
mkdir "$out/Payload"
ditto "$app" "$out/Payload/Aether.app"
ditto -c -k --keepParent "$out/Payload" "$out/Aether-development-unsigned.ipa"
(cd "$out" && shasum -a 256 Aether-development-unsigned.ipa > SHA256SUMS)
cat > "$out/INSTALL.txt" <<'TXT'
Aether iPhone development build (UNSIGNED)

1. Extract the artifact ZIP. Install Sideloadly from https://sideloadly.io/ on Windows.
2. Connect the unlocked iPhone by USB and approve Trust This Computer on the phone.
3. Open the IPA in Sideloadly. Sign in with your own Apple ID there and install.
   Apple credentials belong in Sideloadly/Apple prompts, never GitHub or chat.
4. Trust the developer under iPhone Settings > General > VPN & Device Management.
   Enable Developer Mode under Settings > Privacy & Security if requested; restart.
5. In mobile/native on the laptop run: npm run start:dev
   Stop an older Metro using port 8083 first; keep the laptop and phone on the same Wi-Fi.
6. Open Aether and connect to the development server shown by Metro.
   The app's Connection screen still needs the laptop's server/media addresses.
   The shared MySQL-backed account service uses port 8002.
   Only select a backend that you intentionally started; accounts are separate.

A free Apple ID normally needs re-signing every 7 days and allows 3 sideloaded apps.
This is a Debug development client, not a standalone production or App Store build.
Compilation does not verify installation, speech recognition, or camera streaming.
This binary permits local HTTP for development; app endpoint validation still applies.
TXT
echo "Unsigned IPA ready: $out/Aether-development-unsigned.ipa"
