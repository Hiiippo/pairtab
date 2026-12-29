#!/bin/sh
# Clean install from the README on a new, empty HOME. See test/e2e/install.e2e.mjs.
# HB_TEST_TMP: keep the path short, it holds a Unix socket.
ROOT=$(cd "$(dirname "$0")/.." && pwd)
T=${HB_TEST_TMP:-$ROOT/.testrun}
mkdir -p "$T/h" "$T/t"
cd "$ROOT" || exit 1
exec env -i PATH="$PATH" HOME="$T/h" TMPDIR="$T/t" HB_TEST_TMP="$T/t" HB_KEEP_TMP="${HB_KEEP_TMP:-}" \
  HB_TEST_CHROMIUM="$HB_TEST_CHROMIUM" HERMES_SOURCE="$HERMES_SOURCE" HERMES_PYTHON="$HERMES_PYTHON" \
  HERMES_RUNTIME_DIR="$HERMES_RUNTIME_DIR" \
  node --test --test-concurrency=1 --test-timeout=900000 --test-force-exit test/e2e/install.e2e.mjs
