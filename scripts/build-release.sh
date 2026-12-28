#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -p "require('$ROOT/plugin/.codex-plugin/plugin.json').version")"
DIST="$ROOT/dist"
node -e "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })" "$DIST"
mkdir -p "$DIST"

cd "$ROOT/web"
bun install --frozen-lockfile
bun run build

cd "$ROOT"
mkdir -p plugin/bin
chmod +x plugin/bin/caliper-mcp-launcher
find "$ROOT/plugin/assets" -name '.DS_Store' -delete

HOST_OS="$(go env GOOS)"
HOST_ARCH="$(go env GOARCH)"

TAR_EXTRA_FLAGS=()
if tar --version 2>&1 | grep -qi bsdtar; then
  TAR_EXTRA_FLAGS+=(--no-xattrs --no-mac-metadata --uid 0 --gid 0 --uname "" --gname "")
else
  TAR_EXTRA_FLAGS+=(--no-xattrs --owner=0 --group=0)
fi

TARGETS=("darwin/arm64" "darwin/amd64" "linux/amd64" "linux/arm64")
: > "$DIST/SHA256SUMS.txt"
: > "$ROOT/plugin/bin/checksums.txt"

for target in "${TARGETS[@]}"; do
  GOOS="${target%/*}"
  GOARCH="${target#*/}"
  STAGE="$DIST/stage-${GOOS}-${GOARCH}"
  mkdir -p "$STAGE/bin" "$STAGE/assets"
  CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" go build -trimpath -buildvcs=false -ldflags="-s -w" -o "$STAGE/bin/caliper-mcp" ./cmd/caliper-mcp
  chmod +x "$STAGE/bin/caliper-mcp"
  BIN_SHA="$(shasum -a 256 "$STAGE/bin/caliper-mcp" | awk '{print $1}')"
  if [ "$GOOS" = "$HOST_OS" ] && [ "$GOARCH" = "$HOST_ARCH" ]; then
    cp "$STAGE/bin/caliper-mcp" "$ROOT/plugin/bin/caliper-mcp"
    chmod +x "$ROOT/plugin/bin/caliper-mcp"
  fi
  cp -R "$ROOT/plugin/assets/." "$STAGE/assets/"
  cp "$ROOT/LICENSE" "$ROOT/PRIVACY.md" "$ROOT/TERMS.md" "$ROOT/plugin/THIRD_PARTY_NOTICES.md" "$STAGE/"
  cp -R "$ROOT/plugin/THIRD_PARTY_NOTICES" "$STAGE/THIRD_PARTY_NOTICES"
  TARBALL="caliper-v${VERSION}-${GOOS}-${GOARCH}.tar.gz"
  COPYFILE_DISABLE=1 tar "${TAR_EXTRA_FLAGS[@]}" -czf "$DIST/$TARBALL" -C "$STAGE" .
  SHA="$(shasum -a 256 "$DIST/$TARBALL" | awk '{print $1}')"
  printf "%s  %s\n" "$SHA" "$TARBALL" >> "$ROOT/plugin/bin/checksums.txt"
  printf "%s  bin:%s-%s\n" "$BIN_SHA" "$GOOS" "$GOARCH" >> "$ROOT/plugin/bin/checksums.txt"
  printf "%s  %s\n" "$SHA" "$TARBALL" >> "$DIST/SHA256SUMS.txt"
  node -e "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })" "$STAGE"
done

# Pin all runtime asset hashes (workspace.html, WASM, examples, icons) in checksums.txt
(
  cd "$ROOT/plugin/assets"
  LC_ALL=C find . -type f | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r rel; do
    ASHA="$(shasum -a 256 "$rel" | awk '{print $1}')"
    printf "%s  asset:%s\n" "$ASHA" "$rel" >> "$ROOT/plugin/bin/checksums.txt"
  done
)

# Verify native host binary exists and matches pinned bin:<host> hash
HOST_BIN_ACTUAL="$(shasum -a 256 "$ROOT/plugin/bin/caliper-mcp" | awk '{print $1}')"
HOST_BIN_PINNED="$(awk -v f="bin:${HOST_OS}-${HOST_ARCH}" '$2 == f { print $1; exit }' "$ROOT/plugin/bin/checksums.txt")"
if [ "$HOST_BIN_ACTUAL" != "$HOST_BIN_PINNED" ]; then
  echo "host binary SHA mismatch: $HOST_BIN_ACTUAL vs $HOST_BIN_PINNED" >&2
  exit 1
fi

# Package portable OpenAI Codex plugin ZIP (manifest, skills, launcher, checksums, icons, screenshots, notices)
ZIP_STAGE="$DIST/plugin-zip/caliper"
mkdir -p "$ZIP_STAGE"
rsync -a --exclude=".DS_Store" --exclude="bin/caliper-mcp" --exclude="assets/workspace.html" --exclude="assets/wasm" "$ROOT/plugin/" "$ZIP_STAGE/"
cp "$ROOT/LICENSE" "$ROOT/PRIVACY.md" "$ROOT/TERMS.md" "$ZIP_STAGE/"
ZIP_NAME="caliper-plugin-v${VERSION}.zip"
(cd "$DIST/plugin-zip" && zip -qrX "$DIST/$ZIP_NAME" caliper)
ZIP_SHA="$(shasum -a 256 "$DIST/$ZIP_NAME" | awk '{print $1}')"
printf "%s  %s\n" "$ZIP_SHA" "$ZIP_NAME" >> "$DIST/SHA256SUMS.txt"
node -e "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })" "$DIST/plugin-zip"

ls -lh "$DIST"
cat "$DIST/SHA256SUMS.txt"
