"""Read-only HTTP/TLS checks for the connected private Leaseweb runtime.

The caller owns startup and rollback. This module never starts a container,
changes application settings, follows redirects, or resolves public DNS.
"""

import hashlib
import http.client
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import socket
import ssl
import stat
import time
from urllib.parse import urljoin, urlsplit


HOSTS = (
    "codexchristi.org", "www.codexchristi.org",
    "codexchristi.shop", "www.codexchristi.shop",
)
REVISION = "e7a7599e93338d1d6b270d1aeee5f68d21e34848"
EDGE = "codex-christi-private-edge"
DJANGO = "codex-christi-django"
ROOT_CERTIFICATE = "/data/caddy/pki/authorities/local/root.crt"
BODY_LIMIT = 4 * 1024 * 1024
FAILURE_LOG_LIMIT = 64 * 1024


class ProbeError(RuntimeError):
    """A fixed diagnostic suitable for the user's terminal."""


class LocalHTTPSConnection(http.client.HTTPSConnection):
    """Dial loopback while retaining the real hostname for TLS and HTTP."""

    def connect(self):
        raw = socket.create_connection(("127.0.0.1", 8443), timeout=self.timeout)
        try:
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
        except BaseException:
            raw.close()
            raise


def _log_failure(log, host, path, result=None, exception=None):
    log.write("\n[private HTTP probe] " + host + " " + path + "\n")
    if exception is not None:
        log.write("Transport error: " + repr(exception) + "\n")
    if result is not None:
        log.write("HTTP status: " + str(result[0]) + "\n")
        body = result[2]
        log.write(body[:FAILURE_LOG_LIMIT].decode("utf-8", errors="replace"))
        if len(body) > FAILURE_LOG_LIMIT:
            log.write("\n[failed response truncated in private log]")
        log.write("\n")
    log.flush()


def _request(context, host, path, *, method="GET", timeout=5):
    if host not in HOSTS or not path.startswith("/") or path.startswith("//"):
        raise ProbeError("A private HTTP probe target is not allowed.")
    if any(ord(character) < 32 or ord(character) == 127 for character in path):
        raise ProbeError("A private HTTP probe target contains control characters.")
    client = LocalHTTPSConnection(host, context=context, timeout=timeout)
    try:
        client.request(method, path, headers={
            "Host": host, "Accept-Encoding": "identity", "Connection": "close",
            "Cache-Control": "no-cache", "User-Agent": "codex-christi-private-probe/1",
        })
        response = client.getresponse()
        length = response.getheader("Content-Length")
        if length is not None:
            try:
                if int(length) < 0 or int(length) > BODY_LIMIT:
                    raise ProbeError("A private HTTP response exceeded its size limit.")
            except ValueError as error:
                raise ProbeError("A private HTTP response has an invalid length.") from error
        body = response.read(BODY_LIMIT + 1)
        if len(body) > BODY_LIMIT:
            raise ProbeError("A private HTTP response exceeded its size limit.")
        headers = {key.lower(): value for key, value in response.getheaders()}
        return response.status, headers, body
    finally:
        client.close()


def _mime(headers):
    return headers.get("content-type", "").partition(";")[0].strip().lower()


def _json_body(result):
    if _mime(result[1]) != "application/json":
        raise ValueError("Expected a JSON response")
    value = json.loads(result[2])
    if not isinstance(value, dict):
        raise ValueError("Expected a JSON object")
    return value


def _root_certificate(run, backup_directory):
    deadline = time.monotonic() + 15
    text = None
    while time.monotonic() < deadline:
        try:
            text = run(["docker", "exec", EDGE, "cat", ROOT_CERTIFICATE],
                       timeout=max(0.1, min(5, deadline - time.monotonic())))
            if text:
                break
        except Exception:
            pass
        time.sleep(min(0.25, max(0, deadline - time.monotonic())))
    if not text or len(text) > 64_000 or "PRIVATE KEY" in text:
        raise ProbeError("The private Caddy public root certificate is unavailable.")
    if text.count("-----BEGIN CERTIFICATE-----") != 1 or text.count("-----END CERTIFICATE-----") != 1:
        raise ProbeError("The private Caddy public root certificate has an unexpected format.")
    try:
        der = ssl.PEM_cert_to_DER_cert(text)
    except ValueError as error:
        raise ProbeError("The private Caddy public root certificate is invalid.") from error
    directory = Path(backup_directory)
    if not directory.is_dir() or directory.is_symlink():
        raise ProbeError("The private checkpoint directory is unavailable.")
    target = directory / "caddy-private-root.crt"
    data = text.encode("ascii")
    try:
        descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        descriptor = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(descriptor, "rb") as source:
            info = os.fstat(source.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_size > 64_000
                    or stat.S_IMODE(info.st_mode) != 0o600 or source.read() != data):
                raise ProbeError("An existing private root certificate differs; it was preserved.")
    else:
        with os.fdopen(descriptor, "wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
    try:
        context = ssl.create_default_context(cafile=str(target))
    except ssl.SSLError as error:
        raise ProbeError("The private Caddy public root certificate could not be trusted.") from error
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return target, context, hashlib.sha256(der).hexdigest()


def _ready_hosts(context, log):
    pending = list(HOSTS)
    deadline = time.monotonic() + 45
    logged = set()
    while pending and time.monotonic() < deadline:
        for host in list(pending):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            result = None
            try:
                result = _request(context, host, "/next-api/health/ready", timeout=min(5, remaining))
                body = _json_body(result)
                cache = {value.strip().lower() for value in result[1].get("cache-control", "").split(",")}
                if (result[0] != 200 or body.get("status") != "ready" or body.get("revision") != REVISION
                        or "no-store" not in cache or not result[1].get("x-request-id")):
                    raise ValueError("The expected release is not ready through both proxies")
            except (OSError, http.client.HTTPException, ValueError, ProbeError) as error:
                if host not in logged:
                    _log_failure(log, host, "/next-api/health/ready", result, error)
                    logged.add(host)
            else:
                pending.remove(host)
        if pending:
            time.sleep(min(0.25, max(0, deadline - time.monotonic())))
    if pending:
        raise ProbeError("The connected Next.js release did not become ready on all four hostnames.")
    return len(HOSTS)


class AssetParser(HTMLParser):
    """Select existing same-site assets; never request an external origin."""

    def __init__(self, host, page="/about-us"):
        super().__init__(convert_charrefs=True)
        self.host = host
        self.base = "https://" + host + page
        self.assets = {}

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        rel = set((values.get("rel") or "").lower().split())
        if tag == "script":
            kind, raw = "javascript", values.get("src")
        elif tag == "link" and "stylesheet" in rel:
            kind, raw = "stylesheet", values.get("href")
        elif tag == "link" and "icon" in rel:
            kind, raw = "favicon", values.get("href")
        else:
            return
        if kind in self.assets or not raw or any(ord(c) < 32 or ord(c) == 127 for c in raw):
            return
        try:
            parts = urlsplit(urljoin(self.base, raw))
            if (parts.scheme != "https" or parts.hostname not in HOSTS or parts.username or parts.password
                    or parts.port not in (None, 443) or not parts.path.startswith("/")):
                return
        except ValueError:
            return
        if kind != "favicon" and not parts.path.startswith("/_next/static/"):
            return
        path = parts.path + ("?" + parts.query if parts.query else "")
        self.assets[kind] = (parts.hostname, path)


def _require_request(context, log, host, path, *, method="GET", check):
    result = None
    try:
        result = _request(context, host, path, method=method)
        if not check(result):
            raise ValueError("The private HTTP response did not match")
        return result
    except (OSError, http.client.HTTPException, ValueError, ProbeError) as error:
        _log_failure(log, host, path, result, error)
        raise ProbeError("A connected private HTTP route check failed; details remain in the private log.") from error


def _shop_redirect(result):
    # Nginx's default absolute_redirect can expand `return 301 /shop/`.
    return result[0] == 301 and result[1].get("location") in (
        "/shop/", "https://codexchristi.shop/shop/",
    )


DJANGO_DATABASE_PROBE = r'''
import contextlib
import json
import os
import signal
import sys

def timeout(signum, frame):
    raise TimeoutError("Private database read check exceeded its deadline")

signal.signal(signal.SIGALRM, timeout)
signal.alarm(25)
try:
    with contextlib.redirect_stdout(sys.stderr):
        from codex_christi_backend.wsgi import application
        from django.db import connection
        expected = {
            "ENGINE": "django.db.backends.postgresql", "HOST": "postgres", "PORT": "5432",
            "NAME": os.environ["POSTGRES_DB"], "USER": os.environ["POSTGRES_USER"],
            "PASSWORD": os.environ["POSTGRES_PASSWORD"],
        }
        if not callable(application) or any(str(connection.settings_dict.get(k, "")) != v for k, v in expected.items()):
            raise RuntimeError("Private Django database wiring differs")
        try:
            with connection.cursor() as cursor:
                cursor.execute("SET statement_timeout = '5s'")
                cursor.execute("SHOW transaction_read_only")
                if cursor.fetchone()[0] != "on":
                    raise RuntimeError("Private Django session is not read-only")
                cursor.execute("SHOW server_version")
                version = cursor.fetchone()[0].split()[0]
                if version != "14.25":
                    raise RuntimeError("Private PostgreSQL version differs")
                cursor.execute("SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")
                tables = cursor.fetchone()[0]
                cursor.execute("SELECT count(*) FROM django_migrations")
                migrations = cursor.fetchone()[0]
        finally:
            connection.close()
    print(json.dumps({"read_only": True, "database_wiring": True, "postgres_version": version,
                      "public_tables": tables, "migration_records": migrations}))
finally:
    signal.alarm(0)
'''


def verify_connected(run, backup_directory, log):
    """Verify the running private stack and return only safe summary fields.

    ``run(args, timeout=45, input=None)`` must return captured stdout as text
    and keep command diagnostics in the caller's private log.
    """
    root, context, root_fingerprint = _root_certificate(run, backup_directory)
    ready = _ready_hosts(context, log)
    try:
        database = json.loads(run(
            ["docker", "exec", "-i", DJANGO, "python", "-B", "-c", DJANGO_DATABASE_PROBE], timeout=35,
        ))
        if (not isinstance(database, dict) or database.get("read_only") is not True
                or database.get("database_wiring") is not True or database.get("postgres_version") != "14.25"
                or type(database.get("public_tables")) is not int or database["public_tables"] < 1
                or type(database.get("migration_records")) is not int or database["migration_records"] < 1):
            raise ValueError("Unexpected private database read check result")
    except Exception as error:
        raise ProbeError("The connected Django read-only database check failed; details remain in the private log.") from error

    org = "codexchristi.org"
    page = _require_request(context, log, org, "/about-us", check=lambda r: r[0] == 200 and _mime(r[1]) == "text/html")
    parser = AssetParser(org)
    try:
        parser.feed(page[2].decode("utf-8"))
    except (UnicodeError, ValueError) as error:
        raise ProbeError("The private HTML response could not be inspected for its assets.") from error
    if set(parser.assets) != {"javascript", "stylesheet", "favicon"}:
        raise ProbeError("The private HTML response did not declare the expected local assets.")
    for kind, (host, path) in parser.assets.items():
        accepted = {"application/javascript", "text/javascript", "application/x-javascript"} if kind == "javascript" else {"text/css"}
        _require_request(context, log, host, path,
                         check=lambda r, k=kind, mime=accepted: r[0] == 200 and
                         (_mime(r[1]).startswith("image/") if k == "favicon" else _mime(r[1]) in mime))

    _require_request(context, log, "codexchristi.shop", "/shop",
                     check=_shop_redirect)

    def valid_product_api(result):
        body = _json_body(result)
        data = body.get("data")
        return (result[0] == 200 and body.get("success") is True and isinstance(data, dict)
                and type(data.get("count")) is int and data["count"] >= 0
                and type(data.get("current_page")) is int and data["current_page"] == 1
                and isinstance(data.get("results"), list) and len(data["results"]) <= 1)

    product = _require_request(context, log, org, "/api/v1/product/all-products/?page_size=1", check=valid_product_api)
    for method, path, expected in (
        ("POST", "/next-api/health/ready", 405),
        ("GET", "/checkout", 403),
        ("GET", "/next-api/other", 403),
    ):
        _require_request(context, log, org, path, method=method, check=lambda r, status=expected: r[0] == status)

    return {
        "tls_hostnames": ready, "next_revision": REVISION, "next_readiness": 200,
        "about_html": 200, "local_assets": len(parser.assets), "shop_redirect": 301,
        "django_product_api": 200, "django_product_count": _json_body(product)["data"]["count"],
        "private_route_guards": 3, "read_only_database": True,
        "postgres_version": database["postgres_version"], "public_tables": database["public_tables"],
        "migration_records": database["migration_records"], "caddy_root_certificate": str(root),
        "caddy_root_sha256": root_fingerprint,
    }
