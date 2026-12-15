import fcntl
import hashlib
import importlib.util
import os
import pathlib
import tempfile
import unittest
from types import SimpleNamespace

spec=importlib.util.spec_from_file_location('pair',pathlib.Path(__file__).parents[1]/'sandbox-baseline-pair.py')
pair=importlib.util.module_from_spec(spec); spec.loader.exec_module(pair)


class PairTest(unittest.TestCase):
    def test_account_operator_pins_current_baseline_helper(self):
        scripts=pathlib.Path(__file__).parents[1]
        spec=importlib.util.spec_from_file_location('account',scripts/'getprio-sandbox-account-baseline-operator.py')
        account=importlib.util.module_from_spec(spec); spec.loader.exec_module(account)
        self.assertEqual(account.HELPER_SHA256,hashlib.sha256((scripts/'getprio-sandbox-baseline-operator.py').read_bytes()).hexdigest())

    def test_pair_retains_single_lock_and_order(self):
        with tempfile.TemporaryDirectory() as directory:
            path=pathlib.Path(directory)/'lock'; path.touch(); fd=os.open(path,os.O_RDWR)
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB); events=[]
            def phase(name):
                def run(inherited):
                    self.assertEqual(inherited,fd); events.append(name)
                    other=os.open(path,os.O_RDWR)
                    try:
                        with self.assertRaises(BlockingIOError): fcntl.flock(other,fcntl.LOCK_EX|fcntl.LOCK_NB)
                    finally: os.close(other)
                return SimpleNamespace(main=run)
            try:
                pair.publish_pair(fd,phase('baseline'),phase('account'),lambda value:(os.fstat(value).st_dev,os.fstat(value).st_ino))
                self.assertEqual(events,['baseline','account'])
            finally: os.close(fd)

    def test_refuses_second_phase_if_marker_identity_changes(self):
        values=iter([(1,2),(1,3)]); calls=[]
        with self.assertRaises(ValueError):
            pair.publish_pair(1,SimpleNamespace(main=lambda _: calls.append('baseline')),
                              SimpleNamespace(main=lambda _: calls.append('account')),lambda _:next(values))
        self.assertEqual(calls,['baseline'])

    def test_passes_authenticated_renewal_to_both_phases(self):
        calls=[]; renewal=((1,2,3,4),lambda:(1,2,8,9))
        first=SimpleNamespace(main=lambda fd,ctx:calls.append(('baseline',fd,ctx)))
        second=SimpleNamespace(main=lambda fd,ctx:calls.append(('account',fd,ctx)))
        pair.publish_pair(7,first,second,lambda _:(1,2,8,9),renewal)
        self.assertEqual(calls,[('baseline',7,renewal),('account',7,renewal)])


if __name__=='__main__': unittest.main()
