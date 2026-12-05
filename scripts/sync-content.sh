#!/usr/bin/env bash
# Copies docs/*.md from a local arcanum clone into docs/guide/ here, and
# records the source commit so staleness is visible instead of silent.
#
# Usage: scripts/sync-content.sh /path/to/local/arcanum/clone
#
# This exists because the arcanum repo is currently PRIVATE, so a GitHub
# Actions workflow in THIS repo cannot check it out without a cross-repo
# credential. Two ways to remove this manual step later:
#   1. Once arcanum goes public (the owner's own stated direction), swap
#      this script's call for an `actions/checkout` step with
#      `repository: vanWaaijProductions/arcanum` in the deploy workflow —
#      no secret needed against a public repo.
#   2. Or add a fine-grained PAT (read-only, contents, arcanum repo only) as
#      a secret here (ARCANUM_READ_TOKEN) and use it in an
#      `actions/checkout` step the same way, today, while arcanum stays
#      private. Either way the fetch-at-build-time design (content lives in
#      ONE place) does not change — only how the build reaches it.
set -euo pipefail

if [ $# -ne 1 ]; then
  echo "usage: $0 /path/to/local/arcanum/clone" >&2
  exit 1
fi

SRC="$1/docs"
DST="$(cd "$(dirname "$0")/.." && pwd)/docs/guide"

if [ ! -d "$SRC" ]; then
  echo "no docs/ directory at $SRC" >&2
  exit 1
fi

mkdir -p "$DST"
rm -f "$DST"/*.md
cp "$SRC"/*.md "$DST"/
node "$(dirname "$0")/normalize-content.mjs" "$DST"

SHA="$(git -C "$1" rev-parse HEAD 2>/dev/null || echo unknown)"
BRANCH="$(git -C "$1" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
cat > "$DST/.sync-info.json" <<EOF
{
  "source": "vanWaaijProductions/arcanum",
  "commit": "$SHA",
  "branch": "$BRANCH",
  "synced_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF

echo "synced $(ls "$SRC"/*.md | wc -l) chapters from $1 @ $SHA"
