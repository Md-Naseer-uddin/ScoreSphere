#!/bin/sh
# Starts ScoreSphere on macOS or Linux: Postgres (Docker), the API and the web app.
# Usage: ./start.sh [--no-docker] [--skip-install] [--keep-db] [--help]
# The work is done by scripts/start-local.mjs; this only makes sure Node.js can run it.

cd "$(dirname "$0")" || {
  echo "✖ Could not open the ScoreSphere folder." >&2
  exit 1
}

# nvm installs Node per shell, so load it when present and pick the version in .nvmrc.
if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
  . "${NVM_DIR:-$HOME/.nvm}/nvm.sh" >/dev/null 2>&1
  nvm use >/dev/null 2>&1 || true
fi

if ! command -v node >/dev/null 2>&1; then
  echo "✖ Node.js is not installed, or it is not on your PATH." >&2
  echo "" >&2
  echo "How to fix it:" >&2
  echo "  • Install Node.js $(cat .nvmrc 2>/dev/null || echo 24) (LTS) from https://nodejs.org, then open a new terminal." >&2
  echo "  • Or with nvm: nvm install $(cat .nvmrc 2>/dev/null || echo 24)" >&2
  exit 1
fi

exec node scripts/start-local.mjs "$@"
