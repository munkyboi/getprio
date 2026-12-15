import fcntl
import importlib.util
import os
import pathlib
import tempfile
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('checkpoint',pathlib.Path(__file__).parents[1]/'sandbox-completion-checkpoint.py')
module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


class CheckpointTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.root=pathlib.Path(self.temp.name)
        self.lock=self.root/'writer.lock'; self.lock.touch(); self.fd=os.open(self.lock,os.O_RDWR)
        fcntl.flock(self.fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        self.marker=self.root/'operation.pending'; self.marker.write_bytes(b'pending'); self.marker.chmod(0o600)
        marker=self.marker.stat(); lock=os.fstat(self.fd); self.identity=(lock.st_dev,lock.st_ino,marker.st_dev,marker.st_ino)
        self.evidence={'version':1,'release':'a'*40,'sourceDigest':'b'*64,'markerDev':marker.st_dev,'markerIno':marker.st_ino,
                       'receipts':{'accounts':'c'*64,'provision':'d'*64,'runtime':'e'*64}}
    def tearDown(self): os.close(self.fd); self.temp.cleanup()
    def complete(self): module.complete(self.fd,self.root,lambda _:self.identity,lambda _:True,self.evidence,owner=os.getuid())
    def test_complete_then_create_new_marker_from_verified_checkpoint(self):
        self.complete(); self.assertFalse(self.marker.exists())
        lockid=self.identity[:2]
        value,marker=module.begin(self.fd,self.root,lambda _:lockid,lambda x:x==self.evidence,owner=os.getuid())
        self.assertEqual(value,self.evidence); self.assertEqual(marker[:2],(self.marker.stat().st_dev,self.marker.stat().st_ino))
        self.assertEqual(len(marker[2]),64)
        renewed=(*lockid,*marker[:2])
        with self.assertRaises(ValueError):
            module.complete(self.fd,self.root,lambda _:renewed,lambda x:x==self.evidence,self.evidence,owner=os.getuid())
        with self.assertRaises(ValueError):
            module.complete(self.fd,self.root,lambda _:renewed,lambda x:x==self.evidence,self.evidence,owner=os.getuid(),operation_id='f'*64)
        module.complete(self.fd,self.root,lambda _:renewed,lambda x:x==self.evidence,self.evidence,owner=os.getuid(),operation_id=marker[2])
        self.assertFalse(self.marker.exists())
        module.begin(self.fd,self.root,lambda _:lockid,lambda x:x==self.evidence,owner=os.getuid())
        self.assertTrue(self.marker.exists())
    def test_wrong_operation_identity_keeps_new_marker(self):
        self.complete(); lockid=self.identity[:2]
        _,marker=module.begin(self.fd,self.root,lambda _:lockid,lambda _:True,owner=os.getuid())
        renewed=(*lockid,*marker[:2])
        with self.assertRaises(ValueError):
            module.complete(self.fd,self.root,lambda _:renewed,lambda _:True,self.evidence,owner=os.getuid(),operation_id='0'*64)
        self.assertTrue(self.marker.exists())
    def test_inode_reuse_still_requires_fresh_operation_id(self):
        self.complete(); lockid=self.identity[:2]
        _,marker=module.begin(self.fd,self.root,lambda _:lockid,lambda _:True,owner=os.getuid())
        # Model a filesystem reusing the original inode without relying on allocator behavior.
        reused={**self.evidence,'markerDev':marker[0],'markerIno':marker[1]}
        (self.root/module.CHECKPOINT).write_bytes(module.canonical(reused))
        renewed=(*lockid,*marker[:2])
        with self.assertRaises(ValueError):
            module.complete(self.fd,self.root,lambda _:renewed,lambda _:True,reused,owner=os.getuid())
        self.assertTrue(self.marker.exists())
        module.complete(self.fd,self.root,lambda _:renewed,lambda _:True,reused,owner=os.getuid(),operation_id=marker[2])
        self.assertFalse(self.marker.exists())
    def test_rejected_evidence_preserves_marker(self):
        with self.assertRaises(ValueError):
            module.complete(self.fd,self.root,lambda _:self.identity,lambda _:False,self.evidence,owner=os.getuid())
        self.assertTrue(self.marker.exists()); self.assertFalse((self.root/module.CHECKPOINT).exists())
    def test_fsync_failure_keeps_marker_and_matching_checkpoint_can_resume(self):
        real=os.fsync; count=0
        def fail_second(fd):
            nonlocal count
            count+=1
            if count==2: raise OSError('synthetic failure')
            return real(fd)
        with patch.object(module.os,'fsync',side_effect=fail_second):
            with self.assertRaises(OSError): self.complete()
        self.assertTrue(self.marker.exists())
        operations=[]; real_fsync=os.fsync; real_unlink=os.unlink
        def observe_fsync(fd): operations.append('fsync'); return real_fsync(fd)
        def observe_unlink(path,*args,**kwargs):
            if path==module.PENDING: operations.append('marker unlink')
            return real_unlink(path,*args,**kwargs)
        with patch.object(module.os,'fsync',side_effect=observe_fsync), patch.object(module.os,'unlink',side_effect=observe_unlink): self.complete()
        self.assertIn('fsync',operations[:operations.index('marker unlink')]); self.assertFalse(self.marker.exists())
    def test_bad_checkpoint_does_not_create_marker(self):
        self.complete(); lockid=self.identity[:2]
        with self.assertRaises(ValueError): module.begin(self.fd,self.root,lambda _:lockid,lambda _:False,owner=os.getuid())
        self.assertFalse(self.marker.exists())


if __name__=='__main__': unittest.main()
