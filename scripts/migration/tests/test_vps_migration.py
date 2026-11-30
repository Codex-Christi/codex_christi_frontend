"""Check backend route selection and backup archive handling with local fixtures.

Route probes use framework and database stand-ins. The archive check passes a
synthetic backup to pg_restore without connecting to a database.
"""

import base64
import contextlib
import hashlib
import importlib
import importlib.util
import io
import json
import os
import shutil
import signal
import struct
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch


# Backend route probes

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
BACKEND = importlib.import_module('backend_runtime_start')


class ProbeRoutes(unittest.TestCase):
    def execute_probe(self, readonly, status=200, content_type='application/json', body=None):
        host = '127.0.0.1' if readonly else 'postgres'
        fixture_env = {'POSTGRES_DB': 'fixture', 'POSTGRES_USER': 'fixture', 'POSTGRES_PASSWORD': 'fixture-only'}
        requested = []
        sql = []
        product_path = '/api/v1/product/all-products'
        encoded = json.dumps(body if body is not None else {
            'success': True, 'data': {'count': 0, 'current_page': 1, 'results': []},
        }).encode()

        class Cursor:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def execute(self, statement):
                if not statement.startswith(('SET statement_timeout', 'SHOW ', 'SELECT count(*)')):
                    raise AssertionError('The probe attempted a write')
                sql.append(statement)
                self.statement = statement
            def fetchone(self):
                if self.statement == 'SHOW transaction_read_only': return ('on' if readonly else 'off',)
                if self.statement == 'SHOW server_version': return ('14.25',)
                return (47 if 'django_migrations' in self.statement else 29,)

        connection = types.SimpleNamespace(
            settings_dict={'ENGINE': 'django.db.backends.postgresql', 'HOST': host, 'PORT': '5432',
                           'NAME': 'fixture', 'USER': 'fixture', 'PASSWORD': 'fixture-only'},
            cursor=Cursor, close=lambda: None,
        )
        db = types.ModuleType('django.db')
        db.connection = connection
        db.connections = types.SimpleNamespace(close_all=lambda: None)
        urls = types.ModuleType('django.urls')
        def reverse(name):
            self.assertEqual(name, 'product-all_products')
            return product_path
        urls.reverse = reverse
        callback = types.SimpleNamespace(actions={'get': 'all_products'}, cls=type('ProductViewSet', (), {}))
        urls.resolve = lambda path: types.SimpleNamespace(func=callback)
        test = types.ModuleType('django.test')
        class Client:
            def __init__(client, **kwargs): self.assertFalse(kwargs['raise_request_exception'])
            def get(client, target, **kwargs):
                requested.append(target)
                return types.SimpleNamespace(status_code=status, content=encoded, get=lambda *args: content_type)
        test.Client = Client
        django = types.ModuleType('django')
        django.__path__ = []
        application = types.ModuleType('codex_christi_backend.wsgi')
        application.application = lambda *args: None
        project = types.ModuleType('codex_christi_backend')
        project.__path__ = []
        modules = {'django': django, 'django.db': db, 'django.urls': urls, 'django.test': test,
                   'codex_christi_backend': project, 'codex_christi_backend.wsgi': application}

        class HTTPConnection:
            def __init__(client, *args, **kwargs): pass
            def request(client, method, target, **kwargs):
                self.assertEqual(method, 'GET')
                requested.append(target)
            def getresponse(client):
                return types.SimpleNamespace(status=status, read=lambda size: encoded, getheader=lambda *args: content_type)
            def close(client): pass

        stdout, stderr = io.StringIO(), io.StringIO()
        source = BACKEND.READONLY_API_PREFLIGHT if readonly else BACKEND.BACKEND_PROBE
        namespace = {}
        with patch.dict(sys.modules, modules), patch.dict(os.environ, fixture_env), \
             patch.object(signal, 'signal'), patch.object(signal, 'alarm'), \
             patch('http.client.HTTPConnection', HTTPConnection), \
             contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            error = None
            try:
                exec(compile(source, '<backend-probe-regression>', 'exec'), namespace)
            except Exception as caught:
                error = caught
        return stdout.getvalue(), stderr.getvalue(), requested, error

    def test_readonly_preflight_uses_actual_named_route(self):
        stdout, stderr, requested, error = self.execute_probe(True)
        self.assertIsNone(error)
        result = json.loads(stdout)
        self.assertTrue(result['read_only_database'])
        self.assertEqual(result['product_api'], 200)
        self.assertEqual(requested, ['/api/v1/product/all-products?page_size=1'])
        self.assertNotIn('fixture-only', stderr)

    def test_real_http_probe_uses_the_same_route(self):
        stdout, stderr, requested, error = self.execute_probe(False)
        self.assertIsNone(error)
        self.assertTrue(json.loads(stdout)['writable_connection'])
        self.assertEqual(requested, ['/api/v1/product/all-products?page_size=1'])

    def test_html_error_reports_status_without_exposing_body(self):
        stdout, stderr, requested, error = self.execute_probe(False, 404, 'text/html', {'private': 'DO_NOT_PRINT'})
        self.assertIsInstance(error, RuntimeError)
        summaries = BACKEND.backend_diagnostic_summaries(stderr)
        self.assertEqual(len(summaries), 1)
        self.assertIn('HTTP=404', summaries[0])
        self.assertIn('body=html', summaries[0])
        self.assertNotIn('DO_NOT_PRINT', stdout + stderr)
        self.assertNotIn('fixture-only', stdout + stderr)

    def test_response_contract_is_still_checked(self):
        stdout, stderr, requested, error = self.execute_probe(True, body={'success': False})
        self.assertIsInstance(error, RuntimeError)
        self.assertIn('stage=product_json', BACKEND.backend_diagnostic_summaries(stderr)[0])


# Checkpoint archive reader

MODULE_PATH = Path(__file__).resolve().parents[1] / 'private_runtime_checkpoint.py'
SPEC = importlib.util.spec_from_file_location('checkpoint_archive_regression', MODULE_PATH)
CHECKPOINT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CHECKPOINT)
PG_RESTORE = shutil.which('pg_restore')


def empty_custom_archive():
    integer = lambda value: b'\0' + struct.pack('<I', value)
    string = lambda value: integer(len(value)) + value
    header = b'PGDMP' + bytes([1, 15, 0, 4, 8, 1, 0])
    header += b''.join(integer(value) for value in [0, 0, 0, 18, 10, 126, 0])
    return header + string(b'fixture') + string(b'17.10') + string(b'17.10') + integer(0)


@unittest.skipUnless(PG_RESTORE, 'Install a PostgreSQL client to exercise the real archive reader.')
class CheckpointArchiveIO(unittest.TestCase):
    def test_real_restore_receives_the_complete_archive(self):
        with tempfile.TemporaryDirectory(prefix='codex-checkpoint-io-') as directory:
            root = Path(directory)
            backup = root / 'backup'
            backup.mkdir(mode=0o700)
            binary = root / 'docker'
            archive = empty_custom_archive()
            binary.write_text(
                '#!' + sys.executable + '\n'
                'import base64, os, sys\n'
                'args = sys.argv[1:]\n'
                'if args[:2] == ["exec", "-e"] and "pg_dump " in args[-1]:\n'
                '    sys.stdout.buffer.write(base64.b64decode(' + repr(base64.b64encode(archive).decode()) + ') + b"X" * 400000)\n'
                'elif args[0] == "exec" and args[-2:] == ["pg_restore", "--list"]:\n'
                '    os.execv(' + repr(PG_RESTORE) + ', [' + repr(PG_RESTORE) + ', "--list"])\n'
                'else:\n'
                '    raise SystemExit("Unexpected fixture Docker command")\n'
            )
            binary.chmod(0o700)
            with patch.dict(os.environ, {'PATH': str(root) + os.pathsep + os.environ['PATH']}):
                with (root / 'private.log').open('x') as log:
                    digest = CHECKPOINT._archive_dump(backup, {'Id': 'a' * 64}, log)
            expected = archive + b'X' * 400000
            self.assertEqual((backup / 'current-postgres.dump').read_bytes(), expected)
            self.assertEqual(digest, hashlib.sha256(expected).hexdigest())
            self.assertFalse((backup / 'current-postgres.dump.partial').exists())
            self.assertIn('TOC Entries: 0', (root / 'private.log').read_text())

    def test_existing_backup_is_preserved(self):
        with tempfile.TemporaryDirectory(prefix='codex-checkpoint-preserve-') as directory:
            root = Path(directory)
            destination = root / 'current-postgres.dump'
            destination.write_bytes(b'existing backup')
            with self.assertRaises(CHECKPOINT.CheckpointError):
                CHECKPOINT._archive_dump(root, {'Id': 'a' * 64}, io.StringIO())
            self.assertEqual(destination.read_bytes(), b'existing backup')
            self.assertFalse((root / 'current-postgres.dump.partial').exists())


if __name__ == '__main__':
    unittest.main()
