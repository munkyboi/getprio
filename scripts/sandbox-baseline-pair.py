"""Held composition helper; caller authenticates modules, source and lock."""


def publish_pair(lock_fd, baseline, account, verify, renewal=None):
    if type(lock_fd) is not int or lock_fd < 0 or not callable(verify): raise ValueError('invalid pair context')
    if not callable(getattr(baseline,'main',None)) or not callable(getattr(account,'main',None)):
        raise ValueError('invalid pair modules')
    identity=verify(lock_fd)
    if renewal is None: baseline.main(lock_fd)
    else: baseline.main(lock_fd,renewal)
    if verify(lock_fd)!=identity: raise ValueError('lock changed')
    if renewal is None: account.main(lock_fd)
    else: account.main(lock_fd,renewal)
    if verify(lock_fd)!=identity: raise ValueError('lock changed')


if __name__=='__main__':
    raise SystemExit('Sandbox baseline pair is held until a trusted launcher is installed.')
