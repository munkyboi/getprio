#!/usr/bin/env bash
set -euo pipefail
# Disposable guest only; loads but never starts a unique synthetic copy of the unit.
source=${1:?unit source}
[[ $(id -u) == 0 && -f "$source" ]] || exit 2
id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
name="gps-db-installed-$id.service"; target="/run/systemd/system/$name"
[[ ! -e "$target" && ! -L "$target" ]] || exit 2
[[ $(systemctl list-units "$name" --all --no-legend | wc -l) == 0 ]] || exit 2
( set -o noclobber; cat "$source" > "$target" )
inode=$(stat -c '%d:%i' "$target")
cleanup() {
  if [[ -n "$inode" && -f "$target" && ! -L "$target" && $(stat -c '%d:%i' "$target") == "$inode" ]]; then
    rm -- "$target"; systemctl daemon-reload
  else echo 'Unit identity uncertain; retained for inspection.' >&2; fi
}
trap cleanup EXIT
chmod 600 "$target"
systemctl daemon-reload
systemctl show --all "$name" -p Id -p Names -p FragmentPath -p DropInPaths -p LoadState -p ActiveState -p SubState \
 -p MainPID -p InvocationID -p User -p Group -p Type -p Restart -p PrivateNetwork -p PrivateTmp \
 -p NoNewPrivileges -p ProtectSystem -p ProtectHome -p ProtectProc -p ProcSubset -p TemporaryFileSystem \
 -p BindPaths -p ReadWritePaths -p InaccessiblePaths -p RuntimeDirectory -p RuntimeDirectoryMode \
 -p NeedDaemonReload -p Requires -p Wants -p Requisite -p BindsTo -p PartOf -p TriggeredBy \
 -p OnFailure -p OnSuccess -p ExecStartPre -p ExecStart -p ExecStartPost -p ExecStop -p ExecStopPost \
 -p Environment -p EnvironmentFiles
