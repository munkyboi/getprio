#!/usr/bin/env python3
"""Nonroot test supervisor: hold one flock across a static fixture child."""
import fcntl
import json
import os
import pathlib
import re
import stat
import subprocess
import sys

root = pathlib.Path(sys.argv[1]).resolve(strict=True)
anchor = sys.argv[2]
node = sys.argv[3]
if os.geteuid() == 0 or not re.fullmatch(r'/(?:private/)?tmp/getprio-static-transaction-[A-Za-z0-9]+', str(root)):
    raise RuntimeError('unprivileged fixture required')
info = root.lstat()
if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
    raise RuntimeError('unsafe fixture root')
fd = os.open(root / 'writer.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
info = os.fstat(fd)
if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600:
    raise RuntimeError('unsafe fixture lock')
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
module = pathlib.Path(__file__).resolve().parents[2] / 'production-static-transaction.cjs'
context = json.dumps({'root':str(root),'stage':str(root/'stage'),'state':str(root/'state')})
code = "const fs=require('fs'),t=require(process.argv[1]),c=JSON.parse(process.argv[2]);fs.fstatSync(Number(process.argv[4]));fs.writeFileSync(c.root+'/child-ready','1');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1200);t.publish(c,process.argv[3]);fs.writeFileSync(c.root+'/child-done','1');"
child = subprocess.Popen([node, '-e', code, str(module), context, anchor, str(fd)], pass_fds=(fd,))
(root / 'child-pid').write_text(str(child.pid))
sys.exit(child.wait())
