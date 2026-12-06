#!/usr/bin/env bash
# One-command local TestFlight build: build the notification extension, stage a
# clean nsh app root, run the iOS compliance preflight, sign/export the IPA, and
# verify the packaged bundle. All signing inputs stay outside the repository.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: bash scripts/build-ios-testflight.sh [options]

Required for a signed TestFlight IPA:
  --sign IDENTITY                  codesign identity (or PIPI_IOS_SIGN_IDENTITY)
  --app-profile FILE               App Store .mobileprovision for dev.pipi.app
  --nse-profile FILE               App Store .mobileprovision for dev.pipi.app.notifications
  --link-host HOST                 relay host serving AASA /pair and /join (repeatable)

Convenience equivalents:
  --profile FILE                   add either profile; repeatable
  PIPI_IOS_APP_PROFILE, PIPI_IOS_NSE_PROFILE, PIPI_IOS_LINK_HOSTS

Build layout and mode:
  --out DIR                        artifact dir (default .nsh/out-ios-testflight)
  --work DIR                       derived data dir (default .nsh/ios-testflight)
  --no-clean                       keep prior derived data
  --allow-custom-scheme-only       do not claim Universal Links for this build
  --unsigned                       build an unsigned .app for local inspection
  --allow-development-profiles     diagnose device profiles (not uploadable)
  --skip-identity-check            let nsh/codesign find the identity later
  --dry-run                        resolve arguments and print the plan only
USAGE
}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${PIPI_IOS_OUT_DIR:-$ROOT/.nsh/out-ios-testflight}"
WORK_DIR="${PIPI_IOS_WORK_DIR:-$ROOT/.nsh/ios-testflight}"
SIGN="${PIPI_IOS_SIGN_IDENTITY:-}"
PROFILES=()
LINK_HOSTS=()
ALLOW_NO_LINKS="${PIPI_IOS_ALLOW_CUSTOM_SCHEME_ONLY:-0}"
UNSIGNED=0
DRY_RUN=0
CLEAN=1
ALLOW_DEV_PROFILES=0
SKIP_IDENTITY=0

add_csv() {
  local value="$1"
  local item
  IFS=',' read -ra items <<< "$value"
  for item in "${items[@]}"; do
    item="${item#${item%%[![:space:]]*}}"
    item="${item%${item##*[![:space:]]}}"
    [[ -n "$item" ]] && LINK_HOSTS+=("$item")
  done
}

if [[ -n "${PIPI_IOS_LINK_HOSTS:-}" ]]; then add_csv "$PIPI_IOS_LINK_HOSTS"; fi
if [[ -n "${PIPI_IOS_APP_PROFILE:-}" ]]; then PROFILES+=("$PIPI_IOS_APP_PROFILE"); fi
if [[ -n "${PIPI_IOS_NSE_PROFILE:-}" ]]; then PROFILES+=("$PIPI_IOS_NSE_PROFILE"); fi

while (($#)); do
  case "$1" in
    --sign)
      [[ $# -ge 2 ]] || { echo "build-ios-testflight: --sign needs an identity" >&2; exit 2; }
      SIGN="$2"; shift ;;
    --profile)
      [[ $# -ge 2 ]] || { echo "build-ios-testflight: --profile needs a file" >&2; exit 2; }
      PROFILES+=("$2"); shift ;;
    --app-profile)
      [[ $# -ge 2 ]] || { echo "build-ios-testflight: --app-profile needs a file" >&2; exit 2; }
      PROFILES+=("$2"); shift ;;
    --nse-profile|--extension-profile)
      [[ $# -ge 2 ]] || { echo "build-ios-testflight: $1 needs a file" >&2; exit 2; }
      PROFILES+=("$2"); shift ;;
    --link-host)
      [[ $# -ge 2 ]] || { echo "build-ios-testflight: --link-host needs a host" >&2; exit 2; }
      add_csv "$2"; shift ;;
    --allow-custom-scheme-only) ALLOW_NO_LINKS=1 ;;
    --unsigned) UNSIGNED=1 ;;
    --out)
      [[ $# -ge 2 ]] || { echo "build-ios-testflight: --out needs a directory" >&2; exit 2; }
      OUT_DIR="$2"; shift ;;
    --work)
      [[ $# -ge 2 ]] || { echo "build-ios-testflight: --work needs a directory" >&2; exit 2; }
      WORK_DIR="$2"; shift ;;
    --no-clean) CLEAN=0 ;;
    --allow-development-profiles) ALLOW_DEV_PROFILES=1 ;;
    --skip-identity-check) SKIP_IDENTITY=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "build-ios-testflight: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if (( UNSIGNED )); then
  SIGN=""
else
  if [[ -z "$SIGN" ]]; then
    echo "build-ios-testflight: missing signing identity; pass --sign or PIPI_IOS_SIGN_IDENTITY" >&2
    exit 2
  fi
  if (( ${#PROFILES[@]} == 0 )); then
    echo "build-ios-testflight: missing provisioning profiles; pass --app-profile and --nse-profile" >&2
    exit 2
  fi
fi
if (( ALLOW_NO_LINKS )) && (( ${#LINK_HOSTS[@]} > 0 )); then
  echo "build-ios-testflight: --link-host and --allow-custom-scheme-only are mutually exclusive" >&2
  exit 2
fi

manifest_field() {
  node -e 'const fs=require("fs"); const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); console.log(m[process.argv[2]])' "$ROOT/nsh.json" "$1"
}
APP_NAME="$(manifest_field name)"
APP_ID="$(manifest_field id)"
APP_VERSION="$(manifest_field version)"
APP_BUILD="$(manifest_field build)"

if (( DRY_RUN )); then
  cat <<PLAN
build-ios-testflight dry run
  app:       $APP_ID $APP_VERSION ($APP_BUILD)
  unsigned:  $UNSIGNED
  sign:      ${SIGN:-<none>}
  profiles:  ${PROFILES[*]:-<none>}
  links:     ${LINK_HOSTS[*]:-<custom scheme only>}
  work:      $WORK_DIR
  out:       $OUT_DIR
  steps:     build-ios-nse -> stage nsh.json -> preflight -> nsh package -> verify bundle
PLAN
  exit 0
fi

if (( CLEAN )); then
  rm -rf "$WORK_DIR" "$OUT_DIR"
fi
mkdir -p "$WORK_DIR/nse-build" "$OUT_DIR"

# nsh.json expects the extension below ios/build; the staging tree links that
# path to this controlled derived-data directory, so the repository stays clean.
bash "$ROOT/scripts/build-ios-nse.sh" --device --out "$WORK_DIR/nse-build"

preflight_args=(--root "$ROOT" --stage "$WORK_DIR/app" --nse-build "$WORK_DIR/nse-build")
verify_args=(--root "$WORK_DIR/app")
if (( ${#LINK_HOSTS[@]} > 0 )); then
  for host in "${LINK_HOSTS[@]}"; do
    preflight_args+=(--link-host "$host")
  done
fi
if (( ALLOW_NO_LINKS )); then
  preflight_args+=(--allow-custom-scheme-only)
  verify_args+=(--allow-custom-scheme-only)
fi
if (( ${#PROFILES[@]} > 0 )); then
  for profile in "${PROFILES[@]}"; do
    preflight_args+=(--profile "$profile")
    verify_args+=(--profile "$profile")
  done
fi
if (( UNSIGNED )); then
  preflight_args+=(--unsigned)
  verify_args+=(--unsigned --no-signature-check)
else
  preflight_args+=(--sign "$SIGN")
fi
if (( SKIP_IDENTITY )); then preflight_args+=(--skip-identity-check); fi
if (( ALLOW_DEV_PROFILES )); then
  preflight_args+=(--allow-development-profiles)
  verify_args+=(--allow-development-profiles)
fi

node "$ROOT/scripts/ios-testflight-preflight.mjs" "${preflight_args[@]}"

package_args=(--target ios -o "$OUT_DIR")
if (( ! UNSIGNED )); then
  package_args+=(--sign "$SIGN")
  if (( ${#PROFILES[@]} > 0 )); then
    for profile in "${PROFILES[@]}"; do package_args+=(--profile "$profile"); done
  fi
fi
(
  cd "$WORK_DIR/app"
  nsh package . "${package_args[@]}"
)

if (( UNSIGNED )); then
  APP_BUNDLE="$OUT_DIR/$APP_NAME.app"
  node "$ROOT/scripts/ios-testflight-preflight.mjs" "${verify_args[@]}" --app "$APP_BUNDLE"
  echo "-> $APP_BUNDLE (unsigned; not for TestFlight)"
else
  IPA="$OUT_DIR/$APP_NAME.ipa"
  [[ -f "$IPA" ]] || { echo "build-ios-testflight: nsh did not produce $IPA" >&2; exit 1; }
  VERIFY_DIR="$WORK_DIR/verify"
  mkdir -p "$VERIFY_DIR"
  ditto -x -k "$IPA" "$VERIFY_DIR"
  APP_BUNDLE="$(find "$VERIFY_DIR/Payload" -maxdepth 1 -name '*.app' | head -n 1)"
  [[ -n "$APP_BUNDLE" ]] || { echo "build-ios-testflight: IPA has no .app payload" >&2; exit 1; }
  node "$ROOT/scripts/ios-testflight-preflight.mjs" "${verify_args[@]}" --app "$APP_BUNDLE"
  echo "-> $IPA"
fi
