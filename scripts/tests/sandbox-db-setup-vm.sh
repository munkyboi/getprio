#!/bin/sh
# Disposable VM only: all account files are private to this mount namespace.
set -eu
if [ "${1:-}" != --inside ]; then
  exec unshare --mount --propagation private /bin/sh "$0" --inside "$1" "$2"
fi
[ "$(id -u)" = 0 ]
[ "$(readlink /proc/self/ns/mnt)" != "$(readlink /proc/1/ns/mnt)" ]
[ "$(df -Pk /home/carloabella.guest | awk 'NR==2 {print $4}')" -ge 204800 ]
work=$(mktemp -d /home/carloabella.guest/getprio-db-setup-vm.XXXXXXXX)
chmod 755 "$work"
mount -t tmpfs -o size=1m,mode=1777 tmpfs /tmp
mkdir /tmp/getprio-db-work
mount --bind "$work" /tmp/getprio-db-work
work=/tmp/getprio-db-work
mkdir -m 1777 "$work/tmp"
export TMPDIR="$work/tmp"
server=
cleanup() {
  if [ -n "$server" ]; then kill "$server" 2>/dev/null || :; wait "$server" 2>/dev/null || :; fi
}
trap cleanup EXIT HUP INT TERM
mount -t tmpfs -o mode=755 tmpfs /etc
mount -t tmpfs -o mode=755 tmpfs /var
mount -t tmpfs -o mode=755 tmpfs /run
mkdir -p /var/log /var/lib /var/backups /run/lock
printf 'root:x:0:0:root:/root:/bin/sh\nnginx-fixture:x:19001:19001::/nonexistent:/usr/sbin/nologin\n' > /etc/passwd
printf 'root:x:0:\nnginx-fixture:x:19001:\n' > /etc/group
printf 'root:!:0:0:99999:7:::\nnginx-fixture:!:0:0:99999:7:::\n' > /etc/shadow
printf 'root:!::\nnginx-fixture:!::\n' > /etc/gshadow
chmod 600 /etc/shadow /etc/gshadow
printf 'passwd: files\ngroup: files\nshadow: files\n' > /etc/nsswitch.conf
printf 'SYS_UID_MIN 200\nSYS_UID_MAX 999\nSYS_GID_MIN 200\nSYS_GID_MAX 999\n' > /etc/login.defs
printf 'synthetic-machine-id\n' > /etc/machine-id
python3 "$3" "$2" "$work"
web_gid=$(getent group getprio-sandbox-web | cut -d: -f3)
ingress_uid=$(getent passwd getprio-sandbox-ingress | cut -d: -f3)
chown "$ingress_uid:$web_gid" "$work"
chmod 750 "$work"
setpriv --reuid "$ingress_uid" --regid "$web_gid" --clear-groups python3 -c 'import os,socket,sys,time; os.umask(0o007); s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.listen(); time.sleep(30)' "$work/ingress.sock" &
server=$!
for unused in 1 2 3 4 5; do [ -S "$work/ingress.sock" ] && break; sleep 1; done
[ -S "$work/ingress.sock" ]
setpriv --reuid 19001 --regid 19001 --groups "$web_gid" python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1])' "$work/ingress.sock"
setpriv --reuid 19001 --regid 19001 --clear-groups python3 -c 'import errno,socket,sys; s=socket.socket(socket.AF_UNIX)
try: s.connect(sys.argv[1])
except OSError as e: sys.exit(0 if e.errno==errno.EACCES else 1)
sys.exit(1)' "$work/ingress.sock"
printf 'PASS: synthetic accounts and socket group access; retained %s\n' "$work"
