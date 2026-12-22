import importlib.util
import json
import hashlib
import pathlib
import os
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('fresh_renew', pathlib.Path(__file__).parents[1] / 'sandbox-fresh-renew.py')
renew = importlib.util.module_from_spec(spec)
spec.loader.exec_module(renew)


class Generations(unittest.TestCase):
    def setUp(self):
        self.base = {'version': 1, 'release': 'a' * 40, 'issuedAt': 100, 'expiresAt': 5000,
                     'clusterId': '1', 'databaseId': '2', 'roleId': '5', 'productionClusterId': '8', 'productionDatabaseId': '9'}
        self.account = {'version': 1, 'release': 'a' * 40, 'roleId': '3', 'issuedAt': 100, 'expiresAt': 5000}
        self.key = {**self.account, 'roleId': '4'}

    def run_check(self, previous=99):
        raw = [json.dumps(v, separators=(',', ':')) for v in (self.base, self.key)]
        fingerprint = hashlib.sha256(b'8:4').hexdigest()
        prod = hashlib.sha256(b'8:9').hexdigest()
        identity = {'clusterId': '1', 'databaseId': '2', 'roleId': '5'}
        return renew.validate_generation(*raw, previous, 1000, fingerprint, prod, identity)

    def test_measured_generation_advances(self):
        self.assertEqual(self.run_check(), 100)

    def test_rejects_collision_or_clock_rollback(self):
        for previous in (100, 101):
            with self.assertRaises(ValueError): self.run_check(previous)

    def test_rejects_mixed_generation_and_same_role(self):
        self.key['issuedAt'] = 99
        with self.assertRaises(ValueError): self.run_check()
        self.key['issuedAt'] = 100
        self.key['roleId'] = self.account['roleId']
        with self.assertRaises(ValueError): self.run_check()

    def test_rejects_extra_fields_and_shared_cluster(self):
        self.base['extra'] = True
        with self.assertRaises(ValueError): self.run_check()
        del self.base['extra']
        self.base['clusterId'] = self.base['productionClusterId']
        with self.assertRaises(ValueError): self.run_check()

    def test_rejects_wrong_database_identity(self):
        self.base['productionDatabaseId'] = '10'
        with self.assertRaises(ValueError): self.run_check()

    def test_publication_is_roles_first_and_rejects_reusing_generation(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            dirs = [os.path.join(root, str(i)) for i in range(2)]
            for path in dirs: os.mkdir(path, 0o700)
            names = ['base', 'key']
            docs = [json.dumps(v, separators=(',', ':')) for v in (self.base, self.key)]
            renew.publish_generation(dirs, names, docs, os.geteuid(), os.getegid(), 100, lambda: True)
            for directory, name, raw in zip(dirs, names, docs):
                self.assertEqual((pathlib.Path(directory) / name).read_text(), raw)
            with self.assertRaises(ValueError):
                renew.publish_generation(dirs, names, docs, os.geteuid(), os.getegid(), 100, lambda: True)

    def test_interruption_before_base_does_not_reuse_role_generation(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            dirs = [os.path.join(root, str(i)) for i in range(2)]
            for path in dirs: os.mkdir(path, 0o700)
            docs = [json.dumps(v, separators=(',', ':')) for v in (self.base, self.key)]
            actual = os.replace
            def interrupt(src, dst, **kwargs):
                if dst == 'base': raise OSError('injected interruption')
                return actual(src, dst, **kwargs)
            with mock.patch.object(renew.os, 'replace', side_effect=interrupt):
                with self.assertRaises(OSError):
                    renew.publish_generation(dirs, ['base', 'key'], docs, os.geteuid(), os.getegid(), 100, lambda: True)
            self.assertFalse((pathlib.Path(dirs[0]) / 'base').exists())
            with self.assertRaises(ValueError):
                renew.publish_generation(dirs, ['base', 'key'], docs, os.geteuid(), os.getegid(), 100, lambda: True)

    def test_rejects_duplicate_destinations(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            docs = [json.dumps(v, separators=(',', ':')) for v in (self.base, self.key)]
            with self.assertRaises(ValueError):
                renew.publish_generation([root, root], ['same', 'same'], docs, os.geteuid(), os.getegid(), 100, lambda: True)

    def test_rejects_symlink_ancestor(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            target = os.path.join(root, 'target')
            os.mkdir(target, 0o700)
            os.symlink(target, os.path.join(root, 'link'))
            with self.assertRaises(OSError):
                renew.open_owned_directory(os.path.join(root, 'link'), os.geteuid())

    def test_every_failed_replacement_leaves_only_matching_or_rejected_authorities(self):
        for failing in ('key', 'base'):
            with self.subTest(failing=failing), tempfile.TemporaryDirectory() as root:
                root = os.path.realpath(root)
                dirs = [os.path.join(root, str(i)) for i in range(2)]
                for path in dirs: os.mkdir(path, 0o700)
                names = ['base', 'key']
                docs = [json.dumps(v, separators=(',', ':')) for v in (self.base, self.key)]
                renew.publish_generation(dirs, names, docs, os.geteuid(), os.getegid(), 100, lambda: True)
                next_docs = [json.dumps({**v, 'issuedAt': 101}, separators=(',', ':')) for v in (self.base, self.key)]
                actual = os.replace
                def interrupt(src, dst, **kwargs):
                    if dst == failing: raise OSError('injected interruption')
                    return actual(src, dst, **kwargs)
                with mock.patch.object(renew.os, 'replace', side_effect=interrupt):
                    with self.assertRaises(OSError):
                        renew.publish_generation(dirs, names, next_docs, os.geteuid(), os.getegid(), 101, lambda: True)
                current = [json.loads((pathlib.Path(d) / n).read_text())['issuedAt'] for d, n in zip(dirs, names)]
                self.assertEqual(current[0], 100)
                self.assertTrue(all(value in (100, 101) for value in current))

    def test_boundary_loss_preserves_old_base(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            dirs = [os.path.join(root, str(i)) for i in range(2)]
            for directory in dirs: os.mkdir(directory, 0o700)
            names = ['base', 'key']
            old = [json.dumps(v, separators=(',', ':')) for v in (self.base, self.key)]
            renew.publish_generation(dirs, names, old, os.geteuid(), os.getegid(), 100, lambda: True)
            new = [json.dumps({**v, 'issuedAt': 101}, separators=(',', ':')) for v in (self.base, self.key)]
            count = 0
            def boundary():
                nonlocal count
                count += 1
                return count < 4
            with self.assertRaises(ValueError):
                renew.publish_generation(dirs, names, new, os.geteuid(), os.getegid(), 101, boundary)
            self.assertEqual((pathlib.Path(dirs[0]) / 'base').read_text(), old[0])

    def test_boundary_loss_after_base_commit_is_uncertain_not_rolled_back(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            dirs = [os.path.join(root, str(i)) for i in range(2)]
            for directory in dirs: os.mkdir(directory, 0o700)
            docs = [json.dumps(v, separators=(',', ':')) for v in (self.base, self.key)]
            count = 0
            def boundary():
                nonlocal count
                count += 1
                return count < 5
            with self.assertRaises(ValueError):
                renew.publish_generation(dirs, ['base', 'key'], docs, os.geteuid(), os.getegid(), 100, boundary)
            for directory, name, raw in zip(dirs, ['base', 'key'], docs):
                self.assertEqual((pathlib.Path(directory) / name).read_text(), raw)

    def test_composed_renewal_rejects_bad_measurement_before_publication(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            dirs = [os.path.join(root, str(i)) for i in range(2)]
            for directory in dirs: os.mkdir(directory, 0o700)
            names = ['base', 'key']
            docs = [json.dumps(v, separators=(',', ':')) for v in (self.base, self.key)]
            values = dict(zip(names, docs))
            role_fp = lambda role: hashlib.sha256(('8:' + role).encode()).hexdigest()
            kwargs = dict(verify_boundary=lambda: True, directories=dirs, names=names, owner=os.geteuid(),
                          group=os.getegid(), now_ms=lambda: 1000, production_database_fingerprint=role_fp('9'),
                          key_fingerprint=role_fp('4'),
                          sandbox_identity={'clusterId': '1', 'databaseId': '2', 'roleId': '5'})
            with self.assertRaises(ValueError):
                renew.renew_once(measure=lambda: {**values, 'key': '{}'}, **kwargs)
            self.assertTrue(all(not (pathlib.Path(d) / n).exists() for d, n in zip(dirs, names)))
            renew.renew_once(measure=lambda: values, **kwargs)
            self.assertTrue(all((pathlib.Path(d) / n).read_text() == raw for d, n, raw in zip(dirs, names, docs)))

    def test_pending_receipt_binds_exact_bytes_and_blocks_unreviewed_restart(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            dirs = [os.path.join(root, str(i)) for i in range(2)]
            control = os.path.join(root, 'control')
            for directory in [*dirs, control]: os.mkdir(directory, 0o700)
            names = ['base', 'key']; docs = [json.dumps(v, separators=(',', ':')) for v in (self.base, self.key)]
            fd = renew.open_owned_directory(control, os.geteuid())
            try:
                self.assertIsNone(renew.verify_previous_generation(fd, dirs, names, os.geteuid(), os.getegid()))
                pending = renew.begin_pending(fd)
                with self.assertRaises(ValueError): renew.verify_previous_generation(fd, dirs, names, os.geteuid(), os.getegid())
                renew.publish_generation(dirs, names, docs, os.geteuid(), os.getegid(), 100, lambda: True)
                renew.complete_pending(fd, pending, 100, docs, dirs, names, os.geteuid(), os.getegid(), lambda: True)
                self.assertEqual(renew.verify_previous_generation(fd, dirs, names, os.geteuid(), os.getegid()), 100)
                (pathlib.Path(dirs[1]) / names[1]).write_text('{"issuedAt":100}')
                with self.assertRaises(ValueError): renew.verify_previous_generation(fd, dirs, names, os.geteuid(), os.getegid())
            finally: os.close(fd)

    def test_partial_first_generation_without_receipt_is_refused(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            dirs = [os.path.join(root, str(i)) for i in range(2)]
            control = os.path.join(root, 'control')
            for directory in [*dirs, control]: os.mkdir(directory, 0o700)
            partial = pathlib.Path(dirs[1]) / 'key'; partial.write_text('{}'); partial.chmod(0o640)
            fd = renew.open_owned_directory(control, os.geteuid())
            try:
                with self.assertRaises(ValueError): renew.verify_previous_generation(fd, dirs, ['base', 'key'], os.geteuid(), os.getegid())
            finally: os.close(fd)

    def test_receipt_and_marker_faults_do_not_blindly_retry_partial_state(self):
        for stage in ('receipt-replace', 'receipt-fsync', 'marker-unlink', 'marker-fsync'):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as root:
                root = os.path.realpath(root); dirs = [os.path.join(root, str(i)) for i in range(2)]; control = os.path.join(root, 'control')
                for directory in [*dirs, control]: os.mkdir(directory, 0o700)
                names = ['base', 'key']; docs = [json.dumps(v, separators=(',', ':')) for v in (self.base, self.key)]
                fd = renew.open_owned_directory(control, os.geteuid())
                try:
                    pending = renew.begin_pending(fd)
                    renew.publish_generation(dirs, names, docs, os.geteuid(), os.getegid(), 100, lambda: True)
                    real_replace = os.replace; real_unlink = os.unlink; real_fsync = os.fsync; control_syncs = 0
                    def replace(src, dst, **kwargs):
                        if stage == 'receipt-replace' and dst == 'renew-complete.json': raise OSError('injected receipt replace')
                        return real_replace(src, dst, **kwargs)
                    def unlink(name, **kwargs):
                        if stage == 'marker-unlink' and name == 'renew.pending': raise OSError('injected unlink')
                        return real_unlink(name, **kwargs)
                    def fsync(handle):
                        nonlocal control_syncs
                        if handle == fd:
                            control_syncs += 1
                            if (stage == 'receipt-fsync' and control_syncs == 1) or (stage == 'marker-fsync' and control_syncs == 2):
                                raise OSError('injected directory fsync')
                        return real_fsync(handle)
                    with mock.patch.object(renew.os, 'replace', side_effect=replace), mock.patch.object(renew.os, 'unlink', side_effect=unlink), mock.patch.object(renew.os, 'fsync', side_effect=fsync):
                        with self.assertRaises(OSError): renew.complete_pending(fd, pending, 100, docs, dirs, names, os.geteuid(), os.getegid(), lambda: True)
                    if stage == 'marker-fsync':
                        self.assertEqual(renew.verify_previous_generation(fd, dirs, names, os.geteuid(), os.getegid()), 100)
                    else:
                        with self.assertRaises(ValueError): renew.verify_previous_generation(fd, dirs, names, os.geteuid(), os.getegid())
                finally: os.close(fd)



if __name__ == '__main__':
    unittest.main()
