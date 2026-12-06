#!/usr/bin/env python3
"""Install/verify narrowly scoped headers on literal Nginx browser server blocks."""
import argparse
import pathlib
import glob
import re
import tempfile
import subprocess
import hashlib
import fnmatch

HOSTS = {'getprio.online', 'app.getprio.online', 'vendor.getprio.online', 'platform.getprio.online', 'developers.getprio.online'}
CSP = 'add_header Content-Security-Policy "frame-ancestors \'none\'; base-uri \'self\'; object-src \'none\'" always;'
REF = 'add_header Referrer-Policy "no-referrer" always;'
MARK = '# getprio-document-security'
# A conservative tokenizer: quoted values and comments do not change nesting.
DOUBLE_QUOTED = r'"(?:\\.|[^"\\])*"'
SINGLE_QUOTED = r"'(?:\\.|[^'\\])*'"
BARE_WORD = r'''(?:\\.|[^\s{};#"'\\])+'''
TOKENS = re.compile('|'.join((r'\s+', r'\#[^\n]*', DOUBLE_QUOTED, SINGLE_QUOTED, r'[{};]', BARE_WORD)))
MALFORMED_INCLUDE = 'malformed include'
CONFIG_ROOT = pathlib.Path('/etc/nginx')
INCLUDE_ROOTS = (CONFIG_ROOT, pathlib.Path('/etc/letsencrypt'))
MODULE_ROOT = pathlib.Path('/usr/share/nginx/modules-available')

def bounded_file(name, roots):
    path = pathlib.Path(name)
    if not path.is_absolute() or '..' in path.parts:
        raise ValueError('configuration path must be absolute without traversal')
    resolved = path.resolve(strict=True)
    allowed = [root.resolve() for root in roots]
    if not any(resolved.is_relative_to(root) for root in allowed):
        raise ValueError('configuration path escapes allowed roots')
    if not resolved.is_file(): raise ValueError('configuration is not a regular file')
    return resolved

def tokenize(text):
    matches = list(TOKENS.finditer(text))
    if ''.join(m.group() for m in matches) != text: raise ValueError('unsupported configuration syntax')
    return [(m.group(), m.start(), m.end()) for m in matches if not m.group().isspace() and not m.group().startswith('#')]

def add_block(current, stack, roots, end):
    if not current: raise ValueError('anonymous block')
    node = {'words': [x[0] for x in current], 'start': current[0][1], 'open': end, 'close': None, 'children': [], 'directives': []}
    (stack[-1]['children'] if stack else roots).append(node)
    stack.append(node)

def add_directive(current, stack, top_directives):
    if not current: raise ValueError('empty directive')
    (stack[-1]['directives'] if stack else top_directives).append([x[0] for x in current])

def parse(text):
    roots, stack, current, top_directives = [], [], [], []
    for value, start, end in tokenize(text):
        if not value.startswith(('"', "'")) and re.search(r'\\[{};#]', value):
            raise ValueError('escaped structural character cannot be safely inspected')
        if value == '{':
            add_block(current, stack, roots, end); current = []
        elif value == '}':
            if current or not stack: raise ValueError('unbalanced block')
            stack.pop()['close'] = start
        elif value == ';':
            add_directive(current, stack, top_directives); current = []
        else: current.append((value, start, end))
    if stack or current: raise ValueError('unbalanced config')
    return roots, top_directives

def browser_servers(nodes):
    for node in nodes:
        if node['words'] == ['server']:
            names = [d[1:] for d in node['directives'] if d[0] == 'server_name']
            for group in names:
                normalized = []
                for name in group:
                    if name.startswith(('"', "'")):
                        name = name[1:-1]
                    name = name.lower()
                    if '\\' in name or any(char in name for char in ('~', '$')):
                        raise ValueError('server name cannot be safely inspected')
                    if '*' in name:
                        if any(fnmatch.fnmatchcase(host, name) for host in HOSTS): raise ValueError('browser wildcard cannot be safely inspected')
                        continue
                    if name.startswith('.') and any(host == name[1:] or host.endswith(name) for host in HOSTS):
                        raise ValueError('browser wildcard cannot be safely inspected')
                    normalized.append(name)
                if HOSTS.intersection(normalized):
                    yield node
                    break
        yield from browser_servers(node['children'])

def include_statements(contents):
    statements, words = [], []
    matches = list(TOKENS.finditer(contents))
    if ''.join(match.group() for match in matches) != contents: raise ValueError('unsupported include syntax')
    for match in matches:
        value = match.group()
        if value.isspace() or value.startswith('#'): continue
        if value in ('{', '}'): raise ValueError('included nested context cannot be inspected')
        if value == ';':
            statements.append(words); words = []
        else: words.append(value)
    if words: raise ValueError(MALFORMED_INCLUDE)
    return statements

def check_include_directive(directive, seen):
    if not directive: return
    if '\\' in directive[0]: raise ValueError('escaped directive cannot be safely inspected')
    if directive[0] in ('add_header', 'add_header_inherit'): raise ValueError('included header cannot be safely transformed')
    if directive[0] == 'include':
        if len(directive) != 2: raise ValueError(MALFORMED_INCLUDE)
        safe_include(directive[1].strip('"\''), seen)

def safe_include(pattern, seen=None):
    # Includes are safe only when every literal expansion is readable and adds no headers.
    if not pattern.startswith('/') or '$' in pattern: raise ValueError('unverifiable include path')
    paths = glob.glob(pattern)
    if not paths: raise ValueError('unmatched include: ' + pattern)
    seen = set() if seen is None else seen
    for name in paths:
        path = bounded_file(name, (*INCLUDE_ROOTS, pathlib.Path(tempfile.gettempdir())))
        if path in seen: raise ValueError('cyclic include')
        seen.add(path)
        for directive in include_statements(path.read_text()):
            check_include_directive(directive, seen)
        seen.remove(path)

def check_context_directive(directive):
    if '\\' in directive[0]: raise ValueError('escaped directive cannot be safely inspected')
    if directive[0] == 'include':
        if len(directive) != 2: raise ValueError(MALFORMED_INCLUDE)
        safe_include(directive[1].strip('"\''))
    if directive[0] in ('add_header', 'add_header_inherit') and len(directive) > 1:
        if directive[0] == 'add_header_inherit': raise ValueError('unsupported add_header_inherit')
        if '\\' in directive[1]: raise ValueError('escaped header name cannot be safely inspected')
        if directive[1].strip('"\'').lower() == 'referrer-policy' and (len(directive) < 3 or directive[2].strip('"\'') != 'no-referrer'):
            raise ValueError('conflicting existing Referrer-Policy')

def checked_contexts(node):
    # Unknown includes can conceal add_header and invalidate inheritance. Never claim coverage.
    for directive in node['directives']:
        check_context_directive(directive)
    yield node
    for child in node['children']:
        if child['words'][0] not in ('location', 'if', 'limit_except'):
            raise ValueError('unsupported browser nested context: ' + child['words'][0])
        yield from checked_contexts(child)

def strip_managed(text):
    return re.sub(r'\n  ' + re.escape(MARK) + r' begin\n  ' + re.escape(CSP) + r'\n  ' + re.escape(REF) + r'\n  ' + re.escape(MARK) + r' end\n', '', text)

def transform(text):
    text = strip_managed(text)
    nodes, _ = parse(text); inserts = []
    for server in browser_servers(nodes):
        for context in checked_contexts(server):
            own = context is server or any(d[0] == 'add_header' for d in context['directives'])
            if own:
                block = '\n  ' + MARK + ' begin\n  ' + CSP + '\n  ' + REF + '\n  ' + MARK + ' end\n'
                inserts.append((context['open'], block))
    for pos, block in sorted(inserts, reverse=True): text = text[:pos] + block + text[pos:]
    return text

def check_global_nodes(items, within_server=False):
    for node in items:
        in_server = within_server or node['words'][0] == 'server'
        if not in_server and any(d[0] in ('add_header', 'add_header_inherit') for d in node['directives']):
            raise ValueError('global headers cannot be safely preserved by this change')
        check_global_nodes(node['children'], in_server)

def guard_global(original):
    nodes, top = parse(original)
    if any(d[0] in ('add_header', 'add_header_inherit') for d in top): raise ValueError('unscoped included headers cannot be safely preserved')
    check_global_nodes(nodes)

def active_files():
    # nginx -T enumerates only files loaded for the invocation. Compare every
    # emitted record with a bounded file before trusting any path; ambiguous
    # marker-shaped content fails closed rather than hiding a section.
    try:
        result = subprocess.run(['nginx', '-T'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=True)
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError('cannot inspect active Nginx configuration') from error
    dump = result.stdout
    if len(dump) > 16 * 1024 * 1024: raise ValueError('active configuration too large')
    markers = list(re.finditer(rb'^# configuration file ([^\r\n]+):\n', dump, re.MULTILINE))
    if not markers or markers[0].start() != 0: raise ValueError('ambiguous active configuration')
    roots = (*INCLUDE_ROOTS, MODULE_ROOT, pathlib.Path(tempfile.gettempdir()))
    paths = []
    for index, marker in enumerate(markers):
        name = marker.group(1).decode('utf-8')
        if '\t' in name: raise ValueError('ambiguous active path')
        file = bounded_file(name, roots)
        original = file.read_bytes()
        end = markers[index + 1].start() if index + 1 < len(markers) else len(dump)
        if len(original) > 1024 * 1024 or dump[marker.end():end] != original + b'\n':
            raise ValueError('active configuration changed or is ambiguous')
        paths.append((name, file, original))
    for name, file, original in paths:
        if bounded_file(name, roots) != file or file.read_bytes() != original: raise ValueError('active configuration changed during inspection')
    return paths

def assert_server_names_scoped(nodes, directives):
    if any(d[0] == 'server_name' for d in directives): raise ValueError('split server name cannot be safely inspected')
    for node in nodes:
        if node['words'] != ['server'] and any(d[0] == 'server_name' for d in node['directives']):
            raise ValueError('split server name cannot be safely inspected')
        assert_server_names_scoped(node['children'], [])

def verify_module(original):
    nodes, directives = parse(original)
    if nodes or any(len(d) != 2 or d[0] != 'load_module' for d in directives):
        raise ValueError('module loader contains unsupported configuration')

def main():
    parser = argparse.ArgumentParser(); parser.add_argument('mode', choices=('apply', 'verify', 'guard-global', 'verify-module', 'active-files')); parser.add_argument('path'); parser.add_argument('--require-active', action='append', default=[])
    args = parser.parse_args()
    if args.mode == 'active-files':
        records = active_files()
        active = {file for _, file, _ in records}
        for name in args.require_active:
            if bounded_file(name, (*INCLUDE_ROOTS, MODULE_ROOT, pathlib.Path(tempfile.gettempdir()))) not in active:
                raise ValueError('required configuration is not active')
        for name, _, original in records: print(hashlib.sha256(original).hexdigest() + "\t" + name)
        return
    roots = (CONFIG_ROOT, pathlib.Path(tempfile.gettempdir()))
    if args.mode in ('verify-module', 'verify'): roots += (MODULE_ROOT,)
    path = bounded_file(args.path, roots)
    original = path.read_text(errors='replace')
    if args.mode == 'verify-module':
        verify_module(original)
        return
    if args.mode == 'guard-global':
        guard_global(original)
        return
    if args.mode == 'verify':
        nodes, directives = parse(original)
        assert_server_names_scoped(nodes, directives)
    updated = transform(original)
    if args.mode == 'verify':
        if updated != original: raise SystemExit('browser document security directives missing or not canonical')
    else: path.write_text(updated)

if __name__ == '__main__': main()
