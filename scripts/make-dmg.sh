#!/bin/sh
# Build the styled pipi.dmg around an already-signed .app: staging folder with
# the brand background and an Applications symlink, Finder window layout on a
# read-write image, then a compressed read-only UDZO. Signing, notarization
# and stapling are the caller's job.
#
#   scripts/make-dmg.sh <path/to.app> <output.dmg>
set -e

APP="$1"
DMG="$2"
case "$APP" in /*) ;; *) APP="$PWD/$APP";; esac
case "$DMG" in /*) ;; *) DMG="$PWD/$DMG";; esac
cd "$(dirname "$0")/.."
OUT=.nsh/out
RW_DMG="$OUT/pipi-rw.dmg"
MOUNT_DIR=""

cleanup() {
  if [ -n "$MOUNT_DIR" ] && [ -d "$MOUNT_DIR" ]; then
    hdiutil detach "$MOUNT_DIR" -force >/dev/null 2>&1 || true
  fi
  rm -rf "$OUT/dmg-staging" "$RW_DMG"
}
trap cleanup EXIT

if [ ! -d "$APP" ]; then
  echo "make-dmg: no such app bundle: $APP" >&2
  exit 1
fi

if [ ! -f assets/brand/dmg-background.png ] || [ ! -f assets/brand/dmg-background@2x.png ]; then
  node scripts/render-brand.mjs
fi

# Unmount any stale /Volumes/pipi before building a new DMG.
if [ -d /Volumes/pipi ]; then
  hdiutil detach /Volumes/pipi -force >/dev/null 2>&1 || true
fi

rm -rf "$OUT/dmg-staging" "$RW_DMG" "$DMG"
mkdir -p "$OUT/dmg-staging/.background"
ditto "$APP" "$OUT/dmg-staging/$(basename "$APP")"
ln -s /Applications "$OUT/dmg-staging/Applications"
tiffutil -cathidpicheck assets/brand/dmg-background.png assets/brand/dmg-background@2x.png \
  -out "$OUT/dmg-staging/.background/background.tiff" >/dev/null

sync
created=""
for attempt in 1 2 3 4 5; do
  if [ -d /Volumes/pipi ]; then
    hdiutil detach /Volumes/pipi -force >/dev/null 2>&1 || true
  fi
  rm -f "$RW_DMG"
  if hdiutil create -volname pipi -srcfolder "$OUT/dmg-staging" -ov -format UDRW "$RW_DMG"; then
    created=1
    break
  fi
  echo "make-dmg: hdiutil create failed (attempt $attempt/5), retrying..." >&2
  sleep $((attempt * 2))
done
[ -n "$created" ]
rm -rf "$OUT/dmg-staging"

MOUNT_DIR=$(hdiutil attach -readwrite -noverify -noautoopen "$RW_DMG" | awk '/\/Volumes\// {print substr($0, index($0, "/Volumes/"))}')
if ! osascript <<EOF 2>/dev/null
tell application "Finder"
  tell disk "pipi"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {200, 160, 860, 608}
    set viewOptions to the icon view options of container window
    set arrangement of viewOptions to not arranged
    set icon size of viewOptions to 104
    set text size of viewOptions to 13
    set background picture of viewOptions to file ".background:background.tiff"
    set position of item "pipi.app" of container window to {162, 204}
    set position of item "Applications" of container window to {468, 206}
    close
    open
    update without registering applications
    delay 1
    close
  end tell
end tell
EOF
then
  echo "make-dmg: Finder window layout skipped (headless session)" >&2
fi
chflags hidden "$MOUNT_DIR/.background" 2>/dev/null || true
rm -rf "$MOUNT_DIR/.fseventsd" 2>/dev/null || true
sync
detached=""
for _ in 1 2 3 4 5; do
  if hdiutil detach "$MOUNT_DIR" -force; then
    detached=1
    break
  fi
  sleep 2
done
[ -n "$detached" ]
MOUNT_DIR=""
converted=""
for attempt in 1 2 3 4 5; do
  rm -f "$DMG"
  if hdiutil convert "$RW_DMG" -format UDZO -imagekey zlib-level=9 -ov -o "$DMG"; then
    converted=1
    break
  fi
  echo "make-dmg: hdiutil convert failed (attempt $attempt/5), retrying..." >&2
  sleep $((attempt * 2))
done
[ -n "$converted" ]
rm -f "$RW_DMG"
