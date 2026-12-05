# Shared lock installation: review draft, do not execute

This installer creates a stable lock inode; it does not integrate deployment
writers or prove that a maintenance freeze exists. Root execution is held
until the exact installer and workflow changes receive independent review and
the following evidence is current. The two deployment workflows must remain
disabled until their writers use the same verified lock and recovery protocol.

1. Independently verify the intended droplet and process account, both GitHub
   deployment workflows disabled, and all queued/running jobs and their host
   descendants finished. Inventory SSH/manual operators, cron, timers, services,
   PM2 daemon operations, and every other known writer. Establish a maintenance
   window in which all operators and schedulers remain frozen through installation
   and writer integration. Stop on unknown ownership or in-flight operations.
2. Verify the fixed host machine identity and that `/root/getprio-runtime-lock`
   is absent. Establish a root-owned mode-0700
   `/root/getprio-lock-install-stage` without overwriting anything. Transfer only
   the independently reviewed exact installer and helper; verify both file hashes,
   ownership, modes, file type and link count against external anchors. The helper
   must match the installer's pinned SHA-256. Preserve all existing recovery data.
3. Once the independent freeze evidence has been reviewed and remains valid,
   the intended command is `python3 /root/getprio-lock-install-stage/getprio-lock-install.py --operator-confirmed-writers-frozen`.
   The flag is an operator acknowledgement, not a technical proof of the freeze.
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
