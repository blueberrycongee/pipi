#!/bin/sh
# Package pipi.app, sign it with a Developer ID identity (or ad hoc when none
# is configured), wrap it in a styled DMG, and optionally notarize and staple
# both the .app inside the DMG and the .dmg itself.
#
# Usage: ./scripts/package-mac.sh [--arch arm64|x64|x86_64]
set -e
cd "$(dirname "$0")/.."

RAW_ARCH="${PIPI_MACOS_ARCH:-$(uname -m)}"
while [ $# -gt 0 ]; do
  case "$1" in
    --arch)
      if [ $# -lt 2 ]; then
        echo "package-mac: missing value for --arch (expected arm64, x64, or x86_64)" >&2
        exit 1
      fi
      RAW_ARCH="$2"
      shift 2
      ;;
    --arch=*)
      RAW_ARCH="${1#--arch=}"
      shift
      ;;
    -h|--help)
      echo "usage: ./scripts/package-mac.sh [--arch arm64|x64|x86_64]"
      exit 0
      ;;
    *)
      echo "package-mac: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

case "$(printf '%s' "$RAW_ARCH" | tr '[:upper:]' '[:lower:]')" in
  arm64|aarch64)
    NODE_TARGET="darwin-arm64"
    NSH_ARCH="arm64"
    MCP_ARCH="arm64"
    MACHO_ARCH="arm64"
    UPDATE_PLATFORM="macos-aarch64"
    ;;
  x64|x86_64)
    NODE_TARGET="darwin-x64"
    NSH_ARCH="x86_64"
    MCP_ARCH="x86_64"
    MACHO_ARCH="x86_64"
    UPDATE_PLATFORM="macos-x86_64"
    ;;
  *)
    echo "package-mac: unsupported architecture '$RAW_ARCH' (expected arm64, x64, or x86_64)" >&2
    exit 1
    ;;
esac

OUT=.nsh/out
IDENTITY="${PIPI_RELEASE_SIGN_ID:-${PIPI_SIGN_ID:-}}"
if [ -z "$IDENTITY" ]; then
  IDENTITY=$(security find-identity -v -p codesigning 2>/dev/null | awk '/Developer ID Application:/ { print $2; exit }')
fi
NOTARY_PROFILE="${PIPI_NOTARY_PROFILE:-${APPLE_NOTARY_PROFILE:-}}"

node scripts/fetch-node-runtime.mjs --target "$NODE_TARGET"
nsh package . --target macos --arch "$NSH_ARCH"
node scripts/install-node-runtime.mjs --target "$NODE_TARGET" --required
node scripts/build-mcp-stdio.mjs --out "$OUT/pipi.app/Contents/Resources/nsh/runtime/pipi-mcp-stdio" --arch "$MCP_ARCH"
./scripts/stamp-macos-sdk.sh "$OUT/pipi.app"

for bin in \
  "$OUT/pipi.app/Contents/MacOS/pipi" \
  "$OUT/pipi.app/Contents/Resources/nsh/runtime/node" \
  "$OUT/pipi.app/Contents/Resources/nsh/runtime/pipi-mcp-stdio"
do
  actual_archs=$(lipo -archs "$bin" 2>/dev/null | tr -s ' ' | sed 's/^ //;s/ $//')
  if [ "$actual_archs" != "$MACHO_ARCH" ]; then
    echo "package-mac: Mach-O architecture mismatch for $bin: expected $MACHO_ARCH, got '${actual_archs:-unknown}'" >&2
    exit 1
  fi
done

if [ -n "$IDENTITY" ]; then
  codesign --force --sign "$IDENTITY" --options runtime --timestamp --entitlements scripts/node-runtime.entitlements "$OUT/pipi.app/Contents/Resources/nsh/runtime/node"
  codesign --verify --strict "$OUT/pipi.app/Contents/Resources/nsh/runtime/node"
  node scripts/install-node-runtime.mjs --sync-metadata "$OUT/pipi.app/Contents/Resources/nsh/runtime"
  codesign --force --sign "$IDENTITY" --options runtime --timestamp "$OUT/pipi.app/Contents/Resources/nsh/runtime/pipi-mcp-stdio"
  codesign --verify --strict "$OUT/pipi.app/Contents/Resources/nsh/runtime/pipi-mcp-stdio"
  # Inside-out: --deep here would strip Node's distinct JIT entitlements.
  codesign --force --sign "$IDENTITY" --options runtime --timestamp "$OUT/pipi.app"
  codesign --verify --deep --strict "$OUT/pipi.app"
else
  echo "package-mac: no Developer ID identity found; resealing with an ad hoc signature" >&2
  node scripts/install-node-runtime.mjs --sync-metadata "$OUT/pipi.app/Contents/Resources/nsh/runtime"
  codesign --force --sign - "$OUT/pipi.app/Contents/Resources/nsh/runtime/pipi-mcp-stdio"
  codesign --force --sign - "$OUT/pipi.app"
fi

if [ -n "$IDENTITY" ] && [ -n "$NOTARY_PROFILE" ]; then
  ditto -c -k --sequesterRsrc --keepParent "$OUT/pipi.app" "$OUT/pipi-app.zip"
  xcrun notarytool submit "$OUT/pipi-app.zip" --keychain-profile "$NOTARY_PROFILE" --wait
  rm -f "$OUT/pipi-app.zip"
  xcrun stapler staple "$OUT/pipi.app"
  xcrun stapler validate "$OUT/pipi.app"
fi

# Rebuild the update archive from the final signed (and stapled, when notarized)
# app bundle so it carries pipi-mcp-stdio, synced node-runtime.json, and valid
# signatures.
VERSION=$(node -p 'require("./nsh.json").version')
UPDATE_ARCHIVE="$OUT/pipi-${VERSION}-${UPDATE_PLATFORM}.tar.gz"
rm -f "$UPDATE_ARCHIVE"
tar -czf "$UPDATE_ARCHIVE" -C "$OUT" pipi.app
archive_entries=$(tar -tf "$UPDATE_ARCHIVE" | sed 's|^\./||')
printf '%s\n' "$archive_entries" | grep -qx 'pipi.app/Contents/Resources/nsh/runtime/node'
printf '%s\n' "$archive_entries" | grep -qx 'pipi.app/Contents/Resources/nsh/runtime/pipi-mcp-stdio'

./scripts/make-dmg.sh "$OUT/pipi.app" "$OUT/pipi.dmg"

if [ -n "$IDENTITY" ]; then
  codesign --force --sign "$IDENTITY" --timestamp "$OUT/pipi.dmg"
fi

if [ -n "$IDENTITY" ] && [ -n "$NOTARY_PROFILE" ]; then
  xcrun notarytool submit "$OUT/pipi.dmg" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$OUT/pipi.dmg"
  xcrun stapler validate "$OUT/pipi.dmg"
  spctl --assess -vv --type execute "$OUT/pipi.app"
  spctl --assess -vv --type install "$OUT/pipi.dmg"
  echo "-> $OUT/pipi.dmg ($MACHO_ARCH, signed + notarized + stapled)"
elif [ -n "$IDENTITY" ]; then
  echo "-> $OUT/pipi.dmg ($MACHO_ARCH, signed; set PIPI_NOTARY_PROFILE or APPLE_NOTARY_PROFILE to notarize)"
else
  echo "-> $OUT/pipi.dmg ($MACHO_ARCH, ad hoc signed)"
fi
