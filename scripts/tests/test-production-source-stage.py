import importlib.util
import os
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
def load(name):
    spec=importlib.util.spec_from_file_location(name.replace('-', '_'), ROOT / (name + '.py'))
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
stage=load('production-source-stage');verifier=load('production-stage-verifier')

class SourceStage(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='getprio-source-stage-');self.root=pathlib.Path(self.temp.name).resolve()
        self.git('init','-q');self.git('config','user.email','fixture@example.invalid');self.git('config','user.name','Fixture')
        for name in ('backend/src/server.js','scripts/production-schema-check.cjs','scripts/production-deploy-preflight.cjs','database/migrations/001.sql'):
            file=self.root/name;file.parent.mkdir(parents=True,exist_ok=True);file.write_text('fixture\n')
        self.git('add','.');self.git('commit','-qm','fixture');self.target=self.git('rev-parse','HEAD');self.git('update-ref','refs/remotes/origin/main',self.target)
    def tearDown(self):self.temp.cleanup()
    def git(self,*args):return subprocess.check_output(['/usr/bin/git','-C',str(self.root),*args],stderr=subprocess.DEVNULL,text=True).strip()
    def test_materializes_exact_source_and_schema(self):
        stage.materialize(self.root,'a'*24,self.target)
        verifier.assert_staged_backend_matches(self.root,self.target,self.root/'backend'/('.release-stage.'+'a'*24))
        verifier.assert_staged_schema_matches(self.root,self.target,self.root/'backend'/('.release-schema.'+'a'*24))
        with self.assertRaises(FileExistsError):stage.materialize(self.root,'a'*24,self.target)
    def test_rejects_target_drift_and_invalid_id_before_staging(self):
        for ident,target in (('a'*24,'b'*40),('../escape',self.target)):
            with self.subTest(ident=ident):
                with self.assertRaises(ValueError):stage.materialize(self.root,ident,target)
        self.assertFalse((self.root/'backend'/('.release-stage.'+'a'*24)).exists())
    def test_rejects_symlink_git_blob(self):
        target=self.root/'backend/src/link';target.symlink_to('/etc/passwd');self.git('add','backend/src/link');self.git('commit','-qm','link');sha=self.git('rev-parse','HEAD');self.git('update-ref','refs/remotes/origin/main',sha)
        with self.assertRaisesRegex(ValueError,'unsupported'):stage.materialize(self.root,'c'*24,sha)
        self.assertFalse((self.root/'backend'/('.release-stage.'+'c'*24)).exists())

    def test_rejects_partial_clone_and_directory_amplification(self):
        self.git('config','remote.fixture.promisor','true')
        with self.assertRaisesRegex(ValueError,'partial'):stage.materialize(self.root,'d'*24,self.target)
        self.git('config','--unset','remote.fixture.promisor')
        with mock.patch.object(stage,'MAX_FILES',4):
            with self.assertRaises(ValueError):stage.materialize(self.root,'e'*24,self.target)

if __name__=='__main__':unittest.main()
