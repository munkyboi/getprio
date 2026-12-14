import hashlib
import importlib.util
import io
import os
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import unittest

path = pathlib.Path(__file__).resolve().parents[1] / 'production-host-stage.py'
spec = importlib.util.spec_from_file_location('host_stage', path)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


def archive(entries):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode='w') as tar:
        for name, data, kind in entries:
            info = tarfile.TarInfo(name); info.type = kind; info.size = len(data) if kind == tarfile.REGTYPE else 0
            tar.addfile(info, io.BytesIO(data) if kind == tarfile.REGTYPE else None)
    return out.getvalue()


class StageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name); self.root.chmod(0o700)
        self.manifest = {'one.py': hashlib.sha256(b'one').hexdigest(), 'two.py': hashlib.sha256(b'two').hexdigest()}
        self.entries = [('one.py', b'one', tarfile.REGTYPE), ('two.py', b'two', tarfile.REGTYPE)]

    def test_stages_exact_files_and_refuses_overwrite(self):
        module.stage_bundle(archive(self.entries), self.root, self.manifest, os.getuid())
        target = self.root / 'getprio-host-stage'
        self.assertEqual((target / 'one.py').read_bytes(), b'one')
        self.assertEqual((target / 'two.py').stat().st_mode & 0o777, 0o600)
        with self.assertRaises(FileExistsError): module.stage_bundle(archive(self.entries), self.root, self.manifest, os.getuid())
        self.assertEqual((target / 'one.py').read_bytes(), b'one')

    def test_bad_archive_fails_before_creating_stage(self):
        for entries in (self.entries[:1], self.entries + [self.entries[0]], [('one.py', b'bad', tarfile.REGTYPE), self.entries[1]],
                        [('../one.py', b'one', tarfile.REGTYPE), self.entries[1]], [('one.py', b'', tarfile.SYMTYPE), self.entries[1]]):
            with self.assertRaises(ValueError): module.stage_bundle(archive(entries), self.root, self.manifest, os.getuid())
            self.assertFalse((self.root / 'getprio-host-stage').exists())

    def test_invalid_parent_and_oversized_archive_refuse(self):
        self.root.chmod(0o755)
        with self.assertRaisesRegex(ValueError, 'unsafe stage parent'): module.stage_bundle(archive(self.entries), self.root, self.manifest, os.getuid())
        self.root.chmod(0o700)
        with self.assertRaisesRegex(ValueError, 'too large'): module.stage_bundle(b'x' * (module.MAX_ARCHIVE + 1), self.root, self.manifest, os.getuid())

    def test_local_cli_refuses(self):
        result = subprocess.run([sys.executable, '-I', str(path)], input=b'', capture_output=True, check=False)
        self.assertNotEqual(result.returncode, 0)


if __name__ == '__main__': unittest.main()
