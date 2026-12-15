"""Disposable guest: extend the synthetic bootstrap with DB unit staging."""
import fcntl
import hashlib
import importlib.util
import os
import pathlib
import runpy
import shutil
import sys

inputs=pathlib.Path(sys.argv[1]).resolve().parent
state=runpy.run_path(str(inputs/'bootstrap-fixture.py'))
spec=importlib.util.spec_from_file_location('sandbox_db_setup_fixture', inputs/'db-setup.py')
dbsetup=importlib.util.module_from_spec(spec); spec.loader.exec_module(dbsetup)
work=state['work']; checkout=state['checkout']; private=state['private']; base=state['base']; pg=state['pg']
source_target=checkout/'deploy/systemd/getprio-sandbox-db.service'
source_target.parent.mkdir(parents=True)
shutil.copyfile(pathlib.Path(os.environ['SYNTHETIC_DB_UNIT']).resolve(),source_target)
units=work/'units'; units.mkdir(mode=0o755)
dbsetup.ROOT=checkout; dbsetup.PRIVATE=private; dbsetup.DATA=base/'postgres'
dbsetup.UNIT=units/'getprio-sandbox-db.service'; dbsetup.CONTROLDATA=pg/'pg_controldata'
fd=os.open(state['lock'],os.O_RDWR)
try:
    fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
    dbsetup.run(fd,state['bootstrap'],state['helper'])
    if (hashlib.sha256(dbsetup.UNIT.read_bytes()).hexdigest()!=dbsetup.UNIT_SHA or
            not state['marker'].exists() or (dbsetup.DATA/'postmaster.pid').exists()):
        raise AssertionError('database setup mismatch')
    try: dbsetup.run(fd,state['bootstrap'],state['helper'])
    except ValueError: pass
    else: raise AssertionError('database unit overwritten')
    print('PASS: dedicated synthetic cluster unit staged without starting; retry refused.')
finally: os.close(fd)
