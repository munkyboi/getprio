"""Held rebind guard; caller must authenticate modules, inputs and writer freeze."""
import copy
import hashlib
import re


def bind(helper, bridge, recovery, checkpoint, fd, evidence, credentials, operation_id):
    if type(fd) is not int or fd<0 or not isinstance(operation_id,str) or not re.fullmatch(r'[a-f0-9]{64}',operation_id):
        raise ValueError('invalid renewal context')
    expected=checkpoint.canonical(evidence)
    saved_credentials=copy.deepcopy(credentials)
    marker_data=checkpoint.RENEWAL_PREFIX+operation_id.encode('ascii')+b'\n'
    original=None

    def verify():
        nonlocal original
        current=bridge.verify_lock(fd)
        if not isinstance(current,tuple) or len(current)!=4: raise ValueError('invalid lock identity')
        if helper.read_private(helper.CONTROL/'operation.pending',4096)!=marker_data:
            raise ValueError('renewal marker changed')
        if helper.read_private(helper.CONTROL/checkpoint.CHECKPOINT,4096)!=expected:
            raise ValueError('checkpoint changed')
        receipt_identity=(current[0],current[1],evidence['markerDev'],evidence['markerIno'])
        linked=helper.linked_receipts(bridge,recovery,credentials,receipt_identity)
        provision,provision_raw,accounts_raw,runtime_raw,_=linked
        hashes={'provision':hashlib.sha256(provision_raw).hexdigest(),
                'accounts':hashlib.sha256(accounts_raw).hexdigest(),
                'runtime':hashlib.sha256(runtime_raw).hexdigest()}
        if (checkpoint.canonical(evidence)!=expected or credentials!=saved_credentials or hashes!=evidence['receipts'] or provision['release']!=evidence['release'] or
                provision['sourceDigest']!=evidence['sourceDigest'] or bridge.verify_lock(fd)!=current or
                helper.read_private(helper.CONTROL/'operation.pending',4096)!=marker_data or
                helper.read_private(helper.CONTROL/checkpoint.CHECKPOINT,4096)!=expected):
            raise ValueError('renewal evidence changed')
        if original is None: original=(current,receipt_identity,linked)
        elif original!=(current,receipt_identity,linked): raise ValueError('renewal context changed')
        return current

    verify()
    if original is None: raise ValueError('renewal context unavailable')
    return original[1],verify


if __name__=='__main__':
    raise SystemExit('Sandbox rebind guard is held until a trusted caller is installed.')
