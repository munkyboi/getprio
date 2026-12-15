import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


class WorkflowTests(unittest.TestCase):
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
