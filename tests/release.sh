#!/bin/sh
set -eu
bun install --frozen-lockfile
if [ "$#" -eq 0 ]; then
  sh tests/acceptance.sh
  bun run packages --verify
elif [ "$#" -eq 2 ] && [ "$1" = --snapshot ]; then
  bun run packages --verify --acceptance "$@"
else
  echo "Usage: bun run release [--snapshot <full Git object ID>]" >&2
  exit 2
fi
