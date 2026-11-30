#!/usr/bin/env bash
set -euo pipefail

enabled="${BOOKING_SELECTION_V4_ENABLED-0}"
scopes="${BOOKING_SELECTION_V4_PRODUCTION_SCOPES-}"

case "${enabled}:${scopes}" in
  "0:")
    ;;
  "1:6:6")
    ;;
  *)
    echo "Customer resource booking requires flag 0 with no scope or flag 1 with the approved test-vendor scope." >&2
    exit 1
    ;;
esac
