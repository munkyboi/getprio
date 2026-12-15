#!/usr/bin/env python3
"""Sandbox database start preflight; activation remains held."""
import re

UNIT = 'getprio-sandbox-db.service'
FRAGMENT = '/etc/systemd/system/' + UNIT
COMMAND = '/usr/lib/postgresql/16/bin/postgres -D /var/lib/getprio-sandbox/postgres -h 127.0.0.1 -p 55432 -k /run/getprio-sandbox-db -c unix_socket_permissions=0700'
EMPTY_PROPERTIES = ('DropInPaths', 'Wants', 'Requisite', 'BindsTo', 'OnFailure', 'OnSuccess',
                    'ExecStartPre', 'ExecStartPost', 'ExecStop', 'ExecStopPost', 'EnvironmentFiles', 'Environment')
OPTIONAL_EMPTY = {'ExecStartPre', 'ExecStartPost', 'ExecStop', 'ExecStopPost', 'EnvironmentFiles'}
DEPENDENCIES = {'system.slice', 'sysinit.target', '-.mount', 'tmp.mount'}


def parse_properties(text, requested):
    if not isinstance(text, str) or len(text) > 65536:
        raise ValueError('Invalid systemd properties')
    values = {}
    for line in text.splitlines():
        key, separator, value = line.partition('=')
        if not separator or key not in requested or key in values:
            raise ValueError('Invalid systemd properties')
        values[key] = value
    if set(requested) - set(values) - OPTIONAL_EMPTY:
        raise ValueError('Incomplete systemd properties')
    return values


def verify_loaded_unit(properties):
    """Reject unexpected effective systemd configuration before any start."""
    expected = {'Id': UNIT, 'Names': UNIT, 'FragmentPath': FRAGMENT, 'LoadState': 'loaded',
                'ActiveState': 'inactive', 'SubState': 'dead', 'MainPID': '0',
                'User': 'getprio-sandbox-db', 'Group': 'getprio-sandbox-db',
                'Type':'simple', 'Restart':'on-failure', 'PrivateNetwork':'yes', 'PrivateTmp':'yes',
                'NoNewPrivileges':'yes', 'ProtectSystem':'strict', 'ProtectHome':'yes',
                'ProtectProc':'invisible', 'ProcSubset':'pid', 'TemporaryFileSystem':'/run:ro',
                'BindPaths':'/run/getprio-sandbox-db:/run/getprio-sandbox-db:rbind',
                'ReadWritePaths':'/var/lib/getprio-sandbox/postgres',
                'InaccessiblePaths':'-/var/www/getprio -/etc/getprio/sandbox-api.env -/etc/getprio/sandbox-control.env',
                'RuntimeDirectory':'getprio-sandbox-db', 'RuntimeDirectoryMode':'0700',
                'PartOf':'getprio-sandbox.target', 'TriggeredBy':'', 'NeedDaemonReload':'no'}
    if not isinstance(properties, dict) or any(properties.get(key) != value for key, value in expected.items()):
        raise ValueError('Sandbox DB unit is not ready')
    if any(properties.get(key, '' if key in OPTIONAL_EMPTY else None) != '' for key in EMPTY_PROPERTIES if key != 'Wants'):
        raise ValueError('Sandbox DB unit has unexpected settings')
    if (set(properties.get('Requires', '').split()) != {'system.slice', 'sysinit.target', '-.mount'} or
            set(properties.get('Wants', '').split()) != {'-.mount', 'tmp.mount'}):
        raise ValueError('Sandbox DB unit has unexpected dependencies')
    prefix = '{ path=/usr/lib/postgresql/16/bin/postgres ; argv[]=' + COMMAND + ' ; ignore_errors=no ; '
    suffix = r'start_time=\[[^\]\n]*\] ; stop_time=\[[^\]\n]*\] ; pid=0 ; code=\(null\) ; status=0/0 }'
    if not re.fullmatch(re.escape(prefix)+suffix, properties.get('ExecStart', '')):
        raise ValueError('Sandbox DB command mismatch')
    return True


def verify_dependencies(units):
    """Do not cause unrelated host units or mounts to be started."""
    if not isinstance(units, dict) or set(units) != DEPENDENCIES:
        raise ValueError('Sandbox DB dependencies unavailable')
    for name, state in units.items():
        if (name == 'tmp.mount' and isinstance(state, dict) and state.get('Id') == name and
                state.get('LoadState') == 'not-found' and state.get('ActiveState') == 'inactive'):
            continue
        if not isinstance(state, dict) or state.get('Id') != name or state.get('LoadState') != 'loaded' or state.get('ActiveState') != 'active':
            raise ValueError('Sandbox DB dependencies unavailable')
    return True
