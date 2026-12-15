import importlib.util
import pathlib
import os
import json
import shutil
import sys
import unittest
from unittest import mock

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

    def test_fixed_attach_helper_validates_and_executes_fixed_wrapper(self):
        helper_spec = importlib.util.spec_from_file_location('helper', pathlib.Path(__file__).resolve().parents[1] / 'sandbox-reference-cgroup-child.py')
        helper = importlib.util.module_from_spec(helper_spec); helper_spec.loader.exec_module(helper)
        channel = mock.Mock(); channel.recv.return_value = b'G'
        args = ['helper', '10', '11', '65534', '65534', helper.ROOT_PARENT, 'a'*64, '12', '13']
        with mock.patch.object(helper.sys, 'argv', args), mock.patch.object(helper.os, 'write', return_value=1), \
             mock.patch.object(helper.os, 'close'), mock.patch.object(helper.socket, 'socket', return_value=channel), \
             mock.patch.object(helper.os, 'execve', side_effect=RuntimeError('synthetic')) as execute:
            with self.assertRaisesRegex(RuntimeError, 'synthetic'):
                helper.main()
            self.assertEqual(execute.call_args.args[0], helper.PYTHON)
            self.assertEqual(execute.call_args.args[1][:3], [helper.PYTHON, '-I', helper.ISOLATE])
        args[5] = '/untrusted'
        with mock.patch.object(helper.sys, 'argv', args), mock.patch.object(helper.os, 'execve') as execute:
            with self.assertRaises(ValueError):
                helper.main()
            execute.assert_not_called()

    def test_fixed_attach_helper_rejects_invalid_identities(self):
        helper_spec = importlib.util.spec_from_file_location('helper', pathlib.Path(__file__).resolve().parents[1] / 'sandbox-reference-cgroup-child.py')
        helper = importlib.util.module_from_spec(helper_spec); helper_spec.loader.exec_module(helper)
        good = ['helper', '10', '11', '65534', '65534', helper.ROOT_PARENT, 'a'*64, '12', '13']
        for index, bad in [(1, '0'), (2, '10'), (3, '0'), (4, '-1'), (5, '/other'),
                           (6, '../root'), (7, '13'), (8, '01')]:
            args = good.copy(); args[index] = bad
            with mock.patch.object(helper.sys, 'argv', args), mock.patch.object(helper.os, 'execve') as execute:
                with self.assertRaises(ValueError):
                    helper.main()
                execute.assert_not_called()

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

    def test_parent_half_closes_after_complete_request(self):
        waits_for_eof = CHILD.replace("r=json.loads(p)", "assert s.recv(1) == b''\nr=json.loads(p)")
        result = ipc.exchange(argv=(sys.executable, '-c', waits_for_eof), operation_id='a'*64,
                              request={}, verify_boundary=lambda: True, verify_child=lambda pid, fd: True,
                              attach_fd=self.attach_fd)
        self.assertEqual(result, {'ok': True})

    def test_parent_interoperates_with_node_socket_transport(self):
        node = shutil.which('node')
        self.assertIsNotNone(node)
        module = pathlib.Path(__file__).resolve().parents[1] / 'sandbox-reference-socket.cjs'
        program = """const fs=require('node:fs'),net=require('node:net');
const fd=Number(process.argv.at(-1));fs.writeSync(fd,Buffer.from('A'));
const ack=Buffer.alloc(1);if(fs.readSync(fd,ack,0,1,null)!==1||ack.toString()!=='G')process.exit(1);
const socket=new net.Socket({fd,readable:true,writable:true,allowHalfOpen:true});
const {serveSocket}=require(MODULE);
serveSocket(socket,{operationId:'a'.repeat(64),dependencies:{verifyBoundary:async()=>true},
handle:async(bytes,{operationId})=>Buffer.from(JSON.stringify({operationId,result:{ok:true}}))}).catch(()=>{process.exitCode=1});""".replace('MODULE', json.dumps(str(module)))
        result = ipc.exchange(argv=(node, '-e', program), operation_id='a'*64, request={},
                              verify_boundary=lambda: True, verify_child=lambda pid, fd: True,
                              attach_fd=self.attach_fd)
        self.assertEqual(result, {'ok': True})

    def test_fragmented_frame_is_accepted(self):
        fragmented = CHILD.replace("s.sendall(len(out).to_bytes(4,'big')+out)",
                                   "[(s.sendall(bytes([item])), __import__('time').sleep(.001)) for item in len(out).to_bytes(4,'big')+out]")
        result = ipc.exchange(argv=(sys.executable, '-c', fragmented), operation_id='a'*64,
                              request={}, verify_boundary=lambda: True, verify_child=lambda pid, fd: True,
                              attach_fd=self.attach_fd)
        self.assertEqual(result, {'ok': True})

    def test_partial_writes_are_retried(self):
        channel = mock.Mock()
        channel.send.side_effect = [1, 2]
        with mock.patch.object(ipc, 'wait_ready'):
            ipc.send_bytes(channel, b'abc', 10, lambda: True)
        self.assertEqual([call.args[0] for call in channel.send.call_args_list], [b'abc', b'bc'])

    def test_wrong_nonce(self):
        bad = CHILD.replace("r['operationId']", "'b'*64")
        with self.assertRaises(ValueError):
            ipc.exchange(argv=(sys.executable, '-c', bad), operation_id='a'*64,
                         request={}, verify_boundary=lambda: True, verify_child=lambda pid, fd: True, attach_fd=self.attach_fd)

if __name__ == '__main__':
    unittest.main()
