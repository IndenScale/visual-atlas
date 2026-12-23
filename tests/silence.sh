#!/bin/sh
set -eu
[ "$(uname -s)" = Darwin ] || { echo "macOS required" >&2; exit 1; }
dir="$(mktemp -d)"
monitor=""
cleanup() {
  touch "$dir/stop"
  result=0
  if [ -n "$monitor" ]; then wait "$monitor" || result=$?; fi
  rm -r "$dir"
  if [ "$result" -ne 0 ]; then exit "$result"; fi
}
trap cleanup EXIT
swiftc tests/silence.swift -o "$dir/check-silence"
"$dir/check-silence" "$dir/stop" "$dir/ready" &
monitor=$!
until [ -f "$dir/ready" ]; do
  kill -0 "$monitor"
  sleep 0.05
done
# Monitor every host capture path.
bun test tests
