#!/usr/bin/env bash
# Builds the macOS desktop installers (Apple silicon + Intel) on this Mac and attaches them to a GitHub release.
#   scripts/release-macos.sh [tag]      tag defaults to v<version in tauri.conf.json>
#   scripts/release-macos.sh --ios      also build an unsigned iOS .ipa (for sideloading, see below)
#   scripts/release-macos.sh --no-intel | --no-arm     skip one desktop architecture
#   scripts/release-macos.sh --dry-run  build and list the files, but upload nothing
# Run it after scripts/release.sh has created the draft release for the same tag (if there is none, a draft is created).
# Needs: macOS, Xcode command line tools, rustup, Node, gh (logged in), apps/desktop/.env (and apps/mobile/.env,
# Flutter, Xcode and CocoaPods for --ios).
# Variables below can also go in .env.release at the repo root (gitignored; see .env.release.example).
# Signing: with a Developer ID the apps and DMGs are signed, notarized and stapled, so they open without a Gatekeeper warning. Set
#   APPLE_SIGNING_IDENTITY="Developer ID Application: <name> (<TEAM ID>)"   (the certificate, in the keychain)
#   and either APPLE_ID + APPLE_PASSWORD (an app-specific password) + APPLE_TEAM_ID,
#   or APPLE_API_KEY + APPLE_API_ISSUER + APPLE_API_KEY_PATH (an App Store Connect API key's .p8).
# Tauri reads these itself to sign and notarize the app; this script then notarizes and staples each DMG, which
# Tauri only signs. If the DMG step fails with "AppleEvent timed out", allow your terminal to control Finder
# (System Settings → Privacy & Security → Automation), or run with CI=true to skip arranging the DMG window.
# Without a Developer ID the builds are ad-hoc signed (tauri.conf.json signingIdentity "-") and users
# get the Gatekeeper "Open Anyway" step described in the README. The Intel build is cross-compiled with the Rust target
# x86_64-apple-darwin (Xcode builds both architectures); to run it here you would need Rosetta.
# The iOS .ipa is unsigned: it installs only through a sideloading tool (AltStore, Sideloadly) that re-signs it with a
# free Apple ID (re-sign every 7 days). For TestFlight and the App Store use scripts/release-appstore.sh instead.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/release-env.sh
root=$PWD

[ "$(uname -s)" = Darwin ] || { echo "This script must run on macOS." >&2; exit 1; }

arm=1 intel=1 ios=0 dry=0 tag=""
for a in "$@"; do
  case "$a" in
    --no-arm) arm=0 ;;
    --no-intel) intel=0 ;;
    --ios) ios=1 ;;
    --dry-run) dry=1 ;;
    -*) echo "Unknown option $a" >&2; exit 1 ;;
    *) tag="$a" ;;
  esac
done

command -v flutter >/dev/null || export PATH="$HOME/flutter/bin:$PATH"
[ "$dry" = 1 ] || command -v gh >/dev/null || { echo "gh (GitHub CLI) is required" >&2; exit 1; }
command -v rustup >/dev/null || { echo "rustup is required" >&2; exit 1; }
[ -f apps/desktop/.env ] || { echo "Missing apps/desktop/.env" >&2; exit 1; }

version=$(node -p "require('./apps/desktop/src-tauri/tauri.conf.json').version")
tag=${tag:-v$version}
[ "$tag" = "v$version" ] || echo "warning: tag $tag does not match the app version $version" >&2

if [ "$dry" = 0 ]; then
  if [ -n "$(git status --porcelain)" ]; then
    echo "Working tree has uncommitted changes; commit them first so the build matches the tag." >&2
    exit 1
  fi
  git fetch -q
  if [ "$(git rev-parse HEAD)" != "$(git rev-parse '@{upstream}' 2>/dev/null || echo none)" ]; then
    echo "HEAD is not the same as the pushed upstream; git pull / git push first." >&2
    exit 1
  fi
fi

if [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  echo "warning: APPLE_SIGNING_IDENTITY is not set, so the DMGs are ad-hoc signed and not notarized (see the header)" >&2
fi

npm ci
# notarytool credentials, from whichever of the two sets Tauri was given.
notary=()
if [ -n "${APPLE_SIGNING_IDENTITY:-}" ] && [ "$APPLE_SIGNING_IDENTITY" != "-" ]; then
  if [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ]; then
    key_path=${APPLE_API_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_$APPLE_API_KEY.p8}
    notary=(--key "$key_path" --key-id "$APPLE_API_KEY" --issuer "$APPLE_API_ISSUER")
  elif [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
    notary=(--apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID")
  else
    echo "warning: no notarization credentials, so nothing will be notarized (see the header)" >&2
  fi
fi

files=()
build_target() {
  local target=$1 suffix=$2
  rustup target add "$target"
  (cd apps/desktop && npm run tauri build -- --target "$target")
  local dmg="apps/desktop/src-tauri/target/$target/release/bundle/dmg/Texture_${version}_${suffix}.dmg"
  if [ "${#notary[@]}" -gt 0 ]; then
    xcrun notarytool submit "$dmg" --wait "${notary[@]}"
    # Fails, and so stops the release, if Apple did not accept the DMG.
    xcrun stapler staple "$dmg"
  fi
  files+=("$dmg")
}
[ "$arm" = 1 ] && build_target aarch64-apple-darwin aarch64
[ "$intel" = 1 ] && build_target x86_64-apple-darwin x64

if [ "$ios" = 1 ]; then
  [ -f apps/mobile/.env ] || { echo "Missing apps/mobile/.env" >&2; exit 1; }
  (cd apps/mobile && flutter pub get && flutter build ios --release --no-codesign --dart-define-from-file=.env)
  stage=$(mktemp -d)
  mkdir "$stage/Payload"
  cp -R apps/mobile/build/ios/iphoneos/Runner.app "$stage/Payload/"
  ipa="$root/apps/mobile/build/Texture-$tag-unsigned.ipa"
  rm -f "$ipa"
  (cd "$stage" && zip -qry "$ipa" Payload)
  rm -rf "$stage"
  files+=("$ipa")
fi

for f in "${files[@]}"; do [ -f "$f" ] || { echo "Expected build output missing: $f" >&2; exit 1; }; done

if [ "$dry" = 1 ]; then
  echo "Dry run: would upload to $tag:"; printf '  %s\n' "${files[@]}"
  exit 0
fi
if gh release view "$tag" >/dev/null 2>&1; then
  gh release upload "$tag" --clobber "${files[@]}"
else
  gh release create "$tag" --draft --title "Texture $tag" --target "$(git rev-parse HEAD)" --generate-notes "${files[@]}"
fi
echo "Attached to release $tag. Review and publish it on GitHub."
