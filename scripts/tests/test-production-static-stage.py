import importlib.util
import io
import pathlib
import tarfile
import tempfile
import unittest
from unittest import mock

path = pathlib.Path(__file__).resolve().parents[1] / 'production-static-stage.py'
spec = importlib.util.spec_from_file_location('static_stage', path)
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)


def bundle(entries):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode='w') as archive:
        for name, content, kind in entries:
            entry = tarfile.TarInfo(name)
            entry.mode = 0o644
            if kind == 'link':
                entry.type = tarfile.SYMTYPE
                entry.linkname = '/etc/passwd'
                archive.addfile(entry)
            else:
                entry.size = len(content)
                archive.addfile(entry, io.BytesIO(content))
    data.seek(0)
    return data


class StaticStage(unittest.TestCase):
    def fixture(self):
        return [(surface + '/index.html', surface.encode(), 'file') for surface in stage.SURFACES]

    def test_extracts_five_surface_bundle(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory).resolve()
            stage.extract_bundle(bundle(self.fixture()), root)
            self.assertEqual((root / 'customer/index.html').read_bytes(), b'customer')

    def test_refuses_traversal_links_and_duplicates(self):
        for bad in ([('../outside', b'x', 'file')], [('vendor/link', b'', 'link')], [('vendor/index.html', b'x', 'file'), ('vendor/index.html', b'y', 'file')]):
            with self.subTest(bad=bad), tempfile.TemporaryDirectory() as directory:
                archive, root = bundle(bad), pathlib.Path(directory).resolve()
                with self.assertRaises(ValueError):
                    stage.extract_bundle(archive, root)

    def test_refuses_nonempty_stage_and_missing_surfaces(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory).resolve()
            (root / 'already').write_text('fixture')
            archive = bundle(self.fixture())
            with self.assertRaises(ValueError): stage.extract_bundle(archive, root)
        with tempfile.TemporaryDirectory() as directory:
            archive, root = bundle([('frontend/index.html', b'x', 'file')]), pathlib.Path(directory).resolve()
            with self.assertRaises(ValueError): stage.extract_bundle(archive, root)

    def test_refuses_excessive_depth_and_implicit_directory_count(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = bundle([('frontend/' + '/'.join(['x'] * 33) + '/index.html', b'x', 'file')])
            root = pathlib.Path(directory).resolve()
            with self.assertRaises(ValueError):
                stage.extract_bundle(archive, root)
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(stage, 'MAX_FILES', 3):
            archive, root = bundle([('frontend/a/b/c/index.html', b'x', 'file')]), pathlib.Path(directory).resolve()
            with self.assertRaises(ValueError):
                stage.extract_bundle(archive, root)

    def test_refuses_file_larger_than_per_file_limit(self):
        entry = tarfile.TarInfo('developer/large.apk')
        entry.size = stage.MAX_FILE_BYTES + 1
        entry.mode = 0o644
        with tempfile.TemporaryDirectory() as directory:
            archive, root = io.BytesIO(entry.tobuf() + bytes(1024)), pathlib.Path(directory).resolve()
            with self.assertRaisesRegex(ValueError, 'unsupported'):
                stage.extract_bundle(archive, root)

if __name__ == '__main__': unittest.main()
