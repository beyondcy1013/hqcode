#!/usr/bin/env bash
set -euo pipefail

REPO_API="${HQCODE_RELEASE_API:-${WEBCLX_RELEASE_API:-https://api.github.com/repos/beyondcy1013/hqcode/releases}}"
VERSION=""
PREFIX="${HQCODE_INSTALL_PREFIX:-${WEBCLX_INSTALL_PREFIX:-$HOME/.local}}"
START=true

usage() {
  cat <<'USAGE'
Usage: curl -fsSL https://raw.githubusercontent.com/beyondcy1013/hqcode/main/install.sh | bash

Install HQCode from its latest verified GitHub release.

Options:
  --version <version>   Install a release tag such as 1.10.24 (default: latest)
  --prefix <path>       Installation prefix (default: ~/.local)
  --no-start            Install without starting HQCode
  --url <api-url>       GitHub releases API base URL
  -h, --help            Show this help

Environment:
  HQCODE_RELEASE_API      Same as --url
  HQCODE_INSTALL_PREFIX   Same as --prefix
USAGE
}

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "HQCode installer requires $1" >&2
    exit 1
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }
      VERSION="${2#v}"
      shift 2
      ;;
    --prefix)
      [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }
      PREFIX="$2"
      shift 2
      ;;
    --no-start)
      START=false
      shift
      ;;
    --url)
      [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }
      REPO_API="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

for command in curl jq tar uname; do
  need "$command"
done
if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
  echo "HQCode installer requires sha256sum or shasum" >&2
  exit 1
fi

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) PLATFORM="linux-x86_64"; BINARY="hqcode" ;;
  Linux-aarch64) PLATFORM="linux-arm64"; BINARY="hqcode" ;;
  Darwin-x86_64) PLATFORM="macos-x86_64"; BINARY="hqcode" ;;
  Darwin-arm64) PLATFORM="macos-arm64"; BINARY="hqcode" ;;
  *)
    echo "unsupported platform: $(uname -s)-$(uname -m)" >&2
    exit 2
    ;;
esac

if [ -n "$VERSION" ]; then
  RELEASE_JSON="$(curl -fsSL "$REPO_API/tags/v$VERSION")"
else
  RELEASE_JSON="$(curl -fsSL "$REPO_API/latest")"
fi

VERSION="$(printf '%s' "$RELEASE_JSON" | jq -r '.tag_name // empty' | sed 's/^v//')"
if [ -z "$VERSION" ] || [ "$VERSION" = "null" ]; then
  echo "cannot determine the selected HQCode release version" >&2
  exit 1
fi

PACKAGE="hqcode-$VERSION-$PLATFORM.tar.gz"
ASSET_URL="$(printf '%s' "$RELEASE_JSON" | jq -r --arg name "$PACKAGE" '.assets[]? | select(.name == $name) | .browser_download_url' | head -n 1)"
CHECKSUM_URL="$(printf '%s' "$RELEASE_JSON" | jq -r --arg name "$PACKAGE.sha256" '.assets[]? | select(.name == $name) | .browser_download_url' | head -n 1)"
if [ -z "$ASSET_URL" ] || [ -z "$CHECKSUM_URL" ] || [ "$ASSET_URL" = "null" ] || [ "$CHECKSUM_URL" = "null" ]; then
  echo "release v$VERSION does not contain required asset: $PACKAGE(.sha256)" >&2
  exit 1
fi

STAGE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/hqcode-install.XXXXXX")"
ARCHIVE="$STAGE_ROOT/$PACKAGE"
CHECKSUM_FILE="$ARCHIVE.sha256"
INSTALL_ROOT="$(mkdir -p "$PREFIX" && cd "$PREFIX" && pwd -P)"
VERSION_DIR="$INSTALL_ROOT/hqcode-$VERSION"
NEXT_DIR="$INSTALL_ROOT/.hqcode-$VERSION.next.$$"

curl -fsSL --retry 3 -o "$ARCHIVE" "$ASSET_URL"
curl -fsSL --retry 3 -o "$CHECKSUM_FILE" "$CHECKSUM_URL"

EXPECTED_SHA="$(awk 'NF >= 1 { print $1; exit }' "$CHECKSUM_FILE")"
if ! [[ "$EXPECTED_SHA" =~ ^[0-9A-Fa-f]{64}$ ]]; then
  echo "malformed SHA-256 checksum file for $PACKAGE" >&2
  exit 1
fi
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "$ARCHIVE" | awk '{ print $1 }')"
else
  ACTUAL_SHA="$(shasum -a 256 "$ARCHIVE" | awk '{ print $1 }')"
fi
if [ "${ACTUAL_SHA,,}" != "${EXPECTED_SHA,,}" ]; then
  echo "SHA-256 mismatch for $PACKAGE" >&2
  exit 1
fi

mkdir "$NEXT_DIR"
tar -xzf "$ARCHIVE" -C "$NEXT_DIR"
PACKAGE_DIR="$NEXT_DIR/hqcode-$VERSION-$PLATFORM"
if [ ! -x "$PACKAGE_DIR/$BINARY" ] || [ ! -f "$PACKAGE_DIR/static/index.html" ]; then
  echo "release package layout is invalid" >&2
  exit 1
fi

if [ -e "$VERSION_DIR" ]; then
  BACKUP="$INSTALL_ROOT/.hqcode-$VERSION.previous.$$"
  mv "$VERSION_DIR" "$BACKUP"
fi
mv "$PACKAGE_DIR" "$VERSION_DIR"

BIN_DIR="$INSTALL_ROOT/bin"
mkdir -p "$BIN_DIR"
ln -sf "$VERSION_DIR/$BINARY" "$BIN_DIR/$BINARY"

rm -f "$ARCHIVE" "$CHECKSUM_FILE" 2>/dev/null || true
rmdir "$STAGE_ROOT" 2>/dev/null || true

printf '%s\n' "$VERSION_DIR"

if [ "$START" = true ]; then
  echo "Starting HQCode. Open http://127.0.0.1:19900 when it is ready."
  echo "The first-run password is stored in .hqcode-initial-password under the process working directory."
  echo "Launcher binary linked at: $BIN_DIR/$BINARY"
  (cd "$VERSION_DIR" && exec "./$BINARY" serve)
else
  echo "Installed HQCode $VERSION at $VERSION_DIR"
  echo "Launcher binary linked at: $BIN_DIR/$BINARY"
  echo "Run: cd \"$VERSION_DIR\" && ./hqcode serve (or simply 'hqcode serve' if $BIN_DIR is in your PATH)"
fi
