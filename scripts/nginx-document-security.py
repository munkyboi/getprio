#!/usr/bin/env python3
"""Install/verify narrowly scoped headers on literal Nginx browser server blocks."""
import argparse
import pathlib
import glob
import re

HOSTS = {'getprio.online', 'app.getprio.online', 'vendor.getprio.online', 'platform.getprio.online', 'developers.getprio.online'}
CSP = 'add_header Content-Security-Policy "frame-ancestors \'none\'; base-uri \'self\'; object-src \'none\'" always;'
REF = 'add_header Referrer-Policy "no-referrer" always;'
MARK = '# getprio-document-security'
# A conservative tokenizer: braces/semicolons inside quoted values or comments do not change nesting.
TOKENS = re.compile(r'''\s+|\#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]|(?:\\.|[^\s{};#"'\\])+''')

def parse(text):
    matches = list(TOKENS.finditer(text))
    if ''.join(m.group() for m in matches) != text: raise ValueError('unsupported configuration syntax')
    tokens = [(m.group(), m.start(), m.end()) for m in matches if not m.group().isspace() and not m.group().startswith('#')]
    roots, stack, current, top_directives = [], [], [], []
    for value, start, end in tokens:
        if not value.startswith(('"', "'")) and re.search(r'\\[{};#]', value):
            raise ValueError('escaped structural character cannot be safely inspected')
        if value == '{':
            if not current: raise ValueError('anonymous block')
            node = {'words': [x[0] for x in current], 'start': current[0][1], 'open': end, 'close': None, 'children': [], 'directives': []}
            (stack[-1]['children'] if stack else roots).append(node)
            stack.append(node); current = []
        elif value == '}':
            if current or not stack: raise ValueError('unbalanced block')
            stack.pop()['close'] = start
        elif value == ';':
            if not current: raise ValueError('empty directive')
            if stack: stack[-1]['directives'].append([x[0] for x in current])
            else: top_directives.append([x[0] for x in current])
            current = []
        else: current.append((value, start, end))
    if stack or current: raise ValueError('unbalanced config')
    return roots, top_directives

def browser_servers(nodes):
    for node in nodes:
        if node['words'] == ['server']:
            names = [d[1:] for d in node['directives'] if d[0] == 'server_name']
            if any(HOSTS.intersection(v) for v in names): yield node
        yield from browser_servers(node['children'])

def safe_include(pattern, seen=None):
    # Includes are safe only when every literal expansion is readable and adds no headers.
    if not pattern.startswith('/') or '$' in pattern: raise ValueError('unverifiable include path')
    paths = glob.glob(pattern)
    if not paths: raise ValueError('unmatched include: ' + pattern)
    seen = set() if seen is None else seen
    for name in paths:
        path = pathlib.Path(name).resolve()
        if path in seen: raise ValueError('cyclic include')
        seen.add(path)
        contents = path.read_text()
        statements = []
        words = []
        matches = list(TOKENS.finditer(contents))
        if ''.join(match.group() for match in matches) != contents: raise ValueError('unsupported include syntax')
        for match in matches:
            value = match.group()
            if value.isspace() or value.startswith('#'): continue
            if value in ('{', '}'): raise ValueError('included nested context cannot be inspected')
            if value == ';':
                statements.append(words); words = []
            else: words.append(value)
        if words: raise ValueError('malformed include')
        for directive in statements:
            if directive and '\\' in directive[0]: raise ValueError('escaped directive cannot be safely inspected')
            if directive and directive[0] in ('add_header', 'add_header_inherit'): raise ValueError('included header cannot be safely transformed')
            if directive and directive[0] == 'include':
                if len(directive) != 2: raise ValueError('malformed include')
                safe_include(directive[1].strip('\"\''), seen)
        seen.remove(path)

def checked_contexts(node):
    # Unknown includes can conceal add_header and invalidate inheritance. Never claim coverage.
    for directive in node['directives']:
        if '\\' in directive[0]: raise ValueError('escaped directive cannot be safely inspected')
        if directive[0] == 'include':
            if len(directive) != 2: raise ValueError('malformed include')
            safe_include(directive[1].strip('\"\''))
        if directive[0] in ('add_header', 'add_header_inherit') and len(directive) > 1:
            if directive[0] == 'add_header_inherit': raise ValueError('unsupported add_header_inherit')
            if directive[1].lower() == 'referrer-policy' and (len(directive) < 3 or directive[2].strip('\"\'') != 'no-referrer'):
                raise ValueError('conflicting existing Referrer-Policy')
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

def main():
    parser = argparse.ArgumentParser(); parser.add_argument('mode', choices=('apply', 'verify', 'guard-global')); parser.add_argument('path')
    args = parser.parse_args(); path = pathlib.Path(args.path)
    if not path.is_file(): raise ValueError('configuration is not a regular file')
    original = path.read_text(errors='replace')
    if args.mode == 'guard-global':
        nodes, top = parse(original)
        def check(items, within_server=False):
            for node in items:
                in_server = within_server or node['words'][0] == 'server'
                if not in_server and any(d[0] in ('add_header', 'add_header_inherit') for d in node['directives']):
                    raise ValueError('global headers cannot be safely preserved by this change')
                check(node['children'], in_server)
        if any(d[0] in ('add_header', 'add_header_inherit') for d in top): raise ValueError('unscoped included headers cannot be safely preserved')
        check(nodes)
        return
    # Other config and certificate files may be present in the scanned tree.
    if not re.search(r'\bserver_name\s+[^;]*(?:getprio\.online)', original): return
    updated = transform(original)
    if args.mode == 'verify':
        if updated != original: raise SystemExit('browser document security directives missing or not canonical')
    else: path.write_text(updated)

if __name__ == '__main__': main()
