import importlib.util
import json
import pathlib
import shutil
import socket
import subprocess
import threading
import unittest

root = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('attestation', root / 'sandbox-reference-pg-attestation.py')
attestation = importlib.util.module_from_spec(spec); spec.loader.exec_module(attestation)

class Tests(unittest.TestCase):
    def test_python_parent_and_node_child_interoperate(self):
        node = shutil.which('node'); self.assertIsNotNone(node)
        module = root / 'sandbox-reference-pg-attestation.cjs'
        program = """const net=require('node:net');
const socket=new net.Socket({fd:Number(process.argv.at(-1)),readable:true,writable:true,allowHalfOpen:true});
require(MODULE).requestAttestation(socket,{operationId:'a'.repeat(64),pid:123,startTime:'456'}).catch(()=>{process.exitCode=1});""".replace('MODULE',json.dumps(str(module)))
        parent, child = socket.socketpair(); observed=[]
        process=subprocess.Popen([node,'-e',program,str(child.fileno())],pass_fds=(child.fileno(),),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        child.close()
        try:
            value=attestation.approve(parent,'a'*64,lambda:True,lambda item: observed.append(item.copy()) or True)
            self.assertEqual(value,{'operationId':'a'*64,'pid':123,'startTime':'456'})
            self.assertEqual(len(observed),2)
            self.assertEqual(process.wait(timeout=5),0)
        finally:
            if process.poll() is None: process.kill(); process.wait(timeout=5)

    def test_refuses_nonce_duplicate_extra_and_unverified_server(self):
        operation='a'*64
        for mode in ('nonce','duplicate','extra','server'):
            with self.subTest(mode=mode):
                parent, child=socket.socketpair()
                value={'operationId':operation,'pid':123,'startTime':'456'}
                raw=json.dumps(value,separators=(',',':')).encode()
                if mode=='nonce': value['operationId']='b'*64; raw=json.dumps(value,separators=(',',':')).encode()
                if mode=='duplicate': raw=raw.replace(b'"pid":123',b'"pid":123,"pid":123')
                frame=len(raw).to_bytes(4,'big')+raw+(b'x' if mode=='extra' else b'')
                def send():
                    try: child.sendall(frame); child.shutdown(socket.SHUT_WR); child.recv(1)
                    except OSError: pass
                    finally: child.close()
                worker=threading.Thread(target=send); worker.start()
                try:
                    with self.assertRaises(ValueError):
                        attestation.approve(parent,operation,lambda:True,lambda item: mode!='server',timeout=2)
                finally:
                    worker.join(timeout=3)
                    self.assertFalse(worker.is_alive())

    def test_boundary_loss_between_server_checks_refuses_ack(self):
        parent,child=socket.socketpair(); active=[True]; replies=[]
        raw=json.dumps({'operationId':'a'*64,'pid':123,'startTime':'456'},separators=(',',':')).encode()
        def send():
            try:
                child.sendall(len(raw).to_bytes(4,'big')+raw); child.shutdown(socket.SHUT_WR)
                replies.append(child.recv(1))
            finally: child.close()
        worker=threading.Thread(target=send); worker.start()
        def verify_server(item):
            active[0]=False
            return True
        try:
            with self.assertRaises(ValueError):
                attestation.approve(parent,'a'*64,lambda:active[0],verify_server,timeout=2)
        finally:
            worker.join(timeout=3)
            self.assertFalse(worker.is_alive())
            self.assertEqual(replies,[b''])

    def test_node_child_refuses_wrong_ack_and_disconnect(self):
        node=shutil.which('node'); self.assertIsNotNone(node)
        module=root / 'sandbox-reference-pg-attestation.cjs'
        program="""const net=require('node:net');
const socket=new net.Socket({fd:Number(process.argv.at(-1)),readable:true,writable:true,allowHalfOpen:true});
require(MODULE).requestAttestation(socket,{operationId:'a'.repeat(64),pid:123,startTime:'456'}).catch(()=>{process.exitCode=1});""".replace('MODULE',json.dumps(str(module)))
        for wrong_ack in (True,False):
            parent,child=socket.socketpair()
            process=subprocess.Popen([node,'-e',program,str(child.fileno())],pass_fds=(child.fileno(),),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            child.close(); parent.settimeout(3)
            try:
                while parent.recv(4096): pass
                if wrong_ack: parent.sendall(b'N'); parent.shutdown(socket.SHUT_WR)
                parent.close()
                self.assertEqual(process.wait(timeout=5),1)
            finally:
                parent.close()
                if process.poll() is None: process.kill(); process.wait(timeout=5)

    def test_silent_peer_times_out(self):
        parent,child=socket.socketpair()
        try:
            with self.assertRaisesRegex(ValueError,'timed out'):
                attestation.approve(parent,'a'*64,lambda:True,lambda item:True,timeout=.1)
        finally: child.close()

if __name__ == '__main__': unittest.main()
