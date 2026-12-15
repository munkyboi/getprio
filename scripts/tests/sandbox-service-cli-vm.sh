#!/bin/sh
set -eu
fixture=${1:?fixture python}
if [ "${2:-}" != --inside ]; then
  exec unshare --mount --net --fork /bin/sh "$0" "$fixture" --inside
fi
[ "$(readlink /proc/self/ns/mnt)" != "$(readlink /proc/1/ns/mnt)" ]
[ "$(readlink /proc/self/ns/net)" != "$(readlink /proc/1/ns/net)" ]
mount --make-rprivate /
mount -t tmpfs -o mode=0755,nosuid,nodev tmpfs /var
mount -t tmpfs -o mode=0700,nosuid,nodev tmpfs /root
mount -t tmpfs -o mode=0755,nosuid,nodev tmpfs /etc
mount -t tmpfs -o mode=0755,nosuid,nodev tmpfs /run
python3 -I "$fixture"
