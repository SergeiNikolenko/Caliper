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
rm -f "$ROOT/plugin/bin/local-checksums.txt"
find "$ROOT/plugin/assets" -name '.DS_Store' -delete

case "$(uname -s)" in
  Darwin) HOST_OS="darwin" ;;
  Linux)  HOST_OS="linux" ;;
  *) echo "Unsupported host OS: $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  arm64|aarch64) HOST_ARCH="arm64" ;;
  x86_64|amd64)  HOST_ARCH="amd64" ;;
  *) echo "Unsupported host arch: $(uname -m)" >&2; exit 1 ;;
esac

rust_target_for() {
  case "$1" in
    darwin/arm64) echo "aarch64-apple-darwin" ;;
    darwin/amd64) echo "x86_64-apple-darwin" ;;
    linux/amd64)  echo "x86_64-unknown-linux-musl" ;;
    linux/arm64)  echo "aarch64-unknown-linux-musl" ;;
    *) echo "Unknown target: $1" >&2; exit 1 ;;
  esac
}

build_target_binary() {
  local target="$1"
  local os="${target%/*}"
  local arch="${target#*/}"
  local out_bin="$2"
  local prebuilt="${CALIPER_PREBUILT_DIR:-}/caliper-mcp-${os}-${arch}"
  if [ -n "${CALIPER_PREBUILT_DIR:-}" ] && [ -f "$prebuilt" ]; then
    cp "$prebuilt" "$out_bin"
    chmod +x "$out_bin"
    return 0
  fi
  local triple
  triple="$(rust_target_for "$target")"
  local extra_rustflags="${RUSTFLAGS:-}"
  if [ "$os" = "$HOST_OS" ] && [ "$arch" = "$HOST_ARCH" ] && [ -n "${CALIPER_PGO_PROFILE:-}" ] && [ -f "$CALIPER_PGO_PROFILE" ]; then
    extra_rustflags="${extra_rustflags} -Cprofile-use=${CALIPER_PGO_PROFILE} -Cllvm-args=-pgo-warn-missing-function"
  fi
  if [ "$os" = "linux" ] && [ "$HOST_OS" != "linux" ]; then
    if command -v cargo-zigbuild >/dev/null 2>&1; then
      RUSTFLAGS="$extra_rustflags" cargo zigbuild --release --locked --target "$triple" -p caliper-mcp
    else
      echo "Missing Linux cross-compiler for $target: install cargo-zigbuild or provide CALIPER_PREBUILT_DIR/caliper-mcp-${os}-${arch}" >&2
      exit 1
    fi
  else
    RUSTFLAGS="$extra_rustflags" cargo build --release --locked --target "$triple" -p caliper-mcp
  fi
  cp "$ROOT/target/${triple}/release/caliper-mcp" "$out_bin"
  chmod +x "$out_bin"
}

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
  OS="${target%/*}"
  ARCH="${target#*/}"
  STAGE="$DIST/stage-${OS}-${ARCH}"
  mkdir -p "$STAGE/bin" "$STAGE/assets"
  build_target_binary "$target" "$STAGE/bin/caliper-mcp"
  BIN_SHA="$(shasum -a 256 "$STAGE/bin/caliper-mcp" | awk '{print $1}')"
  if [ "$OS" = "$HOST_OS" ] && [ "$ARCH" = "$HOST_ARCH" ]; then
    cp "$STAGE/bin/caliper-mcp" "$ROOT/plugin/bin/caliper-mcp"
    chmod +x "$ROOT/plugin/bin/caliper-mcp"
  fi
  cp -R "$ROOT/plugin/assets/." "$STAGE/assets/"
  cp "$ROOT/LICENSE" "$ROOT/PRIVACY.md" "$ROOT/TERMS.md" "$ROOT/plugin/THIRD_PARTY_NOTICES.md" "$STAGE/"
  cp -R "$ROOT/plugin/THIRD_PARTY_NOTICES" "$STAGE/THIRD_PARTY_NOTICES"
  TARBALL="caliper-v${VERSION}-${OS}-${ARCH}.tar.gz"
  COPYFILE_DISABLE=1 tar "${TAR_EXTRA_FLAGS[@]}" -czf "$DIST/$TARBALL" -C "$STAGE" .
  SHA="$(shasum -a 256 "$DIST/$TARBALL" | awk '{print $1}')"
  printf "%s  %s\n" "$SHA" "$TARBALL" >> "$ROOT/plugin/bin/checksums.txt"
  printf "%s  bin:%s-%s\n" "$BIN_SHA" "$OS" "$ARCH" >> "$ROOT/plugin/bin/checksums.txt"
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
rsync -a --exclude=".DS_Store" --exclude="bin/caliper-mcp" --exclude="bin/local-checksums.txt" --exclude="assets/workspace.html" --exclude="assets/wasm" "$ROOT/plugin/" "$ZIP_STAGE/"
cp "$ROOT/LICENSE" "$ROOT/PRIVACY.md" "$ROOT/TERMS.md" "$ZIP_STAGE/"
ZIP_NAME="caliper-plugin-v${VERSION}.zip"
(cd "$DIST/plugin-zip" && zip -qrX "$DIST/$ZIP_NAME" caliper)
ZIP_SHA="$(shasum -a 256 "$DIST/$ZIP_NAME" | awk '{print $1}')"
printf "%s  %s\n" "$ZIP_SHA" "$ZIP_NAME" >> "$DIST/SHA256SUMS.txt"
node -e "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })" "$DIST/plugin-zip"

ls -lh "$DIST"
cat "$DIST/SHA256SUMS.txt"
