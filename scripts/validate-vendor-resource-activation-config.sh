#!/usr/bin/env bash
set -euo pipefail

enabled="${VENDOR_RESOURCE_ACTIVATION_ENABLED-0}"
scopes="${VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES-}"

case "${enabled}" in
  0)
    if [[ -n "${scopes}" ]]; then
      echo "Resource activation scopes must be empty while activation is disabled." >&2
      exit 1
    fi
    ;;
  1)
    if [[ "${scopes}" != "6:6" ]]; then
      echo "Enabled resource activation must use the approved test-vendor scope." >&2
      exit 1
    fi
    ;;
  *)
    echo "Resource activation must be explicitly disabled or enabled." >&2
    exit 1
    ;;
esac
