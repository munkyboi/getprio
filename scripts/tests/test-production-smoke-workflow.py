import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


class SmokeWorkflow(unittest.TestCase):
    def test_manual_main_revision_scoped_smoke(self):
        text = (ROOT / '.github/workflows/production-smoke.yml').read_text()
        self.assertIn('on:\n  workflow_dispatch:', text)
        self.assertNotIn('  push:', text)
        self.assertNotIn('  workflow_run:', text)
        self.assertIn('  contents: read', text)
        self.assertIn('  group: production-deploy', text)
        self.assertIn('  cancel-in-progress: false', text)
        self.assertIn('      name: production', text)
        self.assertIn('persist-credentials: false', text)
        self.assertIn('SMOKE_EXPECTED_DEPLOY_SHA: ${{ inputs.expected_sha }}', text)
        self.assertIn('"$GITHUB_REF" == refs/heads/main', text)
        self.assertIn('"$SMOKE_EXPECTED_DEPLOY_SHA" =~ ^[a-f0-9]{40}$', text)
        self.assertIn('node scripts/smoke-test.mjs --stage platform', text)
        self.assertNotIn('continue-on-error', text)
        self.assertNotIn('production-fetch-remote.py', text)
        self.assertNotIn('ssh ', text)


if __name__ == '__main__':
    unittest.main()
