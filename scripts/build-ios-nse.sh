#!/usr/bin/env bash
# Reproducibly compile pipi's encrypted-push Notification Service Extension and
# package it as the `.appex` bundles named by `ios.extensions` in `nsh.json`.
# No Xcode project is involved: the extension is one Swift source file plus a
# generated Info.plist, which keeps the inputs auditable and deterministic.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: bash scripts/build-ios-nse.sh [--device] [--simulator] [--out DIR] [--sign IDENTITY]

Builds ios/NotificationServiceExtension/NotificationService.swift into:
  ios/build/NotificationServiceExtension.appex            (--device)
  ios/build/NotificationServiceExtension.simulator.appex  (--simulator)

With neither platform flag, both are built when their SDKs are installed.
`--sign` is optional; unsigned bundles are still useful for simulator packaging
and for `nsh package --target ios` to sign inside-out with provisioning.
USAGE
}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$ROOT/ios/NotificationServiceExtension/NotificationService.swift"
OUT_DIR="$ROOT/ios/build"
WANT_DEVICE=0
WANT_SIMULATOR=0
SIGN_IDENTITY=""

while (($#)); do
  case "$1" in
    --device) WANT_DEVICE=1 ;;
    --simulator) WANT_SIMULATOR=1 ;;
    --out)
      [[ $# -ge 2 ]] || { echo "build-ios-nse: --out needs a directory" >&2; exit 2; }
      OUT_DIR="$2"
      shift
      ;;
    --sign)
      [[ $# -ge 2 ]] || { echo "build-ios-nse: --sign needs an identity" >&2; exit 2; }
      SIGN_IDENTITY="$2"
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "build-ios-nse: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [[ ! -f "$SOURCE" ]]; then
  echo "build-ios-nse: missing $SOURCE" >&2
  exit 1
fi
if (( ! WANT_DEVICE && ! WANT_SIMULATOR )); then
  WANT_DEVICE=1
  WANT_SIMULATOR=1
fi
mkdir -p "$OUT_DIR"

sdk_path() {
  xcrun --sdk "$1" --show-sdk-path 2>/dev/null || return 1
}

write_info_plist() {
  local destination="$1"
  cat > "$destination" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>NotificationService</string>
  <key>CFBundleIdentifier</key><string>dev.pipi.app.notifications</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>NotificationService</string>
  <key>CFBundlePackageType</key><string>XPC!</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>MinimumOSVersion</key><string>15.0</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key><string>com.apple.usernotifications.service</string>
    <key>NSExtensionPrincipalClass</key><string>NotificationService</string>
  </dict>
</dict>
</plist>
PLIST
}

write_entitlements() {
  local destination="$1"
  cat > "$destination" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.application-groups</key>
  <array><string>group.dev.pipi.app</string></array>
</dict>
</plist>
PLIST
}

build_one() {
  local kind="$1" sdk="$2" target="$3" appex="$4"
  if ! sdk_path "$sdk" >/dev/null; then
    echo "build-ios-nse: $sdk SDK is not installed; skipping $kind" >&2
    return 0
  fi
  local staging="$OUT_DIR/.stage-$kind"
  rm -rf "$staging" "$appex"
  mkdir -p "$staging" "$appex"

  # `-parse-as-library` is deliberate: the extension's entry point is Foundation's
  # NSExtensionMain, which instantiates the NSExtensionPrincipalClass named in
  # Info.plist, not a Swift top-level main.
  xcrun --sdk "$sdk" swiftc \
    -parse-as-library \
    -emit-executable \
    -application-extension \
    -module-name NotificationService \
    -target "$target" \
    -sdk "$(sdk_path "$sdk")" \
    -O \
    -whole-module-optimization \
    -Xlinker -e -Xlinker _NSExtensionMain \
    -framework Foundation \
    -framework UserNotifications \
    -framework CryptoKit \
    -framework Security \
    -o "$appex/NotificationService" \
    "$SOURCE"
  chmod 755 "$appex/NotificationService"
  local macho_type
  macho_type="$(file -b "$appex/NotificationService")"
  if [[ "$macho_type" != *"Mach-O 64-bit executable arm64"* ]]; then
    echo "build-ios-nse: expected executable arm64, got: $macho_type" >&2
    return 1
  fi
  write_info_plist "$appex/Info.plist"
  write_entitlements "$staging/entitlements.plist"

  if [[ -n "$SIGN_IDENTITY" ]]; then
    codesign --force --sign "$SIGN_IDENTITY" --entitlements "$staging/entitlements.plist" "$appex"
  elif [[ "$kind" == "simulator" ]]; then
    codesign --force --sign - "$appex" >/dev/null 2>&1 || true
  fi
  rm -rf "$staging"
  echo "built $appex"
}

if (( WANT_DEVICE )); then
  build_one device iphoneos arm64-apple-ios15.0 "$OUT_DIR/NotificationServiceExtension.appex"
fi
if (( WANT_SIMULATOR )); then
  build_one simulator iphonesimulator arm64-apple-ios15.0-simulator "$OUT_DIR/NotificationServiceExtension.simulator.appex"
fi
