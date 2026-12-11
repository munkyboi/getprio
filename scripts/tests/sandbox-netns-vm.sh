#!/usr/bin/env bash
set -euo pipefail

# Disposable VM only: isolate /run before creating the test namespace.
module=${1:?expected absolute namespace module fixture}
[[ "$module" == /* && -f "$module" ]] || exit 2
export TEST_NETNS_MODULE="$module"
unshare --mount --propagation private bash -c '
  set -euo pipefail
  mount -t tmpfs -o mode=755 tmpfs /run
  mkdir -m 755 /run/netns
  name="getprio-sandbox-test-$(od -An -N8 -tx1 /dev/urandom | tr -d " \n")"
  export TEST_NETNS_NAME="$name"
  cleanup() { /usr/sbin/ip netns del "$name" 2>/dev/null || true; }
  trap cleanup EXIT
  node -e '\''const n=require(process.env.TEST_NETNS_MODULE); n.createNamespace(process.env.TEST_NETNS_NAME);'\''
  # A second creation must refuse to replace the existing namespace.
  if node -e '\''const n=require(process.env.TEST_NETNS_MODULE); n.createNamespace(process.env.TEST_NETNS_NAME);'\'' 2>/dev/null; then exit 1; fi
  /usr/sbin/ip -n "$name" link add injected0 type dummy
  if node -e '\''const n=require(process.env.TEST_NETNS_MODULE); n.verifyNamespace(process.env.TEST_NETNS_NAME);'\'' 2>/dev/null; then exit 1; fi
  printf "%s\n" "PASS: fresh isolated namespace verified; existing namespace and injected interface refused."
'
