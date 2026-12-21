#!/usr/bin/env python3
"""Optional local integration test: NGINX_TEST_BINARY=/path/to/nginx python3 ..."""
import os, pathlib, socket, ssl, subprocess, tempfile, time, urllib.error, urllib.request

binary = os.environ['NGINX_TEST_BINARY']
helper = pathlib.Path(__file__).with_name('nginx-document-security.py')
with tempfile.TemporaryDirectory(prefix='getprio-nginx-http-') as temp:
    root = pathlib.Path(temp)
    (root / 'index.html').write_text('local-only')
    (root / 'assets').mkdir()
    (root / 'assets' / 'ok.css').write_text('body{}')
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0)); port = probe.getsockname()[1]
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0)); tls_port = probe.getsockname()[1]
    cert_config = root / 'openssl.cnf'
    cert_config.write_text('[req]\ndistinguished_name=dn\nx509_extensions=local\n[dn]\n[local]\nsubjectAltName=IP:127.0.0.1\n')
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(root / 'key.pem'), '-out', str(root / 'cert.pem'), '-subj', '/CN=app.getprio.online', '-days', '1', '-config', str(cert_config)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    site = root / 'site.conf'
    conflicting_site = root / 'conflicting.conf'
    conflicting_site.write_text('server { server_name app.getprio.online; add_header "Referrer-Policy" "unsafe-url" always; }')
    assert subprocess.run(['python3', str(helper), 'apply', str(conflicting_site)], capture_output=True).returncode != 0
    site.write_text(f'''server {{ listen 127.0.0.1:{port}; server_name app.getprio.online; root {root};
      add_header X-Parent present always;
      location / {{ try_files $uri /index.html; }}
      location /assets/ {{ add_header Cache-Control public always; try_files $uri =404; }}
    }}
    server {{ listen 127.0.0.1:{tls_port} ssl; server_name app.getprio.online; root {root}; ssl_certificate {root}/cert.pem; ssl_certificate_key {root}/key.pem; location / {{ try_files $uri /index.html; }} }}''')
    subprocess.run(['python3', str(helper), 'apply', str(site)], check=True)
    subprocess.run(['python3', str(helper), 'verify', str(site)], check=True)
    config = root / 'nginx.conf'
    config.write_text(f'''daemon off; master_process off; pid {root}/nginx.pid; error_log {root}/error.log; events {{}} http {{ access_log off; include {site}; }}''')
    subprocess.run([binary, '-t', '-p', temp, '-c', str(config)], check=True, capture_output=True)
    if os.environ.get('NGINX_TEST_MODULE'):
        modules = root / 'modules-enabled'
        modules.mkdir()
        loader = root / 'module-loader.conf'
        loader.write_text(f'load_module {os.environ["NGINX_TEST_MODULE"]};\n')
        module_link = modules / 'module.conf'
        module_link.symlink_to(loader)
        subprocess.run(['python3', str(helper), 'verify-module', str(module_link)], check=True)
        main_context = root / 'module-main.conf'
        main_context.write_text(f'include {modules}/*.conf;\n' + config.read_text())
        subprocess.run([binary, '-t', '-p', temp, '-c', str(main_context)], check=True, capture_output=True)
        loader.write_text(f'server {{ listen 127.0.0.1:{port}; server_name app.getprio.online; }}\n')
        http_context = root / 'module-http.conf'
        http_context.write_text(config.read_text().replace('http {', f'http {{ include {modules}/*.conf;'))
        subprocess.run([binary, '-t', '-p', temp, '-c', str(http_context)], check=True, capture_output=True)
        assert subprocess.run(['python3', str(helper), 'verify-module', str(module_link)], capture_output=True).returncode != 0
    expanded = root / 'expanded.conf'
    expanded.write_bytes(subprocess.run([binary, '-T', '-p', temp, '-c', str(config)], check=True, capture_output=True).stdout)
    subprocess.run(['python3', str(helper), 'guard-global', str(expanded)], check=True)
    global_config = root / 'global.conf'
    global_config.write_text(config.read_text().replace('http {', 'http { add_header X-Global keep always;'))
    expanded.write_bytes(subprocess.run([binary, '-T', '-p', temp, '-c', str(global_config)], check=True, capture_output=True).stdout)
    assert subprocess.run(['python3', str(helper), 'guard-global', str(expanded)], capture_output=True).returncode != 0
    proc = subprocess.Popen([binary, '-p', temp, '-c', str(config)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(50):
            try:
                with socket.create_connection(('127.0.0.1', port), timeout=.1): break
            except OSError: time.sleep(.05)
        else: raise AssertionError('local nginx did not start')
        for url, expected_status in (('/deep/route', 200), ('/assets/ok.css', 200), ('/assets/missing.css', 404)):
            request = urllib.request.Request(f'http://127.0.0.1:{port}{url}', headers={'Host': 'app.getprio.online'})
            try: response = urllib.request.urlopen(request, timeout=3)
            except urllib.error.HTTPError as exc: response = exc
            with response:
                assert response.status == expected_status, (url, response.status)
                assert response.headers.get_all('Content-Security-Policy') == ["frame-ancestors 'none'; base-uri 'self'; object-src 'none'"]
                assert response.headers.get_all('Referrer-Policy') == ['no-referrer']
                if url.startswith('/assets/'): assert response.headers['Cache-Control'] == 'public'
                else: assert response.headers['X-Parent'] == 'present'
        request = urllib.request.Request(f'https://127.0.0.1:{tls_port}/deep/route', headers={'Host': 'app.getprio.online'})
        tls_context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        tls_context.load_verify_locations(cafile=str(root / 'cert.pem'))
        assert tls_context.verify_mode == ssl.CERT_REQUIRED and tls_context.check_hostname
        with urllib.request.urlopen(request, context=tls_context, timeout=3) as response:
            assert response.status == 200
            assert response.headers.get_all('Content-Security-Policy') == ["frame-ancestors 'none'; base-uri 'self'; object-src 'none'"]
            assert response.headers.get_all('Referrer-Policy') == ['no-referrer']
    finally:
        proc.terminate(); proc.wait(timeout=5)
print('Nginx real HTTP/TLS deep-route, nested header and 404 integration passed')
