"""Loopback-only fixture for the pinned native client's built-in curated HTTP and Git transports."""
from contextlib import contextmanager
import http.server
import io
import json
import ssl
import subprocess
import threading
import zipfile

from skills_acceptance import skill_git_http_handler


@contextmanager
def native_catalogue_transport(base, repo, revision, paths, env, *, git_enabled):
    # Trust is limited to the requesting test process. Every accepted request is answered locally.
    ca, cert, key = (base/name for name in ('curated-fixture-ca.pem', 'curated-fixture.pem', 'curated-fixture.key'))
    if not cert.exists():
        ca_key, csr, extensions = (base/name for name in ('curated-ca.key', 'curated-leaf.csr', 'curated-extensions.cnf'))
        def openssl(*args):
            subprocess.run(['openssl', *map(str, args)], check=True, capture_output=True, env=env, timeout=20)
        openssl('req', '-new', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
                '-subj', '/CN=Hosty isolated catalogue fixture CA', '-addext', 'basicConstraints=critical,CA:TRUE',
                '-keyout', ca_key, '-out', ca)
        openssl('req', '-new', '-nodes', '-newkey', 'rsa:2048', '-subj', '/CN=Hosty catalogue fixture leaf',
                '-keyout', key, '-out', csr)
        extensions.write_text('basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\n'
                              'extendedKeyUsage=serverAuth\nsubjectAltName=DNS:github.com,DNS:api.github.com\n')
        openssl('x509', '-req', '-in', csr, '-CA', ca, '-CAkey', ca_key, '-set_serial', '1', '-days', '1',
                '-extfile', extensions, '-out', cert)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    git_root = base/'curated-git-endpoint'
    if git_enabled:
        bare = git_root/'openai/plugins.git'
        bare.parent.mkdir(parents=True)
        subprocess.run(['git', 'clone', '--bare', str(repo), str(bare)], check=True, capture_output=True, env=env, timeout=20)
    git_requests = []
    git_handler = skill_git_http_handler(git_root, env, git_requests)
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, 'w') as zipball:
        for name in paths:
            entry = zipfile.ZipInfo('openai-plugins-'+revision+'/'+name)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            zipball.writestr(entry, (repo/name).read_bytes())
    prefix = '/repos/openai/plugins'
    payloads = {prefix: json.dumps({'default_branch': 'main'}).encode(),
                prefix+'/git/ref/heads/main': json.dumps({'object': {'sha': revision}}).encode(),
                prefix+'/zipball/'+revision: archive.getvalue()}
    http_requests = []

    class Git(git_handler):
        def serve(self):
            if self.path not in ('/openai/plugins.git/info/refs?service=git-upload-pack', '/openai/plugins.git/git-upload-pack'):
                self.send_error(404)
                return
            self.serve_git()
        do_GET = do_POST = serve

    class Api(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            body = payloads.get(self.path)
            if body is None:
                self.send_error(404)
                return
            http_requests.append(self.path)
            self.send_response(200)
            self.send_header('Content-Type', 'application/zip' if 'zipball' in self.path else 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    class Loopback(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_CONNECT(self):
            expected = 'github.com:443' if git_enabled else 'api.github.com:443'
            if self.path != expected:
                self.send_error(403)
                return
            self.send_response_only(200)
            self.end_headers()
            self.wfile.flush()
            handler = Git if git_enabled else Api
            with tls.wrap_socket(self.connection, server_side=True) as client:
                handler(client, self.client_address, self.server)

    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Loopback) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        proxy = f'http://127.0.0.1:{server.server_port}'
        try:
            yield {'HTTPS_PROXY': proxy, 'HTTP_PROXY': proxy, 'ALL_PROXY': proxy, 'GIT_SSL_CAINFO': str(ca),
                   'CODEX_CA_CERTIFICATE': str(ca), 'SSL_CERT_FILE': str(ca), 'GIT_ALLOW_PROTOCOL': 'https' if git_enabled else 'file'}
            if git_enabled:
                assert ('POST', '/openai/plugins.git/git-upload-pack', 200) in git_requests, git_requests
            else:
                assert set(http_requests) == set(payloads), http_requests
        finally:
            server.shutdown()
            thread.join(5)
