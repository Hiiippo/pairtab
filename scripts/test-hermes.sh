#!/bin/sh
# Hermes end-to-end test (temporary Hermes root and profiles, test browser). See test/e2e/gateway_test.py.
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT" && node scripts/build.mjs >/dev/null && PYTHONDONTWRITEBYTECODE=1 exec python3 test/e2e/gateway_test.py "$@"
