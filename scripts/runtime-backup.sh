#!/usr/bin/env bash
set -euo pipefail
{ set +x; } 2>/dev/null
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec python3 "$ROOT_DIR/scripts/runtime_locked_consumer.py" snapshot "$@"
