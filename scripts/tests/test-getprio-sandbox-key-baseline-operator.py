import importlib.util
import pathlib
import hashlib
import stat
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('key_publisher',pathlib.Path(__file__).parents[1]/'getprio-sandbox-key-baseline-operator.py')
publisher=importlib.util.module_from_spec(spec);spec.loader.exec_module(publisher)


class KeyPublisherTest(unittest.TestCase):
    def test_pinned_operator_rejects_changed_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            path=pathlib.Path(directory)/'account.py'; path.write_text('VALUE = 7\n')
            expected=hashlib.sha256(path.read_bytes()).hexdigest()
            real_lstat=publisher.os.lstat
            def synthetic_root(value):
                item=real_lstat(value)
                return SimpleNamespace(st_mode=item.st_mode,st_uid=0,st_nlink=item.st_nlink,
                                       st_size=item.st_size,st_dev=item.st_dev,st_ino=item.st_ino)
            with patch.object(publisher,'ACCOUNT',path), patch.object(publisher,'ACCOUNT_SHA256',expected), \
                 patch.object(publisher.os,'lstat',side_effect=synthetic_root):
                # Temporary directories may have writable ancestors; the fixture only substitutes their ownership/mode.
                original=synthetic_root
                def protected(value):
                    item=original(value)
                    if pathlib.Path(value).is_dir(): item.st_mode = stat.S_IFDIR | 0o755
                    return item
                with patch.object(publisher.os,'lstat',side_effect=protected):
                    self.assertEqual(publisher.load_operator().VALUE,7)
                    path.write_text('VALUE = 8\n')
                    with self.assertRaises(ValueError): publisher.load_operator()

    def test_uses_distinct_fixed_paths_and_guarded_lock(self):
        calls=[]
        operator=SimpleNamespace(main=lambda fd,renewal:calls.append((fd,renewal)))
        renewal=((1,2,3,4),lambda: (1,2,3,4))
        with patch.object(publisher.os,'geteuid',return_value=0), patch.object(publisher,'load_operator',return_value=operator), \
             patch.object(sys,'argv',['fixture','--writers-independently-frozen','--existing-pending']):
            publisher.main(9,renewal)
        self.assertEqual(operator.CONFIG,publisher.CONFIG)
        self.assertEqual(operator.DESTINATION,publisher.DESTINATION)
        self.assertNotEqual(operator.DESTINATION.parent,pathlib.Path('/etc/getprio'))
        self.assertEqual(calls,[(9,renewal)])

    def test_rejects_missing_guard_before_loading(self):
        with patch.object(publisher.os,'geteuid',return_value=0), patch.object(publisher,'load_operator') as load, \
             patch.object(sys,'argv',['fixture','--writers-independently-frozen','--existing-pending']):
            with self.assertRaises(ValueError): publisher.main(9,None)
            load.assert_not_called()


if __name__=='__main__': unittest.main()
