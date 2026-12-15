import ast
import base64
import hashlib
import importlib.util
import json
import pathlib
import shlex
import subprocess
import unittest

ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('pending_delivery',ROOT/'production-pending-clear-delivery.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class DeliveryTest(unittest.TestCase):
 def test_fixed_payload_and_existing_pending_lock_transport(self):
  source=(ROOT/'production-pending-clear-delivery.py').read_bytes();digest=hashlib.sha256(source).hexdigest()
  upgrade,delivery,own,payload=m.prepare('a'*24,(1,2,3),ROOT,digest)
  request,clear,initializer=m.parse_request(payload)
  self.assertEqual(request['pending'],[1,2,3]);self.assertEqual(hashlib.sha256(clear).hexdigest(),m.CLEAR_SHA);self.assertEqual(hashlib.sha256(initializer).hexdigest(),m.INITIALIZER_SHA)
  expression=shlex.split(upgrade.generate(delivery,own,'recover'))[4]
  tree=ast.parse(expression);encoded=next(x.args[0].value for x in ast.walk(tree) if isinstance(x,ast.Call) and isinstance(x.func,ast.Attribute) and x.func.attr=='b64decode')
  remote=base64.b64decode(encoded).decode();compile(remote,'<remote>','exec')
  self.assertIn('m.with_pending_lock(lock,action)',remote);self.assertNotIn(delivery.LOCKED_INSTALL_EXEC,remote)
 def test_invalid_and_duplicate_request_refuses(self):
  source=(ROOT/'production-pending-clear-delivery.py').read_bytes();digest=hashlib.sha256(source).hexdigest()
  _,_,_,payload=m.prepare('a'*24,(1,2,3),ROOT,digest);value=json.loads(payload)
  for invalid in ([1,2], [True,2,3], [-1,2,3]):
   value['pending']=invalid
   encoded=json.dumps(value).encode()
   with self.assertRaises(ValueError):m.parse_request(encoded)
  with self.assertRaises(ValueError):m.parse_request(b'{"id":"a","id":"b"}')
  with self.assertRaises(ValueError):m.prepare('a'*24,(1,2,3),ROOT,'0'*64)
 def test_bounded_verifier_success_failure_timeout_and_survivor(self):
  import os,time
  self.assertTrue(m.bounded_verify(lambda:True,timeout=2))
  with self.assertRaises(ValueError):m.bounded_verify(lambda:False,timeout=2)
  with self.assertRaises(TimeoutError):m.bounded_verify(lambda:(time.sleep(5),True)[1],timeout=.1)
  def survivor():
   child=os.fork()
   if child==0:
    time.sleep(.3);os._exit(0)
   return True
  with self.assertRaises(RuntimeError):m.bounded_verify(survivor,timeout=2)

 def test_verifier_handshake_exception_terminates_child(self):
  import os,time
  from unittest.mock import patch
  original=os.kill;seen=[]
  def kill(pid,sig):seen.append(pid);return original(pid,sig)
  with patch.object(m.select,'select',side_effect=OSError('injected')),patch.object(m.os,'kill',side_effect=kill):
   with self.assertRaisesRegex(OSError,'injected'):m.bounded_verify(lambda:(time.sleep(5),True)[1],timeout=2)
  self.assertEqual(len(seen),1)
  with self.assertRaises(ChildProcessError):os.waitpid(seen[0],os.WNOHANG)

 def test_cli_held(self):
  result=subprocess.run(['/usr/bin/python3',str(ROOT/'production-pending-clear-delivery.py')],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
  self.assertNotEqual(result.returncode,0);self.assertIn(b'remains held',result.stderr)

if __name__=='__main__':unittest.main()
