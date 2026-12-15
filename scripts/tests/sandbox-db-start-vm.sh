#!/usr/bin/env bash
set -euo pipefail
# Disposable guest only: unique synthetic database and unit; never touch existing units.
input=${1:?fixture input}; pg=/usr/lib/postgresql/18/bin
[[ $(id -u) == 0 && -f "$input/start.py" && -f "$input/runner.py" && -f "$input/unit.service" && -x "$pg/initdb" ]] || exit 2
id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n'); unit="gps-db-start-$id.service"; runtime="gps-db-start-$id"
[[ $(systemctl show "$unit" -p LoadState --value) != loaded && ! -e "/run/systemd/system/$unit" ]] || exit 2
work=$(mktemp -d /srv/getprio-db-start.XXXXXXXX); chmod 755 "$work"
mkdir "$work/data"; chown nobody:nogroup "$work/data"
runuser -u nobody -- "$pg/initdb" -D "$work/data" --auth-local=trust --auth-host=trust --no-instructions >/dev/null
printf 'synthetic production sentinel\n' > "$work/sentinel"; chmod 600 "$work/sentinel"
unitfile="/run/systemd/system/$unit"; inode=''; owned=''
cleanup() {
  if [[ -f "$work/invocation" ]]; then owned=$(cat "$work/invocation"); fi
  if [[ -n "$owned" && "$owned" =~ ^[a-f0-9]{32}$ ]]; then
    current=$(systemctl show "$unit" -p InvocationID --value 2>/dev/null || true)
    if [[ "$current" == "$owned" ]]; then systemctl stop "$unit"; else echo 'Invocation changed; retain unit.' >&2; return; fi
  else
    echo 'No owned invocation recorded; retain unit for inspection.' >&2; return
  fi
  if [[ -n "$inode" && -f "$unitfile" && ! -L "$unitfile" && $(stat -c '%d:%i' "$unitfile") == "$inode" ]]; then
    rm -- "$unitfile"; systemctl daemon-reload
  else echo 'Unit file identity changed; retained.' >&2; fi
  printf 'Retained synthetic fixture: %s\n' "$work"
}
trap cleanup EXIT
python3 - "$input/unit.service" "$unitfile" "$work/data" "$runtime" <<'PY'
import os, pathlib, sys
source,target,data,runtime=sys.argv[1:]
text=pathlib.Path(source).read_text().replace('User=getprio-sandbox-db','User=nobody').replace('Group=getprio-sandbox-db','Group=nogroup')
text=text.replace('/usr/lib/postgresql/16/bin','/usr/lib/postgresql/18/bin').replace('/var/lib/getprio-sandbox/postgres',data)
text=text.replace('/run/getprio-sandbox-db','/run/'+runtime).replace('RuntimeDirectory=getprio-sandbox-db','RuntimeDirectory='+runtime)
fd=os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
try: os.write(fd,text.encode());os.fsync(fd)
finally: os.close(fd)
PY
inode=$(stat -c '%d:%i' "$unitfile")
systemctl daemon-reload
python3 -I "$input/runner.py" "$input/start.py" "$work" "$unit" "$runtime" "$unitfile"
