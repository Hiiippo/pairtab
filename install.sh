#!/bin/sh
# Install, update or remove PairTab on macOS and Linux:
#   sh install.sh [install|update|uninstall] [--help]
# Finds a Python 3.9 or newer (yours, else the one Hermes brought) and runs install.py.
DIR=$(cd "$(dirname "$0")" && pwd)
for PY in python3 /usr/bin/python3 "${HERMES_HOME:-$HOME/.hermes}"/tools/python-*/bin/python3; do
  if "$PY" -c 'import sys; sys.exit(sys.version_info < (3, 9))' >/dev/null 2>&1; then
    exec "$PY" "$DIR/install.py" "$@"
  fi
done
echo "Python 3.9 or newer is needed. macOS: xcode-select --install. Linux: install python3." >&2
exit 1
