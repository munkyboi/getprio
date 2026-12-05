# Shared lock installation: review draft, do not execute

This installer creates a stable lock inode; it does not integrate deployment
writers or prove that a maintenance freeze exists. Root execution is held
until the exact installer and workflow changes receive independent review and
the following evidence is current. The two deployment workflows must remain
disabled until their writers use the same verified lock and recovery protocol.

Reviewed source-byte anchors for this candidate:

- Installer `getprio-lock-install.py`: `934236e862b6249495df06c58d16663191867445b9494852094d7148380cbd23`.
- Helper `getprio-runtime-lock.py`: `632931590d559211a09e040824ee66bb658229d976da98023834e93c52c33caf`.

These hashes identify bytes only; they do not establish safe staging, writer
quiescence, or approval to invoke the installer.

1. Independently verify the intended droplet and process account, both GitHub
   deployment workflows `303540551` and `370247826` disabled, and all pages of
   queued, in-progress, waiting, pending, requested and action-required jobs and their host
   descendants finished. Inventory SSH/manual operators, cron, timers, services,
   PM2 daemon operations, and every other known writer. Establish a maintenance
   window in which all operators and schedulers remain frozen through installation
   and writer integration. A recent snapshot showed a second root shell whose
   owner is not yet established and a running PM2 supervisor. Coordinate that
   session and establish PM2 request quiescence; stop on unknown ownership,
   unknown indirect schedules or in-flight operations.
2. Verify the fixed host machine identity and that `/root/getprio-runtime-lock`
   is absent. Establish a root-owned mode-0700
   `/root/getprio-lock-install-stage` without overwriting anything. Transfer only
   the independently reviewed exact installer and helper; verify both file hashes,
   ownership, modes, file type and link count against external anchors. The helper
   must match the installer's pinned SHA-256. Preserve all existing recovery data.
3. Verify `/usr/bin/env`, `/usr/bin/python3`, the resolved Python executable and
   each parent directory are root-owned, not group/other-writable, and match
   independently pinned executable identities. In a trusted Bash operator shell,
   remove loader and Python variables with shell builtins before starting an
   external executable, then invoke Python in isolated mode with an empty env:

   ```bash
   for name in ${!LD_@} ${!PYTHON@}; do unset "$name"; done
   unset GLIBC_TUNABLES
   /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/python3 -I /root/getprio-lock-install-stage/getprio-lock-install.py --operator-confirmed-writers-frozen
   ```

   Do this only once the independent freeze evidence has been reviewed and
   remains valid. The flag is an acknowledgement, not proof of the freeze.
   No production invocation is authorized by the existence of this document.
4. Verify the new directory, helper bytes, empty lock inode, complete marker and
   absence of pending marker. Record its device/inode under the same freeze. Test
   contention only with independently reviewed owned test processes. Do not lift
   the freeze until every authorized writer uses the same reviewed helper/inode
   and rollback and pending-marker recovery are independently verified.

An existing directory, failure, interruption, unexpected file or uncertain writer
state is a **hold**. Preserve the entire directory, inode, markers and logs; do
not retry, remove the lock, or replace the directory. An operator must first
re-establish writer and daemon quiescence, independently inventory the retained
state and prepare a separately reviewed recovery. No automatic cleanup is safe
while an older or uncooperative writer might still hold or recreate the inode.
