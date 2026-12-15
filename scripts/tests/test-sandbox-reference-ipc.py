import importlib.util
import pathlib
import os
import sys
import unittest

spec = importlib.util.spec_from_file_location('ipc', pathlib.Path(__file__).resolve().parents[1] / 'sandbox-reference-ipc.py')
ipc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ipc)
CHILD = '''import json, socket, sys
s=socket.socket(fileno=int(sys.argv[2]))
s.sendall(b'A')
if s.recv(1)!=b'G': sys.exit(1)
n=int.from_bytes(s.recv(4),'big')
p=b''
while len(p)<n: p+=s.recv(n-len(p))
r=json.loads(p)
out=json.dumps({'operationId':r['operationId'],'result':{'ok':True}}).encode()
s.sendall(len(out).to_bytes(4,'big')+out)
'''

class Tests(unittest.TestCase):
    def setUp(self):
        self.attach_fd = os.open(os.devnull, os.O_WRONLY)

    def tearDown(self):
        os.close(self.attach_fd)
    def test_roundtrip(self):
        self.assertEqual(ipc.exchange(argv=(sys.executable, '-c', CHILD), operation_id='a'*64,
                                      request={'release':'synthetic'}, verify_boundary=lambda: True, verify_child=lambda pid, fd: True, attach_fd=self.attach_fd), {'ok': True})

    def test_attach_helper_handshakes_before_exec(self):
        read_fd, write_fd = os.pipe()
        try:
            helper = str(pathlib.Path(__file__).resolve().parents[1] / 'sandbox-reference-cgroup-child.py')
            target = CHILD.replace("s.sendall(b'A')\nif s.recv(1)!=b'G': sys.exit(1)\n", '').replace('int(sys.argv[2])', 'int(sys.argv[1])')
            result = ipc.exchange(argv=(sys.executable, helper, sys.executable, '-c', target),
                                  operation_id='a'*64, request={}, verify_boundary=lambda: True,
                                  verify_child=lambda pid, fd: os.read(read_fd, 1) == b'0', attach_fd=write_fd)
            self.assertEqual(result, {'ok': True})
        finally:
            os.close(read_fd)
            os.close(write_fd)

    def test_boundary_loss_and_timeout(self):
        with self.assertRaises(ValueError):
            ipc.exchange(argv=(sys.executable, '-c', CHILD), operation_id='a'*64,
                         request={}, verify_boundary=lambda: False, verify_child=lambda pid, fd: True, attach_fd=self.attach_fd)
        with self.assertRaises(ValueError):
            ipc.exchange(argv=(sys.executable, '-c', 'import time;time.sleep(5)'), operation_id='a'*64,
                         request={}, verify_boundary=lambda: True, verify_child=lambda pid, fd: True, attach_fd=self.attach_fd, timeout=0.2)

    def test_boundary_changes_while_child_runs(self):
        calls = []
        def verify():
            calls.append(True)
            return len(calls) < 3
        with self.assertRaises(ValueError):
            ipc.exchange(argv=(sys.executable, '-c', 'import time;time.sleep(5)'), operation_id='a'*64,
                         request={}, verify_boundary=verify, verify_child=lambda pid, fd: True, attach_fd=self.attach_fd, timeout=2)
        self.assertGreaterEqual(len(calls), 3)

    def test_duplicate_and_trailing_bytes_rejected(self):
        duplicate = CHILD.replace("out=json.dumps({'operationId':r['operationId'],'result':{'ok':True}}).encode()", "out=('{\"operationId\":\"'+r['operationId']+'\",\"result\":{},\"result\":{}}').encode()")
        trailing = CHILD.replace("s.sendall(len(out).to_bytes(4,'big')+out)", "s.sendall(len(out).to_bytes(4,'big')+out+b'x')")
        for program in (duplicate, trailing):
            with self.assertRaises(ValueError):
                ipc.exchange(argv=(sys.executable, '-c', program), operation_id='a'*64,
                             request={}, verify_boundary=lambda: True, verify_child=lambda pid, fd: True, attach_fd=self.attach_fd)

    def test_wrong_nonce(self):
        bad = CHILD.replace("r['operationId']", "'b'*64")
        with self.assertRaises(ValueError):
            ipc.exchange(argv=(sys.executable, '-c', bad), operation_id='a'*64,
                         request={}, verify_boundary=lambda: True, verify_child=lambda pid, fd: True, attach_fd=self.attach_fd)

if __name__ == '__main__':
    unittest.main()
