#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/web"
bun install --frozen-lockfile
bun run build

cd "$ROOT"
mkdir -p plugin/bin
CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o plugin/bin/caliper-mcp ./cmd/caliper-mcp
chmod +x plugin/bin/caliper-mcp
ls -lh plugin/bin/caliper-mcp plugin/assets/workspace.html plugin/assets/wasm/occt-import-js.wasm plugin/THIRD_PARTY_NOTICES.md
