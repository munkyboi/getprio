import pathlib
import os
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


class WorkflowTests(unittest.TestCase):
    def test_host_key_scan_ignores_banners_and_only_records_pinned_key(self):
        source = (ROOT / '.github/workflows/deploy-digitalocean.yml').read_text()
        start = source.index('          matched=0')
        end = source.index('          (( matched == 1 ))', start)
        block = '\n'.join(line[10:] for line in source[start:end].splitlines())
        with tempfile.TemporaryDirectory() as tmp:
            directory = pathlib.Path(tmp)
            scan = directory / 'ssh-keyscan'
            scan.write_text('#!/bin/sh\nprintf "# example:22 SSH-2.0-banner\\nexample ssh-ed25519 other\\nexample ssh-ed25519 pinned\\n"\n')
            keygen = directory / 'ssh-keygen'
            keygen.write_text('#!/bin/sh\nread -r kind data\n[ "$kind" = ssh-ed25519 ] || exit 255\nprintf "256 SHA256:%s fixture\\n" "$data"\n')
            scan.chmod(0o755)
            keygen.chmod(0o755)
            hosts = directory / 'known_hosts'
            env = dict(os.environ, PATH=f'{tmp}:/usr/bin:/bin', DO_HOST='example', DO_PORT='22',
                       DO_SSH_HOST_FINGERPRINT='SHA256:pinned', hosts=str(hosts))
            result = subprocess.run(['bash', '-euo', 'pipefail', '-c', block + '\n[ "$matched" = 1 ]'], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(hosts.read_text(), 'example ssh-ed25519 pinned\n')

    def test_single_locked_release_uses_restricted_transport(self):
        source = (ROOT / '.github/workflows/deploy-digitalocean.yml').read_text()
        self.assertEqual(source.count('Fetch and release under the runtime lock'), 1)
        self.assertNotIn('Hold until locked transport and release are integrated', source)
        self.assertNotIn('Transfer static bundle under the runtime lock', source)
        self.assertNotIn('Deploy over SSH', source)
        self.assertIn('fetch-depth: 0', source)
        self.assertIn('persist-credentials: false', source)
        self.assertIn('production-fetch-remote.py', source)
        self.assertIn('{ cat "$bundle"; tar -C "$STATIC_STAGE" -cf - .; } | ssh', source)
        for flag in ('-F /dev/null', 'ForwardAgent=no', 'ProxyCommand=none', 'GlobalKnownHostsFile=/dev/null', 'StrictHostKeyChecking=yes'):
            self.assertIn(flag, source)


if __name__ == '__main__': unittest.main()
