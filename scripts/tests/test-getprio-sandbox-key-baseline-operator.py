import importlib.util
import pathlib
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('key_publisher',pathlib.Path(__file__).parents[1]/'getprio-sandbox-key-baseline-operator.py')
publisher=importlib.util.module_from_spec(spec);spec.loader.exec_module(publisher)


class KeyPublisherTest(unittest.TestCase):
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
