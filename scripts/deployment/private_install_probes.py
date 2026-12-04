"""Verify the private Codex path using local metadata and bounded GET requests.

The caller starts the independently owned services. These checks never create
containers, change an application/database, follow redirects or invoke payment
routes. The only copied file is Caddy's public local CA certificate.
"""

import html
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import ssl
import stat
import tempfile
import time
from urllib.parse import urlsplit


DOMAINS = ('codexchristi.org', 'codexchristi.shop')
BODY_LIMIT = 8 * 1024 * 1024
REQUEST_TIMEOUT = 8
NEXT_WAIT_SECONDS = 45
APP_NETWORK = 'codex-christi-network'
INGRESS_NETWORK = 'codex-christi-ingress-network'
EGRESS_NETWORK = 'codex-christi-frontend-egress'
READY_PATH = '/next-api/health/ready'
PRODUCT_PATH = '/api/v1/product/all-products?page_size=1'
# Present in the qualified e7 source; width 48 and quality 75 are configured.
IMAGE_PATH = ('/_next/image?url=%2Fmedia%2Fimg%2Fgeneral%2FLogo-glow-tiny.jpg'
              '&w=48&q=75')
CONTAINER_FORMAT = (
    '{"id":{{json .Id}},"name":{{json .Name}},'
    '"running":{{json .State.Running}},"paused":{{json .State.Paused}},'
    '"restarting":{{json .State.Restarting}},'
    '"health":{{with (index .State "Health")}}{{json (index . "Status")}}{{else}}null{{end}},'
    '"owner":{{with (index .Config "Labels")}}'
    '{"project":{{json (index . "com.docker.compose.project")}},'
    '"service":{{json (index . "com.docker.compose.service")}},'
    '"working_directory":{{json (index . "com.docker.compose.project.working_dir")}}}'
    '{{else}}{"project":null,"service":null,"working_directory":null}{{end}},'
    '"command":{{json .Config.Cmd}},'
    '"ports":{{json .HostConfig.PortBindings}},'
    '"networks":{{json .NetworkSettings.Networks}},"mounts":{{json .Mounts}}}'
)


class ProbeError(RuntimeError):
    """A fixed check label, without response contents, headers or credentials."""


def _fail(label):
    raise ProbeError('Private integration check failed: ' + label + '.') from None


def _checked(label, operation):
    try:
        return operation()
    except ProbeError:
        raise
    except Exception:
        _fail(label)


def _inspect(ctx, name):
    detail = json.loads(ctx.docker(['container', 'inspect', '--format', CONTAINER_FORMAT, name],
                                   timeout=20, capture=True))
    if (not isinstance(detail, dict) or detail.get('name') != '/' + name
            or not re.fullmatch(r'[a-f0-9]{64}', detail.get('id', ''))
            or not isinstance(detail.get('owner'), dict)
            or not isinstance(detail.get('networks'), dict)
            or not isinstance(detail.get('mounts'), list)):
        _fail('container metadata')
    return detail


def _live(detail, project, service, directory, networks, health=False):
    if (detail.get('running') is not True or detail.get('paused') or detail.get('restarting')
            or detail['owner'] != {'project': project, 'service': service, 'working_directory': str(directory)}
            or set(detail['networks']) != set(networks)
            or (health and detail.get('health') != 'healthy')):
        _fail('private container identity and health')


def _mounts(detail, expected):
    actual = {item.get('Destination'): item for item in detail['mounts'] if isinstance(item, dict)}
    if len(actual) != len(detail['mounts']) or set(actual) != set(expected):
        _fail('private container mount destinations')
    for destination, contract in expected.items():
        item = actual[destination]
        if any(item.get(key) != value for key, value in contract.items()):
            _fail('private container mounts')


def _ip(detail):
    address = detail['networks'][APP_NETWORK].get('IPAddress')
    value = ipaddress.ip_address(address)
    if not value.is_private or value.is_loopback or value.is_unspecified or value.is_multicast:
        _fail('private application address')
    return str(value)


def _public_certificate(path):
    path = Path(path)
    if (not path.is_absolute() or path.resolve() != path
            or not path.parent.is_dir() or path.parent.is_symlink()):
        _fail('public certificate path')
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or not 1 <= info.st_size <= 128_000:
            _fail('public certificate file')
        content = source.read(128_001)
    if (len(content) > 128_000 or b'PRIVATE KEY' in content
            or b'-----BEGIN CERTIFICATE-----' not in content
            or b'-----END CERTIFICATE-----' not in content):
        _fail('public certificate contents')
    return path


def _tls_context(certificate):
    context = ssl.create_default_context(cafile=str(_public_certificate(certificate)))
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    context.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context


class PrivateHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, domain, address, context, port=443):
        super().__init__(domain, port=port, timeout=REQUEST_TIMEOUT, context=context)
        self.address = address

    def connect(self):
        raw = socket.create_connection((self.address, self.port), timeout=self.timeout)
        try:
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
        except BaseException:
            raw.close()
            raise


def _get(domain, address, path, certificate=None, port=443, accept='*/*'):
    if (domain not in DOMAINS or not isinstance(path, str) or not path.startswith('/')
            or path.startswith('//') or any(ord(value) < 32 or ord(value) == 127 for value in path)
            or urlsplit(path).scheme or urlsplit(path).netloc or urlsplit(path).fragment):
        _fail('local GET target')
    if certificate is None:
        if port != 3000 or path != '/api/health/ready':
            _fail('local readiness target')
        connection = http.client.HTTPConnection(address, port=port, timeout=REQUEST_TIMEOUT)
    else:
        connection = PrivateHTTPSConnection(domain, address, _tls_context(certificate), port=port)
    try:
        connection.request('GET', path, headers={
            'Host': domain, 'Accept-Encoding': 'identity', 'Accept': accept,
            'User-Agent': 'codex-private-install-probe/1'})
        response = connection.getresponse()
        body = response.read(BODY_LIMIT + 1)
        if len(body) > BODY_LIMIT:
            _fail('bounded HTTP response')
        # Never retain cookies, authorization, redirect headers or raw bodies in a receipt.
        headers = {name: response.getheader(name, '') for name in ('Content-Type', 'Cache-Control')}
        return response.status, headers, body
    finally:
        connection.close()


def _ready(response, revision):
    status, headers, body = response
    data = json.loads(body)
    directives = {value.strip().lower() for value in headers.get('Cache-Control', '').split(',')}
    if (status != 200 or not isinstance(data, dict) or data.get('status') != 'ready'
            or data.get('revision') != revision or 'no-store' not in directives):
        _fail('uncached frontend revision readiness')


def _assets(body):
    candidates = re.findall(rb'(?:src|href)=["\x27](/_next/static/[^"\x27<>\s]+)', body)
    paths = list(dict.fromkeys(html.unescape(value.decode('utf-8')) for value in candidates))
    result = []
    for suffix in ('.js', '.css'):
        found = next((path for path in paths if urlsplit(path).path.endswith(suffix)), None)
        if found is None:
            _fail('homepage build assets')
        result.append(found)
    return result


def _site_checks(address, certificate, revision, port=443):
    for domain in DOMAINS:
        _domain_checks(domain, address, certificate, revision, port)


def _wait_next(ctx):
    deadline = time.monotonic() + NEXT_WAIT_SECONDS
    while True:
        detail = _inspect(ctx, 'codex-christi-next')
        if detail.get('health') == 'healthy':
            return detail
        if (not detail.get('running') or detail.get('paused') or detail.get('restarting')
                or detail.get('health') != 'starting' or time.monotonic() >= deadline):
            _fail('frontend container readiness')
        time.sleep(1)


def _copy_public_ca(ctx):
    checkpoint = Path(ctx.checkpoint)
    if not checkpoint.is_absolute() or checkpoint.resolve() != checkpoint or not checkpoint.is_dir():
        _fail('private checkpoint path')
    descriptor, filename = tempfile.mkstemp(prefix='caddy-public-trust-', suffix='.crt', dir=checkpoint)
    os.close(descriptor)
    path = Path(filename)
    ctx.docker(['cp', 'jambo-codex-dev-edge:/data/caddy/pki/authorities/local/root.crt', str(path)],
               timeout=20, capture=True)
    if path.is_symlink():
        _fail('copied public certificate path')
    os.chmod(path, 0o600)
    return _public_certificate(path)


def run_checks(ctx, expected_revision):
    """Return safe evidence after verifying the new private frontend/proxy path."""
    if not isinstance(expected_revision, str) or not re.fullmatch(r'[a-f0-9]{40}', expected_revision):
        _fail('expected source revision')
    frontend_dir, nginx_dir, edge_dir = Path(ctx.frontend_dir), Path(ctx.nginx_dir), Path(ctx.edge_dir)
    next_service = _checked('frontend metadata', lambda: _wait_next(ctx))
    nginx = _checked('Nginx metadata', lambda: _inspect(ctx, 'codex-christi-nginx'))
    caddy = _checked('Caddy metadata', lambda: _inspect(ctx, 'jambo-codex-dev-edge'))
    _live(next_service, 'codex-christi-frontend', 'app', frontend_dir, {APP_NETWORK, EGRESS_NETWORK}, health=True)
    _live(nginx, 'codex-christi-proxy', 'nginx', nginx_dir, {APP_NETWORK, INGRESS_NETWORK}, health=True)
    _live(caddy, 'jambo-codex-dev-edge', 'caddy', edge_dir, {INGRESS_NETWORK})
    if next_service.get('ports') or nginx.get('ports'):
        _fail('unpublished application ports')
    if caddy.get('ports') != {'443/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '8443'}]}:
        _fail('loopback-only Caddy port')
    if caddy.get('command') != ['caddy', 'run', '--config', '/etc/caddy-preview/Caddyfile', '--adapter', 'caddyfile']:
        _fail('guarded private Caddy configuration')
    _mounts(next_service, {
        '/app/data': {'Type': 'volume', 'Name': 'codex-christi-next-data', 'RW': True},
        '/app/.next/cache/images': {'Type': 'volume', 'Name': 'codex-christi-next-image-cache', 'RW': True},
    })
    _mounts(nginx, {
        '/etc/nginx/codex': {'Type': 'bind', 'Source': str(nginx_dir / 'nginx'), 'RW': False},
        '/certs': {'Type': 'bind', 'Source': str(nginx_dir / 'private/certs'), 'RW': False},
        '/var/cache/nginx': {'Type': 'volume', 'Name': 'codex-christi-nginx-cache', 'RW': True},
        '/var/cache/nginx-storefront': {'Type': 'volume', 'Name': 'codex-christi-nginx-storefront-cache', 'RW': True},
    })
    _mounts(caddy, {
        '/etc/caddy': {'Type': 'bind', 'Source': str(edge_dir / 'config'), 'RW': False},
        '/etc/caddy-preview/Caddyfile': {'Type': 'bind', 'Source': str(edge_dir / 'private/Caddyfile.preview'), 'RW': False},
        '/trust/cloudflare.cert.pem': {'Type': 'bind', 'Source': str(edge_dir / 'private/certs/cloudflare.cert.pem'), 'RW': False},
        '/trust/codex_shop/cloudflare.cert.pem': {'Type': 'bind', 'Source': str(edge_dir / 'private/certs/codex_shop/cloudflare.cert.pem'), 'RW': False},
        '/data': {'Type': 'volume', 'Name': 'jambo-codex-dev-edge-caddy-data', 'RW': True},
        '/config': {'Type': 'volume', 'Name': 'jambo-codex-dev-edge-caddy-config', 'RW': True},
    })
    next_address = _checked('frontend private address', lambda: _ip(next_service))
    nginx_address = _checked('Nginx private address', lambda: _ip(nginx))
    _checked('fresh frontend HTTP readiness', lambda: _ready(
        _get(DOMAINS[0], next_address, '/api/health/ready', port=3000), expected_revision))
    # Each Nginx site has its own explicitly retained leaf certificate.
    for domain in DOMAINS:
        suffix = 'codex_shop/cloudflare.cert.pem' if domain.endswith('.shop') else 'cloudflare.cert.pem'
        certificate = nginx_dir / 'private/certs' / suffix
        _checked('direct Nginx HTTPS for ' + domain, lambda domain=domain, certificate=certificate: _domain_checks(
            domain, nginx_address, certificate, expected_revision))
    ca = _checked('Caddy public local CA', lambda: _copy_public_ca(ctx))
    _checked('complete private Caddy HTTPS path', lambda: _site_checks('127.0.0.1', ca, expected_revision, 8443))
    return {'status': 'private-integration-ready', 'source_revision': expected_revision,
            'containers': {item['name'].removeprefix('/'): item['id'] for item in (next_service, nginx, caddy)},
            'domains': list(DOMAINS), 'frontend_readiness': True, 'direct_nginx_https': True,
            'caddy_loopback_https': True, 'django_product_get': True,
            'bundled_image_webp': True, 'public_ca_file': ca.name}


def _domain_checks(domain, address, certificate, revision, port=443):
    """One direct site uses its own leaf; Django lives on the org domain only."""
    _ready(_get(domain, address, READY_PATH, certificate, port), revision)
    status, _, body = _get(domain, address, '/', certificate, port)
    if status != 200:
        _fail('domain homepage')
    for path in _assets(body):
        if _get(domain, address, path, certificate, port)[0] != 200:
            _fail('referenced JavaScript and CSS')
    status, headers, body = _get(domain, address, IMAGE_PATH, certificate, port, accept='image/webp')
    if (status != 200 or headers.get('Content-Type', '').split(';', 1)[0] != 'image/webp'
            or body[:4] != b'RIFF' or body[8:12] != b'WEBP'):
        _fail('bundled-image WebP delivery')
    if domain == DOMAINS[0]:
        status, _, body = _get(domain, address, PRODUCT_PATH, certificate, port)
        if status != 200 or not isinstance(json.loads(body), (dict, list)):
            _fail('existing Django product GET')
