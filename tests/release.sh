#!/bin/sh
set -eu
bun install --frozen-lockfile
bun -e 'import { resolveShell } from "./src/engine.js"; await resolveShell()'
if [ "$(uname -s)" = Darwin ]; then
  bun run test:silence
else
  bun test tests
fi
bun run test:frameworks
bun run benchmark
bun run packages --verify
