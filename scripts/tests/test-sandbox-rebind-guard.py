import hashlib
import importlib.util
import pathlib
import unittest
from types import SimpleNamespace

scripts=pathlib.Path(__file__).parents[1]
def load(name,path):
    spec=importlib.util.spec_from_file_location(name,path); module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module
guard=load('rebind',scripts/'sandbox-rebind-guard.py')
checkpoint=load('checkpoint',scripts/'sandbox-completion-checkpoint.py')


class RebindTest(unittest.TestCase):
    def fixture(self):
        receipt={'provision':b'provision','accounts':b'accounts','runtime':b'runtime'}
        evidence={'version':1,'release':'a'*40,'sourceDigest':'b'*64,'markerDev':4,'markerIno':5,
                  'receipts':{k:hashlib.sha256(v).hexdigest() for k,v in receipt.items()}}
        token='c'*64; control=pathlib.Path('/synthetic'); identity=(1,2,4,5)
        state={'marker':checkpoint.RENEWAL_PREFIX+token.encode()+b'\n','checkpoint':checkpoint.canonical(evidence),'identity':identity}
        def read(path,_): return state['marker'] if path.name=='operation.pending' else state['checkpoint']
        def linked(_bridge,_recovery,_credentials,old):
            self.assertEqual(old,(1,2,4,5))
            return ({'release':'a'*40,'sourceDigest':'b'*64},receipt['provision'],receipt['accounts'],receipt['runtime'],20)
        helper=SimpleNamespace(CONTROL=control,read_private=read,linked_receipts=linked)
        bridge=SimpleNamespace(verify_lock=lambda _:state['identity'])
        return helper,bridge,evidence,token,state,receipt
    def test_binds_marker_nonce_to_original_receipts_even_when_inode_reused(self):
        helper,bridge,evidence,token,state,_=self.fixture()
        old,verify=guard.bind(helper,bridge,None,checkpoint,7,evidence,{},token)
        self.assertEqual(old,(1,2,4,5)); self.assertEqual(verify(),(1,2,4,5))
        state['marker']=checkpoint.RENEWAL_PREFIX+b'd'*64+b'\n'
        with self.assertRaises(ValueError): verify()
    def test_refuses_checkpoint_receipt_and_lock_drift(self):
        for mutation in ('checkpoint','receipt','lock'):
            helper,bridge,evidence,token,state,receipt=self.fixture()
            _,verify=guard.bind(helper,bridge,None,checkpoint,7,evidence,{},token)
            if mutation=='checkpoint': state['checkpoint']=b'changed'
            elif mutation=='receipt': receipt['runtime']=b'changed'
            else: state['identity']=(1,2,4,6)
            with self.assertRaises(ValueError): verify()


if __name__=='__main__': unittest.main()
