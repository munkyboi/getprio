#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

enabled="${BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED-0}"
scopes="${BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES-}"
error_message="Invalid booking resource price confirmation configuration."
all_operational_resource="all_operational_resource"

if [[ "${enabled}" == "0" ]]; then
  if [[ -n "${scopes}" ]]; then
    printf '%s\n' "${error_message}" >&2
    exit 1
  fi
  exit 0
fi

if [[ "${enabled}" != "1" ]]; then
  printf '%s\n' "${error_message}" >&2
  exit 1
fi

if [[ "${scopes}" == "${all_operational_resource}" ]]; then
  v4_scopes_present="${BOOKING_SELECTION_V4_PRODUCTION_SCOPES+x}"
  vendor_scopes_present="${VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES+x}"
  if [[ "${BOOKING_SELECTION_V4_ENABLED-}" != "1" || \
        "${v4_scopes_present}" != "x" || -n "${BOOKING_SELECTION_V4_PRODUCTION_SCOPES-}" || \
        "${VENDOR_RESOURCE_ACTIVATION_ENABLED-}" != "1" || \
        "${vendor_scopes_present}" != "x" || -n "${VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES-}" ]]; then
    printf '%s\n' "${error_message}" >&2
    exit 1
  fi
  exit 0
fi

if [[ -z "${scopes}" || ${#scopes} -gt 1024 || "${scopes}" == ,* || \
      "${scopes}" == *, || "${scopes}" == *,,* || "${scopes}" == *[[:space:]]* ]]; then
  printf '%s\n' "${error_message}" >&2
  exit 1
fi

IFS=',' read -r -a entries <<< "${scopes}"
if (( ${#entries[@]} < 1 || ${#entries[@]} > 64 )); then
  printf '%s\n' "${error_message}" >&2
  exit 1
fi

max_bigint="9223372036854775807"
for ((entry_index = 0; entry_index < ${#entries[@]}; entry_index += 1)); do
  entry="${entries[entry_index]}"
  if [[ ! "${entry}" =~ ^([1-9][0-9]{0,18}):([1-9][0-9]{0,18})$ ]]; then
    printf '%s\n' "${error_message}" >&2
    exit 1
  fi

  for id in "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"; do
    if (( ${#id} == 19 )) && [[ "${id}" > "${max_bigint}" ]]; then
      printf '%s\n' "${error_message}" >&2
      exit 1
    fi
  done

  for ((prior_index = 0; prior_index < entry_index; prior_index += 1)); do
    if [[ "${entry}" == "${entries[prior_index]}" ]]; then
      printf '%s\n' "${error_message}" >&2
      exit 1
    fi
  done
done
