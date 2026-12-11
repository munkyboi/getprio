#!/usr/bin/env python3
"""Opt-in synthetic rehearsal in the owned disposable oauth-test VM."""
import io, os, pathlib, re, shutil, subprocess, sys, tarfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
VM_HOME = '/Volumes/Storage0/Projects/getprio/.oauth-linux-vm-20261206'
TOOLS = '/home/carloabella.guest/getprio-pm2-tools.l47nKr49'
FILES = ('production-release-launcher.cjs', 'production-static-transaction.cjs', 'production-backend-adapter.py', 'production-release-pm2.py', 'production-backend-bridge.cjs', 'production-release-coordinator.cjs', 'production-deploy-preflight.cjs', 'maintenance-622-bounded.py', 'getprio-runtime-lock.py')
LAUNCH = r'''set -eu
input=$1
net=$2
printf 'STEP:namespace\n' >&2
mount --make-rprivate /
mount -t tmpfs -o mode=0700 tmpfs /root
mount -t tmpfs -o mode=0755 tmpfs /var
mkdir /var/www
mount -t tmpfs -o mode=0755 tmpfs /var/www
mkdir "$input/scratch"
mount -t tmpfs -o mode=0700 tmpfs "$input/scratch"
printf 'STEP:overlays\n' >&2
mkdir "$input/scratch/bin-upper" "$input/scratch/bin-work" "$input/scratch/lib-upper" "$input/scratch/lib-work"
mount -t overlay overlay -o "lowerdir=/usr/bin,upperdir=$input/scratch/bin-upper,workdir=$input/scratch/bin-work" /usr/bin
mount -t overlay overlay -o "lowerdir=/usr/lib,upperdir=$input/scratch/lib-upper,workdir=$input/scratch/lib-work" /usr/lib
mkdir -p /usr/lib/node_modules
mount -t tmpfs -o mode=0755 tmpfs /usr/lib/node_modules
cp -a /home/carloabella.guest/getprio-pm2-tools.l47nKr49/install/node_modules/. /usr/lib/node_modules/
cp -a /home/carloabella.guest/getprio-pm2-tools.l47nKr49/npm /usr/lib/node_modules/npm
chown -R root:root /usr/lib/node_modules
printf 'STEP:tooling\n' >&2
ln -s /usr/lib/node_modules/npm/bin/npm-cli.js /usr/bin/npm
ip link set lo up
cd /root
printf 'STEP:harness\n' >&2
exec /usr/bin/setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs env -i PATH=/usr/bin:/bin HOME=/root GETPRIO_VM_INPUT="$input" GETPRIO_GUEST_NET_NAMESPACE="$net" /usr/bin/python3 "$input/test-production-launcher-lock-vm.py"
'''

def main():
    if os.geteuid() == 0 or os.environ.get('GETPRIO_RUN_PRIVATE_VM') != '1' or shutil.disk_usage('/').free < 3 * 1024**3:
        raise ValueError('nonroot opt-in and disk headroom required')
    lima = pathlib.Path(VM_HOME).resolve(strict=True)
    if str(lima) != VM_HOME or not (lima / 'oauth-test').is_dir(): raise ValueError('unexpected VM')
    executable = shutil.which('limactl')
    if not executable: raise ValueError('limactl unavailable')
    env = os.environ.copy(); env['LIMA_HOME'] = str(lima)
    def guest(args, **kwargs):
        return subprocess.run([executable, 'shell', 'oauth-test', '--', *args], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=360, **kwargs)
    check = guest(['sh', '-c', "if findmnt -rn -o FSTYPE | grep -Eq '^(9p|virtiofs|fuse\\..*|sshfs)$'; then exit 1; fi; test $(df -Pk / | awk 'NR==2 {print $4}') -gt 3145728; test ! -e /usr/bin/npm; test -f " + TOOLS + "/install/node_modules/pm2/package.json; printf ok"])
    if check.stdout != b'ok': raise ValueError('guest checks failed')
    archive_bytes = io.BytesIO(); redacted = []
    with tarfile.open(fileobj=archive_bytes, mode='w') as archive:
        for name in (*FILES, 'test-production-launcher-lock-vm.py'):
            item = ROOT / ('scripts/tests/' if name.startswith('test-') else 'scripts/') / name
            if item.is_symlink() or not item.is_file(): raise ValueError('source unavailable')
            data = item.read_bytes()
            if name in ('production-static-transaction.cjs', 'production-backend-adapter.py'):
                pattern = rb"(?<=PRODUCTION_MACHINE_SHA=')[0-9a-f]{64}(?=')" if name.endswith('.cjs') else rb"(?<=PRODUCTION_MACHINE_SHA = ')[0-9a-f]{64}(?=')"
                found = re.findall(pattern, data)
                if len(found) != 1: raise ValueError('machine pin unavailable')
                redacted.extend(found); data = re.sub(pattern, b'0' * 64, data)
            info = tarfile.TarInfo(name); info.size = len(data); info.mode = 0o600; info.mtime = 0
            archive.addfile(info, io.BytesIO(data))
    raw = archive_bytes.getvalue()
    if any(pin in raw for pin in redacted): raise ValueError('production pin remains')
    extract = "umask 077; d=$(mktemp -d /tmp/getprio-release-compose-input-XXXXXXXX); tar -xf - -C \"$d\"; printf '%s' \"$d\""
    directory = guest(['sudo', 'sh', '-c', extract], input=raw).stdout.decode('ascii')
    if not re.fullmatch(r'/tmp/getprio-release-compose-input-[A-Za-z0-9]+', directory): raise ValueError('unexpected input path')
    print('VM_INPUT_RETAINED', directory, flush=True)
    net = guest(['sudo', 'readlink', '/proc/1/ns/net']).stdout.decode('ascii').strip()
    if not re.fullmatch(r'net:\[[0-9]+\]', net): raise ValueError('guest namespace unavailable')
    result = guest(['sudo', 'unshare', '--mount', '--net', '--', 'sh', '-c', LAUNCH, 'fixture', directory, net])
    print(result.stdout.decode('utf8'), end='')

if __name__ == '__main__':
    try: main()
    except Exception as error:
        if isinstance(error, subprocess.CalledProcessError) and isinstance(error.stderr, bytes):
            steps = re.findall(rb'(?m)^STEP:(namespace|overlays|tooling|harness)$', error.stderr)
            if steps: print('Last launcher stage reached: ' + steps[-1].decode('ascii'), file=sys.stderr)
            allowed = ('private tmpfs required', 'nested mount refused', 'private tmpfs must start empty',
                       'private working directory required',
                       'capability boundary', 'inherited socket refused', 'unexpected network interface',
                       'network route refused', 'private tool mount missing', 'private input path required',
                       'unsafe input directory', 'unsafe input file', 'input hash mismatch',
                       'machine pin placeholder mismatch', 'private PM2 inventory changed',
                       'private worker unavailable', 'private daemon identity missing',
                       'private daemon identity mismatch', 'initial listener ancestry unverified',
                       'composed transaction failed', 'writer or daemon state uncertain')
            message = error.stderr.decode('utf8', errors='replace')
            lines = re.findall(r'test-production-release-root\.py", line ([0-9]+)', message)
            if lines: print('Fixture source line: ' + lines[-1], file=sys.stderr)
            kinds = re.findall(r'(?m)^(?:subprocess\.)?(CalledProcessError|TimeoutExpired|PermissionError|FileNotFoundError|RuntimeError|ValueError|OSError):', message)
            if kinds: print('Fixture exception type: ' + kinds[-1], file=sys.stderr)
            for token in re.findall(r'(?m)^PM2 diagnostic: (MODULE_NOT_FOUND|EACCES|ENOENT|EPERM|ENOSPC|EADDRINUSE)$', message):
                print('PM2 diagnostic: ' + token, file=sys.stderr)
            for action in re.findall(r'(?m)^PM2 action: (spawn|open|mkdir|access|chmod|connect)$', message):
                print('PM2 action: ' + action, file=sys.stderr)
            for path in re.findall(r'(?m)^PM2 path class: (/root/\.pm2|/usr/lib/node_modules|/usr/bin/node|/usr/bin/bash|/usr/bin/npm|/usr/bin|/var/www/getprio)$', message):
                print('PM2 path class: ' + path, file=sys.stderr)
            for failure in re.findall(r'(?m)^TRACE failure: (execve|execveat|chdir|setuid|setgid) (EACCES|EPERM|ENOENT)$', message):
                print('TRACE failure: ' + ' '.join(failure), file=sys.stderr)
            for path in re.findall(r'(?m)^TRACE path class: (/usr/bin/node|/usr/bin/bash|/usr/bin/npm|/root/\.pm2)$', message):
                print('TRACE path class: ' + path, file=sys.stderr)
            for item in re.findall(r'(?m)^FIXTURE_BACKEND:(pm2-command|pm2-inventory|pm2-cwd|pm2-executable|pm2-offline|pm2-pid|listener-unavailable|listener-ancestry|listener-parent|unsafe-tool|pm2-binary|RuntimeError|ValueError|PermissionError|FileNotFoundError|TimeoutExpired|CalledProcessError|other)$', message):
                print('FIXTURE_BACKEND:' + item, file=sys.stderr)
            for diagnostic in re.findall(r'(?m)^FIXTURE_(?:ACCESS (?:node|bash|npm) (?:executable=[01] mode=[0-7]{3}|unavailable)|MOUNT (?:bin|modules|root) noexec=[01])$', message):
                print(diagnostic, file=sys.stderr)
            for diagnostic in re.findall(r'(?m)^FIXTURE_(?:PATH (?:pm2root|module-root|pm2dir|pm2bin|pm2entry) (?:access=[01] mode=[0-7]{3} uid0=[01]|unavailable)|INTERPRETER pm2=(?:env-node|other))$', message):
                print(diagnostic, file=sys.stderr)
            for item in allowed:
                if item in message: print('Fixture diagnostic: ' + item, file=sys.stderr)
        print('Private VM outcome uncertain; retain fixture and verify processes before retry.', file=sys.stderr)
        sys.exit(1)
