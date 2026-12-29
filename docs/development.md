# Development and tests

## Tests

They use a throwaway Chrome for Testing or Chromium, never your browser, and temporary Hermes profiles.

    npm run typecheck
    python3 -m unittest discover -s test/unit
    HB_TEST_CHROMIUM=/path/to/chrome-for-testing sh scripts/test.sh
    HB_TEST_IPC=tcp HB_TEST_CHROMIUM=... sh scripts/test.sh      # the Windows channel, on any system
    HERMES_SOURCE=... HERMES_PYTHON=... HERMES_RUNTIME_DIR=... HB_TEST_CHROMIUM=... sh scripts/test-hermes.sh
    HERMES_SOURCE=... HERMES_PYTHON=... HERMES_RUNTIME_DIR=... HB_TEST_CHROMIUM=... sh scripts/test-chat.sh
    HERMES_SOURCE=... HERMES_PYTHON=... HERMES_RUNTIME_DIR=... HB_TEST_CHROMIUM=... sh scripts/test-install.sh

`test-install.sh` runs the README's `install.sh` commands on a new, empty Hermes home: the default profile alone, then
with a named profile. It finds them by the README's section names and indented command blocks, so keep those when you
edit. `.github/workflows/test.yml` runs the unit and browser tests on macOS, Linux and Windows.

`scripts/latency.mjs` measures actions on visible and hidden tabs. `scripts/frontmost.mjs` (macOS, by hand) checks in a
visible test browser that agents never bring it in front of another app. View states for designers: [UI.md](UI.md).

## Store build

A second extension ID (a future Chrome Web Store build) goes in `STORE_EXTENSION_ID` in
`plugin/pairtab/installer.py`; run the installer again. There is none yet.
