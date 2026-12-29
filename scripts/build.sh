#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/web"
bun install --frozen-lockfile
bun run build

cd "$ROOT"
mkdir -p plugin/bin
chmod +x plugin/bin/caliper-mcp-launcher
find "$ROOT/plugin/assets" -name '.DS_Store' -delete
if [ -n "${CALIPER_PGO_PROFILE:-}" ] && [ -f "$CALIPER_PGO_PROFILE" ]; then
  RUSTFLAGS="${RUSTFLAGS:-} -Cprofile-use=${CALIPER_PGO_PROFILE} -Cllvm-args=-pgo-warn-missing-function" \
    cargo build --release --locked -p caliper-mcp
else
  cargo build --release --locked -p caliper-mcp
fi
cp "$ROOT/target/release/caliper-mcp" "$ROOT/plugin/bin/caliper-mcp"
chmod +x "$ROOT/plugin/bin/caliper-mcp"

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    echo "caliper build: shasum or sha256sum is required" >&2
    exit 1
  fi
}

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

LOCAL_CHECKSUMS="$ROOT/plugin/bin/local-checksums.txt"
BIN_SHA="$(sha256_file "$ROOT/plugin/bin/caliper-mcp")"
printf "%s  bin:%s-%s\n" "$BIN_SHA" "$HOST_OS" "$HOST_ARCH" > "$LOCAL_CHECKSUMS"
(
  cd "$ROOT/plugin/assets"
  LC_ALL=C find . -type f | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r rel; do
    ASHA="$(sha256_file "$rel")"
    printf "%s  asset:%s\n" "$ASHA" "$rel" >> "$LOCAL_CHECKSUMS"
  done
)
ls -lh plugin/bin/caliper-mcp plugin/bin/local-checksums.txt plugin/assets/workspace.html plugin/assets/wasm/occt-import-js.wasm plugin/THIRD_PARTY_NOTICES.md
