#!/bin/sh
# Run the browser tests file by file, headless, in a clean environment.
#   scripts/test.sh [TEST_NAME...]        e.g. scripts/test.sh 01-core 05-safety
# HB_TEST_CHROMIUM  Chrome for Testing / Chromium binary (required; never your everyday browser)
# HB_TEST_TMP       scratch folder (default: <repo>/.testrun). Keep the path short: it holds a Unix socket.
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd)
T=${HB_TEST_TMP:-$ROOT/.testrun}
: "${HB_TEST_CHROMIUM:?set HB_TEST_CHROMIUM to a Chrome for Testing or Chromium binary}"
mkdir -p "$T/h" "$T/t" "$T/logs"
cd "$ROOT" || exit 1
[ $# -gt 0 ] || set -- $(cd test && ls ./*.test.mjs | sed 's|^\./||; s/\.test\.mjs$//')
node scripts/build.mjs >/dev/null || exit 1
node scripts/build.mjs --test >/dev/null || exit 1
status=0
for n in "$@"; do
  env -i PATH="$PATH" HOME="$T/h" TMPDIR="$T/t" HB_TEST_TMP="$T/t" HB_KEEP_TMP="${HB_KEEP_TMP:-}" \
    HB_TEST_CHROMIUM="$HB_TEST_CHROMIUM" HB_SHOTS="${HB_SHOTS:-}" HB_TEST_IPC="${HB_TEST_IPC:-}" \
    node --test --test-concurrency=1 --test-timeout=60000 --test-force-exit "test/$n.test.mjs" > "$T/logs/$n.log" 2>&1
  code=$?
  [ $code -eq 0 ] || status=1
  echo "$n exit=$code $(grep -E '^. (pass|fail|cancelled) ' "$T/logs/$n.log" | cut -c3- | tr '\n' ' ')"
  grep -E '^ *✖' "$T/logs/$n.log" | sort -u
done
exit $status
