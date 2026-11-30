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
    if [[ -z "${scopes}" || "${#scopes}" -gt 64 || "${scopes}" == ,* || "${scopes}" == *, ]]; then
      echo "Enabled resource activation must use approved test-vendor scopes." >&2
      exit 1
    fi
    IFS=',' read -r -a entries <<< "${scopes}"
    if (( ${#entries[@]} < 1 || ${#entries[@]} > 2 )); then
      echo "Enabled resource activation must use approved test-vendor scopes." >&2
      exit 1
    fi
    seen_berdugo=0
    seen_pickle=0
    for raw_entry in "${entries[@]}"; do
      entry="${raw_entry#"${raw_entry%%[![:space:]]*}"}"
      entry="${entry%"${entry##*[![:space:]]}"}"
      case "${entry}" in
        6:6)
          if (( seen_berdugo )); then
            echo "Enabled resource activation scopes must be unique." >&2
            exit 1
          fi
          seen_berdugo=1
          ;;
        5:5)
          if (( seen_pickle )); then
            echo "Enabled resource activation scopes must be unique." >&2
            exit 1
          fi
          seen_pickle=1
          ;;
        *)
          echo "Enabled resource activation contains an unapproved test-vendor scope." >&2
          exit 1
          ;;
      esac
    done
    ;;
  *)
    echo "Resource activation must be explicitly disabled or enabled." >&2
    exit 1
    ;;
esac
