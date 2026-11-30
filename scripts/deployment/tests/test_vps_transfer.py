"""Local VPS release and transfer checks.

Use unittest discovery for the entire suite. Select a test method or class by
name for focused runs. Each section owns its synthetic files and processes.
"""

import base64
import builtins
import contextlib
import copy
import fcntl
import gzip
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import pwd
import shlex
import shutil
import signal
import sqlite3
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import types
import unittest
import zlib
from contextlib import ExitStack, closing, contextmanager, nullcontext, redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch
from urllib.parse import parse_qs, urlsplit


DEPLOYMENT_DIR = Path(__file__).resolve().parents[1]


def load_script(name, filename):
    spec = importlib.util.spec_from_file_location(name, DEPLOYMENT_DIR / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def fixture_owner(home):
    return SimpleNamespace(pw_uid=os.getuid(), pw_gid=os.getgid(), pw_dir=str(home))


def write_fixture(path, data, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.write_bytes(data)
    path.chmod(mode)
    return path


# Release cleanup

CLEANUP_SCRIPT = Path(__file__).resolve().parents[1] / 'cleanup-private-release.py'
cleanup = load_script('cleanup_private_release', CLEANUP_SCRIPT)
CLEANUP_TOKEN, CLEANUP_SOURCE = 'a' * 12, 'b' * 64
SCRATCH = ('runtime-candidate-11111111.env', 'source-dotenv-22222222.env',
           'source-dotenv-22222222.json', 'compose-rendering-check.json', 'compose-rendering-empty.env')


class ReleaseCleanupTests(unittest.TestCase):
    def fixture(self, directory):
        project = Path(directory).resolve() / 'project'
        checkpoint = project / 'backups' / ('frontend-private-install-' + CLEANUP_TOKEN)
        checkpoint.mkdir(mode=0o700, parents=True)
        def write(path, data=b'preserved fixture\n'):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            path.chmod(0o600)
            return path
        lock = write(project / '.codex-christi-release.lock', b'lock bytes must remain\n')
        services = {'codex-christi-next': ('codexchristi', 'docker-compose.yml', 'frontend'),
                    'codex-christi-nginx': ('codex-nginx', 'docker-compose.yml', 'nginx'),
                    'jambo-codex-dev-edge': ('edge', 'compose.yml', 'edge')}
        ids = {name: digit * 64 for name, digit in zip(services, ('1', '2', '3'))}
        rows = []
        for name, (directory, filename, role) in services.items():
            base = write(project / directory / filename, b'services: reviewed-config-fixture\n')
            override = write(checkpoint / (role + '-override.json'), b'{"services":{}}\n')
            write(checkpoint / (role + '-deploy.env'), b'IMAGE=public-pin-fixture\n')
            rows.append({'id': ids[name], 'name': '/' + name, 'running': True, 'token': CLEANUP_TOKEN,
                         'files': str(base) + ',' + str(override), 'mounts': []})
        write(project / 'codexchristi/.deploy/current-runtime.env', b'SESSION_SECRET=private-value-fixture\n')
        write(project / 'catalog/merchizeCatalog.db', b'catalog bytes must remain\n')
        write(project / 'backups/frontend-release-prepared-fixture/frontend-release.tar.gz', b'archive fixture\n')
        write(checkpoint / 'catalog-snapshot-fixture/catalog-checkpoint.db', b'checkpoint bytes must remain\n')
        write(checkpoint / 'runtime-candidate-nothex.env', b'unrelated private fixture\n')
        for name in SCRATCH:
            write(checkpoint / name, b'' if name.endswith('empty.env') else ('synthetic scratch ' + name).encode())
        report = {'status': 'ready', 'token': CLEANUP_TOKEN, 'checkpoint': str(checkpoint),
                  'source_package_sha256': CLEANUP_SOURCE, 'checks': {'containers': ids}}
        write(checkpoint / 'installation-report.json', json.dumps(report).encode())
        request = {'token': CLEANUP_TOKEN, 'source_package_sha256': CLEANUP_SOURCE, 'containers': ids, 'apply': True}
        preserved = {str(path.relative_to(project)): path.read_bytes() for path in project.rglob('*')
                     if path.is_file() and not (path.parent == checkpoint and path.name in SCRATCH)}
        return SimpleNamespace(project=project, checkpoint=checkpoint, services=services, ids=ids,
                               rows=rows, report=report, request=request, lock=lock, preserved=preserved)

    def invoke(self, fixture, *, apply=True, inspect=None):
        inspect = inspect or Mock(side_effect=lambda: json.loads(json.dumps(fixture.rows)))
        with patch.object(cleanup, 'SERVICES', fixture.services), \
                patch.object(cleanup.subprocess, 'run', side_effect=AssertionError('No real command is allowed.')):
            return cleanup.cleanup({**fixture.request, 'apply': apply}, project=fixture.project,
                                   inspect=inspect, owner_uid=os.getuid())

    def assert_scratch_present(self, fixture):
        self.assertTrue(all(os.path.lexists(fixture.checkpoint / name) for name in SCRATCH))

    def test_apply_removes_only_allowlisted_scratch_and_repeated_apply_is_harmless(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            expected_bytes = sum((fixture.checkpoint / name).stat().st_size for name in SCRATCH)
            result = self.invoke(fixture)
            self.assertEqual(set(result['removed']), set(SCRATCH))
            self.assertEqual(result['bytes_removed'], expected_bytes)
            self.assertFalse(result['services_changed'])
            for relative, data in fixture.preserved.items():
                self.assertEqual((fixture.project / relative).read_bytes(), data)
            self.assertNotIn('private-value-fixture', json.dumps(result))
            repeated = self.invoke(fixture)
            self.assertEqual(repeated['removed'], [])
            self.assertEqual(repeated['bytes_removed'], 0)

    def test_default_audit_leaves_every_file_and_lock_unchanged(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            before = {str(path): (path.read_bytes(), path.stat().st_mtime_ns)
                      for path in fixture.project.rglob('*') if path.is_file()}
            result = self.invoke(fixture, apply=False)
            after = {str(path): (path.read_bytes(), path.stat().st_mtime_ns)
                     for path in fixture.project.rglob('*') if path.is_file()}
            self.assertEqual(after, before)
            self.assertEqual(result['status'], 'audited')
            self.assertEqual(set(result['candidates']), set(SCRATCH))
            self.assertEqual(result['removed'], [])

    def test_bind_parent_config_label_and_config_bytes_references_are_preserved(self):
        for reference in ('bind', 'parent-bind', 'config-label', 'config-bytes'):
            with self.subTest(reference=reference), tempfile.TemporaryDirectory() as directory:
                fixture = self.fixture(directory)
                target = fixture.checkpoint / SCRATCH[0]
                if reference in ('bind', 'parent-bind'):
                    fixture.rows[0]['mounts'] = [{'Source': str(fixture.checkpoint if reference == 'parent-bind' else target)}]
                elif reference == 'config-label':
                    fixture.rows.append({'id': 'f' * 64, 'name': '/unrelated-container', 'running': False,
                                         'token': 'foreign', 'files': str(target), 'mounts': []})
                else:
                    base = fixture.project / 'codexchristi/docker-compose.yml'
                    base.write_bytes(base.read_bytes() + ('# retained reference ' + target.name).encode())
                result = self.invoke(fixture)
                expected = set(SCRATCH) if reference == 'parent-bind' else {target.name}
                self.assertEqual(set(result['referenced_files_kept']), expected)
                self.assertTrue(all((fixture.checkpoint / name).exists() for name in expected))
                self.assertEqual(set(result['removed']), set(SCRATCH) - expected)

    def test_symlink_or_hardlink_candidate_stops_the_whole_batch(self):
        for kind in ('symlink', 'hardlink'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                fixture = self.fixture(directory)
                outside = fixture.project / 'outside-owner-file'
                outside.write_bytes(b'owner bytes must remain\n')
                outside.chmod(0o600)
                target = fixture.checkpoint / 'source-dotenv-22222222.json'
                target.unlink()
                target.symlink_to(outside) if kind == 'symlink' else os.link(outside, target)
                with self.assertRaises(cleanup.CleanupError):
                    self.invoke(fixture)
                self.assert_scratch_present(fixture)
                self.assertEqual(outside.read_bytes(), b'owner bytes must remain\n')
                self.assertFalse(list(fixture.checkpoint.glob('scratch-cleanup-*.json')))

    def test_a_reference_to_either_generated_file_preserves_its_complete_pair(self):
        pairs = (('source-dotenv-22222222.env', 'source-dotenv-22222222.json'),
                 ('compose-rendering-check.json', 'compose-rendering-empty.env'))
        for pair in pairs:
            for name in pair:
                with self.subTest(referenced=name), tempfile.TemporaryDirectory() as directory:
                    fixture = self.fixture(directory)
                    fixture.rows.append({'id': 'f' * 64, 'name': '/unrelated-retained-container',
                                         'running': False, 'token': 'foreign', 'mounts': [],
                                         'files': str(fixture.checkpoint / name)})
                    result = self.invoke(fixture)
                    self.assertEqual(set(result['referenced_files_kept']), set(pair))
                    self.assertTrue(all((fixture.checkpoint / member).exists() for member in pair))
                    self.assertEqual(set(result['removed']), set(SCRATCH) - set(pair))

    def test_unsuccessful_or_drifted_ready_receipt_stops_before_container_inspection(self):
        for field, value in (('status', 'failed'), ('token', 'c' * 12),
                             ('source_package_sha256', 'c' * 64), ('checkpoint', '/unrelated')):
            with self.subTest(field=field), tempfile.TemporaryDirectory() as directory:
                fixture = self.fixture(directory)
                fixture.report[field] = value
                (fixture.checkpoint / 'installation-report.json').write_text(json.dumps(fixture.report))
                inspect = Mock()
                with self.assertRaises(cleanup.CleanupError):
                    self.invoke(fixture, inspect=inspect)
                inspect.assert_not_called()
                self.assert_scratch_present(fixture)

    def test_stopped_or_changed_container_inventory_blocks_all_deletions(self):
        for drift in ('stopped', 'changed-after-inspection'):
            with self.subTest(drift=drift), tempfile.TemporaryDirectory() as directory:
                fixture = self.fixture(directory)
                changed = json.loads(json.dumps(fixture.rows))
                changed[0]['running'] = False
                inspect = Mock(return_value=changed) if drift == 'stopped' else Mock(side_effect=[fixture.rows, changed])
                with self.assertRaises(cleanup.CleanupError):
                    self.invoke(fixture, inspect=inspect)
                self.assert_scratch_present(fixture)

    def test_held_shared_release_lock_blocks_the_whole_batch(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            with fixture.lock.open('r+b') as held:
                fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with self.assertRaises(cleanup.CleanupError):
                    self.invoke(fixture)
            self.assert_scratch_present(fixture)

    def test_wrapper_uses_the_built_receipts_prepared_token(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            folder = root / '.deploy/releases' / ('prepared-' + CLEANUP_TOKEN)
            folder.mkdir(parents=True)
            path = folder / 'release.json'
            release = {'status': 'built', 'prepared_token': CLEANUP_TOKEN, 'source_package_sha256': CLEANUP_SOURCE}
            path.write_text(json.dumps(release))
            installed = {'status': 'ready', 'token': CLEANUP_TOKEN, 'source_package_sha256': CLEANUP_SOURCE,
                         'checks': {'containers': {name: str(index) * 64 for index, name in enumerate(cleanup.SERVICES, 1)}}}
            (folder / 'installation-confirmation.json').write_text(json.dumps(installed))
            with patch.object(cleanup, 'ROOT', root):
                payload = json.loads(zlib.decompress(base64.b64decode(cleanup.prepare(path, True))))
                self.assertEqual(payload['request']['token'], CLEANUP_TOKEN)
                self.assertTrue(payload['request']['apply'])
                release['token'] = release.pop('prepared_token')
                path.write_text(json.dumps(release))
                with self.assertRaises(cleanup.CleanupError):
                    cleanup.prepare(path, True)

    def test_standardization_package_is_explicit_and_includes_only_its_checked_modules(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            folder = root / '.deploy/releases' / ('prepared-' + CLEANUP_TOKEN)
            folder.mkdir(parents=True)
            path = folder / 'release.json'
            path.write_text(json.dumps({'status': 'built', 'prepared_token': CLEANUP_TOKEN,
                                        'source_package_sha256': CLEANUP_SOURCE}))
            (folder / 'installation-confirmation.json').write_text(json.dumps({
                'status': 'ready', 'token': CLEANUP_TOKEN, 'source_package_sha256': CLEANUP_SOURCE,
                'checks': {'containers': {name: str(index) * 64 for index, name in enumerate(cleanup.SERVICES, 1)}}}))
            original = cleanup.small_bytes
            def source_bytes(value):
                if Path(value).name in {'private_install_probes.py', 'private_layout.py'}:
                    return b'# synthetic packaged module\n'
                return original(value)
            with patch.object(cleanup, 'ROOT', root), patch.object(cleanup, 'small_bytes', side_effect=source_bytes):
                package = json.loads(zlib.decompress(base64.b64decode(cleanup.prepare(path, False, False, True))))
            self.assertEqual(package['operation'], 'standardize-layout')
            self.assertIs(package['request']['apply'], True)
            self.assertEqual(set(package['modules']), {'private_install_probes', 'private_layout'})
            for item in package['modules'].values():
                self.assertEqual(item['sha256'], hashlib.sha256(item['source'].encode()).hexdigest())
            for flags in (('--standardize-layout', '--audit-layout'), ('--standardize-layout', '--apply')):
                with patch.object(sys, 'argv', ['cleanup', str(path), *flags]), \
                        patch.object(cleanup, 'prepare') as prepare, redirect_stderr(io.StringIO()), \
                        self.assertRaises(SystemExit):
                    cleanup.main()
                prepare.assert_not_called()


class MaintenanceDispatchTests(unittest.TestCase):
    def package(self, operation):
        core_source = ('def cleanup(request):\n    return {"status":"cleaned"}\n'
                       'def audit_layout(request):\n    return {"status":"layout-audited"}\n')
        modules = {}
        if operation == 'standardize-layout':
            source = ('import private_release_cleanup\n'
                      'def run(request):\n'
                      '    __import__("builtins")._layout_dispatch_fixture(request)\n'
                      '    return {"status":"standardized"}\n')
            modules = {name: {'source': value, 'sha256': hashlib.sha256(value.encode()).hexdigest()}
                       for name, value in (('private_install_probes', 'pass'), ('private_layout', source))}
        return {'source': core_source, 'sha256': hashlib.sha256(core_source.encode()).hexdigest(),
                'modules': modules, 'operation': operation, 'request': {'fixture': 'public-metadata'}}

    def execute(self, payload):
        encoded = base64.b64encode(zlib.compress(json.dumps(payload).encode())).decode()
        with patch.object(sys, 'argv', ['maintenance-bootstrap-fixture', encoded]), patch.dict(sys.modules):
            exec(compile(cleanup.BOOTSTRAP, '<maintenance-bootstrap-fixture>', 'exec'), {})

    def test_read_only_audit_never_dispatches_to_standardization(self):
        output = io.StringIO()
        with patch('builtins._layout_dispatch_fixture', create=True) as mutate, \
                redirect_stdout(output), redirect_stderr(output):
            self.execute(self.package('audit-layout'))
        mutate.assert_not_called()
        self.assertIn('PRIVATE_LAYOUT_AUDIT=', output.getvalue())
        self.assertNotIn('PRIVATE_LAYOUT_STANDARDIZATION=', output.getvalue())

    def test_standardization_loads_the_verified_modules_and_calls_only_run(self):
        payload = self.package('standardize-layout')
        output = io.StringIO()
        with patch('builtins._layout_dispatch_fixture', create=True) as mutate, \
                redirect_stdout(output), redirect_stderr(output):
            self.execute(payload)
        mutate.assert_called_once_with(payload['request'])
        self.assertIn('PRIVATE_LAYOUT_STANDARDIZATION=', output.getvalue())

    def test_changed_or_missing_module_stops_before_module_execution(self):
        for change in ('checksum', 'missing'):
            with self.subTest(change=change):
                payload = self.package('standardize-layout')
                if change == 'checksum':
                    payload['modules']['private_layout']['sha256'] = 'f' * 64
                else:
                    del payload['modules']['private_layout']
                with patch('builtins._layout_dispatch_fixture', create=True) as mutate, \
                        redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    self.execute(payload)
                mutate.assert_not_called()

    def test_read_only_operation_rejects_an_unexpected_write_module(self):
        payload = self.package('standardize-layout')
        payload['operation'] = 'audit-layout'
        with patch('builtins._layout_dispatch_fixture', create=True) as mutate, \
                redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.execute(payload)
        mutate.assert_not_called()


# Development updates

updates_installer = load_script('development_updates', 'apply-development-updates.py')


class DevelopmentUpdateTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.projects = self.root / 'projects'
        for project in ('codex-nginx', 'codex_christi', 'jambo-finance'):
            (self.projects / project).mkdir(parents=True)
        self.existing = 'codex-nginx/README.md'
        self.second = 'codex-nginx/devScripts/production.sh'
        self.new = 'codex_christi/.codex/hooks.json'
        self.write(self.existing, b'original instructions\n', 0o644)
        self.write(self.second, b'original script\n', 0o755)
        self.write('codex-nginx/.git/index', b'index retained\n', 0o600)
        self.write('codex-nginx/unrelated.txt', b'owner work\n', 0o644)
        self.payload = {'format': 1, 'files': {}}
        for name, data, mode in ((self.existing, b'reviewed instructions\n', 0o644),
                                 (self.second, b'reviewed script\n', 0o755),
                                 (self.new, b'{"hooks": {}}\n', 0o644)):
            path = self.projects / name
            self.payload['files'][name] = {
                'before_sha256': updates_installer.fingerprint(path.read_bytes()) if path.exists() else None,
                'after_sha256': updates_installer.fingerprint(data),
                'data': base64.b64encode(data).decode(), 'mode': mode,
            }
        self.manifest = self.root / 'update.json'
        self.save_manifest()

    def save_manifest(self):
        self.manifest.write_text(json.dumps(self.payload))

    def write(self, name, data, mode):
        path = self.projects / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        path.chmod(mode)

    def assert_originals(self):
        self.assertEqual((self.projects / self.existing).read_bytes(), b'original instructions\n')
        self.assertEqual((self.projects / self.second).read_bytes(), b'original script\n')
        self.assertFalse((self.projects / self.new).exists())

    def test_check_apply_and_repeat_preserve_unrelated_files_index_and_modes(self):
        updates_installer.apply(self.projects, self.manifest, check_only=True)
        self.assert_originals()
        self.assertFalse((self.projects / 'codex_christi/.codex').exists())
        updates_installer.apply(self.projects, self.manifest)
        updates_installer.apply(self.projects, self.manifest)
        for name, item in self.payload['files'].items():
            path = self.projects / name
            self.assertEqual(updates_installer.fingerprint(path.read_bytes()), item['after_sha256'])
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), item['mode'])
        self.assertEqual((self.projects / 'codex-nginx/.git/index').read_bytes(), b'index retained\n')
        self.assertEqual((self.projects / 'codex-nginx/unrelated.txt').read_bytes(), b'owner work\n')

    def test_changed_source_refuses_the_entire_update_before_first_write(self):
        self.write(self.second, b'new owner script\n', 0o755)
        with self.assertRaises(updates_installer.UpdateError):
            updates_installer.apply(self.projects, self.manifest)
        self.assertEqual((self.projects / self.existing).read_bytes(), b'original instructions\n')
        self.assertFalse((self.projects / self.new).exists())

    def test_symlink_in_parent_path_is_rejected(self):
        outside = self.root / 'outside'
        outside.mkdir()
        (self.projects / 'codex_christi/.codex').symlink_to(outside, target_is_directory=True)
        with self.assertRaises(updates_installer.UpdateError):
            updates_installer.apply(self.projects, self.manifest)
        self.assertEqual(list(outside.iterdir()), [])
        self.assertEqual((self.projects / self.existing).read_bytes(), b'original instructions\n')

    def test_failure_restores_written_files_and_new_file_can_be_retried(self):
        self.payload['files'] = {name: self.payload['files'][name]
                                 for name in (self.new, self.existing, self.second)}
        self.save_manifest()
        original = updates_installer.replace_file
        calls = 0

        def fail_once(path, data, mode):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError('fixture write failure')
            original(path, data, mode)

        with patch.object(updates_installer, 'replace_file', side_effect=fail_once):
            with self.assertRaises(OSError):
                updates_installer.apply(self.projects, self.manifest)
        self.assert_originals()
        updates_installer.apply(self.projects, self.manifest)
        self.assertTrue((self.projects / self.new).exists())

    def test_concurrent_creation_of_new_file_is_never_removed(self):
        original = updates_installer.write_new
        new_path = self.projects / self.new
        planned = base64.b64decode(self.payload['files'][self.new]['data'])

        def concurrent_create(path, data, mode):
            if path == new_path:
                self.write(self.new, planned, mode)
                raise FileExistsError('fixture concurrent creation')
            original(path, data, mode)

        with patch.object(updates_installer, 'write_new', side_effect=concurrent_create):
            with self.assertRaises(FileExistsError):
                updates_installer.apply(self.projects, self.manifest)
        self.assertEqual(new_path.read_bytes(), planned)
        self.assertEqual((self.projects / self.existing).read_bytes(), b'original instructions\n')
        self.assertEqual((self.projects / self.second).read_bytes(), b'original script\n')

    def test_failure_preserves_concurrent_edit_instead_of_restoring_over_it(self):
        original = updates_installer.replace_file
        calls = 0

        def concurrent_edit(path, data, mode):
            nonlocal calls
            calls += 1
            if calls == 2:
                self.write(self.existing, b'concurrent owner instructions\n', 0o644)
                raise OSError('fixture write failure')
            original(path, data, mode)

        with patch.object(updates_installer, 'replace_file', side_effect=concurrent_edit):
            with self.assertRaises(OSError):
                updates_installer.apply(self.projects, self.manifest)
        self.assertEqual((self.projects / self.existing).read_bytes(), b'concurrent owner instructions\n')
        self.assertEqual((self.projects / self.second).read_bytes(), b'original script\n')
        self.assertFalse((self.projects / self.new).exists())

    def test_unknown_paths_and_incorrect_payload_hashes_are_rejected(self):
        for name in ('codex-nginx/private/key.pem', 'codex_christi/../other.txt'):
            with self.subTest(name=name):
                self.payload['files'][name] = self.payload['files'][self.existing]
                self.save_manifest()
                with self.assertRaises(updates_installer.UpdateError):
                    updates_installer.apply(self.projects, self.manifest)
                del self.payload['files'][name]
        self.payload['files'][self.existing]['after_sha256'] = '0' * 64
        self.save_manifest()
        with self.assertRaises(updates_installer.UpdateError):
            updates_installer.apply(self.projects, self.manifest)
        self.assert_originals()


# Edge identity

HELPER = Path(__file__).resolve().parents[1] / 'rename-edge-identity.py'
rename = load_script('rename_edge_identity', HELPER)


class EdgeIdentityRenameTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.originals = {}
        references = {}
        for index, key in enumerate(rename.FILES):
            repository, name = key
            source = self.root / repository / name
            source.parent.mkdir(parents=True, exist_ok=True)
            original = ('name=shared-edge\nvolume=shared-edge-caddy-data\nkeep=' + str(index) + '\n').encode()
            updated = original.replace(b'shared-edge', b'jambo-codex-dev-edge')
            source.write_bytes(original)
            source.chmod(0o640 if index == 0 else 0o644)
            self.originals[key] = (original, stat.S_IMODE(source.stat().st_mode))
            references[key] = (hashlib.sha256(original).hexdigest(), hashlib.sha256(updated).hexdigest())
        self.addCleanup(patch.stopall)
        patch.object(rename, 'FILES', references).start()
        self.output = io.StringIO()
        self.backups = []
        def backup_directory(**_):
            path = self.root / ('backup-' + str(len(self.backups)))
            path.mkdir()
            self.backups.append(path)
            return str(path)
        patch.object(rename.tempfile, 'mkdtemp', side_effect=backup_directory).start()

    def apply(self, check=False):
        with contextlib.redirect_stdout(self.output):
            rename.rename(self.root, check)

    def assert_originals(self):
        for (repository, name), original in self.originals.items():
            self.assertEqual(rename.read_file(self.root / repository / name), original)

    def test_apply_repeat_and_check_preserve_unrelated_files_modes_and_index(self):
        index = self.root / 'codex-nginx/.git/index'
        index.parent.mkdir()
        index.write_bytes(b'unrelated staged Git state')
        unrelated = self.root / 'jambo-codex-dev-edge/unrelated.txt'
        unrelated.write_bytes(b'keep me')
        self.apply(check=True)
        self.assert_originals()
        self.assertFalse(self.backups)
        self.apply()
        for (repository, name), (original, mode) in self.originals.items():
            self.assertEqual(rename.read_file(self.root / repository / name),
                             (original.replace(b'shared-edge', b'jambo-codex-dev-edge'), mode))
        self.assertEqual(index.read_bytes(), b'unrelated staged Git state')
        self.assertEqual(unrelated.read_bytes(), b'keep me')
        self.assertEqual(stat.S_IMODE(self.backups[0].stat().st_mode), 0o700)
        for original_copy in self.backups[0].iterdir():
            self.assertEqual(stat.S_IMODE(original_copy.stat().st_mode), 0o600)
        self.apply()
        self.assertEqual(len(self.backups), 1)

    def test_changed_last_file_stops_before_any_edits_or_backups(self):
        source = self.root / 'codex-nginx/README.md'
        source.write_bytes(b'developer changes')
        with self.assertRaises(rename.RenameError):
            self.apply()
        self.assertFalse(self.backups)
        for (repository, name), original in self.originals.items():
            if name != 'README.md' or repository != 'codex-nginx':
                self.assertEqual(rename.read_file(self.root / repository / name), original)
        self.assertEqual(source.read_bytes(), b'developer changes')

    def test_symlink_file_and_parent_are_refused_without_edits(self):
        source = self.root / 'codex-nginx/README.md'
        original = source.read_bytes()
        outside = self.root / 'outside.txt'
        outside.write_bytes(original)
        source.unlink()
        source.symlink_to(outside)
        with self.assertRaises(rename.RenameError):
            self.apply()
        self.assertFalse(self.backups)
        self.assertEqual(outside.read_bytes(), original)
        source.unlink()
        source.write_bytes(original)
        parent = self.root / 'codex-nginx/nginx'
        parent.rename(self.root / 'redirected')
        parent.symlink_to(self.root / 'redirected', target_is_directory=True)
        with self.assertRaises(rename.RenameError):
            self.apply()
        self.assertFalse(self.backups)

    def test_write_failure_restores_prior_state_and_preserves_backups(self):
        real_replace = rename.replace_file
        calls = 0
        def fail_once(path, data, mode):
            nonlocal calls
            calls += 1
            if calls == 3:
                raise OSError('simulated write failure')
            return real_replace(path, data, mode)
        with patch.object(rename, 'replace_file', side_effect=fail_once):
            with self.assertRaises(OSError):
                self.apply()
        self.assert_originals()
        self.assertEqual(len(list(self.backups[0].iterdir())), len(self.originals))

    def test_concurrent_edit_is_preserved_when_rolling_back(self):
        real_replace = rename.replace_file
        calls = 0
        first = self.root / 'jambo-codex-dev-edge/compose.yml'
        def concurrent_change(path, data, mode):
            nonlocal calls
            calls += 1
            if calls == 3:
                first.write_bytes(b'concurrent developer edit')
                raise KeyboardInterrupt()
            return real_replace(path, data, mode)
        with patch.object(rename, 'replace_file', side_effect=concurrent_change):
            with self.assertRaises(KeyboardInterrupt):
                self.apply()
        self.assertEqual(first.read_bytes(), b'concurrent developer edit')
        self.assertIn('Concurrent edits preserved', self.output.getvalue())
        self.assertEqual(rename.read_file(self.root / 'jambo-codex-dev-edge/compose.public.yml'),
                         self.originals[('jambo-codex-dev-edge', 'compose.public.yml')])

    def test_retry_finishes_a_partially_applied_name_change(self):
        first = self.root / 'jambo-codex-dev-edge/compose.yml'
        first.write_bytes(first.read_bytes().replace(b'shared-edge', b'jambo-codex-dev-edge'))
        self.apply()
        self.assertIn('files changed=4', self.output.getvalue())
        for repository, name in self.originals:
            self.assertNotIn(b'shared-edge', (self.root / repository / name).read_bytes())


# Edge repository

edge_installer = load_script('edge_repository_install', 'install-edge-repository.py')


class EdgeInstallTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.edge = self.root / 'edge'
        self.nginx = self.root / 'nginx'
        self.edge.mkdir()
        self.nginx.mkdir()
        self.git(self.nginx, 'init', '-q')
        self.git(self.nginx, 'config', 'user.name', 'Fixture')
        self.git(self.nginx, 'config', 'user.email', 'fixture@example.invalid')
        self.originals = {}
        for name in sorted(edge_installer.NGINX_FILES | edge_installer.OLD_EDGE_FILES):
            data = ('original ' + name + '\n').encode()
            self.write(self.nginx / name, data)
            self.originals[name] = data
        self.write(self.nginx / 'nginx/production.conf', b'user routing retained\n')
        self.write(self.nginx / 'certs/private.key.pem', b'fixture private key retained\n')
        self.git(self.nginx, 'add', '.')
        self.git(self.nginx, 'commit', '-qm', 'fixture')
        self.revision = self.git(self.nginx, 'rev-parse', 'HEAD')
        # The current real repository is already dirty from Pass 1; preserve that too.
        self.write(self.nginx / 'nginx/production.conf', b'current developer routing retained\n')
        self.write(self.nginx / 'nginx/mermaid-diagram.png', b'user untracked image\n')
        self.original_index = (self.nginx / '.git/index').read_bytes()
        self.payload = {'format': 1, 'nginx_revision': self.revision, 'edge': {}, 'nginx': {},
                        'remove_nginx': {n: self.digest(d) for n, d in self.originals.items()
                                         if n in edge_installer.OLD_EDGE_FILES}}
        for group, names in (('edge', edge_installer.EDGE_FILES), ('nginx', edge_installer.NGINX_FILES)):
            for name in sorted(names):
                data = ('reviewed ' + name + '\n').encode()
                self.payload[group][name] = {
                    'data': base64.b64encode(data).decode(), 'after_sha256': self.digest(data),
                    'before_sha256': self.digest(self.originals[name]) if group == 'nginx' else None,
                    'mode': 0o755 if name.endswith('.sh') else 0o644,
                }
        self.manifest = self.root / 'manifest.json'
        self.save_manifest()

    @staticmethod
    def write(path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    @staticmethod
    def digest(data):
        return hashlib.sha256(data).hexdigest()

    @staticmethod
    def git(root, *arguments):
        return subprocess.check_output(['git', '-C', str(root), *arguments], text=True).strip()

    def save_manifest(self):
        self.manifest.write_text(json.dumps(self.payload))

    def assert_original_nginx(self):
        for name, content in self.originals.items():
            self.assertEqual((self.nginx / name).read_bytes(), content)
        self.assertEqual((self.nginx / '.git/index').read_bytes(), self.original_index)
        self.assertEqual((self.nginx / 'nginx/production.conf').read_bytes(), b'current developer routing retained\n')

    def test_check_is_read_only_then_install_is_independent_and_repeatable(self):
        edge_installer.install(self.edge, self.nginx, self.manifest, check_only=True)
        self.assertEqual(list(self.edge.iterdir()), [])
        self.assert_original_nginx()
        edge_installer.install(self.edge, self.nginx, self.manifest)
        self.assertEqual(self.git(self.edge, 'rev-parse', '--show-toplevel'), str(self.edge))
        self.assertEqual(self.git(self.edge, 'branch', '--show-current'), 'main')
        self.assertEqual(self.git(self.edge, 'remote'), '')
        self.assertEqual((self.nginx / '.git/index').read_bytes(), self.original_index)
        for name in edge_installer.OLD_EDGE_FILES:
            self.assertFalse((self.nginx / name).exists())
        self.assertEqual((self.nginx / 'certs/private.key.pem').read_bytes(), b'fixture private key retained\n')
        self.assertEqual((self.nginx / 'nginx/mermaid-diagram.png').read_bytes(), b'user untracked image\n')
        edge_installer.install(self.edge, self.nginx, self.manifest)

    def test_changed_scoped_source_stops_before_git_initialization(self):
        self.write(self.nginx / 'README.md', b'new owner instructions\n')
        with self.assertRaises(edge_installer.InstallError):
            edge_installer.install(self.edge, self.nginx, self.manifest)
        self.assertFalse((self.edge / '.git').exists())
        self.assertEqual((self.nginx / 'README.md').read_bytes(), b'new owner instructions\n')

    def test_existing_edge_files_are_never_overwritten(self):
        self.write(self.edge / 'README.md', b'owner-created README\n')
        with self.assertRaises(edge_installer.InstallError):
            edge_installer.install(self.edge, self.nginx, self.manifest)
        self.assertEqual((self.edge / 'README.md').read_bytes(), b'owner-created README\n')
        self.assert_original_nginx()

    def test_dangling_git_symlink_is_rejected(self):
        (self.edge / '.git').symlink_to(self.root / 'missing-git-dir')
        with self.assertRaises(edge_installer.InstallError):
            edge_installer.install(self.edge, self.nginx, self.manifest)
        self.assertFalse((self.root / 'missing-git-dir').exists())
        self.assert_original_nginx()

    def test_mid_update_failure_restores_source_and_allows_immediate_retry(self):
        original = edge_installer.replace_file
        calls = 0

        def fail_second(path, data, mode):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError('fixture replacement failure')
            return original(path, data, mode)

        with patch.object(edge_installer, 'replace_file', side_effect=fail_second):
            with self.assertRaises(OSError):
                edge_installer.install(self.edge, self.nginx, self.manifest)
        self.assert_original_nginx()
        self.assertEqual({p.name for p in self.edge.iterdir()}, {'.git'})
        edge_installer.install(self.edge, self.nginx, self.manifest)

    def test_partial_old_file_removal_is_recovered(self):
        real_unlink = Path.unlink
        target = self.nginx / list(self.payload['remove_nginx'])[1]

        def fail_one(path, *args, **kwargs):
            if path == target:
                raise OSError('fixture source removal failure')
            return real_unlink(path, *args, **kwargs)

        with patch.object(Path, 'unlink', fail_one):
            with self.assertRaises(OSError):
                edge_installer.install(self.edge, self.nginx, self.manifest)
        self.assert_original_nginx()
        edge_installer.install(self.edge, self.nginx, self.manifest)

    def test_concurrent_edit_is_preserved_during_recovery(self):
        original = edge_installer.replace_file
        names = list(self.payload['nginx'])
        calls = 0

        def concurrent_edit(path, data, mode):
            nonlocal calls
            calls += 1
            if calls == 2:
                self.write(self.nginx / names[0], b'concurrent developer change\n')
                raise OSError('fixture concurrent editor')
            return original(path, data, mode)

        with patch.object(edge_installer, 'replace_file', side_effect=concurrent_edit):
            with self.assertRaises(OSError):
                edge_installer.install(self.edge, self.nginx, self.manifest)
        self.assertEqual((self.nginx / names[0]).read_bytes(), b'concurrent developer change\n')

    def test_git_environment_cannot_redirect_initialization(self):
        other = self.root / 'unrelated'
        with patch.dict(os.environ, {'GIT_DIR': str(other), 'GIT_WORK_TREE': str(other),
                                     'GIT_INDEX_FILE': str(other / 'index')}):
            edge_installer.install(self.edge, self.nginx, self.manifest)
        self.assertTrue((self.edge / '.git').is_dir())
        self.assertFalse(other.exists())

    def test_payload_cannot_include_extra_paths_or_private_key_content(self):
        self.payload['edge']['../outside'] = self.payload['edge']['README.md']
        self.save_manifest()
        with self.assertRaises(edge_installer.InstallError):
            edge_installer.install(self.edge, self.nginx, self.manifest)
        del self.payload['edge']['../outside']
        secret = b'-----BEGIN PRIVATE KEY-----\nfixture\n'
        self.payload['edge']['README.md'].update(
            data=base64.b64encode(secret).decode(), after_sha256=self.digest(secret))
        self.save_manifest()
        with self.assertRaises(edge_installer.InstallError):
            edge_installer.install(self.edge, self.nginx, self.manifest)


# Private installation

install_wrapper = load_script('install_private_release_wrapper', 'install-private-release.py')
transfer_api = load_script('install_wrapper_transfer_io', 'transfer-private-release.py')
install_exporter = load_script('install_wrapper_exporter', 'export_public_build_settings.py')


class WrapperTests(unittest.TestCase):
    def fixture(self, directory):
        root = Path(directory).resolve()
        roots = {role: root / role for role in ('frontend', 'nginx', 'edge')}
        files = {}
        for name in install_exporter.MANIFEST_FILES:
            role, relative = name.split('/', 1)
            path = roots[role] / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            data = ('reviewed public fixture: ' + name + '\n').encode()
            path.write_bytes(data)
            files[name] = hashlib.sha256(data).hexdigest()
        (roots['frontend'] / '.env.production').write_text('SESSION_SECRET=never-package-private-fixture\n')
        folder = roots['frontend'] / '.deploy/releases' / ('prepared-' + 'a' * 12)
        folder.mkdir(parents=True)
        metadata = {'token': 'a' * 12, 'source_revision': install_exporter.REVISION,
                    'node_image': install_exporter.NODE_IMAGE, 'source_package_sha256': 'b' * 64,
                    'archive': {'sha256': 'c' * 64}}
        manifest = {'source_revision': install_exporter.REVISION, 'node_image': install_exporter.NODE_IMAGE,
                    'qualification_sha256': 'd' * 64, 'files': files}
        receipt = {'input_manifest': manifest,
                   'export_metadata': {'source_environment': 'frontend/.env.production',
                                       'environment_sha256': 'e' * 64}}
        path = folder / 'release.json'
        path.write_text(json.dumps(receipt))
        imported = {'status': 'imported', 'token': metadata['token'], 'uploaded': True,
                    'archive_sha256': metadata['archive']['sha256'],
                    'portable_images': {'runtime': {'config_digest': 'sha256:' + '1' * 64},
                                        'checker': {'config_digest': 'sha256:' + '2' * 64}}}
        (folder / 'transfer.json').write_text(json.dumps(imported))
        preparation = SimpleNamespace(ROOT=roots['frontend'], NGINX=roots['nginx'], EDGE=roots['edge'])
        transport = SimpleNamespace(preparation=preparation,
            qa=SimpleNamespace(clean_environment=lambda: {'PATH': '/synthetic/bin'}, write_private=Mock()),
            run_interactive_ssh=Mock(return_value=SimpleNamespace(returncode=0)))
        transfer = SimpleNamespace(release_inputs=Mock(return_value=(folder, folder / 'archive', metadata)),
                                   regular_bytes=transfer_api.regular_bytes,
                                   TransferPreparationError=transfer_api.TransferPreparationError)
        def module(name, filename):
            return {'transfer-private-release.py': transfer, 'release_archive.py': object(),
                    'build-private-release.py': transport}[filename]
        return SimpleNamespace(folder=folder, roots=roots, path=path, imported=imported,
                               metadata=metadata, transport=transport, module=module)

    def test_prepare_packages_only_reviewed_configurations_and_verified_module_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            with patch.object(install_wrapper, 'load', side_effect=fixture.module):
                folder, transport, encoded, summary = install_wrapper.prepare(fixture.path)
            payload = json.loads(zlib.decompress(base64.b64decode(encoded, validate=True)))
            self.assertEqual(folder, fixture.folder)
            self.assertIs(transport, fixture.transport)
            self.assertEqual(set(payload), {'modules', 'request'})
            self.assertEqual(set(payload['modules']), set(install_wrapper.MODULES))
            for item in payload['modules'].values():
                self.assertEqual(hashlib.sha256(item['source'].encode()).hexdigest(), item['sha256'])
                compile(item['source'], '<packaged-installer-module>', 'exec')
            request = payload['request']
            self.assertEqual(set(request), {'metadata', 'manifest', 'export_metadata', 'files', 'portable_images'})
            self.assertEqual(set(request['files']), install_exporter.MANIFEST_FILES)
            self.assertEqual(request['export_metadata'], json.loads(fixture.path.read_text())['export_metadata'])
            for name, item in request['files'].items():
                data = base64.b64decode(item['data'], validate=True)
                self.assertEqual(hashlib.sha256(data).hexdigest(), request['manifest']['files'][name])
            self.assertNotIn('never-package-private-fixture', json.dumps(payload))
            self.assertEqual(summary['configuration_files'], 22)
            self.assertFalse(summary['vps_installed'])
            fixture.transport.run_interactive_ssh.assert_not_called()

    def test_missing_import_confirmation_or_changed_configuration_stops_before_authentication(self):
        for change in ('status', 'uploaded', 'token', 'archive', 'file'):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as directory:
                fixture = self.fixture(directory)
                if change == 'file':
                    (fixture.roots['frontend'] / 'Dockerfile').write_bytes(b'owner edit remains\n')
                else:
                    field = {'archive': 'archive_sha256'}.get(change, change)
                    fixture.imported[field] = False if change == 'uploaded' else 'different'
                    (fixture.folder / 'transfer.json').write_text(json.dumps(fixture.imported))
                with patch.object(install_wrapper, 'load', side_effect=fixture.module), \
                        self.assertRaises(transfer_api.TransferPreparationError):
                    install_wrapper.prepare(fixture.path)
                fixture.transport.run_interactive_ssh.assert_not_called()

    def test_bootstrap_rejects_a_changed_module_before_executing_it(self):
        source = '__import__("builtins")._installer_test_marker()'
        modules = {name: {'source': 'pass', 'sha256': hashlib.sha256(b'pass').hexdigest()}
                   for name in install_wrapper.MODULES}
        modules[install_wrapper.MODULES[0]] = {'source': source, 'sha256': 'f' * 64}
        encoded = base64.b64encode(zlib.compress(json.dumps({'modules': modules, 'request': {}}).encode())).decode()
        output = io.StringIO()
        with patch.object(sys, 'argv', ['installer-bootstrap-fixture', encoded]), \
                patch('builtins._installer_test_marker', create=True) as marker, \
                redirect_stdout(output), redirect_stderr(output), self.assertRaises(SystemExit):
            exec(compile(install_wrapper.BOOTSTRAP, '<installer-bootstrap-fixture>', 'exec'), {})
        marker.assert_not_called()
        self.assertNotIn(source, output.getvalue())

    def test_check_is_local_and_owner_mode_uses_the_interactive_project_transport(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            prepared = (fixture.folder, fixture.transport, 'bounded-package-fixture',
                        {'configuration_files': 22, 'vps_installed': False})
            terminal = io.BytesIO()
            with patch.object(install_wrapper, 'prepare', return_value=prepared), \
                    patch.object(sys, 'argv', ['install-private-release.py', str(fixture.path), '--check']), \
                    patch('builtins.open') as opened, redirect_stdout(io.StringIO()):
                install_wrapper.main()
            opened.assert_not_called()
            fixture.transport.qa.write_private.assert_not_called()
            fixture.transport.run_interactive_ssh.assert_not_called()
            with patch.object(install_wrapper, 'prepare', return_value=prepared), \
                    patch.object(install_wrapper.sys, 'platform', 'darwin'), \
                    patch.object(install_wrapper.os, 'geteuid', return_value=501), \
                    patch.object(sys, 'argv', ['install-private-release.py', str(fixture.path)]), \
                    patch('builtins.open', return_value=terminal), redirect_stdout(io.StringIO()):
                install_wrapper.main()
            arguments, used_terminal, environment, stage = fixture.transport.run_interactive_ssh.call_args.args
            self.assertIs(used_terminal, terminal)
            self.assertEqual(environment, {'PATH': '/synthetic/bin'})
            self.assertIn('-tt', arguments)
            self.assertEqual(arguments[arguments.index('-S') + 1], 'none')
            self.assertIn('ControlMaster=no', arguments)
            self.assertIn('ControlPersist=no', arguments)
            self.assertIn('sudo timeout --foreground 900s', arguments[-1])
            self.assertEqual(arguments[-2], 'codex-christi@216.22.53.127')
            self.assertEqual(stage, 'Private frontend installation')
            self.assertEqual(fixture.transport.run_interactive_ssh.call_args.kwargs['timeout'], 1140)

    def test_diagnostic_flag_uses_short_read_only_operation_without_evidence_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            prepared = (fixture.folder, fixture.transport, 'bounded-package-fixture',
                        {'configuration_files': 22, 'vps_installed': False})
            terminal = io.BytesIO()
            before = set(fixture.folder.iterdir())
            with patch.object(install_wrapper, 'prepare', return_value=prepared), \
                    patch.object(install_wrapper.sys, 'platform', 'darwin'), \
                    patch.object(install_wrapper.os, 'geteuid', return_value=501), \
                    patch.object(sys, 'argv', ['install-private-release.py', str(fixture.path), '--diagnose-environment']), \
                    patch('builtins.open', return_value=terminal), redirect_stdout(io.StringIO()):
                install_wrapper.main()
            fixture.transport.qa.write_private.assert_not_called()
            arguments, used_terminal, environment, stage = fixture.transport.run_interactive_ssh.call_args.args
            self.assertIs(used_terminal, terminal)
            self.assertEqual(stage, 'Saved-settings diagnostic')
            self.assertEqual(fixture.transport.run_interactive_ssh.call_args.kwargs['timeout'], 180)
            self.assertIn('sudo timeout --foreground 60s', arguments[-1])
            self.assertTrue(arguments[-1].endswith(' diagnose-environment'))
            self.assertEqual(set(fixture.folder.iterdir()), before)

    def test_bootstrap_dispatches_diagnostic_instead_of_installing(self):
        source = ('def run(request):\n    __import__("builtins")._install_test_run(request)\n'
                  'def diagnose(request):\n    __import__("builtins")._install_test_diagnose(request)\n'
                  '    return {"status":"diagnostic-only","assignment_count":2}\n')
        modules = {name: {'source': 'pass', 'sha256': hashlib.sha256(b'pass').hexdigest()}
                   for name in install_wrapper.MODULES}
        modules['private_install_runtime'] = {'source': source, 'sha256': hashlib.sha256(source.encode()).hexdigest()}
        request = {'fixture': 'private-request-fixture'}
        encoded = base64.b64encode(zlib.compress(json.dumps({'modules': modules, 'request': request}).encode())).decode()
        output = io.StringIO()
        with patch.object(sys, 'argv', ['installer-bootstrap-fixture', encoded, 'diagnose-environment']), \
                patch.dict(sys.modules, {}), patch('builtins._install_test_run', create=True) as install, \
                patch('builtins._install_test_diagnose', create=True) as diagnose, \
                redirect_stdout(output), redirect_stderr(output):
            exec(compile(install_wrapper.BOOTSTRAP, '<installer-bootstrap-fixture>', 'exec'), {})
        diagnose.assert_called_once_with(request)
        install.assert_not_called()
        self.assertIn('PRIVATE_ENVIRONMENT_DIAGNOSTIC=', output.getvalue())
        self.assertNotIn('PRIVATE_INSTALL_RECEIPT=', output.getvalue())
        self.assertNotIn('private-request-fixture', output.getvalue())


# Nginx update

NGINX_SCRIPT = Path(__file__).resolve().parents[1] / "apply-nginx-pass1.py"
nginx_installer = load_script('nginx_pass1_apply', NGINX_SCRIPT)


class NginxUpdateTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        self.run_git("config", "user.name", "Fixture")
        self.run_git("config", "user.email", "fixture@example.invalid")
        (self.root / "README.md").write_text("original\n")
        self.keys = ("certs/cloudflare.key.pem", "certs/codex_shop/cloudflare.key.pem")
        for name in self.keys:
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("fixture-key-not-for-production\n")
        self.run_git("add", ".")
        self.run_git("commit", "-qm", "fixture")
        self.original_index = (self.root / ".git/index").read_bytes()
        files = {}
        for name, data in {
            "README.md": b"reviewed\n",
            ".gitignore": b"certs/*.key.pem\ncerts/**/*.key.pem\n",
            "devScripts/reload.sh": b"#!/bin/sh\nexit 0\n",
        }.items():
            before = (self.root / name).read_bytes() if (self.root / name).exists() else None
            files[name] = {
                "before_sha256": hashlib.sha256(before).hexdigest() if before is not None else None,
                "after_sha256": hashlib.sha256(data).hexdigest(),
                "data": base64.b64encode(data).decode(),
                "mode": 0o755 if name.endswith(".sh") else 0o644,
            }
        self.manifest = self.root / "update.json"
        self.manifest.write_text(json.dumps({
            "format": 1,
            "base_revision": self.run_git("rev-parse", "HEAD"),
            "files": files,
            "untrack_private_keys": self.keys,
        }))

    def run_git(self, *arguments):
        return subprocess.check_output(["git", "-C", str(self.root), *arguments], text=True).strip()

    def test_preflight_is_read_only_and_apply_keeps_private_keys(self):
        nginx_installer.apply(self.root, self.manifest, check_only=True)
        self.assertEqual((self.root / "README.md").read_text(), "original\n")
        nginx_installer.apply(self.root, self.manifest)
        self.assertEqual((self.root / "README.md").read_text(), "reviewed\n")
        for name in self.keys:
            self.assertEqual((self.root / name).read_text(), "fixture-key-not-for-production\n")
            self.assertEqual(self.run_git("ls-files", "--", name), "")
        self.assertEqual(self.run_git("diff", "--cached", "--name-only").splitlines(), list(self.keys))

    def test_dirty_tracked_work_stops_before_any_write(self):
        (self.root / "README.md").write_text("developer changes\n")
        with self.assertRaises(nginx_installer.ApplyError):
            nginx_installer.apply(self.root, self.manifest)
        self.assertEqual((self.root / "README.md").read_text(), "developer changes\n")
        self.assertFalse((self.root / ".gitignore").exists())

    def test_symlink_parent_stops_before_any_write(self):
        (self.root / "devScripts").symlink_to(self.root, target_is_directory=True)
        with self.assertRaises(nginx_installer.ApplyError):
            nginx_installer.apply(self.root, self.manifest)
        self.assertEqual((self.root / "README.md").read_text(), "original\n")

    def test_failed_postcheck_recovers_files_and_index(self):
        original_git = nginx_installer.git

        def fail_postcheck(directory, *arguments):
            if arguments[0] == "check-ignore":
                raise nginx_installer.ApplyError("fixture postcheck failure")
            return original_git(directory, *arguments)

        with patch.object(nginx_installer, "git", side_effect=fail_postcheck):
            with self.assertRaises(nginx_installer.ApplyError):
                nginx_installer.apply(self.root, self.manifest)
        self.assertEqual((self.root / "README.md").read_text(), "original\n")
        self.assertFalse((self.root / ".gitignore").exists())
        self.assertFalse((self.root / "devScripts").exists())
        self.assertEqual(self.run_git("diff", "--cached", "--name-only"), "")
        for name in self.keys:
            self.assertEqual(self.run_git("ls-files", "--", name), name)

    def test_manifest_cannot_include_a_private_key(self):
        payload = json.loads(self.manifest.read_text())
        data = b"-----BEGIN PRIVATE KEY-----\nfixture\n"
        payload["files"]["README.md"].update(
            data=base64.b64encode(data).decode(), after_sha256=hashlib.sha256(data).hexdigest())
        self.manifest.write_text(json.dumps(payload))
        with self.assertRaises(nginx_installer.ApplyError):
            nginx_installer.apply(self.root, self.manifest)


# Node qualification

qualification = load_script('node26_qualification', 'qualify-node26.py')


class SourceTests(unittest.TestCase):
    def test_qualification_prepares_only_next_output_before_running_as_node(self):
        production = qualification.ROOT / 'Dockerfile'
        original = production.read_bytes()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            qualification.prepare_snapshot_inputs(root)
            self.assertEqual((root / 'Dockerfile').read_bytes(), original)
            generated = (root / 'Dockerfile.qualification').read_text()
            baseline, stage = generated.split('\nFROM generated AS qualification\n', 1)
            self.assertEqual(baseline.encode(), original)
            instructions = [line.strip() for line in stage.replace('\\\n', ' ').splitlines()
                            if line.strip() and not line.lstrip().startswith('#')]
            self.assertEqual(instructions[-1], 'USER node')
            self.assertEqual([line for line in instructions if line.startswith('USER ')], ['USER node'])
            setup = instructions[:-1]
            self.assertEqual(len(setup), 1)
            self.assertTrue(setup[0].startswith('RUN '))
            commands = [shlex.split(command) for command in setup[0][4:].split('&&')]
            self.assertEqual(len(commands), 2)
            self.assertEqual(commands[0], ['mkdir', '-p', '/app/.next/cache/images'])
            self.assertEqual(commands[1], ['chown', '-R', 'node:node', '/app/.next'])

            # Exercise the real shell instruction in a private app directory.
            # Mapping node to this user avoids elevated permissions; ownership
            # transfer from root to node still requires the Linux image check.
            app = root / 'app'
            app.mkdir()
            source = app / 'source.txt'
            source.write_text('application source stays unchanged\n')
            before = source.stat()
            local_commands = []
            for command in commands:
                local_commands.append(shlex.join([
                    str(app / token.removeprefix('/app/')) if token.startswith('/app/')
                    else str(os.getuid()) + ':' + str(os.getgid()) if token == 'node:node'
                    else token for token in command]))
            subprocess.run(['/bin/sh', '-eu', '-c', ' && '.join(local_commands)], check=True,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            receipt = app / '.next/server/vendor-chunks/data/receipt.fixture'
            receipt.parent.mkdir(parents=True)
            receipt.write_bytes(b'receipt cache fixture')
            self.assertEqual(receipt.read_bytes(), b'receipt cache fixture')
            self.assertTrue((app / '.next/cache/images').is_dir())
            self.assertEqual(source.read_text(), 'application source stays unchanged\n')
            after = source.stat()
            self.assertEqual((after.st_uid, after.st_gid, after.st_mode, after.st_mtime_ns),
                             (before.st_uid, before.st_gid, before.st_mode, before.st_mtime_ns))
        self.assertEqual(production.read_bytes(), original)

    def test_private_inputs_and_generated_clients_are_excluded(self):
        for name in ('', '../outside', '/absolute', '.env', '.env.production',
                     'nested/.env.local', 'certs/origin.pem', 'runtime.key',
                     '.deploy/previous.env', 'data/catalog.db', 'backup.dump',
                     'src/lib/prisma/paypal/generated/client.ts'):
            self.assertFalse(qualification.safe_source(name), name)
        self.assertTrue(qualification.safe_source('src/app/shop/product/[id]/page.tsx'))

    def test_snapshot_uses_the_commit_and_retains_dirty_work(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo, source = root / 'repo', root / 'snapshot'
            repo.mkdir()
            def git(*args):
                return subprocess.check_output(['git', '-C', str(repo), *args],
                                               stderr=subprocess.DEVNULL, text=True).strip()
            def write(name, data):
                path = repo / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(data)
            git('init', '-q')
            git('config', 'user.name', 'Fixture')
            git('config', 'user.email', 'fixture@example.invalid')
            for name in qualification.SCHEMAS.values():
                write(name, 'baseline schema\n')
            for name in qualification.OVERLAYS:
                write(name, 'reviewed deployment input\n')
            for name in qualification.PROBES:
                write('scripts/tests/' + name, 'reviewed synthetic probe\n')
            write('public/media/img/general/Logo-glow-tiny.jpg', 'identical image fixture\n')
            long_path = ('src/' + 'long-directory-' * 5 + '/'
                         + 'nested-directory-' * 4 + '/component.tsx')
            self.assertGreater(len(long_path.encode()), 100)
            write(long_path, 'long-path source fixture\n')
            write('src/app/page.tsx', 'deployed source\n')
            write('.github/workflows/check.yml', 'deployed test configuration\n')
            write('.env.production', 'do-not-copy-this-fixture\n')
            git('add', '.')
            image = git('hash-object', 'public/media/img/general/Logo-glow-tiny.jpg')
            # A case-insensitive Mac cannot create both files normally. Add the
            # second spelling directly to Git's index, as in the deployed tree.
            git('-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo',
                '100644,' + image + ',public/media/img/general/logo-glow-tiny.jpg')
            git('commit', '-qm', 'baseline fixture')
            revision = git('rev-parse', 'HEAD')
            write('src/app/page.tsx', 'unfinished feature\n')
            write('prisma/userSecurity/new.prisma', 'uncommitted feature schema\n')
            with patch.object(qualification, 'ROOT', repo), patch.object(qualification, 'REVISION', revision):
                files = qualification.source_files()
                fingerprints = qualification.snapshot(source, files)
            self.assertEqual((source / 'src/app/page.tsx').read_text(), 'deployed source\n')
            self.assertEqual((repo / 'src/app/page.tsx').read_text(), 'unfinished feature\n')
            self.assertFalse((source / '.env.production').exists())
            self.assertFalse((source / 'prisma/userSecurity/new.prisma').exists())
            self.assertTrue((source / '.github/workflows/check.yml').is_file())
            self.assertIn('scripts/tests/check-node-image-runtime.mjs', fingerprints)
            self.assertIn('scripts/tests/check-postgres19-compatibility.mjs', fingerprints)
            self.assertNotIn('.env', fingerprints)
            context_path = root / 'source-context.tar'
            with context_path.open('rb') as stream:
                first_block = stream.read(512)
            # Build frontends sniff stdin before opening a full tar archive. A
            # leading PAX metadata record needs another header and cannot be
            # recognized as a file from this short prefix alone.
            with self.subTest('short-prefix tar readability'):
                self.assertIn(first_block[156:157], (b'0', b'\0'))
                with tarfile.open(fileobj=io.BytesIO(first_block), mode='r:') as prefix:
                    self.assertTrue(prefix.next().isfile())
            with tarfile.open(context_path, mode='r:') as context:
                names = context.getnames()
                for spelling in ('Logo-glow-tiny.jpg', 'logo-glow-tiny.jpg'):
                    member = context.getmember('public/media/img/general/' + spelling)
                    self.assertEqual(context.extractfile(member).read(), b'identical image fixture\n')
                    self.assertEqual(member.mode & 0o777, 0o644)
                for name in qualification.OVERLAYS:
                    self.assertEqual(names.count(name), 1, name)
                self.assertEqual(context.extractfile(long_path).read(), b'long-path source fixture\n')
                self.assertEqual(context.extractfile('src/app/page.tsx').read(), b'deployed source\n')
                self.assertNotIn('.env.production', names)
                self.assertNotIn('prisma/userSecurity/new.prisma', names)

    def test_different_case_alias_contents_are_refused_on_case_insensitive_hosts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            probe = root / 'CaseProbe'
            probe.write_bytes(b'probe')
            if not (root / 'caseprobe').exists():
                self.skipTest('The host can represent the two case spellings separately.')
            repo = root / 'repo'
            repo.mkdir()
            def git(*args, input_data=None):
                return subprocess.check_output(['git', '-C', str(repo), *args],
                                               input=input_data, stderr=subprocess.DEVNULL).decode().strip()
            git('init', '-q')
            git('config', 'user.name', 'Fixture')
            git('config', 'user.email', 'fixture@example.invalid')
            first = git('hash-object', '-w', '--stdin', input_data=b'first asset\n')
            second = git('hash-object', '-w', '--stdin', input_data=b'different asset\n')
            for name, blob in (('Logo.jpg', first), ('logo.jpg', second)):
                git('-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo',
                    '100644,' + blob + ',' + name)
            git('commit', '-qm', 'case collision fixture')
            with patch.object(qualification, 'ROOT', repo), \
                    patch.object(qualification, 'REVISION', git('rev-parse', 'HEAD')):
                with self.assertRaisesRegex(qualification.CheckError, 'different contents.*case-insensitive'):
                    qualification.snapshot(root / 'source', ['Logo.jpg', 'logo.jpg'])

    def test_extraction_failure_keeps_its_original_exception(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo = root / 'repo'
            repo.mkdir()
            def git(*args):
                return subprocess.check_output(['git', '-C', str(repo), *args],
                                               stderr=subprocess.DEVNULL).decode().strip()
            git('init', '-q')
            git('config', 'user.name', 'Fixture')
            git('config', 'user.email', 'fixture@example.invalid')
            # Larger than a pipe buffer: aborting extraction of a streaming Git
            # archive previously produced SIGPIPE and hid the original failure.
            (repo / 'source.txt').write_bytes(b'large source fixture\n' * 100000)
            git('add', 'source.txt')
            git('commit', '-qm', 'extraction failure fixture')
            original = PermissionError('fixture destination is not writable')
            with patch.object(qualification, 'ROOT', repo), \
                    patch.object(qualification, 'REVISION', git('rev-parse', 'HEAD')), \
                    patch.object(qualification.shutil, 'copyfileobj', side_effect=original):
                with self.assertRaises(PermissionError) as caught:
                    qualification.snapshot(root / 'source', ['source.txt'])
            self.assertIs(caught.exception, original)


class NodeQualificationCleanupTests(unittest.TestCase):
    def test_build_input_cleanup_preserves_receipts_logs_and_unrelated_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            source = root / 'source'
            source.mkdir()
            (source / 'committed-source.ts').write_bytes(b'synthetic source\n')
            (source / 'Dockerfile').write_bytes(b'exact reviewed Dockerfile fixture\n')
            (source / 'qualification').mkdir()
            (source / 'qualification/check-node-image-runtime.mjs').write_bytes(b'exact reviewed probe fixture\n')
            inputs = ('source-context.tar', 'fixture-public.env', 'fixture-runtime.env',
                      'catalog-fixture.sql', 'admin-fixture.sql', 'paypal-fixture.sql',
                      'fulfillment-fixture.sql')
            for name in inputs:
                (root / name).write_bytes(b'synthetic input\n')
            preserved = ('result.json', 'snapshot.log', 'step-01.log', 'owner-notes.md',
                         'production.env', 'other-fixture.sql', 'database.dump')
            for name in preserved:
                (root / name).write_bytes(b'keep this evidence\n')
            expected_bytes = sum(path.stat().st_size for path in source.rglob('*') if path.is_file())
            expected_bytes += sum((root / name).stat().st_size for name in inputs)
            report = qualification.discard_build_inputs(root)
            self.assertEqual({name.rstrip('/') for name in report['removed']}, {'source', *inputs})
            self.assertEqual(report['bytes_removed'], expected_bytes)
            self.assertFalse(source.exists())
            self.assertTrue(all(not (root / name).exists() for name in inputs))
            for name in preserved:
                self.assertEqual((root / name).read_bytes(), b'keep this evidence\n')
            self.assertEqual((root / 'retained-inputs/Dockerfile').read_bytes(),
                             b'exact reviewed Dockerfile fixture\n')
            self.assertEqual((root / 'retained-inputs/qualification/check-node-image-runtime.mjs').read_bytes(),
                             b'exact reviewed probe fixture\n')
            self.assertEqual(qualification.discard_build_inputs(root),
                             {'removed': [], 'bytes_removed': 0})

    def test_build_input_cleanup_refuses_symlinked_artifacts_before_removing_anything(self):
        for artifact in ('source', 'source/nested-link', 'source-context.tar',
                         'fixture-public.env', 'retained-inputs'):
            with self.subTest(artifact=artifact), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                folder = root / 'run'
                folder.mkdir()
                (folder / 'fixture-runtime.env').write_bytes(b'keep pending input\n')
                if artifact != 'source-context.tar':
                    (folder / 'source-context.tar').write_bytes(b'keep pending tar\n')
                target = root / 'outside-target'
                directory_link = artifact in ('source', 'retained-inputs')
                if directory_link:
                    target.mkdir()
                    (target / 'owner-source.ts').write_bytes(b'outside source\n')
                else:
                    target.write_bytes(b'outside file\n')
                (folder / artifact).parent.mkdir(parents=True, exist_ok=True)
                (folder / artifact).symlink_to(target, target_is_directory=directory_link)
                with self.assertRaises(qualification.CheckError):
                    qualification.discard_build_inputs(folder)
                self.assertTrue((folder / artifact).is_symlink())
                self.assertEqual((folder / 'fixture-runtime.env').read_bytes(), b'keep pending input\n')
                if artifact != 'source-context.tar':
                    self.assertEqual((folder / 'source-context.tar').read_bytes(), b'keep pending tar\n')
                if directory_link:
                    self.assertEqual((target / 'owner-source.ts').read_bytes(), b'outside source\n')
                else:
                    self.assertEqual(target.read_bytes(), b'outside file\n')

    def test_build_input_cleanup_refuses_run_or_ancestor_symlinks(self):
        for ancestor in (False, True):
            with self.subTest(ancestor=ancestor), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                actual = root / 'actual'
                actual.mkdir()
                folder = actual / 'run' if ancestor else actual
                folder.mkdir(exist_ok=True)
                (folder / 'source-context.tar').write_bytes(b'keep original tar\n')
                alias = root / 'alias'
                alias.symlink_to(actual, target_is_directory=True)
                selected = alias / 'run' if ancestor else alias
                with self.assertRaises(qualification.CheckError):
                    qualification.discard_build_inputs(selected)
                self.assertEqual((folder / 'source-context.tar').read_bytes(), b'keep original tar\n')

    def test_image_cleanup_checks_ownership_and_never_forces_removal(self):
        with tempfile.TemporaryDirectory() as directory:
            job = qualification.Qualification(Path(directory).resolve())
            owned = 'codex-christi-qualification-tools:' + job.token
            foreign = 'codex-christi-qualification-runtime:' + job.token
            job.images = [owned, foreign]
            calls = []
            def inspect(kind, name):
                self.assertEqual(kind, 'image')
                return {'Config': {'Labels': {qualification.LABEL:
                        job.token if name == owned else 'another-run'}}}
            def run(arguments, **kwargs):
                calls.append(arguments)
                return SimpleNamespace(stdout=b'', stderr=b'', returncode=0)
            with patch.object(job, 'inspect', side_effect=inspect), \
                    patch.object(qualification.subprocess, 'run', side_effect=run):
                completed = job.cleanup()
            removals = [args for args in calls
                        if args[:3] == ['docker', 'image', 'rm'] or args[:2] == ['docker', 'rmi']]
            self.assertEqual([args[-1] for args in removals], [owned])
            for arguments in removals:
                self.assertNotIn('--force', arguments)
                self.assertNotIn('-f', arguments)
            self.assertEqual(job.cleanup_report['images_removed'], [owned])
            self.assertFalse(completed)
            self.assertTrue(job.cleanup_report['warnings'])

    def test_saved_container_logs_cannot_overwrite_a_symlink_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            folder = root / 'run'
            folder.mkdir()
            job = qualification.Qualification(folder)
            container = 'codex-node26-tools-' + job.token
            job.containers = [container]
            outside = root / 'owner-notes.txt'
            outside.write_bytes(b'keep outside notes\n')
            (folder / (container + '.log')).symlink_to(outside)
            with patch.object(job, 'inspect', return_value={
                    'Config': {'Labels': {qualification.LABEL: job.token}}}), \
                    patch.object(qualification.subprocess, 'run', return_value=SimpleNamespace(
                        stdout=b'owned fixture log\n', stderr=b'', returncode=0)):
                job.cleanup()
            self.assertEqual(outside.read_bytes(), b'keep outside notes\n')

    def test_finished_cleanup_skips_active_no_receipt_and_unknown_receipts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            runs = root / '.deploy/qualifications'
            runs.mkdir(parents=True)
            reports = {
                'node26-active': None,
                'node26-inprogress': {'status': 'running'},
                'node26-unknown': {'status': 'failed'},
                'node26-listreceipt': ['unrecognized', 'receipt'],
                'node26-unrelated': {'status': 'passed', 'source_revision': qualification.REVISION,
                                     'platform': 'linux/amd64', 'fixture_build_only': False},
                'node26-otherrevision': {'status': 'failed', 'source_revision': 'unrelated-revision',
                                         'platform': 'linux/amd64', 'fixture_build_only': True},
            }
            for name, report in reports.items():
                folder = runs / name
                folder.mkdir()
                (folder / 'source-context.tar').write_bytes(b'keep unconfirmed input\n')
                if report is not None:
                    (folder / 'result.json').write_text(json.dumps(report))
            with patch.object(qualification, 'ROOT', root), \
                    patch.object(qualification.Qualification, 'select_local_docker') as context, \
                    patch.object(qualification.Qualification, 'cleanup') as cleanup, \
                    patch.object(qualification, 'discard_build_inputs') as discard:
                qualification.cleanup_finished()
            context.assert_not_called()
            cleanup.assert_not_called()
            discard.assert_not_called()
            for name in reports:
                self.assertEqual((runs / name / 'source-context.tar').read_bytes(),
                                 b'keep unconfirmed input\n')
                self.assertFalse((runs / name / 'cleanup.json').exists())

    def test_finished_cleanup_refuses_symlinked_runs_and_receipts_without_docker(self):
        for linked_receipt in (False, True):
            with self.subTest(linked_receipt=linked_receipt), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                runs = root / '.deploy/qualifications'
                runs.mkdir(parents=True)
                outside = root / 'outside'
                outside.mkdir()
                report = {'status': 'failed', 'source_revision': qualification.REVISION,
                          'platform': 'linux/amd64', 'fixture_build_only': True}
                folder = runs / 'node26-linked'
                if linked_receipt:
                    folder.mkdir()
                    receipt = outside / 'result.json'
                    receipt.write_text(json.dumps(report))
                    (folder / 'result.json').symlink_to(receipt)
                else:
                    folder.symlink_to(outside, target_is_directory=True)
                    (outside / 'result.json').write_text(json.dumps(report))
                (folder / 'source-context.tar').write_bytes(b'outside or linked input\n')
                with patch.object(qualification, 'ROOT', root), \
                        patch.object(qualification.Qualification, 'select_local_docker') as context, \
                        patch.object(qualification, 'discard_build_inputs') as discard:
                    with self.assertRaises(qualification.CheckError):
                        qualification.cleanup_finished()
                context.assert_not_called()
                discard.assert_not_called()
                self.assertEqual((folder / 'source-context.tar').read_bytes(), b'outside or linked input\n')
                self.assertTrue((outside / 'result.json').is_file())

    def test_finished_cleanup_report_cannot_overwrite_a_symlink_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            folder = root / '.deploy/qualifications/node26-complete'
            folder.mkdir(parents=True)
            report = {'status': 'failed', 'source_revision': qualification.REVISION,
                      'platform': 'linux/amd64', 'fixture_build_only': True}
            (folder / 'result.json').write_text(json.dumps(report))
            outside = root / 'owner-notes.txt'
            outside.write_bytes(b'keep outside notes\n')
            (folder / 'cleanup.json').symlink_to(outside)
            with patch.object(qualification, 'ROOT', root), \
                    patch.object(qualification.Qualification, 'select_local_docker') as context:
                try:
                    qualification.cleanup_finished()
                except qualification.CheckError:
                    pass
            context.assert_not_called()
            self.assertEqual(outside.read_bytes(), b'keep outside notes\n')

    def test_cleanup_flag_does_not_start_a_qualification(self):
        with patch.object(sys, 'argv', ['qualify-node26.py', '--cleanup-finished']), \
                patch.object(qualification, 'cleanup_finished') as cleanup, \
                patch.object(qualification, 'source_files') as source, \
                patch.object(qualification, 'qualify') as qualify:
            qualification.main()
        cleanup.assert_called_once_with()
        source.assert_not_called()
        qualify.assert_not_called()


class NodeQualificationOrchestrationTests(unittest.TestCase):
    def test_incomplete_container_cleanup_retains_all_build_inputs(self):
        class UncertainCleanup(qualification.Qualification):
            def select_local_docker(self):
                self.environment['DOCKER_HOST'] = 'unix:///tmp/local-fixture.sock'
            def run(self, *args, **kwargs):
                raise qualification.CheckError('synthetic qualification failure')
            def cleanup(self):
                self.cleanup_report['warnings'].append('owned container removal is uncertain')
                return False
        def snapshot(source, selected):
            source.mkdir()
            (source / 'fixture-source.ts').write_bytes(b'retain mounted source\n')
            (source.parent / 'source-context.tar').write_bytes(b'retain context\n')
            (source.parent / 'catalog-fixture.sql').write_bytes(b'retain mounted SQL\n')
            return {}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            with patch.object(qualification, 'Qualification', UncertainCleanup), \
                    patch.object(qualification, 'snapshot', side_effect=snapshot), \
                    patch.object(qualification, 'discard_build_inputs') as discard:
                with self.assertRaisesRegex(qualification.CheckError, 'synthetic qualification failure'):
                    qualification.qualify(root, ['fixture'])
            discard.assert_not_called()
            self.assertEqual((root / 'source/fixture-source.ts').read_bytes(), b'retain mounted source\n')
            self.assertEqual((root / 'source-context.tar').read_bytes(), b'retain context\n')
            self.assertEqual((root / 'catalog-fixture.sql').read_bytes(), b'retain mounted SQL\n')
            self.assertTrue((root / 'fixture-public.env').is_file())
            self.assertTrue((root / 'fixture-runtime.env').is_file())
            self.assertEqual(json.loads((root / 'result.json').read_text())['status'], 'failed')

    def test_snapshot_failure_is_reported_before_docker_access(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(qualification, 'snapshot', side_effect=PermissionError('private fixture path')), \
                    patch.object(qualification.Qualification, 'select_local_docker') as context_read, \
                    patch.object(qualification.Qualification, 'run') as daemon_command:
                with self.assertRaisesRegex(qualification.CheckError, '^PermissionError$'):
                    qualification.qualify(root, ['fixture'])
            context_read.assert_not_called()
            daemon_command.assert_not_called()
            result = json.loads((root / 'result.json').read_text())
            self.assertEqual(result['status'], 'failed')
            self.assertEqual(result['failed_stage'], 'Package verified source for Linux')
            self.assertEqual(result['error'], 'PermissionError')
            self.assertEqual(result['steps'], [])

    def test_full_fixture_run_is_isolated_and_waits_before_http(self):
        commands, instances, input_paths = [], [], {}
        class FakeQualification(qualification.Qualification):
            def __init__(self, folder):
                super().__init__(folder)
                instances.append(self)
            def select_local_docker(self):
                self.environment['DOCKER_HOST'] = 'unix:///tmp/local-fixture.sock'
            def run(self, arguments, stage, timeout=120, input_data=None, input_path=None):
                self.stage = stage
                commands.append((stage, arguments, input_data))
                if input_path is not None:
                    input_paths[stage] = input_path
                self.steps.append({'stage': stage, 'exit_code': 0})
                if arguments[:2] == ['docker', 'cp']:
                    Path(arguments[-1]).write_text('SELECT 1;\n')
                if arguments[:2] == ['docker', 'pull']:
                    return 'Digest: sha256:' + 'a' * 64 + '\n'
                return ''
            def inspect(self, kind, name):
                repository = 'postgres' if name.startswith('postgres:') else 'node'
                return {'Os': 'linux', 'Architecture': 'amd64', 'Size': 1024,
                        'RepoDigests': [repository + '@sha256:' + 'a' * 64]}
            def cleanup(self):
                self.cleaned = list(reversed(self.containers))
                return True
        def snapshot(source, selected):
            source.mkdir()
            (source / 'qualification').mkdir()
            (source.parent / 'source-context.tar').write_bytes(b'fixture context')
            return {'fixture': 'b' * 64}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            with patch.object(qualification, 'snapshot', side_effect=snapshot), \
                    patch.object(qualification, 'suites', return_value={
                        'storefront': ['storefront.test.ts'], 'auth': ['auth.test.ts'],
                        'checkout': ['checkout.test.ts']}), \
                    patch.object(qualification, 'Qualification', FakeQualification):
                qualification.qualify(root, ['fixture'], postgres19=True)
            result = json.loads((root / 'result.json').read_text())
            self.assertFalse((root / 'source').exists())
            self.assertFalse((root / 'source-context.tar').exists())
            self.assertFalse((root / 'fixture-runtime.env').exists())
            self.assertFalse((root / 'fixture-public.env').exists())
            self.assertFalse(any(root.glob('*-fixture.sql')))
        self.assertEqual(result['status'], 'passed')
        self.assertTrue(result['fixture_build_only'])
        self.assertFalse(result['neon_performance_tested'])
        stages = [stage for stage, _, _ in commands]
        self.assertLess(stages.index('Wait for standalone application readiness'),
                        stages.index('Check standalone readiness, pages, assets and local image delivery'))
        self.assertIn('Check native libraries in the standalone runtime image', stages)
        self.assertIn('Verify the actual Node patch version', stages)
        self.assertLess(stages.index('Check read-only datastore fixtures'),
                        stages.index('Build Node 26 runtime image'))
        for stage, args, _ in commands:
            if args[:2] == ['docker', 'build']:
                self.assertEqual(args[args.index('--builder') + 1], 'default')
                self.assertIn('--load', args)
                self.assertEqual(args[-1], '-')
                self.assertFalse(Path(args[args.index('--file') + 1]).is_absolute())
                self.assertEqual(input_paths[stage], root / 'source-context.tar')
        tools = next(args for stage, args, _ in commands if stage == 'Start isolated Node 26 test tools')
        self.assertNotIn('--env-file', tools)
        self.assertIn('CI=true', tools)
        pg_wait = next(args for stage, args, _ in commands if stage == 'Wait for disposable PostgreSQL 19')
        self.assertIn('pg_isready -h 127.0.0.1', pg_wait[-1])
        probe = next(args for stage, args, _ in commands if stage == 'Check all three Prisma clients on PostgreSQL 19')
        self.assertIn('--name', probe)
        self.assertIn(qualification.LABEL + '=' + instances[0].token, probe)
        self.assertEqual(instances[0].cleaned[0], probe[probe.index('--name') + 1])
        for _, args, _ in commands:
            if args[:2] == ['docker', 'run']:
                self.assertNotIn('-p', args)
                self.assertNotIn('--publish', args)
                self.assertIn('--network', args)
                network = args[args.index('--network') + 1]
                self.assertTrue(network == 'none' or network.startswith('container:codex-postgres19-fixture-'))
            if 'migrate' in args:
                self.assertIn('diff', args)
                self.assertIn('--from-empty', args)
                self.assertIn('--config', args)
                self.assertNotIn('deploy', args)

    def test_wrong_platform_stops_before_returning_an_image_pin(self):
        with tempfile.TemporaryDirectory() as directory:
            job = qualification.Qualification(Path(directory))
            with patch.object(job, 'run', return_value='Digest: sha256:' + 'a' * 64 + '\n'), \
                    patch.object(job, 'inspect', return_value={
                    'Os': 'linux', 'Architecture': 'arm64', 'RepoDigests': ['node@sha256:' + 'a' * 64]}):
                with self.assertRaisesRegex(qualification.CheckError, 'linux/arm64.*expected linux/amd64'):
                    job.pin(qualification.NODE_TAG, 'node')
            self.assertEqual(job.image_checks[0]['expected_platform'], 'linux/amd64')
            self.assertEqual(job.image_checks[0]['actual_platform'], 'linux/arm64')
            self.assertFalse(job.image_checks[0]['verified'])

    def test_image_inspection_selects_amd64_without_changing_container_inspection(self):
        with tempfile.TemporaryDirectory() as directory:
            job = qualification.Qualification(Path(directory))
            job.environment['DOCKER_HOST'] = 'unix:///tmp/local-fixture.sock'
            commands = []
            def inspect(arguments, **kwargs):
                commands.append((arguments, kwargs))
                # Docker Desktop's native default on this Mac is arm64. Only
                # explicitly selecting the downloaded platform returns amd64.
                platform = arguments[arguments.index('--platform') + 1] if '--platform' in arguments else None
                return json.dumps([{'Os': 'linux', 'Architecture':
                                    'amd64' if platform == 'linux/amd64' else 'arm64'}]).encode()
            with patch.object(qualification.subprocess, 'check_output', side_effect=inspect):
                image = job.inspect('image', 'node@sha256:' + 'a' * 64)
                job.inspect('container', 'owned-fixture')
            self.assertEqual(image['Architecture'], 'amd64')
            image_arguments, image_options = commands[0]
            self.assertEqual(image_arguments[:3], ['docker', 'image', 'inspect'])
            self.assertEqual(image_arguments[-1], 'node@sha256:' + 'a' * 64)
            self.assertEqual(image_arguments[image_arguments.index('--platform') + 1], 'linux/amd64')
            self.assertEqual(image_options['env']['DOCKER_HOST'], 'unix:///tmp/local-fixture.sock')
            self.assertEqual(commands[1][0], ['docker', 'container', 'inspect', 'owned-fixture'])

    def test_pin_verifies_the_exact_pulled_digest_instead_of_a_moving_tag(self):
        pulled = 'sha256:' + 'a' * 64
        other = 'sha256:' + 'b' * 64
        reference = qualification.NODE_TAG + '@' + pulled
        with tempfile.TemporaryDirectory() as directory:
            job = qualification.Qualification(Path(directory))
            with patch.object(job, 'run', return_value='Pull complete\nDigest: ' + pulled + '\n') as download, \
                    patch.object(job, 'inspect', return_value={
                        'Id': 'sha256:' + 'c' * 64, 'Os': 'linux', 'Architecture': 'amd64',
                        'RepoDigests': ['node@' + other, 'docker.io/library/node@' + pulled]}) as inspect:
                actual = job.pin(qualification.NODE_TAG, 'node')
            self.assertEqual(actual, reference)
            inspect.assert_called_once_with('image', reference)
            arguments = download.call_args.args[0]
            self.assertEqual(arguments[:2], ['docker', 'pull'])
            self.assertEqual(arguments[arguments.index('--platform') + 1], 'linux/amd64')
            self.assertEqual(arguments[-1], qualification.NODE_TAG)
            self.assertEqual(job.image_checks, [{
                'reference': reference, 'expected_platform': 'linux/amd64',
                'actual_platform': 'linux/amd64', 'image_id': 'sha256:' + 'c' * 64,
                'verified': True}])

    def test_platform_inspection_failure_does_not_fall_back_to_native_default(self):
        with tempfile.TemporaryDirectory() as directory:
            job = qualification.Qualification(Path(directory))
            failure = subprocess.CalledProcessError(1, ['docker', 'image', 'inspect'])
            with patch.object(job, 'run', return_value='Digest: sha256:' + 'a' * 64 + '\n'), \
                    patch.object(qualification.subprocess, 'check_output', side_effect=failure) as inspect:
                with self.assertRaisesRegex(qualification.CheckError, 'specifically for linux/amd64'):
                    job.pin(qualification.NODE_TAG, 'node')
            self.assertEqual(inspect.call_count, 1)
            arguments = inspect.call_args.args[0]
            self.assertEqual(arguments[arguments.index('--platform') + 1], 'linux/amd64')
            self.assertEqual(job.stage, 'Verify official node image for linux/amd64')

    def test_pin_refuses_an_unrelated_or_untrusted_repository_digest(self):
        pulled = 'sha256:' + 'a' * 64
        for repositories in (['node@sha256:' + 'b' * 64], ['untrusted/node@' + pulled], []):
            with self.subTest(repositories=repositories), tempfile.TemporaryDirectory() as directory:
                job = qualification.Qualification(Path(directory))
                with patch.object(job, 'run', return_value='Digest: ' + pulled + '\n'), \
                        patch.object(job, 'inspect', return_value={
                            'Os': 'linux', 'Architecture': 'amd64', 'RepoDigests': repositories}):
                    with self.assertRaisesRegex(qualification.CheckError, 'digest'):
                        job.pin(qualification.NODE_TAG, 'node')

    def test_missing_or_ambiguous_pull_digest_stops_before_inspection(self):
        for output in ('Status: downloaded\n',
                       'Digest: sha256:' + 'a' * 64 + '\nDigest: sha256:' + 'b' * 64 + '\n'):
            with self.subTest(output=output), tempfile.TemporaryDirectory() as directory:
                job = qualification.Qualification(Path(directory))
                with patch.object(job, 'run', return_value=output), \
                        patch.object(job, 'inspect') as inspect:
                    with self.assertRaisesRegex(qualification.CheckError, 'digest'):
                        job.pin(qualification.NODE_TAG, 'node')
                inspect.assert_not_called()

    def test_remote_context_is_rejected_before_daemon_info_or_pull(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            def snapshot(source, selected):
                source.mkdir()
                return {}
            metadata = [{'Name': 'remote-vps', 'Endpoints': {'docker': {'Host': 'ssh://fixture@example.invalid'}}}]
            with patch.object(qualification, 'snapshot', side_effect=snapshot), \
                    patch.object(qualification.subprocess, 'check_output', side_effect=[
                        b'remote-vps\n', json.dumps(metadata).encode()]) as context_read, \
                    patch.object(qualification.Qualification, 'run') as daemon_command:
                with self.assertRaisesRegex(qualification.CheckError, 'local Docker Unix socket'):
                    qualification.qualify(folder, ['fixture'])
            daemon_command.assert_not_called()
            self.assertEqual([call.args[0] for call in context_read.call_args_list], [
                ['docker', 'context', 'show'], ['docker', 'context', 'inspect', 'remote-vps']])
            result = json.loads((folder / 'result.json').read_text())
            self.assertEqual(result['status'], 'failed')
            self.assertEqual(result['failed_stage'], 'Verify local Docker context')

    def test_local_socket_is_pinned_for_processes_and_image_inspection(self):
        endpoint = 'unix:///tmp/codex-local-fixture.sock'
        metadata = [{'Name': 'desktop-linux', 'Endpoints': {'docker': {'Host': endpoint}}}]
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            (folder / 'source').mkdir()
            job = qualification.Qualification(folder)
            # Even an accidentally supplied context cannot override the socket
            # after metadata validation.
            job.environment['DOCKER_CONTEXT'] = 'unrelated-context'
            with patch.object(qualification.subprocess, 'check_output', side_effect=[
                    b'desktop-linux\n', json.dumps(metadata).encode(), b'[{"Id":"fixture"}]']) as read:
                job.select_local_docker()
                job.inspect('image', 'fixture')
            self.assertEqual(job.environment['DOCKER_HOST'], endpoint)
            self.assertNotIn('DOCKER_CONTEXT', job.environment)
            self.assertEqual(read.call_args.kwargs['env']['DOCKER_HOST'], endpoint)
            output = job.run([sys.executable, '-c',
                              'import os,json;print(json.dumps({k:os.environ.get(k) for k in ["DOCKER_HOST","DOCKER_CONTEXT"]}))'],
                             'Check pinned local process environment', 10)
            self.assertEqual(json.loads(output), {'DOCKER_HOST': endpoint, 'DOCKER_CONTEXT': None})

    def test_cleanup_removes_only_containers_with_this_runs_label(self):
        with tempfile.TemporaryDirectory() as directory:
            job = qualification.Qualification(Path(directory))
            job.containers = ['owned-fixture', 'another-project']
            calls = []
            def inspect(kind, name):
                return {'Config': {'Labels': {qualification.LABEL:
                        job.token if name == 'owned-fixture' else 'different-owner'}}}
            def run(args, **kwargs):
                calls.append(args)
                return SimpleNamespace(stdout=b'fixture log', stderr=b'', returncode=0)
            with patch.object(job, 'inspect', side_effect=inspect), \
                    patch.object(qualification.subprocess, 'run', side_effect=run):
                job.cleanup()
            self.assertEqual([args for args in calls if args[:2] == ['docker', 'rm']],
                             [['docker', 'rm', '-f', 'owned-fixture']])

    def test_archive_stdin_is_streamed_without_conflicting_input(self):
        payload = b'archive fixture\0' * 8192
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'source').mkdir()
            context = root / 'source-context.tar'
            context.write_bytes(payload)
            job = qualification.Qualification(root)
            result = job.run([sys.executable, '-c',
                              'import sys,hashlib;print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())'],
                             'Read test context through stdin', input_path=context)
            self.assertEqual(result.strip(), hashlib.sha256(payload).hexdigest())
            with patch.object(qualification.subprocess, 'Popen') as spawn:
                with self.assertRaises((qualification.CheckError, ValueError)):
                    job.run([sys.executable, '-c', 'pass'], 'Reject conflicting input',
                            input_data=b'other input', input_path=context)
                spawn.assert_not_called()


# Pass 1 preparation

PASS1_SCRIPT = Path(__file__).resolve().parents[1] / "prepare-pass1.py"
PREPARE = load_script('prepare_pass1', PASS1_SCRIPT)
REMOTE = {"__name__": "pass1_test"}
exec(compile(PREPARE.REMOTE_SCRIPT, "<pass1-remote>", "exec"), REMOTE)


def pass1_encoded(payload):
    return base64.b64encode(zlib.compress(json.dumps(payload).encode())).decode()


class Pass1PreparationPackageTests(unittest.TestCase):
    def test_rejects_unreviewed_file_paths_and_private_key_content(self):
        with self.assertRaises(REMOTE["PreparationError"]):
            REMOTE["unpack"](pass1_encoded({"../unexpected": {}}))
        payload = {}
        for name in PREPARE.FILES:
            data = b"checked configuration\n"
            payload[name] = {"data": base64.b64encode(data).decode(),
                             "sha256": REMOTE["hashlib"].sha256(data).hexdigest()}
        self.assertEqual(set(REMOTE["unpack"](pass1_encoded(payload))), set(PREPARE.FILES))
        payload["caddy/Caddyfile.private"]["data"] = base64.b64encode(b"-----BEGIN PRIVATE KEY-----").decode()
        with self.assertRaises(REMOTE["PreparationError"]):
            REMOTE["unpack"](pass1_encoded(payload))

    def test_rejects_trailing_or_oversized_compressed_payload(self):
        packet = base64.b64encode(zlib.compress(b"{}") + b"unexpected").decode()
        with self.assertRaises(REMOTE["PreparationError"]):
            REMOTE["unpack"](packet)
        packet = base64.b64encode(zlib.compress(b" " * 1000001)).decode()
        with self.assertRaises(REMOTE["PreparationError"]):
            REMOTE["unpack"](packet)


class ValidatorTests(unittest.TestCase):
    def test_validator_is_disconnected_and_does_not_remove_foreign_container(self):
        commands = []

        def fake_run(arguments, **kwargs):
            commands.append(arguments)
            if arguments[1:3] == ["container", "inspect"]:
                return SimpleNamespace(returncode=0, stdout="different-owner\n", stderr="")
            return SimpleNamespace(returncode=0, stdout="valid\n", stderr="")

        with patch.object(REMOTE["subprocess"], "run", side_effect=fake_run):
            REMOTE["validate_container"]("nginx@sha256:" + "a" * 64, "nginx", ["-t"],
                                         ["--mount", "type=bind,src=/private/config,dst=/etc/nginx/nginx.conf,readonly"], io.StringIO())
        validator = commands[0]
        self.assertEqual(validator[validator.index("--network") + 1], "none")
        self.assertNotIn("--publish", validator)
        self.assertNotIn("-p", validator)
        self.assertFalse(any(command[1] == "rm" for command in commands))

    def test_only_matching_validator_label_allows_cleanup(self):
        commands = []
        token = None

        def fake_run(arguments, **kwargs):
            nonlocal token
            commands.append(arguments)
            if arguments[1] == "run":
                token = arguments[arguments.index("--label") + 1].split("=", 1)[1]
                return SimpleNamespace(returncode=0, stdout="valid\n", stderr="")
            if arguments[1:3] == ["container", "inspect"]:
                return SimpleNamespace(returncode=0, stdout=token + "\n", stderr="")
            return SimpleNamespace(returncode=0, stdout="removed\n", stderr="")

        with patch.object(REMOTE["subprocess"], "run", side_effect=fake_run):
            REMOTE["validate_container"]("caddy@sha256:" + "b" * 64, "caddy", ["validate"], [], io.StringIO())
        removal = [command for command in commands if command[1] == "rm"]
        self.assertEqual(len(removal), 1)
        self.assertEqual(removal[0][-1], "codex-christi-pass1-validator-" + token)

    def test_timed_out_validator_is_cleaned_only_after_label_verification(self):
        commands = []
        token = None

        def fake_run(arguments, **kwargs):
            nonlocal token
            commands.append(arguments)
            if arguments[1] == "run":
                token = arguments[arguments.index("--label") + 1].split("=", 1)[1]
                raise REMOTE["subprocess"].TimeoutExpired(arguments, 60)
            if arguments[1:3] == ["container", "inspect"]:
                return SimpleNamespace(returncode=0, stdout=token + "\n", stderr="")
            return SimpleNamespace(returncode=0, stdout="removed\n", stderr="")

        with patch.object(REMOTE["subprocess"], "run", side_effect=fake_run):
            with self.assertRaises(REMOTE["subprocess"].TimeoutExpired):
                REMOTE["validate_container"]("nginx@sha256:" + "b" * 64, "nginx", ["-t"], [], io.StringIO())
        removal = [command for command in commands if command[1] == "rm"]
        self.assertEqual(len(removal), 1)
        self.assertEqual(removal[0][-1], "codex-christi-pass1-validator-" + token)


class ImagePinTests(unittest.TestCase):
    def test_platform_check_rejects_wrong_architecture(self):
        result = json.dumps({"id": "sha256:" + "c" * 64, "os": "linux", "architecture": "arm64", "digests": []})
        with patch.dict(REMOTE, {"run": lambda *args, **kwargs: result}):
            with self.assertRaises(REMOTE["PreparationError"]):
                REMOTE["image_metadata"]("node:24-bookworm-slim", io.StringIO())

    def test_pin_must_belong_to_requested_official_repository(self):
        process = SimpleNamespace(poll=lambda: 0, returncode=0)
        metadata = {"id": "sha256:" + "d" * 64,
                    "digests": ["someone/node@sha256:" + "e" * 64]}
        with patch.object(REMOTE["subprocess"], "Popen", return_value=process), \
                patch.dict(REMOTE, {"image_metadata": lambda *args: metadata}):
            with self.assertRaises(REMOTE["PreparationError"]):
                REMOTE["pull_and_pin"]("node", "node:24-bookworm-slim", io.StringIO())

    def test_node_pin_keeps_the_approved_build_family_and_digest(self):
        process = SimpleNamespace(poll=lambda: 0, returncode=0)
        metadata = {"id": "sha256:" + "d" * 64,
                    "digests": ["node@sha256:" + "e" * 64]}
        with patch.object(REMOTE["subprocess"], "Popen", return_value=process), \
                patch.dict(REMOTE, {"image_metadata": lambda *args: metadata}):
            result = REMOTE["pull_and_pin"]("node", "node:24-bookworm-slim", io.StringIO())
        self.assertEqual(result["reference"], "node:24-bookworm-slim@sha256:" + "e" * 64)


# Installation environment

install_env_environment = load_script('private_install_environment', 'private_install_environment.py')
install_env_exporter = load_script('private_install_environment_exporter', 'export_public_build_settings.py')
INSTALL_ENV_REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
INSTALL_ENV_PUBLIC = {
    'NEXT_PUBLIC_SITE_URL': 'https://codexchristi.org/',
    'NEXT_PUBLIC_SHOP_SITE_URL': 'https://codexchristi.shop/',
    'NEXT_PUBLIC_DJANGO_API_BASE_URL': 'https://codexchristi.org/api/v1/',
    'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE': 'sandbox',
    'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID': 'public_sandbox_client_fixture',
    'NEXT_PUBLIC_CART_KEY': 'codex-cart-fixture',
    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_ORG_TOKEN': 'public-org-analytics-fixture',
    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_SHOP_TOKEN': 'public-shop-analytics-fixture',
}


def public_hash(values):
    public = install_env_exporter._validate_public(values)
    return hashlib.sha256(json.dumps(public, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def source_bytes(values):
    # This deliberately uses ordinary quoted data, without Compose interpolation.
    return ''.join(key + '=' + json.dumps(value, ensure_ascii=False) + '\n'
                   for key, value in values.items()).encode()


class ParserTests(unittest.TestCase):
    def test_public_and_payment_duplicates_are_always_fatal_and_policy_sets_match(self):
        self.assertEqual(install_env_environment.PROTECTED_DUPLICATE_KEYS,
                         install_env_exporter.PUBLIC_KEYS | install_env_exporter.SERVER_PAYPAL_KEYS)
        self.assertEqual(install_env_environment.REPLACED_DUPLICATE_KEYS,
                         install_env_environment.IMAGE_OWNED_KEYS | set(install_env_environment.PRIVATE_OVERRIDES)
                         | {'DJANGO_INTERNAL_BASE_URL'})
        for key in sorted(install_env_environment.PROTECTED_DUPLICATE_KEYS):
            for second in ('first-private-duplicate-fixture', 'different-private-duplicate-fixture'):
                data = (key + '=first-private-duplicate-fixture\n' + key + '=' + second + '\n').encode()
                for parser in (install_env_environment.parse_environment, install_env_environment.parse_raw_environment):
                    with self.subTest(key=key, same=second.startswith('first'), parser=parser.__name__):
                        with self.assertRaises(install_env_environment.DuplicateEnvironmentError) as failure:
                            parser(data)
                        self.assertNotIn('private-duplicate-fixture', str(failure.exception))

    def test_unquoted_shell_text_and_hashes_remain_literal_data(self):
        data = (b'# comment\nEMPTY=\nURL=postgresql://fixture@host/db?x=1#section\n'
                b'RAW=$HOME ${NAME} `not-a-command` $(not-a-command) # literal\n'
                b'export EXPORTED=literal\n')
        result = install_env_environment.parse_environment(data)
        self.assertEqual(result, {
            'EMPTY': '', 'URL': 'postgresql://fixture@host/db?x=1#section',
            'RAW': '$HOME ${NAME} `not-a-command` $(not-a-command) # literal',
            'EXPORTED': 'literal',
        })

    def test_double_escapes_and_single_quoted_multiline_values_are_preserved(self):
        values = {'DOUBLE': 'quote " and slash \\ and newline\ncarriage\rtab\t$',
                  'UNICODE': 'A café fixture'}
        data = source_bytes(values) + b"SINGLE='literal\\path $HOME # value\nsecond line'\n"
        self.assertEqual(install_env_environment.parse_environment(data), {
            **values, 'SINGLE': 'literal\\path $HOME # value\nsecond line',
        })

    def test_ambiguous_or_invalid_sources_are_rejected_without_values(self):
        cases = (
            b'PRIVATE=secret-fixture\nPRIVATE=second-fixture\n',
            b'PRIVATE= secret-fixture\n', b'PRIVATE=secret-fixture \n',
            b'PRIVATE="secret-fixture" trailing-data\n',
            b"PRIVATE='secret-fixture' trailing-data\n",
            b'PRIVATE="unterminated-secret-fixture\n',
            b'PRIVATE="bad\\q-secret-fixture"\n',
            b'PRIVATE=secret\x00fixture\n', b'PRIVATE=secret\x01fixture\n',
            b'NOT AN ASSIGNMENT secret-fixture\n', b'PRIVATE=\xff\n',
        )
        for data in cases:
            with self.subTest(source_case=cases.index(data)):
                with self.assertRaises(install_env_environment.EnvironmentError) as failure:
                    install_env_environment.parse_environment(data)
                self.assertNotIn('secret-fixture', str(failure.exception))

    def test_compose_serialization_quotes_controls_and_escapes_dollars(self):
        value = 'dollar $HOME ${NAME} $$ # quote " slash \\ newline\ncarriage\rtab\t'
        result = install_env_environment.serialize_environment({'VALUE': value, 'EMPTY': ''})
        self.assertIsInstance(result, bytes)
        lines = dict(line.split('=', 1) for line in result.decode().splitlines())
        self.assertEqual(json.loads(lines['VALUE']), value.replace('$', '$$'))
        self.assertEqual(json.loads(lines['EMPTY']), '')
        self.assertIn('$$HOME', lines['VALUE'])
        self.assertIn('\\n', lines['VALUE'])
        self.assertIn('\\r', lines['VALUE'])
        self.assertIn('\\t', lines['VALUE'])

    def test_serialization_rejects_invalid_keys_and_unsupported_controls(self):
        for values in ({'NOT A KEY': 'fixture'}, {'KEY': 'secret\0fixture'},
                       {'KEY': 'secret\x01fixture'}, {'KEY': 'secret\x7ffixture'}):
            with self.subTest(key=next(iter(values))):
                with self.assertRaises(install_env_environment.EnvironmentError) as failure:
                    install_env_environment.serialize_environment(values)
                self.assertNotIn('secret', str(failure.exception))


class PreparationTests(unittest.TestCase):
    def fixture(self, directory, updates=None):
        root = Path(directory).resolve()
        source = root / 'archived.env.production'
        target = root / 'private.env.production'
        values = {
            **INSTALL_ENV_PUBLIC, 'PAYPAL_PAYMENT_MODE': 'sandbox',
            'PAYPAL_SANDBOX_CLIENT_ID': INSTALL_ENV_PUBLIC['NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID'],
            'PAYPAL_SANDBOX_CLIENT_SECRET': 'private-paypal-fixture',
            'SESSION_SECRET': 'private-session-fixture-' * 3,
            'ADMIN_SESSION_SECRET': 'private-admin-fixture-' * 3,
            'NEON_ADMIN_OPS_LEDGER_URL': 'postgresql://fixture:private-db-fixture@db.invalid/admin',
            'PAYPAL_TX_LEDGER_NEON_POOLED_DB_STRING': 'postgresql://fixture:private-ledger-fixture@db.invalid/ledger',
            'MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_STRING': 'postgresql://fixture:private-fulfillment-fixture@db.invalid/ops',
            'PATH': '/old-image/bin', 'NODE_VERSION': '24.0.0', 'YARN_VERSION': '1.22.22',
            'NODE_ENV': 'production', 'APP_REVISION': INSTALL_ENV_REVISION,
            'PORT': '3000', 'HOSTNAME': 'old-container-fixture',
            'DJANGO_INTERNAL_BASE_URL': 'http://old-backend-fixture:80',
            'MERCHIZE_OFFLINE_CATALOG_DATABASE_URL': 'file:/old-catalog-fixture.db',
            'PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED': 'true',
            'PAYPAL_TX_LEDGER_ENABLE_CAPTURE_ROUTE_RUNNER': 'true',
            'MERCHIZE_FULFILLMENT_PUSH_ENABLED': 'true',
            'SHOP_OPS_ALLOW_LOCAL_PRODUCTION_MUTATIONS': 'true',
            'PAYPAL_SANDBOX_WEBHOOK_PROCESSING_OWNER': 'sandbox_production',
            'PAYPAL_LIVE_WEBHOOK_PROCESSING_OWNER': 'live_production',
            'OTHER_LITERAL': 'dollar $HOME # quote " slash \\ newline\nsecond line',
        }
        values.update(updates or {})
        raw = source_bytes(values)
        source.write_bytes(raw)
        source.chmod(0o600)
        metadata = {'source_revision': INSTALL_ENV_REVISION, 'source_environment': 'frontend/.env.production',
                    'environment_sha256': hashlib.sha256(raw).hexdigest(),
                    'payment_mode_matches': True, 'public_client_id_matches': True}
        return source, target, values, metadata, public_hash(values), raw

    def prepare(self, source, target, metadata, digest):
        return install_env_environment.prepare_environment(source, target, metadata, digest,
                                               exporter=install_env_exporter, expected_revision=INSTALL_ENV_REVISION)

    def test_identical_private_credential_repeats_preserve_the_exact_value(self):
        for raw_encoding in (False, True):
            with self.subTest(raw_encoding=raw_encoding), tempfile.TemporaryDirectory() as directory:
                fixture = self.raw_fixture if raw_encoding else self.fixture
                source, target, values, metadata, digest, raw = fixture(directory)
                key, value = 'SESSION_SECRET', values['SESSION_SECRET']
                repeated = (key + '=' + value + '\n').encode() if raw_encoding else source_bytes({key: value})
                raw += repeated
                source.write_bytes(raw)
                metadata['environment_sha256'] = hashlib.sha256(raw).hexdigest()
                intended, safe = self.prepare(source, target, metadata, digest)
                self.assertEqual(intended[key], value)
                self.assertEqual(source.read_bytes(), raw)
                self.assertEqual(sum(line.startswith(key + '=') for line in target.read_text().splitlines()), 1)
                self.assertNotIn(value, json.dumps(safe))

    def test_conflicting_image_settings_private_flags_and_django_urls_are_replaced(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target, values, metadata, digest, raw = self.raw_fixture(directory)
            raw += (b'PATH=/second-image-fixture/bin\n'
                    b'PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED=conflicting-fixture\n'
                    b'MERCHIZE_FULFILLMENT_PUSH_ENABLED=conflicting-fixture\n'
                    b'DJANGO_INTERNAL_BASE_URL=http://second-backend-fixture:80/unapproved\n')
            source.write_bytes(raw)
            metadata['environment_sha256'] = hashlib.sha256(raw).hexdigest()
            intended, safe = self.prepare(source, target, metadata, digest)
            self.assertNotIn('PATH', intended)
            self.assertEqual(intended['PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED'], 'false')
            self.assertEqual(intended['MERCHIZE_FULFILLMENT_PUSH_ENABLED'], 'false')
            self.assertEqual(intended['DJANGO_INTERNAL_BASE_URL'], 'http://codex-christi-django:80/api/v1/')
            self.assertEqual(intended['SESSION_SECRET'], values['SESSION_SECRET'])
            self.assertEqual(source.read_bytes(), raw)
            self.assertNotIn('second-backend-fixture', json.dumps(safe))

    def test_conflicting_surviving_session_and_neon_credentials_fail_before_write(self):
        for key in ('SESSION_SECRET', 'NEON_ADMIN_OPS_LEDGER_URL'):
            with self.subTest(key=key), tempfile.TemporaryDirectory() as directory:
                source, target, values, metadata, digest, raw = self.raw_fixture(directory)
                raw += (key + '=private-conflicting-credential-fixture\n').encode()
                source.write_bytes(raw)
                metadata['environment_sha256'] = hashlib.sha256(raw).hexdigest()
                with patch.object(install_env_environment, 'parse_raw_environment', wraps=install_env_environment.parse_raw_environment) as fallback:
                    with self.assertRaises(install_env_environment.EnvironmentError) as failure:
                        self.prepare(source, target, metadata, digest)
                fallback.assert_not_called()
                self.assertFalse(target.exists())
                self.assertEqual(source.read_bytes(), raw)
                self.assertNotIn(values[key], str(failure.exception))
                self.assertNotIn('private-conflicting-credential-fixture', str(failure.exception))

    def test_different_literal_quoting_cannot_be_hidden_by_an_encoding_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target, _, metadata, digest, raw = self.raw_fixture(directory)
            raw += b"SECRET='foo'\nSECRET=foo\n"
            source.write_bytes(raw)
            metadata['environment_sha256'] = hashlib.sha256(raw).hexdigest()
            with self.assertRaises(install_env_environment.DuplicateEnvironmentError):
                install_env_environment.parse_environment(raw)
            with patch.object(install_env_environment, 'parse_raw_environment', wraps=install_env_environment.parse_raw_environment) as fallback:
                with self.assertRaises(install_env_environment.EnvironmentError):
                    self.prepare(source, target, metadata, digest)
            fallback.assert_not_called()
            self.assertFalse(target.exists())
            self.assertEqual(source.read_bytes(), raw)

    def test_preserves_credentials_and_public_values_with_only_declared_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target, original, metadata, digest, raw = self.fixture(directory)
            output = io.StringIO()
            with redirect_stdout(output), redirect_stderr(output):
                intended, safe = self.prepare(source, target, metadata, digest)
            expected = {key: value for key, value in original.items()
                        if key not in install_env_environment.IMAGE_OWNED_KEYS}
            expected.update(install_env_environment.PRIVATE_OVERRIDES)
            expected['DJANGO_INTERNAL_BASE_URL'] = ('http://codex-christi-django:80'
                                                   + urlsplit(original['NEXT_PUBLIC_DJANGO_API_BASE_URL']).path)
            self.assertEqual(intended, expected)
            self.assertEqual(source.read_bytes(), raw)
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
            self.assertFalse(target.is_symlink())
            self.assertEqual(output.getvalue(), '')
            self.assertIsInstance(safe, dict)
            self.assertEqual(safe['source_encoding'], 'dotenv')
            self.assertEqual(safe['application_keys'], sorted(intended))
            self.assertEqual(safe['application_key_count'], len(intended))
            for key in ('SESSION_SECRET', 'ADMIN_SESSION_SECRET', 'PAYPAL_SANDBOX_CLIENT_SECRET',
                        'NEON_ADMIN_OPS_LEDGER_URL', 'OTHER_LITERAL'):
                self.assertNotIn(original[key], json.dumps(safe))
            self.assertEqual(intended['PAYPAL_PAYMENT_MODE'], 'sandbox')
            self.assertEqual(intended['NEXT_PUBLIC_PAYPAL_PAYMENT_MODE'], 'sandbox')
            self.assertEqual(intended['PAYPAL_SANDBOX_WEBHOOK_PROCESSING_OWNER'], 'sandbox_production')
            self.assertEqual(intended['PAYPAL_LIVE_WEBHOOK_PROCESSING_OWNER'], 'live_production')

    def test_internal_django_url_keeps_the_approved_api_path_and_slash(self):
        for api in ('https://codexchristi.org/api', 'https://www.codexchristi.org/api/',
                    'https://codexchristi.org/api/v1/'):
            with self.subTest(api=api), tempfile.TemporaryDirectory() as directory:
                source, target, _, metadata, digest, _ = self.fixture(
                    directory, updates={'NEXT_PUBLIC_DJANGO_API_BASE_URL': api})
                intended, _ = self.prepare(source, target, metadata, digest)
                self.assertEqual(intended['DJANGO_INTERNAL_BASE_URL'],
                                 'http://codex-christi-django:80' + urlsplit(api).path)

    def test_archive_and_public_hash_mismatches_stop_before_destination_write(self):
        for changed in ('archive', 'public'):
            with self.subTest(hash=changed), tempfile.TemporaryDirectory() as directory:
                source, target, _, metadata, digest, raw = self.fixture(directory)
                if changed == 'archive':
                    metadata['environment_sha256'] = '0' * 64
                else:
                    digest = '0' * 64
                with self.assertRaises(install_env_environment.EnvironmentError) as failure:
                    self.prepare(source, target, metadata, digest)
                self.assertFalse(target.exists())
                self.assertEqual(source.read_bytes(), raw)
                self.assertNotIn('private-', str(failure.exception))

    def raw_fixture(self, directory, updates=None):
        source, target, values, metadata, digest, _ = self.fixture(directory)
        values['OTHER_LITERAL'] = 'plain raw fixture'
        values.update(updates or {})
        raw = ''.join(key + '=' + value + '\n' for key, value in values.items()).encode()
        source.write_bytes(raw)
        metadata['environment_sha256'] = hashlib.sha256(raw).hexdigest()
        return source, target, values, metadata, digest, raw

    def test_raw_export_preserves_a_server_secret_beginning_with_unmatched_quote(self):
        with tempfile.TemporaryDirectory() as directory:
            leading_quote = "'private-unmatched-quote-fixture"
            source, target, _, metadata, digest, raw = self.raw_fixture(
                directory, {'PAYPAL_SANDBOX_CLIENT_SECRET': leading_quote})
            intended, safe = self.prepare(source, target, metadata, digest)
            self.assertEqual(intended['PAYPAL_SANDBOX_CLIENT_SECRET'], leading_quote)
            self.assertEqual(safe['source_encoding'], 'raw-docker-export')
            self.assertEqual(source.read_bytes(), raw)
            self.assertTrue(target.is_file())
            self.assertNotIn(leading_quote, json.dumps(safe))

    def test_equivalent_plain_raw_and_dotenv_interpretations_are_accepted(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target, values, metadata, digest, raw = self.raw_fixture(directory)
            intended, safe = self.prepare(source, target, metadata, digest)
            self.assertEqual(safe['source_encoding'], 'equivalent-raw-and-dotenv')
            self.assertEqual(intended['PAYPAL_SANDBOX_CLIENT_SECRET'],
                             values['PAYPAL_SANDBOX_CLIENT_SECRET'])
            self.assertEqual(source.read_bytes(), raw)
            self.assertTrue(target.is_file())

    def test_different_credential_interpretations_fail_before_write_without_execution(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / 'shell-must-not-run'
            secret = "'private-ambiguous-fixture-$(touch " + str(marker) + ")'"
            source, target, _, metadata, digest, raw = self.raw_fixture(
                directory, {'PAYPAL_SANDBOX_CLIENT_SECRET': secret})
            output = io.StringIO()
            with redirect_stdout(output), redirect_stderr(output):
                with self.assertRaises(install_env_environment.EnvironmentError) as failure:
                    self.prepare(source, target, metadata, digest)
            self.assertFalse(target.exists())
            self.assertFalse(marker.exists())
            self.assertEqual(source.read_bytes(), raw)
            self.assertEqual(output.getvalue(), '')
            self.assertNotIn('private-ambiguous-fixture', str(failure.exception))

    def test_payment_mismatch_is_redacted_and_does_not_write(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target, _, metadata, digest, _ = self.fixture(directory)
            data = source.read_bytes().replace(b'PAYPAL_PAYMENT_MODE="sandbox"',
                                               b'PAYPAL_PAYMENT_MODE="private-invalid-mode-fixture"')
            source.write_bytes(data)
            metadata['environment_sha256'] = hashlib.sha256(data).hexdigest()
            with self.assertRaises(install_env_environment.EnvironmentError) as failure:
                self.prepare(source, target, metadata, digest)
            self.assertNotIn('private-invalid-mode-fixture', str(failure.exception))
            self.assertFalse(target.exists())

    def test_existing_destination_and_source_or_destination_links_are_preserved(self):
        for mode in ('existing', 'destination-link', 'source-link'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                source, target, _, metadata, digest, raw = self.fixture(directory)
                retained = Path(directory) / 'retained-fixture'
                retained.write_bytes(b'retained-private-fixture')
                if mode == 'existing':
                    target.write_bytes(b'existing-private-fixture')
                elif mode == 'destination-link':
                    target.symlink_to(retained)
                else:
                    redirected = Path(directory) / 'source-link'
                    redirected.symlink_to(source)
                    source = redirected
                with self.assertRaises(install_env_environment.EnvironmentError):
                    self.prepare(source, target, metadata, digest)
                self.assertEqual(retained.read_bytes(), b'retained-private-fixture')
                if mode == 'existing':
                    self.assertEqual(target.read_bytes(), b'existing-private-fixture')
                elif mode == 'destination-link':
                    self.assertTrue(target.is_symlink())
                else:
                    self.assertFalse(target.exists())
                    self.assertEqual(source.read_bytes(), raw)


class VerificationTests(unittest.TestCase):
    def test_selected_values_match_with_image_environment_extras_tolerated(self):
        intended = {'SESSION_SECRET': 'private-fixture', 'PUBLIC': 'public-fixture'}
        expected = {'keys': sorted(intended), 'count': len(intended)}
        self.assertEqual(install_env_environment.verify_environment({**intended, 'PATH': '/image/bin'}, intended), expected)
        actual = [key + '=' + value for key, value in {**intended, 'NODE_VERSION': '26.13.1'}.items()]
        self.assertEqual(install_env_environment.verify_environment(actual, intended), expected)

    def test_missing_changed_and_duplicate_selected_values_fail_without_leaks(self):
        intended = {'SESSION_SECRET': 'private-intended-fixture', 'PUBLIC': 'public-fixture'}
        cases = ({'PUBLIC': 'public-fixture'},
                 {**intended, 'SESSION_SECRET': 'private-wrong-fixture'},
                 ['SESSION_SECRET=private-intended-fixture', 'SESSION_SECRET=private-wrong-fixture',
                  'PUBLIC=public-fixture'])
        for actual in cases:
            with self.subTest(kind=type(actual).__name__):
                with self.assertRaises(install_env_environment.EnvironmentError) as failure:
                    install_env_environment.verify_environment(actual, intended)
                self.assertNotIn('private-intended-fixture', str(failure.exception))
                self.assertNotIn('private-wrong-fixture', str(failure.exception))


class ComposeRenderingTests(unittest.TestCase):
    def test_calibration_recognizes_exact_literal_or_escaped_sentinels(self):
        literal = {'CODEX_DOLLAR_SENTINEL': '$', 'CODEX_DOUBLE_DOLLAR_SENTINEL': '$$',
                   'CODEX_PLAIN_SENTINEL': 'codex-compose-render-check'}
        escaped = {'CODEX_DOLLAR_SENTINEL': '$$', 'CODEX_DOUBLE_DOLLAR_SENTINEL': '$$$$',
                   'CODEX_PLAIN_SENTINEL': 'codex-compose-render-check'}
        self.assertEqual(install_env_environment.COMPOSE_CALIBRATION_ENVIRONMENT, escaped)
        self.assertEqual(install_env_environment.detect_compose_rendering(literal), 'literal')
        self.assertEqual(install_env_environment.detect_compose_rendering(escaped), 'dollar-escaped')

    def test_calibration_rejects_missing_extra_mixed_or_unknown_values(self):
        valid = install_env_environment.COMPOSE_CALIBRATION_ENVIRONMENT
        cases = ({key: value for key, value in valid.items() if key != 'CODEX_PLAIN_SENTINEL'},
                 {**valid, 'EXTRA': 'private-calibration-fixture'},
                 {**valid, 'CODEX_DOLLAR_SENTINEL': '$'},
                 {**valid, 'CODEX_DOUBLE_DOLLAR_SENTINEL': '$$$'},
                 {**valid, 'CODEX_PLAIN_SENTINEL': 'private-calibration-fixture'},
                 list(valid), None)
        for index, actual in enumerate(cases):
            with self.subTest(case=index):
                with self.assertRaises(install_env_environment.EnvironmentError) as failure:
                    install_env_environment.detect_compose_rendering(actual)
                self.assertNotIn('private-calibration-fixture', str(failure.exception))

    def test_both_rendering_modes_preserve_special_values_without_changing_inputs(self):
        intended = {'SPECIAL': '$HOME ${NAME} # quote " slash \\ newline\ncarriage\rtab\t',
                    'DOUBLE_DOLLAR': '$$', 'PLAIN': 'plain-fixture', 'EMPTY': ''}
        expected = {'keys': sorted(intended), 'count': len(intended)}
        for mode in ('literal', 'dollar-escaped'):
            actual = {key: value.replace('$', '$$') if mode == 'dollar-escaped' else value
                      for key, value in intended.items()}
            actual['PATH'] = '/image-owned/extra'
            before = dict(actual)
            with self.subTest(mode=mode):
                self.assertEqual(install_env_environment.verify_compose_environment(actual, intended, mode), expected)
                self.assertEqual(actual, before)
                self.assertEqual(intended['DOUBLE_DOLLAR'], '$$')
        # Container values are already literal and must never get this repair.
        escaped = {key: value.replace('$', '$$') for key, value in intended.items()}
        with self.assertRaises(install_env_environment.EnvironmentError):
            install_env_environment.verify_environment(escaped, intended)

    def test_dollar_pairs_are_unescaped_once_and_unpaired_dollars_are_rejected(self):
        intended = {'VALUE': '$$'}
        self.assertEqual(install_env_environment.verify_compose_environment(
            {'VALUE': '$$$$'}, intended, 'dollar-escaped'), {'keys': ['VALUE'], 'count': 1})
        for actual in ('$', '$$', '$$$', '$$$$$', '$$$$$$$$'):
            with self.subTest(dollars=len(actual)):
                with self.assertRaises(install_env_environment.EnvironmentError):
                    install_env_environment.verify_compose_environment({'VALUE': actual}, intended, 'dollar-escaped')

    def test_wrong_modes_missing_values_and_mismatches_fail_without_secret_values(self):
        intended = {'SECRET': 'private-fixture-$HOME-$$'}
        escaped = {'SECRET': 'private-fixture-$$HOME-$$$$'}
        cases = ((escaped, 'literal'), (dict(intended), 'dollar-escaped'),
                 (escaped, 'unknown'), (escaped, None), ({}, 'literal'),
                 ({'SECRET': None}, 'literal'),
                 ({'SECRET': 'private-wrong-fixture'}, 'literal'))
        for index, (actual, mode) in enumerate(cases):
            with self.subTest(case=index):
                with self.assertRaises(install_env_environment.EnvironmentError) as failure:
                    install_env_environment.verify_compose_environment(actual, intended, mode)
                self.assertNotIn('private-fixture', str(failure.exception))
                self.assertNotIn('private-wrong-fixture', str(failure.exception))


class InstallationEnvironmentDiagnosticTests(unittest.TestCase):
    def fixture(self):
        values = {**INSTALL_ENV_PUBLIC, 'PAYPAL_PAYMENT_MODE': 'sandbox',
                  'PAYPAL_SANDBOX_CLIENT_ID': INSTALL_ENV_PUBLIC['NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID'],
                  'PRIVATE_RUNTIME_CREDENTIAL': 'private-diagnostic-credential-fixture'}
        raw = ''.join(key + '=' + value + '\n' for key, value in values.items()).encode()
        return values, raw, public_hash(values)

    def assert_no_values(self, report, values, raw, digest):
        encoded = json.dumps(report)
        for value in values.values():
            self.assertNotIn(value, encoded)
        self.assertNotIn('PRIVATE_RUNTIME_CREDENTIAL', encoded)
        self.assertNotIn(raw.decode(), encoded)
        self.assertNotIn(hashlib.sha256(raw).hexdigest(), encoded)
        self.assertNotIn(digest, encoded)

    def test_duplicate_private_assignment_explains_exporter_and_full_parser_difference(self):
        values, raw, digest = self.fixture()
        raw += b'PRIVATE_RUNTIME_CREDENTIAL=private-second-credential-fixture\n'
        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(output):
            report = install_env_environment.diagnose_environment(raw, install_env_exporter, digest)
        self.assertEqual(report['assignment_count'], len(values) + 1)
        self.assertEqual(report['duplicate_assignment_count'], 1)
        self.assertEqual(set(report['interpretations']), {'dotenv', 'raw-docker-export'})
        build = report['build_exporter']
        self.assertTrue(build['parse_ok'])
        self.assertTrue(build['public_validation_ok'])
        self.assertTrue(build['public_hash_matches'])
        self.assertIsNone(build['failed_stage'])
        for interpreted in report['interpretations'].values():
            self.assertFalse(interpreted['parse_ok'])
            self.assertFalse(interpreted['public_validation_ok'])
            self.assertIsNone(interpreted['public_hash_matches'])
            self.assertIsNone(interpreted['intended_mapping_ok'])
            self.assertEqual(interpreted['failed_stage'], 'parse')
            self.assertEqual(interpreted['error_type'], 'DuplicateEnvironmentError')
        self.assertEqual(output.getvalue(), '')
        self.assert_no_values(report, values, raw, digest)
        self.assertNotIn('private-second-credential-fixture', json.dumps(report))

    def test_valid_bare_public_environment_succeeds_in_each_diagnostic_pipeline(self):
        values, raw, digest = self.fixture()
        original, output = raw, io.StringIO()
        with redirect_stdout(output), redirect_stderr(output):
            report = install_env_environment.diagnose_environment(raw, install_env_exporter, digest)
        self.assertEqual(report['status'], 'diagnostic-only')
        self.assertEqual(report['assignment_count'], len(values))
        self.assertEqual(report['duplicate_assignment_count'], 0)
        for pipeline in (report['build_exporter'], *report['interpretations'].values()):
            self.assertTrue(pipeline['parse_ok'])
            self.assertTrue(pipeline['public_validation_ok'])
            self.assertTrue(pipeline['public_hash_matches'])
            self.assertEqual(pipeline['key_count'], len(values))
            self.assertEqual(pipeline['public_key_count'], len(INSTALL_ENV_PUBLIC))
            self.assertIsNone(pipeline['failed_stage'])
            self.assertIsNone(pipeline['error_type'])
        for interpreted in report['interpretations'].values():
            self.assertTrue(interpreted['intended_mapping_ok'])
            self.assertGreater(interpreted['intended_key_count'], 0)
        self.assertEqual(raw, original)
        self.assertEqual(output.getvalue(), '')
        self.assert_no_values(report, values, raw, digest)

    def test_programming_fault_reports_stage_type_and_basename_line_without_message(self):
        values, raw, digest = self.fixture()
        secret = 'private-programming-fault-fixture'
        def fail_mapping(*args):
            raise RuntimeError(secret)
        output = io.StringIO()
        with patch.object(install_env_environment, '_intended_environment', side_effect=fail_mapping), \
                redirect_stdout(output), redirect_stderr(output):
            report = install_env_environment.diagnose_environment(raw, install_env_exporter, digest)
        for interpreted in report['interpretations'].values():
            self.assertTrue(interpreted['parse_ok'])
            self.assertTrue(interpreted['public_validation_ok'])
            self.assertTrue(interpreted['public_hash_matches'])
            self.assertFalse(interpreted['intended_mapping_ok'])
            self.assertEqual(interpreted['failed_stage'], 'intended-mapping')
            self.assertEqual(interpreted['error_type'], 'RuntimeError')
            frame = interpreted['failure_frame']
            self.assertEqual(set(frame), {'file', 'line'})
            self.assertEqual(frame['file'], Path(__file__).name)
            self.assertIs(type(frame['line']), int)
            self.assertGreater(frame['line'], 0)
        self.assertEqual(output.getvalue(), '')
        self.assertNotIn(secret, json.dumps(report))
        self.assert_no_values(report, values, raw, digest)


class ProvenComposeSourceTests(unittest.TestCase):
    def fixture(self, directory, secret_representation="'private-native-credential-fixture'",
                native_secret='private-native-credential-fixture', extra=None):
        root = Path(directory).resolve()
        source, target = root / 'archived.env.production', root / 'private.env.production'
        native = {**INSTALL_ENV_PUBLIC, 'PAYPAL_PAYMENT_MODE': 'sandbox',
                  'PAYPAL_SANDBOX_CLIENT_ID': INSTALL_ENV_PUBLIC['NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID'],
                  'PRIVATE_RUNTIME_CREDENTIAL': native_secret}
        raw = ''.join(key + '=' + value + '\n' for key, value in native.items()
                      if key != 'PRIVATE_RUNTIME_CREDENTIAL')
        raw += 'PRIVATE_RUNTIME_CREDENTIAL=' + secret_representation + '\n'
        if extra:
            for key, representation, value in extra:
                raw += key + '=' + representation + '\n'
                native[key] = value
        data = raw.encode()
        source.write_bytes(data)
        source.chmod(0o600)
        digest = hashlib.sha256(data).hexdigest()
        metadata = {'source_environment': 'frontend/.env.production',
                    'environment_sha256': digest, 'payment_mode_matches': True,
                    'public_client_id_matches': True}
        proof = {'schema': 1, 'kind': 'compose-env-file', 'format': 'dotenv',
                 'source_revision': INSTALL_ENV_REVISION, 'compose_path': 'frontend/docker-compose.yml',
                 'compose_sha256': install_env_environment.SOURCE_COMPOSE_SHA256, 'service': 'app',
                 'env_file_path': '.env.production', 'environment_path': 'frontend/.env.production',
                 'environment_sha256': digest}
        return source, target, metadata, public_hash(native), proof, native, data

    def invoke(self, source, target, metadata, digest, proof, decoder):
        return install_env_environment.prepare_environment(source, target, metadata, digest,
                                               exporter=install_env_exporter, source_proof=proof,
                                               compose_decoder=decoder)

    def test_bound_proof_and_native_mapping_resolve_an_otherwise_ambiguous_credential(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target, metadata, digest, proof, native, data = self.fixture(directory)
            with self.assertRaises(install_env_environment.EnvironmentError):
                self.invoke(source, target, metadata, digest, None, None)
            self.assertFalse(target.exists())
            decoder = Mock(return_value=dict(native))
            intended, safe = self.invoke(source, target, metadata, digest, proof, decoder)
            decoder.assert_called_once_with(data)
            self.assertEqual(intended['PRIVATE_RUNTIME_CREDENTIAL'], native['PRIVATE_RUNTIME_CREDENTIAL'])
            self.assertEqual(safe['source_encoding'], 'proven-compose-dotenv')
            self.assertEqual(safe['source_format_proof'], proof)
            self.assertEqual(source.read_bytes(), data)
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
            self.assertNotIn(native['PRIVATE_RUNTIME_CREDENTIAL'], json.dumps(safe))

    def test_missing_or_changed_proof_stops_before_the_native_decoder(self):
        cases = ('absent', 'missing-field', 'extra-field', 'wrong-compose', 'wrong-revision',
                 'wrong-environment', 'boolean-schema', 'no-decoder')
        for case in cases:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as directory:
                source, target, metadata, digest, proof, native, _ = self.fixture(directory)
                decoder = Mock(return_value=native)
                if case == 'absent':
                    proof = None
                elif case == 'missing-field':
                    proof.pop('env_file_path')
                elif case == 'extra-field':
                    proof['unexpected'] = True
                elif case == 'wrong-compose':
                    proof['compose_sha256'] = '0' * 64
                elif case == 'wrong-revision':
                    proof['source_revision'] = '0' * 40
                elif case == 'wrong-environment':
                    proof['environment_sha256'] = '0' * 64
                elif case == 'boolean-schema':
                    proof['schema'] = True
                else:
                    decoder = None
                with self.assertRaises(install_env_environment.EnvironmentError):
                    self.invoke(source, target, metadata, digest, proof, decoder)
                if decoder is not None:
                    decoder.assert_not_called()
                self.assertFalse(target.exists())

    def test_external_interpolation_or_conflicting_assignments_never_reach_decoder(self):
        cases = ('private-$HOST-fixture', '"private-${HOST}-fixture"',
                 '"private-${HOST:-fallback}-fixture"')
        for representation in cases:
            with self.subTest(representation=representation), tempfile.TemporaryDirectory() as directory:
                source, target, metadata, digest, proof, native, _ = self.fixture(
                    directory, secret_representation=representation)
                decoder = Mock(return_value=native)
                with self.assertRaises(install_env_environment.EnvironmentError):
                    self.invoke(source, target, metadata, digest, proof, decoder)
                decoder.assert_not_called()
                self.assertFalse(target.exists())
        with tempfile.TemporaryDirectory() as directory:
            source, target, metadata, digest, proof, native, _ = self.fixture(
                directory, extra=[('PRIVATE_RUNTIME_CREDENTIAL', 'conflicting-private-fixture',
                                   'conflicting-private-fixture')])
            decoder = Mock(return_value=native)
            with self.assertRaises(install_env_environment.EnvironmentError):
                self.invoke(source, target, metadata, digest, proof, decoder)
            decoder.assert_not_called()
            self.assertFalse(target.exists())

    def test_single_quoted_dollars_and_unquoted_pairs_use_native_literal_values(self):
        with tempfile.TemporaryDirectory() as directory:
            literal = 'private-$HOME-${NAME}-fixture'
            source, target, metadata, digest, proof, native, data = self.fixture(
                directory, secret_representation="'" + literal + "'", native_secret=literal,
                extra=[('PAIRED_DOLLARS', 'private-$$HOME-$${NAME}-fixture',
                        'private-$HOME-${NAME}-fixture')])
            decoder = Mock(return_value=dict(native))
            intended, _ = self.invoke(source, target, metadata, digest, proof, decoder)
            decoder.assert_called_once_with(data)
            self.assertEqual(intended['PRIVATE_RUNTIME_CREDENTIAL'], literal)
            self.assertEqual(intended['PAIRED_DOLLARS'], 'private-$HOME-${NAME}-fixture')

    def test_decoder_requires_every_audited_key_and_matching_public_build_values(self):
        cases = ('list', 'missing', 'extra', 'non-string', 'public-hash', 'payment', 'raises')
        for case in cases:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as directory:
                source, target, metadata, digest, proof, native, data = self.fixture(directory)
                observed = dict(native)
                if case == 'list':
                    observed = list(observed)
                elif case == 'missing':
                    observed.pop('PRIVATE_RUNTIME_CREDENTIAL')
                elif case == 'extra':
                    observed['EXTRA'] = 'private-extra-fixture'
                elif case == 'non-string':
                    observed['PRIVATE_RUNTIME_CREDENTIAL'] = 123
                elif case == 'public-hash':
                    observed['NEXT_PUBLIC_CART_KEY'] = 'different-public-cart-fixture'
                elif case == 'payment':
                    observed['PAYPAL_SANDBOX_CLIENT_ID'] = 'different-server-client-fixture'
                decoder = Mock(return_value=observed)
                if case == 'raises':
                    decoder.side_effect = RuntimeError('private-native-exception-fixture')
                output = io.StringIO()
                with redirect_stdout(output), redirect_stderr(output):
                    with self.assertRaises(install_env_environment.EnvironmentError) as failure:
                        self.invoke(source, target, metadata, digest, proof, decoder)
                decoder.assert_called_once_with(data)
                self.assertFalse(target.exists())
                self.assertEqual(source.read_bytes(), data)
                self.assertEqual(output.getvalue(), '')
                self.assertNotIn('private-native-', str(failure.exception))

    def test_public_normalizer_removes_one_render_layer_only(self):
        literal = {'VALUE': '$HOME $$ # quote " slash \\ newline\nsecond line'}
        escaped = {key: value.replace('$', '$$') for key, value in literal.items()}
        before = dict(escaped)
        self.assertEqual(install_env_environment.normalize_compose_environment(literal, 'literal'), literal)
        self.assertEqual(install_env_environment.normalize_compose_environment(escaped, 'dollar-escaped'), literal)
        self.assertEqual(escaped, before)
        for actual, mode in (({'VALUE': '$unpaired'}, 'dollar-escaped'),
                             ({'BAD KEY': 'fixture'}, 'literal'), (literal, 'unknown')):
            with self.subTest(mode=mode):
                with self.assertRaises(install_env_environment.EnvironmentError):
                    install_env_environment.normalize_compose_environment(actual, mode)


# Installation preflight

PREFLIGHT_SCRIPT = Path(__file__).resolve().parents[1] / 'prepare-private-installation.py'
preflight = load_script('prepare_private_installation', PREFLIGHT_SCRIPT)
preflight_remote = load_script('private_install_preflight', PREFLIGHT_SCRIPT.with_name('private_install_preflight.py'))

PREFLIGHT_SOURCE = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
PREFLIGHT_NODE = ('node:26.13.1-bookworm-slim@sha256:'
        '5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1')
PUBLIC_FILES = {
    'frontend': ('Dockerfile', '.dockerignore', 'docker-compose.yml',
                 'scripts/check-deployment-health.mjs',
                 'scripts/check-production-datastores.mjs',
                 'scripts/tests/check-production-datastores.test.mjs',
                 'devScripts/production.sh'),
    'nginx': ('docker-compose.yml', 'nginx/production.conf', 'devScripts/reload.sh',
              'devScripts/verify-configuration.py', 'devScripts/smoke.py',
              'devScripts/production.sh', 'README.md'),
    'edge': ('.gitignore', '.env.example', 'README.md', 'compose.yml',
             'compose.public.yml', 'versions.env', 'config/Caddyfile.private',
             'config/Caddyfile.production'),
}
PREFLIGHT_OVERLAYS = ('Dockerfile', '.dockerignore', 'scripts/check-production-datastores.mjs',
            'scripts/tests/check-production-datastores.test.mjs')
SUCCESSFUL_STEPS = (
    'Verify the actual Node patch version',
    'Check Linux SQLite, Argon2 and image encoders',
    'Run Linux Node 26 storefront tests', 'Run Linux Node 26 auth tests',
    'Run Linux Node 26 checkout tests', 'Check read-only datastore fixtures',
    'Build Node 26 runtime image', 'Build Node 26 checker image',
    'Check native libraries in the standalone runtime image',
    'Check standalone readiness, pages, assets and local image delivery',
)


class LocalInputTests(unittest.TestCase):
    def fixture(self, directory):
        base = Path(directory).resolve()
        roots = {'frontend': base / 'codex_christi', 'nginx': base / 'codex-nginx',
                 'edge': base / 'jambo-codex-dev-edge'}
        for role, names in PUBLIC_FILES.items():
            for name in names:
                target = roots[role] / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((role + ':' + name + '\n').encode())
        # These values must never appear in the manifest or be transported.
        (roots['frontend'] / '.env.production').write_text('SESSION_SECRET=do-not-ship-this-fixture\n')
        (roots['nginx'] / 'private').mkdir()
        (roots['nginx'] / 'private/origin.key').write_text('private-key-fixture-do-not-ship\n')
        receipt = roots['frontend'] / '.deploy/qualifications/node26-c3ln8cuf/result.json'
        receipt.parent.mkdir(parents=True)
        report = {
            'status': 'passed', 'source_revision': PREFLIGHT_SOURCE, 'node_version': '26.13.1',
            'platform': 'linux/amd64', 'node_image': PREFLIGHT_NODE, 'fixture_build_only': True,
            'node26_linux_compatibility': 'passed', 'postgres19_local_compatibility': 'passed',
            'official_image_checks': [{'reference': PREFLIGHT_NODE, 'expected_platform': 'linux/amd64',
                                       'actual_platform': 'linux/amd64', 'verified': True,
                                       'image_id': 'sha256:' + 'c' * 64}],
            'overlay_sha256': {name: sha256_hex((roots['frontend'] / name).read_bytes())
                               for name in PREFLIGHT_OVERLAYS},
            'steps': [{'stage': stage, 'exit_code': 0} for stage in SUCCESSFUL_STEPS],
        }
        receipt.write_text(json.dumps(report, indent=2) + '\n')
        return roots, receipt, report

    def invoke(self, roots, receipt):
        with patch.object(preflight, 'ROOT', roots['frontend']), \
                patch.object(preflight, 'NGINX', roots['nginx']), \
                patch.object(preflight, 'EDGE', roots['edge']), \
                patch.object(preflight, 'QUALIFICATION', receipt):
            return preflight.local_inputs()

    def test_manifest_records_only_the_qualified_pin_and_public_file_hashes(self):
        with tempfile.TemporaryDirectory() as directory:
            roots, receipt, _ = self.fixture(directory)
            with patch.object(preflight.subprocess, 'run') as command, \
                    patch.object(preflight.subprocess, 'Popen') as process:
                package = self.invoke(roots, receipt)
            command.assert_not_called()
            process.assert_not_called()
            expected = {role + '/' + name: sha256_hex((roots[role] / name).read_bytes())
                        for role, names in PUBLIC_FILES.items() for name in names}
            self.assertEqual(set(package), {'source_revision', 'node_image',
                                            'qualification_sha256', 'files'})
            self.assertEqual(package['source_revision'], PREFLIGHT_SOURCE)
            self.assertEqual(package['node_image'], PREFLIGHT_NODE)
            self.assertEqual(package['qualification_sha256'], sha256_hex(receipt.read_bytes()))
            self.assertEqual(package['files'], expected)
            serialized = json.dumps(package)
            self.assertNotIn('do-not-ship-this-fixture', serialized)
            self.assertNotIn('private-key-fixture-do-not-ship', serialized)
            self.assertFalse(any('backend' in name or '/caddy/' in name for name in expected))

    def test_changed_qualified_overlay_stops_before_ssh(self):
        with tempfile.TemporaryDirectory() as directory:
            roots, receipt, _ = self.fixture(directory)
            (roots['frontend'] / 'Dockerfile').write_text('unqualified build change\n')
            with patch.object(preflight.subprocess, 'run') as command:
                with self.assertRaises((RuntimeError, ValueError, OSError)):
                    self.invoke(roots, receipt)
            command.assert_not_called()

    def test_wrapper_manifest_is_accepted_by_the_remote_probe(self):
        with tempfile.TemporaryDirectory() as directory:
            roots, receipt, _ = self.fixture(directory)
            package = self.invoke(roots, receipt)
            self.assertEqual(preflight_remote.validate_package(package), package)
            self.assertIn('edge/.env.example', package['files'])

    def test_failed_incomplete_or_wrong_qualification_is_refused(self):
        mutations = {
            'failed result': lambda report: report.update(status='failed'),
            'later source': lambda report: report.update(source_revision='f' * 40),
            'wrong Node version': lambda report: report.update(node_version='24.0.0'),
            'wrong platform': lambda report: report.update(platform='linux/arm64'),
            'unqualified digest': lambda report: report.update(node_image='node:26.13.1-bookworm-slim@sha256:' + 'a' * 64),
            'unverified official image': lambda report: report['official_image_checks'][0].update(verified=False),
            'wrong inspected image': lambda report: report['official_image_checks'][0].update(actual_platform='linux/arm64'),
            'failed checkout tests': lambda report: next(step for step in report['steps']
                                                        if step['stage'] == 'Run Linux Node 26 checkout tests').update(exit_code=1),
            'missing HTTP check': lambda report: report.update(steps=[step for step in report['steps']
                if step['stage'] != 'Check standalone readiness, pages, assets and local image delivery']),
        }
        for reason, mutate in mutations.items():
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as directory:
                roots, receipt, report = self.fixture(directory)
                mutate(report)
                receipt.write_text(json.dumps(report))
                with self.assertRaises((RuntimeError, ValueError, OSError)):
                    self.invoke(roots, receipt)

    def test_symlinked_receipt_file_or_input_ancestor_is_refused(self):
        for kind in ('receipt', 'file', 'ancestor'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                roots, receipt, _ = self.fixture(directory)
                outside = Path(directory).resolve() / 'outside'
                if kind == 'ancestor':
                    target = roots['frontend'] / 'scripts'
                    shutil.copytree(target, outside)
                    shutil.rmtree(target)
                    target.symlink_to(outside, target_is_directory=True)
                else:
                    target = receipt if kind == 'receipt' else roots['frontend'] / 'Dockerfile'
                    outside.write_bytes(target.read_bytes())
                    target.unlink()
                    target.symlink_to(outside)
                with self.assertRaises((RuntimeError, ValueError, OSError)):
                    self.invoke(roots, receipt)
                self.assertTrue(target.is_symlink())


class InstallationPreflightTransportTests(unittest.TestCase):
    def test_transport_binds_the_remote_source_to_its_hash(self):
        inputs = {'source_revision': PREFLIGHT_SOURCE, 'node_image': PREFLIGHT_NODE,
                  'qualification_sha256': 'a' * 64, 'files': {}}
        encoded = preflight.package_transport(inputs)
        payload = json.loads(zlib.decompress(base64.b64decode(encoded, validate=True)))
        self.assertEqual(set(payload), {'source', 'sha256', 'inputs'})
        self.assertEqual(payload['inputs'], inputs)
        self.assertEqual(payload['sha256'], sha256_hex(payload['source'].encode()))
        compile(payload['source'], '<packaged-read-only-preflight>', 'exec')
        self.assertLessEqual(len(encoded), 100000)

    def test_ssh_command_keeps_password_entry_interactive_and_quoted(self):
        encoded = 'bounded-package-fixture'
        command = preflight.ssh_command(encoded)
        self.assertEqual(command[0], 'ssh')
        self.assertIn('-t', command)
        self.assertEqual(command[command.index('-S') + 1], 'none')
        self.assertIn('PubkeyAuthentication=no', command)
        self.assertIn('PreferredAuthentications=password', command)
        self.assertEqual(command[-2], 'codex-christi@216.22.53.127')
        self.assertNotIn('StrictHostKeyChecking=no', command)
        remote = shlex.split(command[-1])
        self.assertEqual(remote[:6], ['sudo', '-k', '&&', 'sudo', 'python3', '-c'])
        self.assertEqual(remote[-1], encoded)
        self.assertEqual(len(remote), 8)
        self.assertNotIn('start-private-runtime', command[-1])
        self.assertNotIn('handoff-backend', command[-1])

    def test_check_mode_never_packages_or_opens_ssh(self):
        inputs = {'source_revision': PREFLIGHT_SOURCE, 'node_image': PREFLIGHT_NODE,
                  'qualification_sha256': 'a' * 64, 'files': {}}
        with patch.object(sys, 'argv', ['prepare-private-installation.py', '--check']), \
                patch.object(preflight.sys, 'platform', 'darwin'), \
                patch.object(preflight.os, 'geteuid', return_value=501), \
                patch.object(preflight, 'local_inputs', return_value=inputs) as local, \
                patch.object(preflight, 'package_transport') as package, \
                patch.object(preflight, 'ssh_command') as ssh, \
                patch.object(preflight.subprocess, 'run') as command, \
                patch('builtins.open') as opened:
            preflight.main()
        local.assert_called_once_with()
        package.assert_not_called()
        ssh.assert_not_called()
        command.assert_not_called()
        opened.assert_not_called()

    def test_owner_mode_uses_the_terminal_without_supplying_password_values(self):
        inputs = {'source_revision': PREFLIGHT_SOURCE, 'node_image': PREFLIGHT_NODE,
                  'qualification_sha256': 'a' * 64, 'files': {}}
        terminal = io.BytesIO()
        with patch.object(sys, 'argv', ['prepare-private-installation.py']), \
                patch.object(preflight.sys, 'platform', 'darwin'), \
                patch.object(preflight.os, 'geteuid', return_value=501), \
                patch.object(preflight, 'local_inputs', return_value=inputs), \
                patch.object(preflight, 'package_transport', return_value='synthetic-package'), \
                patch('builtins.open', return_value=terminal) as opened, \
                patch.object(preflight.subprocess, 'run', return_value=SimpleNamespace(returncode=0)) as command:
            with self.assertRaises(SystemExit) as exited:
                preflight.main()
        self.assertEqual(exited.exception.code, 0)
        opened.assert_called_once_with('/dev/tty', 'rb', buffering=0)
        self.assertIs(command.call_args.kwargs['stdin'], terminal)
        self.assertEqual(command.call_args.args[0], preflight.ssh_command('synthetic-package'))
        self.assertNotIn('input', command.call_args.kwargs)
        self.assertFalse(command.call_args.kwargs.get('shell', False))

    def test_bootstrap_refuses_tampering_and_trailing_compressed_data(self):
        source = 'raise AssertionError("Unverified source executed")\n'
        payload = {'source': source, 'sha256': 'f' * 64, 'inputs': {}}
        checksum_mismatch = base64.b64encode(zlib.compress(json.dumps(payload).encode())).decode()
        trailing = base64.b64encode(zlib.compress(b'{}') + b'trailing data').decode()
        oversized = base64.b64encode(zlib.compress(b' ' * 250001)).decode()
        for encoded in (checksum_mismatch, trailing, oversized):
            with self.subTest(encoded_length=len(encoded)), \
                    patch.object(sys, 'argv', ['private-preflight-bootstrap', encoded]), \
                    patch.object(preflight.subprocess, 'run') as command:
                with self.assertRaises(SystemExit):
                    exec(compile(preflight.BOOTSTRAP, '<preflight-bootstrap>', 'exec'), {})
                command.assert_not_called()


class RemoteBoundaryTests(unittest.TestCase):
    def inventory_fixture(self, directory, *, failed_container=None, unlabelled_volume=False):
        root = Path(directory).resolve()
        project = root / 'project'
        catalog = root / 'catalog/db/shop/merchizeCatalog.db'
        catalog.parent.mkdir(parents=True)
        catalog.write_bytes(b'catalog content must not be read\n')
        django, postgres, retained = 'a' * 64, 'b' * 64, 'c' * 64
        repository = project / 'codex_christi_backend'
        def container(identity, name, service=None, running=True):
            labels = ({'project': 'codex-christi-backend', 'service': service,
                       'working_directory': str(repository),
                       'config_files': str(repository / 'docker-compose.yml')}
                      if service else {key: None for key in ('project', 'service',
                                                           'working_directory', 'config_files')})
            return {'id': identity, 'name': '/' + name, 'image': 'sha256:' + 'd' * 64,
                    'state': {'running': running, 'paused': False, 'restarting': False,
                              'status': 'running' if running else 'exited',
                              'health': 'healthy' if service else None},
                    'owner': labels, 'port_bindings': None,
                    'restart_policy': 'unless-stopped' if running else 'no',
                    'networks': {'codex-christi-network': {'Aliases': [service]}} if running else {},
                    'mounts': ([{'Type': 'volume', 'Name': preflight_remote.PG_VOLUME,
                                 'Source': '/fixture/postgres', 'Destination': '/var/lib/postgresql/data',
                                 'RW': True}] if identity != django else [])}
        objects = {
            'codex-christi-django': container(django, 'codex-christi-django', 'codex_web'),
            'codex-christi-postgres': container(postgres, 'codex-christi-postgres', 'codex_db'),
            'codex-christi-postgres-rehearsal': container(retained, 'codex-christi-postgres-rehearsal',
                                                        running=False),
        }
        by_id = {value['id']: value for value in objects.values()}
        commands = []
        def execute(arguments, **kwargs):
            self.assertEqual(arguments[:3], ['docker', '--host', 'unix:///var/run/docker.sock'])
            args = arguments[3:]
            commands.append(args)
            if args[:2] == ['container', 'inspect']:
                selector = args[-1]
                if selector == failed_container:
                    return SimpleNamespace(returncode=1, stdout='', stderr=
                                           'template parsing error: map has no entry for key Health; '
                                           'do-not-print-diagnostic-fixture')
                if selector == retained:
                    template = args[args.index('--format') + 1]
                    self.assertIn('index .State "Health"', template)
                    self.assertIn('index .Config "Labels"', template)
                    self.assertNotIn('{{json .State}}', template)
                    self.assertNotIn('{{json .Config}}', template)
                result = objects.get(selector, by_id.get(selector))
                self.assertIsNotNone(result)
            elif args[0] == 'ps':
                if '--filter' not in args:
                    result = '\n'.join(objects) + '\n'
                elif args[-1] == 'volume=' + preflight_remote.PG_VOLUME:
                    result = postgres + '\n' + retained + '\n'
                elif args[-1] == 'volume=' + preflight_remote.CATALOG_VOLUME:
                    result = ''
                else:
                    self.fail('Unexpected volume filter: ' + args[-1])
            elif args[:2] == ['network', 'ls']:
                result = 'codex-christi-network\n'
            elif args[:2] == ['network', 'inspect']:
                result = {'name': 'codex-christi-network', 'driver': 'bridge', 'internal': True}
            elif args[:2] == ['image', 'inspect']:
                result = {'id': preflight_remote.ARCHIVED_NEXT_ID, 'os': 'linux', 'architecture': 'amd64'}
            elif args[:2] == ['volume', 'inspect']:
                template = args[args.index('--format') + 1]
                self.assertIn('index . "Options"', template)
                self.assertIn('index . "Labels"', template)
                result = {'name': preflight_remote.CATALOG_VOLUME, 'driver': 'local',
                          'mountpoint': str(catalog.parents[2]), 'custom_options': False,
                          'project': None if unlabelled_volume else 'codex-christi',
                          'purpose': None if unlabelled_volume else 'next-data'}
            else:
                self.fail('Unexpected or mutating Docker command: ' + ' '.join(args))
            return SimpleNamespace(returncode=0,
                                   stdout=result if isinstance(result, str) else json.dumps(result), stderr='')
        metadata = preflight_remote._metadata
        def file_metadata(path):
            result = metadata(path)
            if path == catalog:
                result.update(uid=1000, gid=1000)
            return result
        report = {'issues': []}
        with patch.object(preflight_remote, 'PROJECT', project), \
                patch.object(preflight_remote, '_metadata', side_effect=file_metadata), \
                patch.object(preflight_remote.subprocess, 'run', side_effect=execute):
            preflight_remote._inventory_docker(report)
        self.assertEqual(catalog.read_bytes(), b'catalog content must not be read\n')
        return report, commands

    def test_complete_inventory_accepts_retained_stopped_container_without_health_or_labels(self):
        with tempfile.TemporaryDirectory() as directory:
            report, commands = self.inventory_fixture(directory)
        self.assertEqual(report['issues'], [])
        self.assertEqual(report.get('metadata_failures', []), [])
        self.assertEqual(len(report['postgres_volume_users']), 2)
        retained = next(item for item in report['postgres_volume_users'] if not item['state']['running'])
        self.assertIsNone(retained['state']['health'])
        self.assertEqual(retained['restart_policy'], 'no')
        self.assertEqual(report['archived_frontend_image']['id'], preflight_remote.ARCHIVED_NEXT_ID)
        self.assertTrue(report['catalog_file']['regular'])
        self.assertEqual(report['catalog_attached_container_ids'], [])
        self.assertEqual(commands[-1][-1], 'volume=' + preflight_remote.CATALOG_VOLUME)

    def test_template_failure_records_exact_safe_read_and_inventory_continues(self):
        with tempfile.TemporaryDirectory() as directory:
            report, commands = self.inventory_fixture(directory, failed_container='c' * 64)
        self.assertEqual(report['metadata_failures'], [{
            'check': 'inspect PostgreSQL volume attachment 2', 'category': 'template-error',
            'exit_code': 1, 'error_type': 'MetadataReadError'}])
        self.assertIn('codex-christi-django', report['backend'])
        self.assertIn('codex-christi-postgres', report['backend'])
        self.assertTrue(report['catalog_file']['regular'])
        self.assertEqual(report['archived_frontend_image']['id'], preflight_remote.ARCHIVED_NEXT_ID)
        self.assertEqual(commands[-1][-1], 'volume=' + preflight_remote.CATALOG_VOLUME)
        self.assertNotIn('do-not-print-diagnostic-fixture', json.dumps(report))

    def test_absent_volume_labels_are_an_ownership_issue_not_a_template_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            report, _ = self.inventory_fixture(directory, unlabelled_volume=True)
        self.assertEqual(report.get('metadata_failures', []), [])
        self.assertIsNone(report['catalog_volume']['project'])
        self.assertTrue(any('catalog volume ownership' in issue for issue in report['issues']))
        self.assertEqual(report['catalog_attached_container_ids'], [])

    def test_command_failures_keep_safe_categories_and_never_raw_diagnostics(self):
        diagnostics = {'template parsing error: do-not-print-fixture': 'template-error',
                       'No such container: do-not-print-fixture': 'resource-missing',
                       'permission denied: do-not-print-fixture': 'permission-error',
                       'Cannot connect: do-not-print-fixture': 'docker-unavailable',
                       'other failure: do-not-print-fixture': 'command-error'}
        for diagnostic, category in diagnostics.items():
            with self.subTest(category=category), patch.object(preflight_remote.subprocess, 'run',
                    return_value=SimpleNamespace(returncode=7, stdout='', stderr=diagnostic)):
                report = {'issues': []}
                result = preflight_remote._read_step(report, 'inspect fixture metadata', lambda: preflight_remote._docker(['info']))
            self.assertIsNone(result)
            self.assertEqual(report['metadata_failures'][0]['category'], category)
            self.assertEqual(report['metadata_failures'][0]['exit_code'], 7)
            self.assertNotIn('do-not-print-fixture', json.dumps(report))
        with patch.object(preflight_remote.subprocess, 'run', return_value=SimpleNamespace(
                returncode=0, stdout='not-json-do-not-print-fixture', stderr='')):
            report = {'issues': []}
            self.assertIsNone(preflight_remote._read_step(report, 'decode fixture metadata',
                                              lambda: preflight_remote._json_docker(['info'])))
        self.assertEqual(report['metadata_failures'][0]['category'], 'invalid-json')
        self.assertNotIn('do-not-print-fixture', json.dumps(report))
        for failure, category in (
                (subprocess.TimeoutExpired(['do-not-print-fixture'], 20), 'timeout'),
                (FileNotFoundError('do-not-print-fixture'), 'unavailable-command')):
            with self.subTest(category=category), patch.object(preflight_remote.subprocess, 'run', side_effect=failure):
                report = {'issues': []}
                self.assertIsNone(preflight_remote._read_step(report, 'read bounded fixture metadata',
                                                  lambda: preflight_remote._docker(['info'])))
            self.assertEqual(report['metadata_failures'][0]['category'], category)
            self.assertIsNone(report['metadata_failures'][0]['exit_code'])
            self.assertNotIn('do-not-print-fixture', json.dumps(report))
        with patch.object(preflight_remote.subprocess, 'run', return_value=SimpleNamespace(
                returncode=0, stdout='do-not-print-fixture' + 'x' * 2_000_000, stderr='')):
            report = {'issues': []}
            self.assertIsNone(preflight_remote._read_step(report, 'read bounded fixture metadata',
                                              lambda: preflight_remote._docker(['info'])))
        self.assertEqual(report['metadata_failures'][0]['category'], 'oversized-output')
        self.assertNotIn('do-not-print-fixture', json.dumps(report))

    def test_manifest_refuses_runtime_secrets_and_unscoped_paths(self):
        for name in ('../outside', '/frontend/Dockerfile', 'backend/docker-compose.yml',
                     'frontend/.env.production', 'edge/.env', 'edge/.env.example/extra',
                     'nginx/private/origin.key', 'edge/.git/config',
                     'frontend/../Dockerfile', 'edge//compose.yml'):
            with self.subTest(name=name):
                package = {'source_revision': PREFLIGHT_SOURCE, 'node_image': PREFLIGHT_NODE,
                           'qualification_sha256': 'a' * 64, 'files': {name: 'b' * 64}}
                with self.assertRaises(preflight_remote.PreflightError):
                    preflight_remote.validate_package(package)

    def test_docker_queries_use_only_the_local_socket_and_clean_environment(self):
        with patch.dict(os.environ, {'DOCKER_HOST': 'ssh://unrelated.invalid',
                                    'DOCKER_CONTEXT': 'unrelated-context',
                                    'SESSION_SECRET': 'do-not-forward-this-fixture'}), \
                patch.object(preflight_remote.subprocess, 'run', return_value=SimpleNamespace(
                    returncode=0, stdout='metadata fixture\n', stderr='')) as command:
            self.assertEqual(preflight_remote._docker(['info']), 'metadata fixture\n')
        self.assertEqual(command.call_args.args[0],
                         ['docker', '--host', 'unix:///var/run/docker.sock', 'info'])
        environment = command.call_args.kwargs['env']
        self.assertNotIn('DOCKER_HOST', environment)
        self.assertNotIn('DOCKER_CONTEXT', environment)
        self.assertNotIn('SESSION_SECRET', environment)
        self.assertEqual(command.call_args.kwargs['stdin'], subprocess.DEVNULL)

    def test_container_inventory_omits_environment_and_driver_settings(self):
        fixture = {'id': 'a' * 64,
                   'networks': {'codex-christi-network': {'Aliases': ['django'],
                                                        'DriverOpts': {'secret': 'do-not-retain-fixture'}}},
                   'mounts': [{'Type': 'volume', 'Name': 'fixture-volume', 'Source': '/fixture/source',
                               'Destination': '/fixture/destination', 'RW': True,
                               'DriverConfig': {'secret': 'do-not-retain-fixture'}}]}
        with patch.object(preflight_remote, '_json_docker', return_value=fixture) as command:
            detail = preflight_remote._container('codex-christi-django')
        arguments = command.call_args.args[0]
        self.assertEqual(arguments[:3], ['container', 'inspect', '--format'])
        self.assertNotIn('Config.Env', arguments[3])
        self.assertNotIn('State.Health.Log', arguments[3])
        self.assertNotIn('do-not-retain-fixture', json.dumps(detail))
        self.assertEqual(detail['networks'], {'codex-christi-network': {'aliases': ['django']}})

    def test_saved_environment_inventory_keeps_names_without_values(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory).resolve()
            frontend = archive / 'frontend'
            frontend.mkdir()
            source = frontend / 'saved-frontend.env'
            source.write_text('NEXT_PUBLIC_SITE_URL=https://do-not-export-fixture.invalid\n'
                              'SESSION_SECRET=private-value-fixture\n'
                              'NEON_ADMIN_OPS_LEDGER_URL=postgres://do-not-connect-fixture\n')
            before = source.read_bytes()
            report = {'issues': []}
            with patch.object(preflight_remote, 'ARCHIVE', archive), \
                    patch.object(preflight_remote.subprocess, 'run') as command:
                preflight_remote._saved_environment_candidates(report)
            command.assert_not_called()
            serialized = json.dumps(report)
            self.assertNotIn('do-not-export-fixture', serialized)
            self.assertNotIn('private-value-fixture', serialized)
            self.assertNotIn('do-not-connect-fixture', serialized)
            candidate = report['saved_frontend_environment_candidates'][0]
            self.assertEqual(candidate['keys'], ['NEON_ADMIN_OPS_LEDGER_URL',
                                                 'NEXT_PUBLIC_SITE_URL', 'SESSION_SECRET'])
            self.assertEqual(candidate['reviewed_public_keys'], ['NEXT_PUBLIC_SITE_URL'])
            self.assertEqual(source.read_bytes(), before)

    def test_certificate_inventory_never_reads_private_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory).resolve()
            certs = archive / 'nginx/certs'
            certs.mkdir(parents=True)
            (certs / 'codex_shop').mkdir()
            for name in ('cloudflare.cert.pem', 'cloudflare.key.pem',
                         'codex_shop/cloudflare.cert.pem', 'codex_shop/cloudflare.key.pem'):
                path = certs / name
                path.write_bytes(b'private-key-fixture' if name.endswith('key.pem') else b'public certificate fixture')
                path.chmod(0o600)
            read = preflight_remote._read_regular
            def public_only(path, *args, **kwargs):
                self.assertFalse(str(path).endswith('key.pem'))
                return read(path, *args, **kwargs)
            def openssl(arguments, *args, **kwargs):
                self.assertEqual(arguments[:2], ['openssl', 'x509'])
                domain = 'codexchristi.shop' if 'codex_shop' in arguments[arguments.index('-in') + 1] else 'codexchristi.org'
                return ('notAfter=Dec 31 23:59:59 2035 GMT\n'
                        'X509v3 Subject Alternative Name:\n    DNS:' + domain + ', DNS:www.' + domain + '\n')
            report = {'issues': []}
            with patch.object(preflight_remote, 'ARCHIVE', archive), \
                    patch.object(preflight_remote, '_read_regular', side_effect=public_only), \
                    patch.object(preflight_remote, '_command', side_effect=openssl):
                preflight_remote._certificates(report)
            self.assertEqual(report['issues'], [])
            self.assertNotIn('private-key-fixture', json.dumps(report))


# Installation probes

probe_probes = load_script('private_install_probes_under_test', 'private_install_probes.py')
PROBE_REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
PROBE_SECRET = 'response-or-credential-must-not-be-returned'
PUBLIC_CA = b'-----BEGIN CERTIFICATE-----\nsynthetic-public-data\n-----END CERTIFICATE-----\n'
HOME = (b'<script src="https://unrelated.invalid/never.js"></script>'
        b'<script src="/_next/static/build.js"></script><link href="/_next/static/build.css">')


def volume(destination, name):
    return {'Destination': destination, 'Type': 'volume', 'Name': name, 'RW': True}


def bind(destination, source):
    return {'Destination': destination, 'Type': 'bind', 'Source': str(source), 'RW': False}


class Context:
    def __init__(self, root):
        root = Path(root).resolve()
        self.checkpoint = root / 'checkpoint'
        self.checkpoint.mkdir(mode=0o700)
        self.frontend_dir = root / 'codexchristi'
        self.nginx_dir = root / 'codex-nginx'
        self.edge_dir = root / 'jambo-codex-dev-edge'
        self.commands = []
        self.details = {}
        for name, project, service, directory, networks, identity in (
            ('codex-christi-next', 'codex-christi-frontend', 'app', self.frontend_dir,
             {probe_probes.APP_NETWORK: {'IPAddress': '172.29.0.3'}, probe_probes.EGRESS_NETWORK: {}}, '1'),
            ('codex-christi-nginx', 'codex-christi-proxy', 'nginx', self.nginx_dir,
             {probe_probes.APP_NETWORK: {'IPAddress': '172.29.0.4'}, probe_probes.INGRESS_NETWORK: {}}, '2'),
            ('jambo-codex-dev-edge', 'jambo-codex-dev-edge', 'caddy', self.edge_dir,
             {probe_probes.INGRESS_NETWORK: {'IPAddress': '172.30.0.2'}}, '3'),
        ):
            self.details[name] = {
                'id': identity * 64, 'name': '/' + name, 'running': True, 'paused': False,
                'restarting': False, 'health': None if service == 'caddy' else 'healthy',
                'owner': {'project': project, 'service': service, 'working_directory': str(directory)},
                'ports': None, 'networks': networks, 'mounts': [], 'command': [],
            }
        self.details['codex-christi-next']['mounts'] = [
            volume('/app/data', 'codex-christi-next-data'),
            volume('/app/.next/cache/images', 'codex-christi-next-image-cache'),
        ]
        self.details['codex-christi-nginx']['mounts'] = [
            bind('/etc/nginx/codex', self.nginx_dir / 'nginx'),
            bind('/certs', self.nginx_dir / 'private/certs'),
            volume('/var/cache/nginx', 'codex-christi-nginx-cache'),
            volume('/var/cache/nginx-storefront', 'codex-christi-nginx-storefront-cache'),
        ]
        self.details['jambo-codex-dev-edge'].update(
            ports={'443/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '8443'}]},
            command=['caddy', 'run', '--config', '/etc/caddy-preview/Caddyfile', '--adapter', 'caddyfile'],
            mounts=[bind('/etc/caddy', self.edge_dir / 'config'),
                    bind('/etc/caddy-preview/Caddyfile', self.edge_dir / 'private/Caddyfile.preview'),
                    bind('/trust/cloudflare.cert.pem', self.edge_dir / 'private/certs/cloudflare.cert.pem'),
                    bind('/trust/codex_shop/cloudflare.cert.pem', self.edge_dir / 'private/certs/codex_shop/cloudflare.cert.pem'),
                    volume('/data', 'jambo-codex-dev-edge-caddy-data'),
                    volume('/config', 'jambo-codex-dev-edge-caddy-config')])

    def docker(self, arguments, timeout, capture):
        self.commands.append(arguments)
        if arguments[:2] == ['container', 'inspect']:
            return json.dumps(copy.deepcopy(self.details[arguments[-1]]))
        if arguments[:2] == ['cp', 'jambo-codex-dev-edge:/data/caddy/pki/authorities/local/root.crt']:
            Path(arguments[-1]).write_bytes(PUBLIC_CA)
            return ''
        raise AssertionError('Unexpected Docker command')

    def run(self, *args, **kwargs):
        raise AssertionError('No host command is required for these probes')


def response(domain, address, path, certificate=None, port=443, accept='*/*'):
    if path in ('/api/health/ready', probe_probes.READY_PATH):
        return 200, {'Cache-Control': 'no-store'}, json.dumps({'status': 'ready', 'revision': PROBE_REVISION}).encode()
    if path == '/':
        return 200, {}, HOME
    if path in ('/_next/static/build.js', '/_next/static/build.css'):
        return 200, {}, b'synthetic build asset'
    if path == probe_probes.IMAGE_PATH:
        assert accept == 'image/webp'
        return 200, {'Content-Type': 'image/webp'}, b'RIFF\x04\0\0\0WEBP'
    if path == probe_probes.PRODUCT_PATH:
        return 200, {}, json.dumps({'ignored_response_body': PROBE_SECRET}).encode()
    raise AssertionError('Unexpected request target')


class PrivateInstallProbeTests(unittest.TestCase):
    def test_complete_probe_covers_direct_and_caddy_paths_without_mutating_calls(self):
        with tempfile.TemporaryDirectory() as directory:
            ctx = Context(directory)
            with patch.object(probe_probes, '_get', side_effect=response) as get:
                result = probe_probes.run_checks(ctx, PROBE_REVISION)
            self.assertEqual(result['status'], 'private-integration-ready')
            self.assertTrue(result['django_product_get'])
            self.assertTrue(result['bundled_image_webp'])
            self.assertNotIn(PROBE_SECRET, json.dumps(result))
            self.assertEqual(len(get.call_args_list), 23)
            self.assertEqual(get.call_args_list[0].args[2], '/api/health/ready')
            for domain in probe_probes.DOMAINS:
                for address, port in [('172.29.0.4', 443), ('127.0.0.1', 8443)]:
                    actual = [call for call in get.call_args_list
                              if call.args[0] == domain and call.args[1] == address]
                    self.assertEqual({call.args[2] for call in actual},
                                     {probe_probes.READY_PATH, '/', '/_next/static/build.js',
                                      '/_next/static/build.css', probe_probes.IMAGE_PATH}
                                     | ({probe_probes.PRODUCT_PATH} if domain.endswith('.org') else set()))
                    self.assertTrue(all((call.args[4] if len(call.args) > 4 else call.kwargs.get('port', 443)) == port
                                        for call in actual))
            self.assertEqual([command[0] for command in ctx.commands], ['container'] * 3 + ['cp'])
            query = parse_qs(urlsplit(probe_probes.IMAGE_PATH).query)
            self.assertEqual(query, {'url': ['/media/img/general/Logo-glow-tiny.jpg'],
                                     'w': ['48'], 'q': ['75']})
            self.assertNotIn('Config.Env', probe_probes.CONTAINER_FORMAT)
            self.assertNotIn('Health.Log', probe_probes.CONTAINER_FORMAT)
            ca = ctx.checkpoint / result['public_ca_file']
            self.assertEqual(ca.read_bytes(), PUBLIC_CA)
            self.assertEqual(ca.stat().st_mode & 0o777, 0o600)

    def test_public_bindings_wrong_ownership_and_unguarded_mounts_stop_before_http(self):
        cases = {
            'published Next': lambda ctx: ctx.details['codex-christi-next'].update(ports={'3000/tcp': []}),
            'public Caddy': lambda ctx: ctx.details['jambo-codex-dev-edge']['ports']['443/tcp'][0].update(HostIp='0.0.0.0'),
            'wrong owner': lambda ctx: ctx.details['codex-christi-nginx']['owner'].update(project='other-project'),
            'wrong source': lambda ctx: ctx.details['codex-christi-nginx']['mounts'][0].update(Source='/unrelated/config'),
            'guard missing': lambda ctx: ctx.details['jambo-codex-dev-edge']['mounts'].pop(1),
            'guard not used': lambda ctx: ctx.details['jambo-codex-dev-edge']['command'].__setitem__(3, '/etc/caddy/Caddyfile.production'),
            'wrong catalog': lambda ctx: ctx.details['codex-christi-next']['mounts'][0].update(Name='empty-replacement-volume'),
            'extra network': lambda ctx: ctx.details['jambo-codex-dev-edge']['networks'].update({'unrelated': {}}),
        }
        for name, mutate in cases.items():
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                ctx = Context(directory)
                mutate(ctx)
                with patch.object(probe_probes, '_get') as get, self.assertRaises(probe_probes.ProbeError):
                    probe_probes.run_checks(ctx, PROBE_REVISION)
                get.assert_not_called()

    def test_failures_never_include_response_bodies_or_command_errors(self):
        for failure in ('bad JSON', 'wrong revision', 'missing no-store', 'bad image', 'command error'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                ctx = Context(directory)
                def changed(*args, **kwargs):
                    if failure == 'bad JSON':
                        return 200, {}, PROBE_SECRET.encode()
                    if failure == 'wrong revision':
                        return 200, {'Cache-Control': 'no-store'}, json.dumps({'status': 'ready', 'revision': PROBE_SECRET}).encode()
                    if failure == 'missing no-store':
                        return 200, {}, json.dumps({'status': 'ready', 'revision': PROBE_REVISION}).encode()
                    if args[2] == probe_probes.IMAGE_PATH:
                        return 200, {'Content-Type': PROBE_SECRET}, PROBE_SECRET.encode()
                    return response(*args, **kwargs)
                if failure == 'command error':
                    ctx.docker = Mock(side_effect=RuntimeError(PROBE_SECRET))
                with patch.object(probe_probes, '_get', side_effect=changed), self.assertRaises(probe_probes.ProbeError) as caught:
                    probe_probes.run_checks(ctx, PROBE_REVISION)
                self.assertNotIn(PROBE_SECRET, str(caught.exception))

    def test_starting_frontend_waits_only_with_a_deadline(self):
        with tempfile.TemporaryDirectory() as directory:
            ctx = Context(directory)
            ctx.details['codex-christi-next']['health'] = 'starting'
            with patch.object(probe_probes.time, 'monotonic', side_effect=[0, 1, 46]), \
                    patch.object(probe_probes.time, 'sleep') as sleep, self.assertRaises(probe_probes.ProbeError):
                probe_probes._wait_next(ctx)
            sleep.assert_called_once_with(1)

    def test_public_ca_validation_refuses_key_material_and_redirected_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            certificate = root / 'public.crt'
            certificate.write_bytes(PUBLIC_CA + b'PRIVATE KEY is never a public certificate')
            with self.assertRaises(probe_probes.ProbeError) as caught:
                probe_probes._public_certificate(certificate)
            self.assertNotIn('PRIVATE KEY is never', str(caught.exception))
            certificate.write_bytes(PUBLIC_CA)
            alias = root / 'alias.crt'
            alias.symlink_to(certificate.name)
            with self.assertRaises(probe_probes.ProbeError):
                probe_probes._public_certificate(alias)

    def test_tls_keeps_hostname_verification_and_the_public_name_for_sni(self):
        with tempfile.TemporaryDirectory() as directory:
            certificate = Path(directory).resolve() / 'public.crt'
            certificate.write_bytes(PUBLIC_CA)
            context = SimpleNamespace(check_hostname=False, verify_mode=ssl.CERT_NONE,
                                      verify_flags=0, minimum_version=None)
            with patch.object(probe_probes.ssl, 'create_default_context', return_value=context) as create:
                self.assertIs(probe_probes._tls_context(certificate), context)
            create.assert_called_once_with(cafile=str(certificate))
            self.assertTrue(context.check_hostname)
            self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
            self.assertTrue(context.verify_flags & ssl.VERIFY_X509_PARTIAL_CHAIN)
            self.assertEqual(context.minimum_version, ssl.TLSVersion.TLSv1_2)
            raw = Mock()
            tls = Mock()
            connection = object.__new__(probe_probes.PrivateHTTPSConnection)
            connection.address, connection.port, connection.timeout = '127.0.0.1', 8443, 8
            connection.host, connection._context = 'codexchristi.shop', tls
            with patch.object(probe_probes.socket, 'create_connection', return_value=raw) as dial:
                connection.connect()
            dial.assert_called_once_with(('127.0.0.1', 8443), timeout=8)
            tls.wrap_socket.assert_called_once_with(raw, server_hostname='codexchristi.shop')

    def test_get_uses_host_get_only_and_does_not_follow_or_copy_redirect_headers(self):
        connection = Mock()
        reply = Mock(status=302)
        reply.read.return_value = b'synthetic redirect body'
        reply.getheader.side_effect = lambda name, default: {'Content-Type': 'text/plain'}.get(name, default)
        connection.getresponse.return_value = reply
        with patch.object(probe_probes, '_tls_context', return_value=Mock()), \
                patch.object(probe_probes, 'PrivateHTTPSConnection', return_value=connection):
            status, headers, _ = probe_probes._get('codexchristi.org', '127.0.0.1', '/', Path('/public.crt'), 8443)
        self.assertEqual(status, 302)
        self.assertEqual(set(headers), {'Content-Type', 'Cache-Control'})
        arguments = connection.request.call_args
        self.assertEqual(arguments.args, ('GET', '/'))
        self.assertEqual(arguments.kwargs['headers']['Host'], 'codexchristi.org')
        connection.request.assert_called_once()
        connection.close.assert_called_once()
        reply.read.assert_called_once_with(probe_probes.BODY_LIMIT + 1)
        for path in ('https://unrelated.invalid/secret', '//unrelated.invalid/secret', '/bad\r\nheader'):
            with self.assertRaises(probe_probes.ProbeError):
                probe_probes._get('codexchristi.org', '127.0.0.1', path, Path('/public.crt'), 8443)


# Installation resources

RESOURCES_SCRIPT = Path(__file__).resolve().parents[1] / 'private_install_resources.py'
resources = load_script('private_install_resources', RESOURCES_SCRIPT)
RESOURCES_TOKEN = 'abcdef123456'


class InstallationResourcesFixture:
    def __init__(self, directory):
        self.project = Path(directory).resolve() / 'project'
        self.project.mkdir(mode=0o700)
        (self.project / 'backups').mkdir(mode=0o700)
        self.checkpoint = self.project / 'backups' / ('frontend-private-install-' + RESOURCES_TOKEN)
        self.checkpoint.mkdir(mode=0o700)
        self.catalog = self.project / 'catalog-volume/db/shop/merchizeCatalog.db'
        self.catalog.parent.mkdir(parents=True)
        self.catalog.write_bytes(b'synthetic catalog metadata fixture; never opened as SQLite')
        self.commands = []
        self.networks = {resources.INTERNAL: self.network(resources.INTERNAL, '1' * 64, internal=True)}
        self.volumes = {
            resources.POSTGRES_VOLUME: self.volume(resources.POSTGRES_VOLUME),
            resources.CATALOG_VOLUME: self.volume(resources.CATALOG_VOLUME, catalog=True),
        }
        self.containers = {
            'codex-christi-django': self.container('codex-christi-django', 'a' * 64,
                                                  'codex-christi-backend', 'codex_web'),
            'codex-christi-postgres': self.container('codex-christi-postgres', 'b' * 64,
                                                    'codex-christi-backend', 'codex_db'),
        }
        self.containers['codex-christi-postgres']['mounts'] = [
            {'Type': 'volume', 'Name': resources.POSTGRES_VOLUME,
             'Source': str(self.project / 'postgres-volume'), 'Destination': '/var/lib/postgresql', 'RW': True}]
        self.networks[resources.INTERNAL]['containers'] = {
            item['id']: {'Name': name} for name, item in self.containers.items()}
        self.socket = MagicMock()
        self.probe = self.socket.return_value.__enter__.return_value
        self.ctx = SimpleNamespace(token=RESOURCES_TOKEN, checkpoint=self.checkpoint, checkpointPath=self.checkpoint,
                                   prior_journal={}, docker=self.docker)
        self.fail_ingress_inspect_once = False

    def network(self, name, identifier, *, internal=False):
        return {'id': identifier, 'name': name, 'driver': 'bridge', 'scope': 'local',
                'internal': internal, 'ingress': False, 'custom_options': False, 'containers': {},
                'owner': {'project': None, 'network': None,
                          'installation': None if internal else RESOURCES_TOKEN}}

    def volume(self, name, *, catalog=False):
        project, key = resources.CACHE_VOLUMES.get(name, (None, None))
        return {'name': name, 'driver': 'local', 'scope': 'local', 'custom_options': False,
                'created_at': '2026-11-21T06:23:50Z',
                'mountpoint': str(self.catalog.parents[2] if catalog else self.project / ('volume-' + name)),
                'owner': {'project': project, 'volume': key,
                          'installation': RESOURCES_TOKEN if name in resources.CACHE_VOLUMES else None,
                          'codex_project': 'codex-christi' if catalog else None,
                          'purpose': 'next-data' if catalog else None}}

    def container(self, name, identifier, project, service, *, installation=None):
        backend = project == 'codex-christi-backend'
        return {'id': identifier, 'name': '/' + name, 'image': 'sha256:' + '9' * 64,
                'state': {'running': True, 'paused': False, 'restarting': False,
                          'status': 'running', 'health': 'healthy'},
                'owner': {'project': project, 'service': service, 'installation': installation,
                          'working_directory': str(self.project / 'codex_christi_backend') if backend else '/prepared',
                          'config_files': str(self.project / 'codex_christi_backend/docker-compose.yml') if backend else '/prepared/compose.yml'},
                'port_bindings': {}, 'restart_policy': 'unless-stopped',
                'networks': {resources.INTERNAL: {'NetworkID': '1' * 64,
                                                'EndpointID': identifier, 'Aliases': [name],
                                                'IPAddress': '172.30.0.2'}}, 'mounts': []}

    def by_reference(self, reference):
        for value in self.containers.values():
            if reference in {value['name'].removeprefix('/'), value['id']}:
                return value
        raise RuntimeError('synthetic missing container')

    def docker(self, arguments, *, timeout=30, capture=True):
        self.commands.append(copy.deepcopy(arguments))
        if arguments == ['ps', '-a', '--no-trunc', '--format', '{{.Names}}']:
            return '\n'.join(sorted(self.containers))
        if arguments == ['ps', '-a', '-q', '--no-trunc']:
            return '\n'.join(sorted(value['id'] for value in self.containers.values()))
        if arguments[:5] == ['ps', '-a', '-q', '--no-trunc', '--filter']:
            name = arguments[5].removeprefix('volume=')
            return '\n'.join(sorted(value['id'] for value in self.containers.values()
                                    if any(mount.get('Name') == name for mount in value['mounts'])))
        if arguments[:3] == ['container', 'inspect', '--format']:
            self.assert_safe_template(arguments[3])
            return json.dumps(self.by_reference(arguments[4]))
        if arguments == ['network', 'ls', '--format', '{{.Name}}']:
            return '\n'.join(sorted(self.networks))
        if arguments[:3] == ['network', 'inspect', '--format']:
            if arguments[4] == resources.INGRESS and self.fail_ingress_inspect_once:
                self.fail_ingress_inspect_once = False
                raise RuntimeError('private-native-fixture')
            return json.dumps(self.networks[arguments[4]])
        if arguments == ['volume', 'ls', '--format', '{{.Name}}']:
            return '\n'.join(sorted(self.volumes))
        if arguments[:3] == ['volume', 'inspect', '--format']:
            return json.dumps(self.volumes[arguments[4]])
        if arguments == ['network', 'create', '--driver', 'bridge', '--label',
                          resources.INSTALL_LABEL + '=' + RESOURCES_TOKEN, resources.INGRESS]:
            self.networks[resources.INGRESS] = self.network(resources.INGRESS, '2' * 64)
            return '2' * 64 + '\n'
        if arguments[:2] == ['container', 'stop']:
            if arguments[2:4] != ['--time', '30']:
                raise AssertionError('Unexpected stop arguments')
            value = self.by_reference(arguments[4])
            if value['owner']['project'] == 'codex-christi-backend':
                raise AssertionError('Backend stop forbidden')
            value['state'].update(running=False, paused=False, restarting=False, status='exited')
            return value['id'] + '\n'
        if arguments[:2] == ['container', 'rm']:
            if len(arguments) != 3:
                raise AssertionError('Unexpected remove flags')
            value = self.by_reference(arguments[2])
            if value['owner']['project'] == 'codex-christi-backend':
                raise AssertionError('Backend removal forbidden')
            del self.containers[value['name'].removeprefix('/')]
            for network in self.networks.values():
                network['containers'].pop(value['id'], None)
            return value['id'] + '\n'
        raise AssertionError('Unexpected or mutating Docker call: ' + repr(arguments))

    def assert_safe_template(self, value):
        if '.Config.Env' in value or '.State.Health.Log' in value or '.Config.Cmd' in value:
            raise AssertionError('A metadata template reads private runtime data')

    def enter(self):
        stack = ExitStack()
        stack.enter_context(patch.object(resources, 'PROJECT', self.project))
        stack.enter_context(patch.object(resources, 'BACKEND_DIRECTORY', self.project / 'codex_christi_backend'))
        stack.enter_context(patch.object(resources.socket, 'socket', self.socket))
        original = Path.lstat
        catalog = self.catalog
        def lstat(path, *args, **kwargs):
            info = original(path, *args, **kwargs)
            if path in {catalog, Path(str(catalog) + '-wal'), Path(str(catalog) + '-shm')}:
                return SimpleNamespace(**{name: getattr(info, name) for name in
                                          ('st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ino', 'st_dev')},
                                       st_uid=1000, st_gid=1000)
            return info
        stack.enter_context(patch.object(Path, 'lstat', lstat))
        return stack

    def add_owned_frontend(self):
        self.networks[resources.EGRESS] = self.network(resources.EGRESS, '3' * 64)
        self.networks[resources.EGRESS]['owner'].update(project='codex-christi-frontend', network='frontend-egress')
        for name in resources.CACHE_VOLUMES:
            self.volumes[name] = self.volume(name)
        for digit, (name, owner) in zip(('c', 'd', 'e', 'f'), resources._reserved(self.ctx).items()):
            value = self.container(name, digit * 64, owner['project'], owner['service'], installation=RESOURCES_TOKEN)
            self.containers[name] = value
            if name == 'codex-christi-next':
                value['mounts'] = [{'Type': 'volume', 'Name': resources.CATALOG_VOLUME,
                                    'Source': str(self.catalog.parents[2]), 'Destination': '/app/data', 'RW': True}]
                self.networks[resources.INTERNAL]['containers'][value['id']] = {'Name': name}
                self.networks[resources.EGRESS]['containers'][value['id']] = {'Name': name}


class ResourceTests(unittest.TestCase):
    def test_inventory_is_metadata_only_and_accepts_current_backend_pg_layout(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = InstallationResourcesFixture(directory)
            with fixture.enter(), patch.object(resources.os, 'open') as opened:
                baseline = resources.inventory(fixture.ctx)
            opened.assert_not_called()
            self.assertEqual(baseline['catalog_file']['uid'], 1000)
            self.assertEqual(baseline['catalog_file']['path'], str(fixture.catalog))
            self.assertEqual(set(baseline['backend']), set(resources.BACKEND))
            self.assertEqual(baseline['backend']['codex-christi-postgres']['mounts'][0]['Destination'], '/var/lib/postgresql')
            self.assertTrue(baseline['loopback_8443_available'])
            fixture.probe.bind.assert_called_once_with(('127.0.0.1', 8443))
            self.assertFalse(any(arguments[1] in {'create', 'stop', 'rm'} for arguments in fixture.commands))
            self.assertFalse((fixture.checkpoint / 'resources-journal.json').exists())

    def test_unexpected_backend_or_reserved_resources_stop_without_mutation(self):
        for failure in ('second-postgres', 'reserved-container', 'unknown-network', 'foreign-volume', 'occupied-port'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                fixture = InstallationResourcesFixture(directory)
                if failure == 'second-postgres':
                    extra = copy.deepcopy(fixture.containers['codex-christi-postgres'])
                    extra.update(id='f' * 64, name='/other-postgres')
                    fixture.containers['other-postgres'] = extra
                elif failure == 'reserved-container':
                    fixture.containers['codex-christi-next'] = fixture.container('codex-christi-next', 'c' * 64, 'foreign', 'app')
                elif failure == 'unknown-network':
                    fixture.networks[resources.INGRESS] = fixture.network(resources.INGRESS, '2' * 64)
                elif failure == 'foreign-volume':
                    fixture.volumes['codex-christi-next-image-cache'] = fixture.volume('codex-christi-next-image-cache')
                else:
                    fixture.probe.bind.side_effect = OSError('private-native-fixture')
                with fixture.enter():
                    with self.assertRaises(resources.ResourceError) as error:
                        resources.inventory(fixture.ctx)
                self.assertNotIn('private-native-fixture', str(error.exception))
                self.assertFalse(any(arguments[1] in {'create', 'stop', 'rm'} for arguments in fixture.commands))

    def test_prepare_creates_only_the_ordinary_ingress_and_persists_its_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = InstallationResourcesFixture(directory)
            with fixture.enter():
                baseline = resources.inventory(fixture.ctx)
                journal = resources.prepare_resources(fixture.ctx, baseline)
                resources.assert_backend_unchanged(fixture.ctx, baseline)
            mutations = [args for args in fixture.commands if args[1] in {'create', 'stop', 'rm'}]
            self.assertEqual(mutations, [['network', 'create', '--driver', 'bridge', '--label',
                                          resources.INSTALL_LABEL + '=' + RESOURCES_TOKEN, resources.INGRESS]])
            self.assertFalse(fixture.networks[resources.INGRESS]['internal'])
            self.assertNotIn(resources.EGRESS, fixture.networks)
            self.assertEqual(journal['created_networks'][resources.INGRESS]['id'], '2' * 64)
            self.assertEqual(json.loads((fixture.checkpoint / 'resources-journal.json').read_text()), journal)
            self.assertEqual(set(fixture.volumes), {resources.POSTGRES_VOLUME, resources.CATALOG_VOLUME})

    def test_capture_and_cleanup_remove_only_owned_new_containers_and_retain_storage(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = InstallationResourcesFixture(directory)
            with fixture.enter():
                baseline = resources.inventory(fixture.ctx)
                journal = resources.prepare_resources(fixture.ctx, baseline)
                fixture.add_owned_frontend()
                resources.capture_created(fixture.ctx, journal)
                retained_networks = copy.deepcopy({name: resources._network_identity(detail)
                                                   for name, detail in fixture.networks.items()})
                retained_volumes = copy.deepcopy(fixture.volumes)
                warnings = resources.cleanup(fixture.ctx, journal)
                resources.assert_backend_unchanged(fixture.ctx, baseline)
                self.assertEqual({name: resources._network_identity(detail) for name, detail in fixture.networks.items()}, retained_networks)
            self.assertEqual(warnings, [])
            self.assertEqual(fixture.volumes, retained_volumes)
            self.assertEqual(set(fixture.containers), set(resources.BACKEND))
            self.assertEqual(len(journal['created_containers']), 4)
            self.assertEqual(len(journal['removed_containers']), 4)
            removed = [args[2] for args in fixture.commands if args[:2] == ['container', 'rm']]
            self.assertNotIn('a' * 64, removed)
            self.assertNotIn('b' * 64, removed)
            self.assertFalse(any(args[:2] in (['network', 'rm'], ['volume', 'rm'], ['compose', 'down'])
                                 for args in fixture.commands))

    def test_late_foreign_container_replacement_is_preserved_during_cleanup(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = InstallationResourcesFixture(directory)
            with fixture.enter():
                baseline = resources.inventory(fixture.ctx)
                journal = resources.prepare_resources(fixture.ctx, baseline)
                fixture.add_owned_frontend()
                resources.capture_created(fixture.ctx, journal)
                replacement = fixture.container('codex-christi-next', '8' * 64, 'foreign', 'app')
                fixture.containers['codex-christi-next'] = replacement
                warnings = resources.cleanup(fixture.ctx, journal)
            self.assertTrue(warnings)
            self.assertEqual(fixture.containers['codex-christi-next'], replacement)
            self.assertFalse(any('8' * 64 in args for args in fixture.commands if args[:2] in
                                 (['container', 'stop'], ['container', 'rm'])))

    def test_retry_reuses_only_empty_resources_with_exact_prior_journal_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = InstallationResourcesFixture(directory)
            with fixture.enter():
                baseline = resources.inventory(fixture.ctx)
                journal = resources.prepare_resources(fixture.ctx, baseline)
                fixture.add_owned_frontend()
                resources.capture_created(fixture.ctx, journal)
                self.assertEqual(resources.cleanup(fixture.ctx, journal), [])
                fixture.ctx.prior_journal = copy.deepcopy(journal)
                retry = resources.inventory(fixture.ctx)
                self.assertEqual(retry['networks'][resources.INGRESS]['id'], '2' * 64)
                fixture.networks[resources.INGRESS]['id'] = '7' * 64
                with self.assertRaises(resources.ResourceError):
                    resources.inventory(fixture.ctx)
                fixture.networks[resources.INGRESS]['id'] = '2' * 64
                fixture.volumes['codex-christi-next-image-cache']['created_at'] = '2026-11-22T00:00:00Z'
                with self.assertRaises(resources.ResourceError):
                    resources.inventory(fixture.ctx)

    def test_a_renamed_owned_container_is_preserved_and_not_reported_removed(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = InstallationResourcesFixture(directory)
            with fixture.enter():
                baseline = resources.inventory(fixture.ctx)
                journal = resources.prepare_resources(fixture.ctx, baseline)
                fixture.add_owned_frontend()
                resources.capture_created(fixture.ctx, journal)
                value = fixture.containers.pop('codex-christi-next')
                value['name'] = '/manually-renamed-frontend'
                fixture.containers['manually-renamed-frontend'] = value
                warnings = resources.cleanup(fixture.ctx, journal)
            self.assertTrue(any('changed name' in warning for warning in warnings))
            self.assertIn('manually-renamed-frontend', fixture.containers)
            self.assertNotIn('codex-christi-next', journal['removed_containers'])
            self.assertFalse(any(value['id'] in args for args in fixture.commands
                                 if args[:2] in (['container', 'stop'], ['container', 'rm'])))

    def test_creation_failure_retains_a_journal_and_preserves_the_created_network(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = InstallationResourcesFixture(directory)
            with fixture.enter():
                baseline = resources.inventory(fixture.ctx)
                fixture.fail_ingress_inspect_once = True
                with self.assertRaises(resources.ResourceError) as error:
                    resources.prepare_resources(fixture.ctx, baseline)
                journal = error.exception.journal
                self.assertIsInstance(journal, dict)
                self.assertTrue((fixture.checkpoint / 'resources-journal.json').is_file())
                self.assertEqual(resources.cleanup(fixture.ctx, journal), [])
                self.assertEqual(journal['created_networks'][resources.INGRESS]['id'], '2' * 64)
            self.assertIn(resources.INGRESS, fixture.networks)
            self.assertEqual(set(fixture.containers), set(resources.BACKEND))

    def test_backend_metadata_change_is_detected_without_repair_or_mutation(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = InstallationResourcesFixture(directory)
            with fixture.enter():
                baseline = resources.inventory(fixture.ctx)
                fixture.containers['codex-christi-django']['image'] = 'sha256:' + '8' * 64
                with self.assertRaises(resources.ResourceError):
                    resources.assert_backend_unchanged(fixture.ctx, baseline)
            self.assertFalse(any(args[1] in {'create', 'stop', 'rm'} for args in fixture.commands))


# Installation runtime

# The installer imports these deployment modules by their production names.
with patch.dict(sys.modules):
    for dependency in ('release_archive', 'export_public_build_settings', 'private_install_environment',
                       'private_install_probes', 'private_install_resources'):
        sys.modules[dependency] = load_script(dependency, dependency + '.py')
    runtime = load_script('private_install_runtime', 'private_install_runtime.py')
RUNTIME_TOKEN = 'a' * 12


def fixture_payload():
    metadata = {'token': RUNTIME_TOKEN, 'source_revision': runtime.release_archive.REVISION,
                'node_image': runtime.release_archive.NODE_IMAGE, 'platform': 'linux/amd64',
                'source_package_sha256': '1' * 64, 'source_context_sha256': '2' * 64,
                'public_settings_sha256': '3' * 64,
                'archive': {'filename': 'frontend-release.tar.gz', 'bytes': 123,
                            'sha256': '4' * 64, 'uncompressed_sha256': '5' * 64},
                'images': {role: {'reference': repository + ':prepared-' + RUNTIME_TOKEN,
                                  'id': 'sha256:' + digit * 64, 'platform': 'linux/amd64',
                                  'node_version': '26.13.1'} for role, repository, digit in (
                                      ('runtime', 'codex-christi-next', '6'),
                                      ('checker', 'codex-christi-datastore-check', '7'))}}
    files = {name: (name + '\n').encode() for name in runtime.exporter.MANIFEST_FILES}
    files['edge/config/Caddyfile.private'] = (
        '{\n    auto_https disable_redirects\n}\n(private_forwarding) {\n}\n'
        'https://codexchristi.org {\n    tls internal\n}\n'
        'https://codexchristi.shop {\n    tls internal\n}\n').encode()
    hashes = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
    return {'metadata': metadata,
            'manifest': {'source_revision': metadata['source_revision'], 'node_image': metadata['node_image'],
                         'qualification_sha256': '8' * 64, 'files': hashes},
            'export_metadata': {'environment_sha256': '9' * 64, 'source_environment': 'frontend/.env.production'},
            'portable_images': {role: {'manifest_digest': 'sha256:' + digit * 64,
                                       'config_digest': metadata['images'][role]['id']}
                                for role, digit in (('runtime', 'a'), ('checker', 'b'))},
            'files': {name: {'data': base64.b64encode(data).decode(), 'sha256': hashes[name]}
                      for name, data in files.items()}}


def owner():
    return SimpleNamespace(pw_uid=os.getuid(), pw_gid=os.getgid(), pw_dir=str(runtime.PROJECT))


class DataTests(unittest.TestCase):
    def test_source_format_proof_requires_exact_archived_compose_bytes(self):
        source = b'services:\n  app:\n    env_file: .env.production\n'
        digest = hashlib.sha256(source).hexdigest()
        export_metadata = {'environment_sha256': '9' * 64}
        with patch.object(runtime, 'SOURCE_COMPOSE_SHA256', digest), \
                patch.object(runtime, 'read_file', return_value=source) as read:
            proof = runtime.source_environment_proof(export_metadata)
            read.assert_called_once_with(runtime.ARCHIVE / 'frontend/docker-compose.yml')
            self.assertEqual(proof, {'schema': 1, 'kind': 'compose-env-file', 'format': 'dotenv',
                'source_revision': runtime.release_archive.REVISION,
                'compose_path': 'frontend/docker-compose.yml', 'compose_sha256': digest,
                'service': 'app', 'env_file_path': '.env.production',
                'environment_path': 'frontend/.env.production', 'environment_sha256': '9' * 64})
            read.return_value = source + b'# changed archived consumer\n'
            with self.assertRaises(runtime.InstallError):
                runtime.source_environment_proof(export_metadata)

    def test_source_dotenv_decoder_uses_only_captured_config_and_keeps_values_private(self):
        data = (b"QUOTED='a quoted # value'\nDOLLARS='one$two$$three'\nEMPTY=\n"
                b'CONTROL="line1\\nline2\\t"\n')
        expected = {'QUOTED': 'a quoted # value', 'DOLLARS': 'one$two$$three',
                    'EMPTY': '', 'CONTROL': 'line1\nline2\t'}
        for mode in ('literal', 'dollar-escaped'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                checkpoint, calls = Path(directory).resolve(), []
                log, output = io.BytesIO(), io.StringIO()
                def docker(arguments, **kwargs):
                    calls.append(arguments)
                    self.assertTrue(kwargs['capture'])
                    self.assertEqual(arguments[:3], ['compose', '--project-name', 'codex-christi-source-env-check'])
                    self.assertEqual(arguments[-3:], ['config', '--format', 'json'])
                    self.assertFalse(set(arguments) & {'up', 'run', 'pull', 'create', 'exec'})
                    self.assertEqual(Path(arguments[arguments.index('--env-file') + 1]).read_bytes(), b'')
                    model = json.loads(Path(arguments[arguments.index('-f') + 1]).read_text())
                    self.assertEqual(set(model['services']), {'source-settings'})
                    service = model['services']['source-settings']
                    self.assertEqual(set(service), {'image', 'env_file'})
                    self.assertEqual(service['env_file'][0]['required'], True)
                    saved = Path(service['env_file'][0]['path'])
                    self.assertEqual(saved.read_bytes(), data)
                    self.assertEqual(stat.S_IMODE(saved.stat().st_mode), 0o600)
                    rendered = {key: value.replace('$', '$$') if mode == 'dollar-escaped' else value
                                for key, value in expected.items()}
                    return json.dumps({'services': {'source-settings': {'environment': rendered}}})
                ctx = SimpleNamespace(checkpoint=checkpoint, owner=owner(), metadata=fixture_payload()['metadata'],
                                      docker=docker, log=log)
                with redirect_stdout(output), redirect_stderr(output):
                    actual = runtime.resolve_source_dotenv(ctx, data, mode)
                self.assertEqual(actual, expected)
                self.assertEqual(len(calls), 1)
                self.assertEqual(output.getvalue(), '')
                self.assertEqual(log.getvalue(), b'')

    def test_environment_diagnostic_reads_only_the_bound_source_and_returns_safe_counts(self):
        payload = fixture_payload()
        source = b'SESSION_SECRET=private-diagnostic-fixture\nOTHER_PRIVATE=private-value-fixture\n'
        payload['export_metadata']['environment_sha256'] = hashlib.sha256(source).hexdigest()
        counts = {'status': 'diagnostic-only', 'assignment_count': 2, 'duplicate_assignment_count': 0}
        forbidden = ((runtime, 'Context'), (runtime, 'private_directory'), (runtime, 'write_file'),
                     (runtime, 'write_report'), (runtime, 'stage_files'), (runtime, 'stage_tls'),
                     (runtime, 'checkpoint_catalog'), (runtime.resources, 'inventory'),
                     (runtime.resources, 'prepare_resources'), (runtime.runtime_environment, 'prepare_environment'),
                     (runtime.subprocess, 'Popen'), (runtime.sqlite3, 'connect'), (runtime.os, 'open'))
        output = io.StringIO()
        with ExitStack() as stack:
            spies = [stack.enter_context(patch.object(module, name)) for module, name in forbidden]
            stack.enter_context(patch.object(runtime.os, 'geteuid', return_value=0))
            binding = stack.enter_context(patch.object(runtime, 'validate_preflight_binding'))
            proof = stack.enter_context(patch.object(runtime, 'source_environment_proof', return_value={'format': 'dotenv'}))
            read = stack.enter_context(patch.object(runtime.runtime_environment, '_read_source', return_value=source))
            diagnose = stack.enter_context(patch.object(runtime.runtime_environment, 'diagnose_environment', return_value=counts))
            stack.enter_context(redirect_stdout(output))
            stack.enter_context(redirect_stderr(output))
            result = runtime.diagnose(payload)
            self.assertEqual(result, {'status': 'environment-diagnostic', 'token': RUNTIME_TOKEN,
                                     'source_environment_unchanged': True, 'services_changed': False,
                                     'source_format': 'compose-dotenv', 'source_consumer_verified': True,
                                     'diagnostic': counts})
            binding.assert_called_once_with(payload)
            proof.assert_called_once_with(payload['export_metadata'])
            read.assert_called_once_with(runtime.ARCHIVE / 'frontend/.env.production')
            diagnose.assert_called_once_with(source, runtime.exporter, payload['metadata']['public_settings_sha256'])
            diagnose.reset_mock()
            proof.reset_mock()
            payload['export_metadata']['environment_sha256'] = 'f' * 64
            with self.assertRaises(runtime.InstallError):
                runtime.diagnose(payload)
            diagnose.assert_not_called()
            proof.assert_not_called()
        for spy in spies:
            spy.assert_not_called()
        self.assertNotIn('private-diagnostic-fixture', json.dumps(result) + output.getvalue())
        self.assertNotIn('private-value-fixture', json.dumps(result) + output.getvalue())

    def test_cancellation_handlers_allow_cleanup_and_restore_previous_handlers_on_error(self):
        numbers = (runtime.signal.SIGTERM, runtime.signal.SIGHUP, runtime.signal.SIGINT)
        previous = {number: object() for number in numbers}
        current = dict(previous)
        def install(number, handler):
            old = current[number]
            current[number] = handler
            return old
        with patch.object(runtime.signal, 'signal', side_effect=install):
            with self.assertRaisesRegex(RuntimeError, 'synthetic scope failure'):
                with runtime.cancellation_signals() as keep_cleaning:
                    for number in numbers:
                        with self.assertRaises(runtime.InstallInterrupted):
                            current[number](number, None)
                    keep_cleaning()
                    for number in numbers:
                        self.assertIsNone(current[number](number, None))
                    raise RuntimeError('synthetic scope failure')
        self.assertEqual(current, previous)
        with patch('builtins.print', side_effect=BrokenPipeError('synthetic disconnected terminal')):
            runtime.notice('Cleanup must continue without a terminal.')

    def test_compose_calibration_handles_rendered_dollars_without_weakening_runtime_or_ports(self):
        intended = {'SYNTHETIC_DOLLAR_VALUE': 'one$two$$three', 'APP_REVISION': runtime.exporter.REVISION}
        literal_calibration = {'CODEX_DOLLAR_SENTINEL': '$', 'CODEX_DOUBLE_DOLLAR_SENTINEL': '$$',
                               'CODEX_PLAIN_SENTINEL': 'codex-compose-render-check'}
        for escaped in (False, True):
            with self.subTest(escaped=escaped), tempfile.TemporaryDirectory() as directory:
                checkpoint = Path(directory).resolve()
                rendered = {key: value.replace('$', '$$') if escaped else value
                            for key, value in intended.items()}
                labels = {runtime.LABEL: RUNTIME_TOKEN}
                documents = {
                    'frontend': {'services': {name: {'labels': labels, 'environment': dict(rendered)}
                                              for name in ('app', 'datastore-check')}},
                    'nginx': {'services': {'nginx': {'labels': labels}}},
                    'edge': {'services': {'caddy': {'labels': labels, 'ports': [
                        {'host_ip': '127.0.0.1', 'published': '8443', 'target': 443}]}}},
                }
                calibration_reads = []
                def docker(arguments, **kwargs):
                    calibration_reads.append(arguments)
                    self.assertEqual(arguments[:3], ['compose', '--project-name', 'codex-christi-env-check'])
                    self.assertEqual(arguments[-3:], ['config', '--format', 'json'])
                    calibration = {key: value.replace('$', '$$') if escaped else value
                                   for key, value in literal_calibration.items()}
                    return json.dumps({'services': {'render-check': {'environment': calibration}}})
                def compose(role, arguments, **kwargs):
                    self.assertEqual(arguments, ['--profile', 'verify', 'config', '--format', 'json'])
                    return json.dumps(documents[role])
                ctx = SimpleNamespace(checkpoint=checkpoint, owner=owner(), token=RUNTIME_TOKEN,
                                      metadata=fixture_payload()['metadata'], docker=docker, compose=compose)
                runtime.validate_compose(ctx, intended)
                runtime.runtime_environment.verify_environment(dict(intended), intended)
                doubled = {key: value.replace('$', '$$') for key, value in intended.items()}
                with self.assertRaises(runtime.runtime_environment.EnvironmentError):
                    runtime.runtime_environment.verify_environment(doubled, intended)
                self.assertEqual(documents['frontend']['services']['app']['environment'], rendered)
                documents['frontend']['services']['app']['ports'] = [{'published': '3000', 'target': 3000}]
                with self.assertRaises(runtime.InstallError):
                    runtime.validate_compose(ctx, intended)
                self.assertEqual(len(calibration_reads), 1)
                documents['frontend']['services']['app'].pop('ports')
                documents['edge']['services']['caddy']['ports'][0]['host_ip'] = '0.0.0.0'
                with self.assertRaises(runtime.InstallError):
                    runtime.validate_compose(ctx, intended)

    def test_private_writes_refuse_symlinks_in_existing_parent_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            edge, outside = root / 'edge', root / 'outside'
            edge.mkdir()
            (outside / 'certs').mkdir(parents=True)
            (edge / 'private').symlink_to(outside, target_is_directory=True)
            with self.assertRaises(runtime.InstallError):
                runtime.write_file(edge / 'private/certs/staged.fixture', b'private input fixture', owner())
            self.assertFalse((outside / 'certs/staged.fixture').exists())

    def test_payload_requires_exact_reviewed_files_source_and_checksums(self):
        payload = fixture_payload()
        metadata, files = runtime.validate_payload(payload)
        self.assertEqual(metadata, payload['metadata'])
        self.assertEqual(set(files), runtime.exporter.MANIFEST_FILES)
        changes = (
            lambda value: value['files'].pop('edge/README.md'),
            lambda value: value['files']['frontend/Dockerfile'].update(data=base64.b64encode(b'changed').decode()),
            lambda value: value['manifest']['files'].update({'frontend/Dockerfile': 'f' * 64}),
            lambda value: value['manifest'].update(source_revision='f' * 40),
            lambda value: value['metadata'].update(source_revision='f' * 40),
            lambda value: value['export_metadata'].pop('environment_sha256'),
        )
        for change in changes:
            value = json.loads(json.dumps(payload))
            change(value)
            with self.subTest(change=changes.index(change)), self.assertRaises(
                    (runtime.InstallError, runtime.release_archive.ArchiveError)):
                runtime.validate_payload(value)

    def test_preflight_binding_rejects_changed_files_with_matching_local_hashes(self):
        payload = fixture_payload()
        checkpoint = '/home/codex-christi/backups/frontend-proxy-pass2-preflight-fixture123'
        manifest = json.dumps(payload['manifest']).encode()
        report = json.dumps({'status': 'ready-for-build-preparation'}).encode()
        payload['export_metadata'].update(checkpoint=checkpoint,
            input_manifest_sha256=hashlib.sha256(manifest).hexdigest(),
            report_sha256=hashlib.sha256(report).hexdigest())
        def read(path, *args):
            self.assertEqual(str(path.parent), checkpoint)
            return manifest if path.name == 'input-manifest.json' else report
        with patch.object(runtime, 'read_file', side_effect=read):
            runtime.validate_preflight_binding(payload)
            data = b'changed but internally consistent configuration\n'
            digest = hashlib.sha256(data).hexdigest()
            payload['manifest']['files']['frontend/Dockerfile'] = digest
            payload['files']['frontend/Dockerfile'] = {'data': base64.b64encode(data).decode(), 'sha256': digest}
            runtime.validate_payload(payload)
            with self.assertRaises(runtime.InstallError):
                runtime.validate_preflight_binding(payload)

    def test_staged_files_are_separate_guarded_and_idempotent_without_overwrites(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            ctx = SimpleNamespace(owner=owner(), frontend_dir=root / 'frontend',
                                  nginx_dir=root / 'nginx', edge_dir=root / 'edge')
            _, files = runtime.validate_payload(fixture_payload())
            runtime.stage_files(ctx, files)
            original = (ctx.frontend_dir / 'Dockerfile').stat().st_ino
            runtime.stage_files(ctx, files)
            self.assertEqual((ctx.frontend_dir / 'Dockerfile').stat().st_ino, original)
            preview = (ctx.edge_dir / 'private/Caddyfile.preview').read_text()
            self.assertEqual(preview.count('import private_preview_access'), 2)
            self.assertIn('respond @preview_write 405', preview)
            self.assertIn('respond @preview_operations 404', preview)
            self.assertEqual((ctx.edge_dir / 'config/Caddyfile.private').read_bytes(),
                             files['edge/config/Caddyfile.private'])
            for project in (ctx.frontend_dir, ctx.nginx_dir):
                self.assertTrue({'.env', '.env.*', '.deploy/', 'private/'} <=
                                set((project / '.gitignore').read_text().splitlines()))
            (ctx.frontend_dir / 'Dockerfile').write_bytes(b'owner edit must remain\n')
            with self.assertRaises(runtime.InstallError):
                runtime.stage_files(ctx, files)
            self.assertEqual((ctx.frontend_dir / 'Dockerfile').read_bytes(), b'owner edit must remain\n')

    def test_catalog_checkpoint_preserves_original_database_wal_and_shm(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            checkpoint = root / 'checkpoint'
            checkpoint.mkdir(mode=0o700)
            source = root / 'merchizeCatalog.db'
            with closing(sqlite3.connect(source)) as live:
                live.execute('PRAGMA journal_mode=WAL')
                live.execute('PRAGMA wal_autocheckpoint=0')
                live.executescript('CREATE TABLE Product(id INTEGER PRIMARY KEY);'
                                   'CREATE TABLE Variant(id INTEGER PRIMARY KEY);'
                                   'INSERT INTO Product VALUES(1),(2);'
                                   'INSERT INTO Variant VALUES(1),(2),(3);')
                live.commit()
                paths = [source, source.with_name(source.name + '-wal'), source.with_name(source.name + '-shm')]
                self.assertTrue(all(path.exists() for path in paths))
                before = {path.name: (path.read_bytes(), path.stat().st_mtime_ns) for path in paths}
                ctx = SimpleNamespace(checkpoint=checkpoint, owner=owner())
                result = runtime.checkpoint_catalog(ctx, {'catalog_file': {'path': str(source)}})
                self.assertEqual({path.name: (path.read_bytes(), path.stat().st_mtime_ns) for path in paths}, before)
                backup = Path(result['checkpoint'])
                with closing(sqlite3.connect(backup.as_uri() + '?mode=ro', uri=True)) as copied:
                    self.assertEqual(copied.execute('PRAGMA quick_check').fetchone(), ('ok',))
                    self.assertEqual(copied.execute('SELECT COUNT(*) FROM Product').fetchone(), (2,))
                    self.assertEqual(copied.execute('SELECT COUNT(*) FROM Variant').fetchone(), (3,))
                self.assertEqual(result['counts'], {'Product': 2, 'Variant': 3})
                self.assertEqual(result['sha256'], hashlib.sha256(backup.read_bytes()).hexdigest())
                self.assertEqual(stat.S_IMODE(backup.stat().st_mode), 0o600)

    def test_imported_source_metadata_mismatch_stops_before_image_inspection(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory).resolve()
            metadata = fixture_payload()['metadata']
            imported = project / 'backups' / ('frontend-release-prepared-' + RUNTIME_TOKEN)
            imported.mkdir(parents=True)
            (imported / 'metadata.json').write_text(json.dumps(metadata))
            changed = {**metadata, 'source_package_sha256': 'f' * 64}
            docker = unittest.mock.Mock()
            ctx = SimpleNamespace(token=RUNTIME_TOKEN, metadata=changed, docker=docker)
            with patch.object(runtime, 'PROJECT', project), self.assertRaises(runtime.InstallError):
                runtime.imported_pair(ctx)
            docker.assert_not_called()


class InstallationRuntimeOrchestrationTests(unittest.TestCase):
    def run_fixture(self, directory, mode='success'):
        project = Path(directory).resolve() / 'project'
        (project / 'backups').mkdir(parents=True)
        payload, events, contexts = fixture_payload(), [], []
        metadata, files = runtime.validate_payload(payload)
        checkpoint = project / 'backups' / ('frontend-private-install-' + RUNTIME_TOKEN)
        checkpoint.mkdir(mode=0o700)
        if mode == 'ready-prior':
            (checkpoint / 'installation-report.json').write_text(json.dumps({
                'status': 'ready', 'token': RUNTIME_TOKEN, 'source_package_sha256': metadata['source_package_sha256']}))
        if mode == 'stage-conflict':
            (project / 'codexchristi').mkdir()
            (project / 'codexchristi/Dockerfile').write_bytes(b'foreign owner edit\n')
            (checkpoint / 'resources-journal.json').write_text(json.dumps({
                'token': 'foreign', 'created_containers': {'codex-christi-postgres': {'id': 'f' * 64}}}))
        if mode == 'log-symlink':
            outside = project / 'owner-notes.txt'
            outside.write_bytes(b'owner notes must remain\n')
            (checkpoint / 'installation.log').symlink_to(outside)
        baseline = {'catalog_file': {'path': str(project / 'catalog.db')}}
        journal = {'token': RUNTIME_TOKEN, 'created_containers': {'codex-christi-next': {'id': 'd' * 64}}}
        intended = {'APP_REVISION': metadata['source_revision'], 'SESSION_SECRET': 'private-runtime-fixture'}
        source_proof = {'synthetic-source-format-proof': True}
        class Context(runtime.Context):
            def __init__(self, *args):
                super().__init__(*args)
                self.edge_dir = project / 'edge'
                self.calls = []
                contexts.append(self)
            def compose(self, role, arguments, **kwargs):
                self.calls.append((role, arguments))
                if role == 'frontend' and arguments[-1] == 'app':
                    events.append('next-started' if mode == 'interrupted' else 'next-healthy')
                    self.assert_wait = '--wait' in arguments
                    if mode == 'interrupted':
                        raise runtime.InstallInterrupted()
                elif role == 'frontend':
                    events.append('read-only-checker')
                    if mode == 'checker-failure':
                        raise runtime.InstallError('synthetic checker failure')
                else:
                    events.append(role)
                return ''
            def docker(self, arguments, **kwargs):
                self.calls.append(('docker', arguments))
                if arguments[:4] == ['exec', 'jambo-codex-dev-edge', 'caddy', 'validate']:
                    events.append('caddy-validated')
                    return ''
                if arguments[:2] != ['container', 'inspect'] or arguments[-1] != 'codex-christi-next':
                    raise AssertionError('Unexpected Docker mutation in fixture.')
                return json.dumps([key + '=' + value for key, value in intended.items()])
        def prepare_environment(source, candidate, *args, **kwargs):
            events.append('environment-prepared')
            self.assertIs(kwargs['source_proof'], source_proof)
            self.assertEqual(kwargs['compose_decoder'](b'synthetic source decode'), {'decoded-fixture': True})
            candidate.write_text('SESSION_SECRET=private-runtime-fixture\n')
            return intended, {'keys': sorted(intended)}
        def resolve_source(ctx, data, mode):
            self.assertIn(ctx, contexts)
            self.assertEqual(data, b'synthetic source decode')
            self.assertEqual(mode, 'literal')
            events.append('source-config-decode')
            return {'decoded-fixture': True}
        def cleanup(ctx, value):
            self.assertIs(value, journal)
            self.assertEqual(set(value['created_containers']), {'codex-christi-next'})
            events.append('cleanup-new-preview')
            return []
        output, error, result = io.StringIO(), None, None
        old_umask = os.umask(0o077)
        try:
            with ExitStack() as stack:
                patches = {
                    'PROJECT': project, 'ARCHIVE': project / 'retained-archive', 'Context': Context,
                    'imported_pair': lambda ctx: events.append('imported-images') or metadata['images'],
                    'validate_preflight_binding': lambda payload: events.append('preflight-binding'),
                    'verify_proxy_image': lambda *args: events.append('proxy-image'),
                    'stage_tls': lambda ctx: events.append('tls-staged'),
                    'source_environment_proof': lambda export: events.append('source-format-proof') or source_proof,
                    'compose_rendering_mode': lambda ctx: events.append('rendering-calibrated') or 'literal',
                    'resolve_source_dotenv': resolve_source,
                    'validate_compose': lambda *args: events.append('environment-resolved'),
                    'checkpoint_catalog': lambda *args: events.append('catalog-checkpoint') or {'counts': {}},
                }
                for name, value in patches.items():
                    stack.enter_context(patch.object(runtime, name, value))
                stack.enter_context(patch.object(runtime.os, 'geteuid', return_value=0))
                stack.enter_context(patch.object(runtime.pwd, 'getpwnam', return_value=owner()))
                stack.enter_context(patch.object(runtime.signal, 'signal', return_value=runtime.signal.SIG_DFL))
                if mode == 'interrupted':
                    stack.enter_context(patch.object(runtime.time, 'monotonic', return_value=1000.0))
                stack.enter_context(patch.object(runtime.runtime_environment, 'prepare_environment', side_effect=prepare_environment))
                stack.enter_context(patch.object(runtime.runtime_environment, 'verify_environment',
                                                 side_effect=lambda *args: events.append('running-environment')))
                stack.enter_context(patch.object(runtime.resources, 'inventory',
                                                 side_effect=lambda ctx: events.append('resource-guards') or baseline))
                stack.enter_context(patch.object(runtime.resources, 'prepare_resources',
                                                 side_effect=lambda *args: events.append('prepare-resources') or journal))
                stack.enter_context(patch.object(runtime.resources, 'capture_created',
                                                 side_effect=lambda *args: events.append('capture-created')))
                if mode != 'stage-conflict':
                    stack.enter_context(patch.object(runtime.resources, 'cleanup', side_effect=cleanup))
                stack.enter_context(patch.object(runtime.resources, 'assert_backend_unchanged',
                                                 side_effect=lambda *args: events.append('backend-unchanged')))
                stack.enter_context(patch.object(runtime.probes, 'run_checks',
                                                 side_effect=lambda *args: events.append('full-tls-probes') or {'https': True}))
                stack.enter_context(redirect_stdout(output))
                stack.enter_context(redirect_stderr(output))
                try:
                    result = runtime.run(payload)
                except (runtime.InstallError, runtime.InstallInterrupted, OSError) as failure:
                    error = failure
        finally:
            os.umask(old_umask)
        report_path = checkpoint / 'installation-report.json'
        report = json.loads(report_path.read_text()) if report_path.exists() else {}
        self.assertNotIn('private-runtime-fixture', json.dumps(report) + output.getvalue())
        return SimpleNamespace(result=result, error=error, report=report, project=project,
                               checkpoint=checkpoint, contexts=contexts, events=events)

    def test_services_start_only_after_guards_environment_and_catalog_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            result = self.run_fixture(directory)
            self.assertIsNone(result.error)
            self.assertEqual(result.report['status'], 'ready')
            expected = ['imported-images', 'preflight-binding', 'resource-guards', 'source-format-proof',
                        'rendering-calibrated', 'environment-prepared', 'source-config-decode', 'environment-resolved',
                        'catalog-checkpoint', 'prepare-resources', 'next-healthy', 'read-only-checker',
                        'edge', 'caddy-validated', 'nginx', 'full-tls-probes', 'backend-unchanged']
            self.assertEqual([event for event in result.events if event in expected], expected)
            self.assertTrue(result.contexts[0].assert_wait)
            for name in ('current.env', 'current-compose.yml', 'current-runtime.env'):
                self.assertTrue((result.project / 'codexchristi/.deploy' / name).is_file())

    def test_failure_cleans_only_the_current_preview_journal_and_never_records_ready(self):
        with tempfile.TemporaryDirectory() as directory:
            result = self.run_fixture(directory, 'checker-failure')
            self.assertIsInstance(result.error, runtime.InstallError)
            self.assertEqual(result.report['status'], 'failed')
            self.assertIn('cleanup-new-preview', result.events)
            self.assertNotIn('edge', result.events)
            self.assertNotIn('nginx', result.events)
            self.assertNotIn('full-tls-probes', result.events)
            self.assertFalse((result.project / 'codexchristi/.deploy/current.env').exists())

    def test_interruption_after_frontend_start_cleans_and_persists_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            result = self.run_fixture(directory, 'interrupted')
            self.assertIsInstance(result.error, runtime.InstallInterrupted)
            self.assertEqual(result.report['status'], 'failed')
            self.assertEqual(result.report['error_type'], 'InstallInterrupted')
            self.assertEqual(result.contexts[0].cleanup_deadline, 1180.0)
            self.assertLess(result.events.index('next-started'), result.events.index('cleanup-new-preview'))
            self.assertIn('backend-unchanged', result.events)
            self.assertNotIn('read-only-checker', result.events)
            self.assertNotIn('edge', result.events)
            self.assertFalse((result.project / 'codexchristi/.deploy/current.env').exists())

    def test_staging_error_cannot_use_a_foreign_journal_to_remove_backend_resources(self):
        with tempfile.TemporaryDirectory() as directory:
            result = self.run_fixture(directory, 'stage-conflict')
            self.assertIsInstance(result.error, runtime.InstallError)
            self.assertEqual(result.contexts[0].calls, [])
            self.assertTrue(result.report['cleanup_warnings'])
            self.assertEqual((result.project / 'codexchristi/Dockerfile').read_bytes(), b'foreign owner edit\n')

    def test_ready_prior_receipt_returns_without_service_churn(self):
        with tempfile.TemporaryDirectory() as directory:
            result = self.run_fixture(directory, 'ready-prior')
            self.assertIsNone(result.error)
            self.assertEqual(result.report['status'], 'ready')
            self.assertEqual(result.events, [])
            self.assertEqual(result.contexts[0].calls, [])

    def test_existing_log_symlink_is_rejected_before_service_or_file_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            result = self.run_fixture(directory, 'log-symlink')
            self.assertIsInstance(result.error, (runtime.InstallError, OSError))
            self.assertEqual(result.events, [])
            self.assertEqual(result.contexts[0].calls, [])
            self.assertEqual((result.project / 'owner-notes.txt').read_bytes(), b'owner notes must remain\n')


# Runtime layout

layout_core = cleanup
layout_probes = load_script('layout_probe_fixture', DEPLOYMENT_DIR / 'private_install_probes.py')
with patch.dict(sys.modules, {'private_release_cleanup': layout_core, 'private_install_probes': layout_probes}):
    layout = load_script('private_layout_under_test', DEPLOYMENT_DIR / 'private_layout.py')
REAL_CLEANUP = layout_core.cleanup


class PrivateLayoutTests(unittest.TestCase):
    def fixture(self, directory):
        fixture = ReleaseCleanupTests().fixture(directory)
        fixture.app = fixture.project / 'app'
        fixture.app.mkdir(mode=0o700)
        for name in ('private-runtime-start.lock', 'next-catalog-restore.lock', 'rehearsal-note.txt'):
            path = fixture.app / name
            path.write_bytes(('synthetic ' + name + '\n').encode())
            path.chmod(0o600)
        fixture.hashes = {}
        for index, (directory, _, role) in enumerate(fixture.services.values()):
            ignore = fixture.project / directory / '.gitignore'
            ignore.write_bytes(b'node_modules/\n')
            ignore.chmod(0o644)
            fixture.rows[index]['project'] = layout.PROJECT_NAMES[role]
            fixture.rows[index]['working_directory'] = str(fixture.project / directory)
            fixture.rows[index]['restart_policy'] = 'unless-stopped'
            fixture.hashes[role] = {kind: hashlib.sha256((fixture.checkpoint / filename).read_bytes()).hexdigest()
                for kind, filename in (('env', role + '-deploy.env'), ('override', role + '-override.json'))}
        fixture.owner = SimpleNamespace(pw_uid=os.getuid(), pw_gid=os.getgid(), pw_dir=str(fixture.project))
        return fixture

    @contextmanager
    def environment(self, fixture, *, compare=None, host=None):
        inventory = Mock(side_effect=lambda: json.loads(json.dumps(fixture.rows)))
        compare = compare or Mock()
        host = host or Mock(return_value={'checked_processes': 0, 'checked_links': 0})
        def ready(request, **kwargs):
            return REAL_CLEANUP(request, inspect=inventory, **kwargs)
        def rename(source, destination):
            if os.path.lexists(destination):
                raise layout.LayoutError('Synthetic destination already exists.')
            os.rename(source, destination)
        with ExitStack() as stack:
            for target, name, value in ((layout, 'PROJECT', fixture.project),
                    (layout, 'SOURCE_HASHES', fixture.hashes), (layout_core, 'SERVICES', fixture.services),
                    (layout_core, 'containers', inventory), (layout_core, 'cleanup', ready),
                    (layout.pwd, 'getpwnam', Mock(return_value=fixture.owner)),
                    (layout.os, 'geteuid', Mock(return_value=0)),
                    (layout, 'compare_compose', compare), (layout, 'host_process_check', host),
                    (layout, 'mountpoints', Mock(return_value=set())),
                    (layout, 'fresh_checks', Mock(return_value={'private_https': True})),
                    (layout.subprocess, 'run', Mock(side_effect=AssertionError('No real commands.')))):
                stack.enter_context(patch.object(target, name, value))
            stack.enter_context(patch.object(layout, 'rename_noreplace', side_effect=rename, create=True))
            yield SimpleNamespace(compare=compare, host=host, inventory=inventory)

    def test_copies_are_identical_private_and_repeat_apply_keeps_originals_and_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            originals = {name: (fixture.checkpoint / name).read_bytes()
                         for role in fixture.hashes for name in (role + '-deploy.env', role + '-override.json')}
            app_files = {path.name: path.read_bytes() for path in fixture.app.iterdir()}
            with self.environment(fixture) as mocks:
                result = layout.run(fixture.request)
                self.assertEqual(result['status'], 'standardized')
                self.assertTrue(result['containers_unchanged'])
                self.assertFalse(result['services_changed'])
                self.assertEqual(mocks.compare.call_count, 3)
                self.assertFalse(fixture.app.exists())
                archived = fixture.checkpoint / 'app-rehearsal'
                self.assertEqual({path.name: path.read_bytes() for path in archived.iterdir()}, app_files)
                snapshots = {}
                for directory, _, role in fixture.services.values():
                    root = fixture.project / directory
                    for filename, original in (('.env.preview', role + '-deploy.env'),
                                               ('compose.preview.json', role + '-override.json')):
                        path = root / filename
                        self.assertEqual(path.read_bytes(), originals[original])
                        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                        snapshots[path] = (path.read_bytes(), path.stat().st_mtime_ns)
                    self.assertIn(b'.env.preview', (root / '.gitignore').read_bytes())
                    self.assertIn(b'compose.preview.json', (root / '.gitignore').read_bytes())
                repeated = layout.run(fixture.request)
                self.assertEqual(repeated['status'], 'standardized')
                self.assertFalse(fixture.app.exists())
                self.assertEqual({path: (path.read_bytes(), path.stat().st_mtime_ns) for path in snapshots}, snapshots)
            for name, data in originals.items():
                self.assertEqual((fixture.checkpoint / name).read_bytes(), data)
            self.assertNotIn('private-value-fixture', json.dumps(result))

    def test_conflicting_symlink_and_hardlink_destinations_are_preserved_and_block_archive(self):
        for kind in ('different', 'symlink', 'hardlink'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                fixture = self.fixture(directory)
                target = fixture.project / 'codexchristi/.env.preview'
                foreign = fixture.project / 'owner-file'
                foreign.write_bytes(b'preserve owner fixture\n')
                foreign.chmod(0o600)
                if kind == 'symlink':
                    target.symlink_to(foreign)
                elif kind == 'hardlink':
                    os.link(foreign, target)
                else:
                    target.write_bytes(b'different operating settings\n')
                    target.chmod(0o600)
                before = target.read_bytes()
                with self.environment(fixture), self.assertRaises((layout.LayoutError, layout_core.CleanupError, OSError)):
                    layout.run(fixture.request)
                self.assertEqual(target.read_bytes(), before)
                self.assertEqual(foreign.read_bytes(), b'preserve owner fixture\n')
                self.assertTrue(fixture.app.is_dir())
                self.assertFalse((fixture.checkpoint / 'app-rehearsal').exists())

    def test_compose_model_drift_stops_before_any_probe_or_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            compare = Mock(side_effect=layout.LayoutError('Synthetic Compose drift.'))
            host = Mock()
            with self.environment(fixture, compare=compare, host=host), self.assertRaises(layout.LayoutError):
                layout.run(fixture.request)
            host.assert_not_called()
            self.assertTrue(fixture.app.is_dir())
            self.assertFalse((fixture.checkpoint / 'app-rehearsal').exists())
            journal = json.loads((fixture.checkpoint / 'layout-standardization.json').read_bytes())
            self.assertEqual(journal['status'], 'incomplete')

    def test_compose_comparison_uses_only_config_and_selection_reads_and_detects_drift(self):
        row = {'id': '1' * 64, 'name': '/synthetic-next', 'project': layout.PROJECT_NAMES['frontend']}
        selected = json.dumps([{'ID': row['id'], 'Name': row['name'][1:]}])
        arguments = ('frontend', Path('/synthetic/frontend'), Path('/synthetic/frontend/compose.yml'),
                     Path('/synthetic/old.env'), Path('/synthetic/old.json'),
                     Path('/synthetic/new.env'), Path('/synthetic/new.json'), [row], None)
        with patch.object(layout, 'command', side_effect=['{"services":{"web":{}}}',
                '{"services":{"web":{}}}', '', selected]) as command:
            layout.compare_compose(*arguments)
        for call in command.call_args_list:
            args = call.args[0]
            self.assertFalse({'up', 'create', 'start', 'stop', 'run', 'build', 'pull', 'rm'} & set(args))
            self.assertTrue('config' in args or 'ps' in args)
        with patch.object(layout, 'command', side_effect=['{"services":{}}', '{"services":{"changed":{}}}']) as command:
            with self.assertRaises(layout.LayoutError):
                layout.compare_compose(*arguments)
        self.assertEqual(command.call_count, 2)

    def test_host_usage_or_a_held_legacy_lock_preserves_the_app_tree(self):
        for blocker in ('host-process', 'legacy-lock'):
            with self.subTest(blocker=blocker), tempfile.TemporaryDirectory() as directory:
                fixture = self.fixture(directory)
                host = Mock(side_effect=layout.LayoutError('Synthetic active host reference.')) if blocker == 'host-process' else Mock()
                with ExitStack() as stack:
                    if blocker == 'legacy-lock':
                        held = stack.enter_context((fixture.app / 'private-runtime-start.lock').open('rb'))
                        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    stack.enter_context(self.environment(fixture, host=host))
                    with self.assertRaises(layout.LayoutError):
                        layout.run(fixture.request)
                self.assertTrue(fixture.app.is_dir())
                self.assertFalse((fixture.checkpoint / 'app-rehearsal').exists())

    def test_only_the_exact_disabled_missing_recovery_configuration_can_reference_app(self):
        app = Path('/synthetic/app')
        old = app / 'backend-runtime'
        stale = {'name': '/old-recovery', 'id': 'c' * 64, 'running': False, 'restart_policy': 'no',
                 'files': str(old / 'compose.yaml'), 'working_directory': str(old), 'mounts': []}
        with patch.object(layout, 'STALE', {stale['name']: stale['id']}), \
                patch.object(layout.os.path, 'lexists', return_value=False):
            layout.app_references(app, [stale], [])
            for changes in ({'running': True}, {'restart_policy': 'always'}, {'id': 'd' * 64},
                            {'mounts': [{'Source': str(app)}]}, {'mounts': [{'Source': str(app.parent)}]}):
                with self.subTest(changes=changes), self.assertRaises(layout.LayoutError):
                    layout.app_references(app, [{**stale, **changes}], [])
            with self.assertRaises(layout.LayoutError):
                layout.app_references(app, [stale], [b'mount: /synthetic/app/something'])
        with patch.object(layout, 'STALE', {stale['name']: stale['id']}), \
                patch.object(layout.os.path, 'lexists', return_value=True), self.assertRaises(layout.LayoutError):
            layout.app_references(app, [stale], [])

    def test_process_check_reads_only_synthetic_links_and_blocks_cwd_or_open_files(self):
        for use in ('cwd', 'open-file', 'none'):
            with self.subTest(use=use), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                app, process = root / 'app', root / 'proc/123456789'
                app.mkdir()
                (process / 'fd').mkdir(parents=True)
                (process / 'cwd').symlink_to(app if use == 'cwd' else root, target_is_directory=True)
                if use == 'open-file':
                    (process / 'fd/3').symlink_to(app / 'notes (deleted)')
                with patch.object(layout, 'command', side_effect=AssertionError('No process commands.')):
                    if use == 'none':
                        self.assertEqual(layout.host_process_check(app, root / 'proc')['checked_processes'], 1)
                    else:
                        with self.assertRaises(layout.LayoutError):
                            layout.host_process_check(app, root / 'proc')

    def test_archive_snapshot_refuses_links_git_markers_and_mounted_storage(self):
        for kind in ('symlink', 'hardlink', 'git', 'mount'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                app = root / 'app'
                app.mkdir()
                foreign = root / 'outside-owner-file'
                foreign.write_bytes(b'owner bytes remain outside the rehearsal\n')
                mounted = set()
                if kind == 'symlink':
                    (app / 'linked-file').symlink_to(foreign)
                elif kind == 'hardlink':
                    os.link(foreign, app / 'linked-file')
                elif kind == 'git':
                    (app / '.git').mkdir()
                else:
                    (app / 'mounted-data').mkdir()
                    mounted.add(app / 'mounted-data')
                with patch.object(layout, 'mountpoints', return_value=mounted), self.assertRaises(layout.LayoutError):
                    layout.snapshot_tree(app)
                self.assertEqual(foreign.read_bytes(), b'owner bytes remain outside the rehearsal\n')

    def test_interruption_after_rename_keeps_evidence_and_retry_recovers_without_recreating_app(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            host = Mock(side_effect=[{'checked_processes': 0}, KeyboardInterrupt()])
            with self.environment(fixture, host=host), self.assertRaises(KeyboardInterrupt):
                layout.run(fixture.request)
            archived = fixture.checkpoint / 'app-rehearsal'
            self.assertFalse(fixture.app.exists())
            self.assertTrue(archived.is_dir())
            journal = json.loads((fixture.checkpoint / 'layout-standardization.json').read_bytes())
            self.assertEqual(journal['phase'], 'archive-prepared')
            self.assertEqual(journal['status'], 'incomplete')
            self.assertEqual(journal['error_type'], 'KeyboardInterrupt')
            self.assertIn('app_before', journal)
            with self.environment(fixture):
                result = layout.run(fixture.request)
            self.assertEqual(result['status'], 'standardized')
            self.assertFalse(fixture.app.exists())


class LayoutAuditTests(unittest.TestCase):
    def fixture(self, directory):
        return ReleaseCleanupTests().fixture(directory)

    def invoke(self, fixture):
        inspect = Mock(side_effect=lambda: json.loads(json.dumps(fixture.rows)))
        with patch.object(layout_core, 'SERVICES', fixture.services), \
                patch.object(layout_core.subprocess, 'run', side_effect=AssertionError('No real commands.')):
            result = layout_core.audit_layout({**fixture.request, 'apply': False}, project=fixture.project,
                                        inspect=inspect, owner_uid=os.getuid())
        self.assertEqual(inspect.call_count, 2)
        return result

    def snapshot(self, root):
        result = {}
        for path in [root, *root.rglob('*')]:
            detail = path.lstat()
            data = path.read_bytes() if stat.S_ISREG(detail.st_mode) else None
            result[str(path)] = (detail.st_mode, detail.st_mtime_ns, detail.st_size, data)
        return result

    def test_audit_preserves_files_and_reports_running_and_stopped_app_references(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            app = fixture.project / 'app'
            app.mkdir()
            (app / 'old-compose.yml').write_bytes(b'not read as configuration\n')
            for running in (True, False):
                fixture.rows.append({'id': ('d' if running else 'e') * 64,
                    'name': '/legacy-running' if running else '/legacy-stopped',
                    'running': running, 'token': None, 'restart_policy': 'unless-stopped',
                    'working_directory': str(app / 'old-workspace'),
                    'files': str(app / 'old-compose.yml'),
                    'mounts': [{'Source': str(app / 'old-data')}]})
            base = fixture.project / 'codexchristi/docker-compose.yml'
            base.write_bytes(base.read_bytes() + ('# prior location: ' + str(app)).encode())
            before = self.snapshot(fixture.project)
            result = self.invoke(fixture)
            self.assertEqual(self.snapshot(fixture.project), before)
            references = result['app_container_references']
            self.assertEqual({row['running'] for row in references}, {True, False})
            self.assertEqual({row['kind'] for row in references},
                             {'compose-file', 'compose-working-directory', 'mount'})
            self.assertTrue(result['selected_configuration_mentions_app'])
            self.assertEqual(len(result['containers']), 5)
            self.assertEqual(result['host_process_references'], 'not-checked')
            self.assertEqual(result['app_move_readiness'], 'not-established')
            self.assertFalse(result['files_changed'])
            self.assertFalse(result['services_changed'])
            self.assertEqual(result['status'], 'layout-audited')
            self.assertNotIn('private-value-fixture', json.dumps(result))

    def test_legacy_locks_report_held_and_missing_without_creating_or_changing_them(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            app = fixture.project / 'app'
            app.mkdir()
            lock = app / 'private-runtime-start.lock'
            lock.write_bytes(b'legacy lock fixture\n')
            before = self.snapshot(fixture.project)
            with lock.open('rb') as held:
                fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = self.invoke(fixture)
            self.assertEqual({Path(row['path']).name: row['status'] for row in result['migration_locks']},
                             {'private-runtime-start.lock': 'held', 'next-catalog-restore.lock': 'missing'})
            self.assertEqual(self.snapshot(fixture.project), before)
            self.assertFalse((app / 'next-catalog-restore.lock').exists())
            self.assertEqual(layout_core.migration_lock_status(lock)['status'], 'available')

    def test_directory_inventory_never_follows_links_or_reads_file_contents(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            folder, outside = root / 'inventory', root / 'outside'
            folder.mkdir()
            outside.mkdir()
            (outside / 'large-private-fixture').write_bytes(b'x' * 10000)
            (folder / 'ordinary').write_bytes(b'secret fixture')
            (folder / '.git').write_bytes(b'gitdir: private fixture')
            (folder / 'linked-folder').symlink_to(outside, target_is_directory=True)
            (folder / 'linked-file').symlink_to(outside / 'large-private-fixture')
            budget = {'remaining': 100, 'deadline': float('inf')}
            with patch.object(layout_core, 'small_bytes', side_effect=AssertionError('No content reads.')):
                result = layout_core.directory_summary(folder, budget, include_children=True)
                linked = layout_core.directory_summary(folder / 'linked-folder', budget)
            self.assertTrue(result['complete'])
            self.assertEqual(result['files'], 2)
            self.assertEqual(result['symlinks'], 2)
            self.assertEqual(result['logical_bytes'], len(b'secret fixturegitdir: private fixture'))
            self.assertEqual(result['git_markers'], [{'path': '.git', 'type': 'file'}])
            self.assertEqual(linked['status'], 'redirected-or-nondirectory')
            self.assertFalse(linked['complete'])
            self.assertNotIn('secret fixture', json.dumps(result))
            self.assertNotIn('large-private-fixture', json.dumps(result))

    def test_metadata_walk_respects_entry_time_and_child_listing_limits(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory).resolve()
            for index in range(70):
                (folder / ('file-%02d' % index)).write_bytes(b'x')
            result = layout_core.directory_summary(folder, {'remaining': 2, 'deadline': float('inf')},
                                             include_children=True)
            self.assertFalse(result['complete'])
            self.assertEqual(result['files'], 2)
            expired = layout_core.directory_summary(folder, {'remaining': 100, 'deadline': 0})
            self.assertFalse(expired['complete'])
            self.assertEqual(expired['files'], 0)
            complete = layout_core.directory_summary(folder, {'remaining': 100, 'deadline': float('inf')},
                                               include_children=True)
            self.assertTrue(complete['complete'])
            self.assertEqual(complete['files'], 70)
            self.assertEqual(len(complete['children']), 64)
            self.assertTrue(complete['children_truncated'])

    def test_missing_app_directory_is_reported_without_being_created(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            before = self.snapshot(fixture.project)
            result = self.invoke(fixture)
            app = fixture.project / 'app'
            self.assertIn({'path': str(app), 'status': 'missing', 'complete': True}, result['folders'])
            self.assertEqual(result['migration_locks'], [])
            self.assertEqual(result['app_container_references'], [])
            self.assertEqual(self.snapshot(fixture.project), before)

    def test_audit_rejects_deletion_before_inspecting_or_entering_the_checkpoint(self):
        inspect = Mock()
        with self.assertRaises(layout_core.CleanupError), patch.object(layout_core, 'plain_directory') as plain:
            layout_core.audit_layout({'apply': True}, project=Path('/nonexistent-synthetic-project'), inspect=inspect)
        inspect.assert_not_called()
        plain.assert_not_called()

    def test_wrapper_packages_only_the_selected_read_only_operation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            folder = root / '.deploy/releases' / ('prepared-' + CLEANUP_TOKEN)
            folder.mkdir(parents=True)
            path = folder / 'release.json'
            path.write_text(json.dumps({'status': 'built', 'prepared_token': CLEANUP_TOKEN,
                                        'source_package_sha256': CLEANUP_SOURCE}))
            (folder / 'installation-confirmation.json').write_text(json.dumps({
                'status': 'ready', 'token': CLEANUP_TOKEN, 'source_package_sha256': CLEANUP_SOURCE,
                'checks': {'containers': {name: str(index) * 64
                          for index, name in enumerate(layout_core.SERVICES, 1)}}}))
            with patch.object(layout_core, 'ROOT', root):
                encoded = layout_core.prepare(path, False, True)
                package = json.loads(zlib.decompress(base64.b64decode(encoded)))
                self.assertEqual(package['operation'], 'audit-layout')
                self.assertIs(package['request']['apply'], False)
                with self.assertRaises(layout_core.CleanupError):
                    layout_core.prepare(path, True, True)
                with patch.object(layout_core.sys, 'argv', ['cleanup', str(path), '--audit-layout', '--apply']), \
                        patch.object(layout_core, 'prepare') as prepare, patch('sys.stderr', new=io.StringIO()):
                    with self.assertRaises(SystemExit) as error:
                        layout_core.main()
                self.assertEqual(error.exception.code, 2)
                prepare.assert_not_called()


# Release build

release = load_script('build_private_release', 'build-private-release.py')
build_exporter = load_script('export_public_build_settings', 'export_public_build_settings.py')
BUILD_SOURCE = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
BUILD_NODE = ('node:26.13.1-bookworm-slim@sha256:'
        '5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1')
BUILD_PUBLIC = {
    'NEXT_PUBLIC_SITE_URL': 'https://codexchristi.org/',
    'NEXT_PUBLIC_SHOP_SITE_URL': 'https://codexchristi.shop/',
    'NEXT_PUBLIC_DJANGO_API_BASE_URL': 'https://codexchristi.org/api/v1/',
    'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE': 'sandbox',
    'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID': 'public_sandbox_client_fixture',
    'NEXT_PUBLIC_PAYPAL_LIVE_CLIENT_ID': 'public_live_client_fixture',
    'NEXT_PUBLIC_CART_KEY': 'codex-cart-fixture',
    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_ORG_TOKEN': 'public-org-analytics-fixture',
    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_SHOP_TOKEN': 'public-shop-analytics-fixture',
}


class ExportTests(unittest.TestCase):
    def fixture(self, directory, updates=None, extra_lines=()):
        root = Path(directory).resolve()
        project = root / 'project'
        backups = project / 'backups'
        archive = backups / 'retained-migration'
        (archive / 'frontend').mkdir(parents=True)
        checkpoint = backups / 'frontend-proxy-pass2-preflight-fixture123'
        checkpoint.mkdir(mode=0o700)
        marker = root / 'shell-must-not-run'
        values = {**BUILD_PUBLIC, 'PAYPAL_PAYMENT_MODE': 'sandbox',
                  'PAYPAL_SANDBOX_CLIENT_ID': BUILD_PUBLIC['NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID'],
                  'PAYPAL_LIVE_CLIENT_ID': BUILD_PUBLIC['NEXT_PUBLIC_PAYPAL_LIVE_CLIENT_ID'],
                  'SESSION_SECRET': 'do-not-export-session-fixture',
                  'PAYPAL_SANDBOX_CLIENT_SECRET': 'do-not-export-paypal-fixture',
                  'NEON_ADMIN_OPS_LEDGER_URL': 'postgresql://do-not-export-database-fixture',
                  'NEXT_PUBLIC_MERCHIZE_API_KEY': 'do-not-export-pod-fixture',
                  'NEXT_PUBLIC_USER_PROFILE_DATA_ENCRYPTION_KEY': 'do-not-export-encryption-fixture',
                  'UNUSED_SETTING': '$(touch ' + str(marker) + ')'}
        for key, value in (updates or {}).items():
            if value is None:
                values.pop(key, None)
            else:
                values[key] = value
        lines = [key + '=' + value for key, value in values.items()] + list(extra_lines)
        environment = archive / 'frontend/.env.production'
        environment.write_text('\n'.join(lines) + '\n')
        environment.chmod(0o600)
        info = environment.stat()
        candidate = {'filename': 'frontend/.env.production', 'present': True, 'regular': True,
                     'symlink': False, 'keys': sorted(values),
                     'reviewed_public_keys': sorted(set(values) & set(BUILD_PUBLIC)),
                     'uid': info.st_uid, 'gid': info.st_gid, 'mode': oct(stat.S_IMODE(info.st_mode)),
                     'bytes': info.st_size, 'modified_ns': info.st_mtime_ns,
                     'inode': info.st_ino, 'device': info.st_dev}
        manifest = {'source_revision': BUILD_SOURCE, 'node_image': BUILD_NODE,
                    'qualification_sha256': 'b' * 64,
                    'files': {name: 'a' * 64 for name in build_exporter.MANIFEST_FILES}}
        report = {'scope': 'metadata-only', 'status': 'ready-for-build-preparation',
                  'issues': [], 'checkpoint': str(checkpoint), 'source_revision': BUILD_SOURCE,
                  'node_image': BUILD_NODE, 'qualification_sha256': manifest['qualification_sha256'],
                  'saved_frontend_environment_candidates': [candidate]}
        for name, value in (('report.json', report), ('input-manifest.json', manifest)):
            path = checkpoint / name
            path.write_text(json.dumps(value))
            path.chmod(0o600)
        return project, archive, checkpoint, environment, report, manifest, marker

    def invoke(self, project, archive, checkpoint):
        with patch.object(build_exporter, 'PROJECT', project), patch.object(build_exporter, 'ARCHIVE', archive):
            return build_exporter.export_settings(str(checkpoint))

    def test_only_the_nine_approved_public_names_are_exported_as_data(self):
        with tempfile.TemporaryDirectory() as directory:
            project, archive, checkpoint, environment, _, manifest, marker = self.fixture(directory)
            original = environment.read_bytes()
            output = io.StringIO()
            with redirect_stdout(output), redirect_stderr(output), \
                    patch.object(subprocess, 'run') as command, \
                    patch.object(os, 'system') as shell:
                result = self.invoke(project, archive, checkpoint)
            command.assert_not_called()
            shell.assert_not_called()
            self.assertEqual(output.getvalue(), '')
            self.assertEqual(result['public'], BUILD_PUBLIC)
            self.assertEqual(set(result), {'public', 'metadata'})
            self.assertEqual(result['metadata']['input_manifest'], manifest)
            self.assertEqual(result['metadata']['public_keys'], sorted(BUILD_PUBLIC))
            self.assertEqual(result['metadata']['environment_sha256'], hashlib.sha256(original).hexdigest())
            self.assertNotIn('do-not-export-', json.dumps(result))
            self.assertFalse(marker.exists())
            self.assertEqual(environment.read_bytes(), original)

    def test_simple_quotes_are_decoded_without_changing_approved_url_slashes(self):
        updates = {'NEXT_PUBLIC_SITE_URL': "'" + BUILD_PUBLIC['NEXT_PUBLIC_SITE_URL'] + "'",
                   'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID': json.dumps(BUILD_PUBLIC['NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID']),
                   'PAYPAL_PAYMENT_MODE': "'sandbox'"}
        with tempfile.TemporaryDirectory() as directory:
            project, archive, checkpoint, *_ = self.fixture(directory, updates=updates)
            result = self.invoke(project, archive, checkpoint)
        self.assertEqual(result['public'], BUILD_PUBLIC)
        self.assertEqual(result['public']['NEXT_PUBLIC_DJANGO_API_BASE_URL'],
                         'https://codexchristi.org/api/v1/')

    def test_approved_www_urls_are_preserved_and_http_or_other_hosts_are_refused(self):
        for api in ('https://www.codexchristi.org/api', 'https://www.codexchristi.org/api/v1/'):
            updates = {'NEXT_PUBLIC_SITE_URL': 'https://www.codexchristi.org/',
                       'NEXT_PUBLIC_SHOP_SITE_URL': 'https://www.codexchristi.shop',
                       'NEXT_PUBLIC_DJANGO_API_BASE_URL': api}
            with self.subTest(api=api), tempfile.TemporaryDirectory() as directory:
                project, archive, checkpoint, *_ = self.fixture(directory, updates=updates)
                result = self.invoke(project, archive, checkpoint)
            for key, value in updates.items():
                self.assertEqual(result['public'][key], value)
        for updates in (
                {'NEXT_PUBLIC_SITE_URL': 'http://www.codexchristi.org/'},
                {'NEXT_PUBLIC_SHOP_SITE_URL': 'https://unapproved-fixture.invalid'},
                {'NEXT_PUBLIC_DJANGO_API_BASE_URL': 'https://www.codexchristi.org.unapproved.invalid/api'}):
            with self.subTest(setting=next(iter(updates))), tempfile.TemporaryDirectory() as directory:
                project, archive, checkpoint, *_ = self.fixture(directory, updates=updates)
                with self.assertRaises(build_exporter.ExportError):
                    self.invoke(project, archive, checkpoint)

    def test_inconsistent_payments_urls_or_selected_shell_syntax_are_redacted(self):
        cases = (
            ({'PAYPAL_PAYMENT_MODE': 'live'}, ()),
            ({'PAYPAL_SANDBOX_CLIENT_ID': 'mismatched_private_value_fixture'}, ()),
            ({'NEXT_PUBLIC_SITE_URL': 'https://private-value-fixture.invalid'}, ()),
            ({'NEXT_PUBLIC_CART_KEY': None}, ()),
            ({'NEXT_PUBLIC_CART_KEY': '$(do-not-execute-private-value-fixture)'}, ()),
            ({}, ('NEXT_PUBLIC_SITE_URL=https://codexchristi.org/',)),
        )
        for updates, extra in cases:
            with self.subTest(updates=tuple(updates), duplicate=bool(extra)), \
                    tempfile.TemporaryDirectory() as directory:
                project, archive, checkpoint, *_, marker = self.fixture(directory, updates, extra)
                output = io.StringIO()
                with redirect_stdout(output), redirect_stderr(output):
                    with self.assertRaises(build_exporter.ExportError) as failure:
                        self.invoke(project, archive, checkpoint)
                self.assertNotIn('private-value-fixture', str(failure.exception) + output.getvalue())
                self.assertFalse(marker.exists())

    def test_changed_saved_environment_or_nonready_receipt_is_refused(self):
        for kind in ('environment', 'receipt', 'manifest'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                project, archive, checkpoint, environment, report, manifest, _ = self.fixture(directory)
                if kind == 'environment':
                    environment.write_text(environment.read_text() + 'CHANGED_PRIVATE=do-not-export-fixture\n')
                else:
                    path = checkpoint / ('report.json' if kind == 'receipt' else 'input-manifest.json')
                    value = report if kind == 'receipt' else manifest
                    value['status' if kind == 'receipt' else 'qualification_sha256'] = (
                        'needs-review' if kind == 'receipt' else 'c' * 64)
                    path.write_text(json.dumps(value))
                with self.assertRaises(build_exporter.ExportError):
                    self.invoke(project, archive, checkpoint)

    def test_redirected_source_or_receipt_is_refused_without_reading_its_target(self):
        for kind in ('environment', 'receipt'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                project, archive, checkpoint, environment, *_ = self.fixture(directory)
                path = environment if kind == 'environment' else checkpoint / 'report.json'
                target = Path(directory).resolve() / 'outside-input'
                target.write_bytes(path.read_bytes())
                path.unlink()
                path.symlink_to(target)
                before = target.read_bytes()
                with self.assertRaises(build_exporter.ExportError):
                    self.invoke(project, archive, checkpoint)
                self.assertTrue(path.is_symlink())
                self.assertEqual(target.read_bytes(), before)


class SerializationTests(unittest.TestCase):
    def test_check_mode_does_not_fetch_settings_or_start_a_build(self):
        checkpoint = '/home/codex-christi/backups/frontend-proxy-pass2-preflight-ryzn3e3u'
        with patch.object(release.sys, 'argv', ['build-private-release.py', checkpoint, '--check']), \
                patch.object(release, 'inputs', return_value={}) as inputs, \
                patch.object(release, 'fetch_settings') as fetch, \
                patch.object(release, 'build_release') as build, \
                patch.object(release.subprocess, 'run') as command, redirect_stdout(io.StringIO()):
            release.main()
        inputs.assert_called_once_with()
        fetch.assert_not_called()
        build.assert_not_called()
        command.assert_not_called()

    def test_public_dotenv_serialization_quotes_values_and_contains_no_private_keys(self):
        public = {**BUILD_PUBLIC, 'NEXT_PUBLIC_CART_KEY': 'cart#quoted-fixture'}
        data = release.serialize_public(public)
        self.assertIsInstance(data, bytes)
        decoded = {}
        for line in data.decode().splitlines():
            key, value = line.split('=', 1)
            self.assertTrue(value.startswith("'") and value.endswith("'"))
            decoded[key] = value[1:-1]
        self.assertEqual(decoded, public)
        self.assertNotIn('SESSION_SECRET', data.decode())
        with self.assertRaises((RuntimeError, ValueError)):
            release.serialize_public({**public, 'SESSION_SECRET': 'do-not-serialize-private-fixture'})

    def test_public_values_with_quotes_or_controls_are_rejected(self):
        for value in ("cart'quote", 'cart\nnewline', 'cart\x00null'):
            with self.subTest(value_length=len(value)), self.assertRaises((RuntimeError, ValueError)):
                release.serialize_public({**BUILD_PUBLIC, 'NEXT_PUBLIC_CART_KEY': value})

    def test_checkpoint_argument_is_limited_to_the_private_preflight_directory(self):
        expected = '/home/codex-christi/backups/frontend-proxy-pass2-preflight-ryzn3e3u'
        self.assertEqual(str(release.checkpoint_path(expected)), expected)
        for value in ('relative-checkpoint', '/etc', expected + '/report.json',
                      expected + '/../another', expected + ';unsafe-shell-syntax',
                      expected.replace('codex-christi', 'jambo-finance')):
            with self.subTest(value=value), self.assertRaises((RuntimeError, ValueError)):
                release.checkpoint_path(value)


class ReleaseBuildTests(unittest.TestCase):
    def run_fixture(self, directory, mode='success'):
        root = Path(directory).resolve() / 'frontend'
        root.mkdir()
        overlay_data = {name: ('reviewed:' + name + '\n').encode() for name in release.preparation.OVERLAYS}
        overlay_hashes = {name: hashlib.sha256(data).hexdigest() for name, data in overlay_data.items()}
        manifest = {'source_revision': BUILD_SOURCE, 'node_image': BUILD_NODE, 'qualification_sha256': 'b' * 64,
                    'files': {name: 'a' * 64 for name in build_exporter.MANIFEST_FILES}}
        manifest['files'].update({'frontend/' + name: digest for name, digest in overlay_hashes.items()})
        commands, contexts, jobs, built = [], [], [], {}
        raw_archive = b'synthetic release archive fixture\n' * 4096
        checkpoint = '/home/codex-christi/backups/frontend-proxy-pass2-preflight-ryzn3e3u'
        def snapshot(source, selected):
            source.mkdir(mode=0o700)
            for name, data in overlay_data.items():
                path = source / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            with tarfile.open(source.parent / 'source-context.tar', 'w') as context:
                members = {**overlay_data,
                           'public/media/img/general/Logo-glow-tiny.jpg': b'case-sensitive asset\n',
                           'public/media/img/general/logo-glow-tiny.jpg': b'case-sensitive asset\n'}
                for name, data in members.items():
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    context.addfile(info, io.BytesIO(data))
            return {**overlay_hashes, **({'Dockerfile': 'f' * 64} if mode == 'changed-overlay' else {})}
        def fetch(checkpoint, folder):
            data = {'public': dict(BUILD_PUBLIC), 'metadata': {'checkpoint': checkpoint,
                    'input_manifest': json.loads(json.dumps(manifest)),
                    'source_revision': BUILD_SOURCE, 'node_image': BUILD_NODE,
                    'public_settings_sha256': hashlib.sha256(json.dumps(
                        BUILD_PUBLIC, sort_keys=True, separators=(',', ':')).encode()).hexdigest(),
                    'public_keys': sorted(BUILD_PUBLIC), 'payment_mode_matches': True,
                    'public_client_id_matches': True}}
            if mode == 'changed-manifest':
                data['metadata']['input_manifest']['files']['edge/README.md'] = 'f' * 64
            path = folder / 'public-settings-export.json'
            path.write_text(json.dumps(data))
            path.chmod(0o600)
            return data
        class FakeQualification(release.qa.Qualification):
            def __init__(self, folder):
                super().__init__(folder)
                jobs.append(self)
            def select_local_docker(self):
                self.environment['DOCKER_HOST'] = 'unix:///tmp/synthetic-local.sock'
            def pin(self, tag, repository):
                raise AssertionError('Production builds must pull the qualified digest directly.')
            def run(self, arguments, stage, timeout=120, input_data=None, input_path=None):
                self.stage = stage
                self.steps.append({'stage': stage, 'exit_code': 0})
                commands.append(arguments)
                if arguments[:2] == ['docker', 'pull']:
                    return 'Digest: ' + BUILD_NODE.split('@')[1] + '\n'
                if arguments[:2] == ['docker', 'build']:
                    labels = dict(arguments[index + 1].split('=', 1)
                                  for index, arg in enumerate(arguments) if arg == '--label')
                    reference = arguments[arguments.index('--tag') + 1]
                    built[reference] = labels
                    contexts.append(input_path.read_bytes())
                if arguments[:3] == ['docker', 'image', 'save']:
                    Path(arguments[arguments.index('--output') + 1]).write_bytes(raw_archive)
                return ''
            def inspect(self, kind, reference):
                if reference.startswith('node:'):
                    return {'Id': 'sha256:' + 'd' * 64, 'Os': 'linux', 'Architecture': 'amd64',
                            'RepoDigests': ['node@' + ('sha256:' + 'f' * 64 if mode == 'wrong-pin'
                                                       else BUILD_NODE.split('@')[1])]}
                return {'Id': 'sha256:' + ('1' if 'next:' in reference else '2') * 64,
                        'Os': 'linux', 'Architecture': 'amd64', 'Size': 123456,
                        'Config': {'Labels': {'org.opencontainers.image.revision': BUILD_SOURCE, **built[reference]},
                                   'Env': ['APP_REVISION=' + BUILD_SOURCE, 'NODE_VERSION=26.13.1']}}
            def cleanup(self):
                raise AssertionError('Release artifacts must not enter disposable qualification cleanup.')
        output = io.StringIO()
        failure = None
        with patch.object(release, 'ROOT', root), patch.object(release, 'inputs', return_value=manifest), \
                patch.object(release, 'fetch_settings', side_effect=fetch), \
                patch.object(release.qa, 'source_files', return_value=['verified-baseline-file']) as source_files, \
                patch.object(release.qa, 'snapshot', side_effect=snapshot) as capsule, \
                patch.object(release.qa, 'Qualification', FakeQualification), \
                patch.object(release.subprocess, 'run') as external, \
                redirect_stdout(output), redirect_stderr(output):
            try:
                folder = release.build_release(checkpoint)
            except release.BuildError as error:
                failure = error
                folder = next((root / '.deploy/releases').iterdir())
        external.assert_not_called()
        report = json.loads((folder / 'release.json').read_text())
        return SimpleNamespace(folder=folder, report=report, commands=commands, contexts=contexts,
                               jobs=jobs, output=output.getvalue(), failure=failure,
                               source_files=source_files, capsule=capsule, raw_archive=raw_archive)

    def test_build_preserves_the_matching_release_pair_and_records_exact_artifacts(self):
        with tempfile.TemporaryDirectory() as directory:
            result = self.run_fixture(directory)
            self.assertIsNone(result.failure)
            report = result.report
            self.assertEqual(report['status'], 'built')
            self.assertEqual(report['source_revision'], BUILD_SOURCE)
            self.assertEqual(report['base_source_revision'], BUILD_SOURCE)
            self.assertEqual(report['node_image'], BUILD_NODE)
            self.assertEqual(report['source_kind'], 'deployed-baseline-with-reviewed-deployment-overlays')
            self.assertFalse(report['full_source_is_git_commit'])
            self.assertFalse(report['vps_installed'])
            self.assertEqual(set(report['images']), {'runtime', 'checker'})
            for image in report['images'].values():
                self.assertEqual(image['platform'], 'linux/amd64')
                self.assertEqual(image['node_version'], '26.13.1')
                self.assertRegex(image['id'], r'^sha256:[0-9a-f]{64}$')
            archive = result.folder / report['archive']['filename']
            self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), report['archive']['sha256'])
            with gzip.open(archive, 'rb') as packed:
                self.assertEqual(packed.read(), result.raw_archive)
            self.assertEqual(report['archive']['uncompressed_sha256'], hashlib.sha256(result.raw_archive).hexdigest())
            self.assertEqual((result.folder / 'frontend-release.tar.gz.sha256').read_text(),
                             report['archive']['sha256'] + '  frontend-release.tar.gz\n')
            for name in ('source', 'source-context.tar', 'production-public.env',
                         'public-settings-export.json', 'frontend-release.tar'):
                self.assertFalse((result.folder / name).exists(), name)
            self.assertTrue((result.folder / 'retained-inputs/Dockerfile').is_file())
            self.assertTrue(all(not job.images for job in result.jobs))
            result.source_files.assert_called_once_with()
            self.assertEqual(result.capsule.call_args.args[1], ['verified-baseline-file'])
            self.assertEqual(release.qa.REVISION, BUILD_SOURCE)
            builds = [args for args in result.commands if args[:2] == ['docker', 'build']]
            self.assertEqual(len(builds), 2)
            runtime, checker = builds
            for arguments in builds:
                self.assertEqual(arguments[-1], '-')
                self.assertIn('--load', arguments)
                self.assertEqual(arguments[arguments.index('--platform') + 1], 'linux/amd64')
                self.assertEqual(arguments[arguments.index('--builder') + 1], 'default')
                self.assertEqual(arguments[arguments.index('--file') + 1], 'Dockerfile')
                self.assertIn('NODE_IMAGE=' + BUILD_NODE, arguments)
                self.assertIn('APP_REVISION=' + BUILD_SOURCE, arguments)
                self.assertNotIn(release.qa.LABEL, ' '.join(arguments))
            self.assertEqual(runtime[runtime.index('--no-cache-filter') + 1], 'builder')
            self.assertIn('--secret', runtime)
            self.assertNotIn('--no-cache-filter', checker)
            self.assertNotIn('--secret', checker)
            self.assertEqual(checker[checker.index('--target') + 1], 'datastore-check')
            self.assertEqual(result.contexts[0], result.contexts[1])
            self.assertEqual(hashlib.sha256(result.contexts[0]).hexdigest(), report['source_context_sha256'])
            with tarfile.open(fileobj=io.BytesIO(result.contexts[0]), mode='r:') as context:
                for spelling in ('Logo-glow-tiny.jpg', 'logo-glow-tiny.jpg'):
                    self.assertEqual(context.extractfile('public/media/img/general/' + spelling).read(),
                                     b'case-sensitive asset\n')
            for value in BUILD_PUBLIC.values():
                self.assertNotIn(value, result.output)
            self.assertFalse(any('migrate' in command or 'compose' in command or 'ssh' in command
                                 for command in result.commands))

    def test_changed_manifest_or_overlay_stops_before_any_docker_command(self):
        for mode in ('changed-manifest', 'changed-overlay'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                result = self.run_fixture(directory, mode)
                self.assertIsInstance(result.failure, release.BuildError)
                self.assertEqual(result.report['status'], 'failed')
                self.assertEqual(result.commands, [])
                self.assertFalse((result.folder / 'production-public.env').exists())
                self.assertFalse((result.folder / 'public-settings-export.json').exists())

    def test_changed_node_digest_stops_before_building_release_images(self):
        with tempfile.TemporaryDirectory() as directory:
            result = self.run_fixture(directory, 'wrong-pin')
        self.assertIsInstance(result.failure, release.BuildError)
        self.assertEqual(result.report['status'], 'failed')
        self.assertFalse(any(args[:2] == ['docker', 'build'] for args in result.commands))

    def test_the_exact_qualified_digest_is_pulled_and_inspected(self):
        commands, inspections = [], []
        def run(arguments, *args, **kwargs):
            commands.append(arguments)
            return ''
        def inspect(kind, reference):
            inspections.append((kind, reference))
            return {'Os': 'linux', 'Architecture': 'amd64',
                    'RepoDigests': ['docker.io/library/node@' + BUILD_NODE.split('@')[1]]}
        self.assertEqual(release.pull_qualified_node(SimpleNamespace(run=run, inspect=inspect)), BUILD_NODE)
        self.assertEqual(commands, [['docker', 'pull', '--platform', 'linux/amd64', BUILD_NODE]])
        self.assertEqual(inspections, [('image', BUILD_NODE)])

    def test_failed_release_cleanup_removes_only_label_owned_images_without_force(self):
        owned, foreign = 'frontend:prepared-fixture', 'checker:prepared-fixture'
        token = 'a' * 12
        def inspect(kind, reference):
            return {'Config': {'Labels': {release.RELEASE_LABEL: token if reference == owned else 'b' * 12}}}
        job = SimpleNamespace(inspect=inspect, environment={'DOCKER_HOST': 'unix:///tmp/local-fixture.sock'})
        with patch.object(release.subprocess, 'run', return_value=SimpleNamespace(returncode=0)) as command:
            warnings = release.cleanup_scoped_images(job, {'runtime': owned, 'checker': foreign}, token)
        command.assert_called_once()
        self.assertEqual(command.call_args.args[0], ['docker', 'image', 'rm', owned])
        self.assertNotIn('--force', command.call_args.args[0])
        self.assertNotIn('-f', command.call_args.args[0])
        self.assertEqual(command.call_args.kwargs['env'], job.environment)
        self.assertEqual(len(warnings), 1)

    def test_image_platform_revision_and_source_labels_are_checked_before_use(self):
        token, fingerprint = 'a' * 12, 'b' * 64
        valid = {'Id': 'sha256:' + 'c' * 64, 'Os': 'linux', 'Architecture': 'amd64', 'Size': 123,
                 'Config': {'Labels': {'org.opencontainers.image.revision': BUILD_SOURCE,
                                       release.RELEASE_LABEL: token, release.SOURCE_LABEL: fingerprint},
                            'Env': ['APP_REVISION=' + BUILD_SOURCE, 'NODE_VERSION=26.13.1']}}
        mutations = (
            lambda value: value.update(Architecture='arm64'),
            lambda value: value['Config']['Labels'].update({'org.opencontainers.image.revision': 'f' * 40}),
            lambda value: value['Config']['Labels'].update({release.SOURCE_LABEL: 'f' * 64}),
            lambda value: value['Config']['Labels'].update({release.RELEASE_LABEL: 'f' * 12}),
            lambda value: value['Config'].update(Env=['APP_REVISION=' + BUILD_SOURCE, 'NODE_VERSION=24.0.0']),
        )
        for mutate in mutations:
            value = json.loads(json.dumps(valid))
            mutate(value)
            with self.subTest(metadata=value['Architecture']), self.assertRaises(release.BuildError):
                release.verify_image(SimpleNamespace(inspect=lambda *args: value),
                                     'frontend:prepared-fixture', token, fingerprint)


class ExportTransportTests(unittest.TestCase):
    def test_remote_fetch_removes_its_filtered_file_even_when_output_breaks(self):
        checkpoint = '/home/codex-christi/backups/frontend-proxy-pass2-preflight-ryzn3e3u'
        token = 'a' * 12
        for failed_operation in ('write', 'flush'):
            with self.subTest(failed_operation=failed_operation), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                temporary = root / ('public-build-' + token + '.json')
                temporary.write_bytes(b'{"public":{},"metadata":{}}')
                temporary.chmod(0o600)
                class MappedDirectory:
                    def __str__(self):
                        return checkpoint
                    def is_dir(self):
                        return True
                    def resolve(self):
                        return self
                    def __truediv__(self, name):
                        return root / name
                class BrokenOutput:
                    def write(self, data):
                        if failed_operation == 'write':
                            raise BrokenPipeError('synthetic disconnected output')
                        return len(data)
                    def flush(self):
                        if failed_operation == 'flush':
                            raise BrokenPipeError('synthetic disconnected output')
                original_import = builtins.__import__
                def import_fixture(name, globals=None, locals=None, fromlist=(), level=0):
                    if name == 'pathlib':
                        return SimpleNamespace(Path=lambda value: MappedDirectory())
                    return original_import(name, globals, locals, fromlist, level)
                with patch.object(sys, 'argv', ['fetch-fixture', checkpoint, token, 'fetch']), \
                        patch.object(sys, 'stdout', SimpleNamespace(buffer=BrokenOutput())), \
                        patch.object(builtins, '__import__', side_effect=import_fixture):
                    with self.assertRaises(BrokenPipeError):
                        exec(compile(release.FETCH_EXPORT, '<isolated-filtered-fetch>', 'exec'), {})
                self.assertFalse(temporary.exists())

    def fetch_fixture(self, directory, mode='success'):
        folder = Path(directory).resolve() / ('prepared-' + 'a' * 12)
        folder.mkdir()
        checkpoint = '/home/codex-christi/backups/frontend-proxy-pass2-preflight-ryzn3e3u'
        response = {'public': BUILD_PUBLIC, 'metadata': {'checkpoint': checkpoint}}
        commands = []
        def execute(arguments, terminal, environment, stage, timeout=120, stdout=None, stderr=None):
            commands.append(arguments)
            self.assertEqual(arguments[0], 'ssh')
            self.assertLessEqual(timeout, 120)
            if '-tt' in arguments:
                self.assertIsNone(stdout)
                self.assertIsNone(stderr)
            elif arguments[-1].endswith(' fetch'):
                if mode == 'invalid-json':
                    stdout.write(b'do-not-display-captured-fixture')
                else:
                    stdout.write(json.dumps(response).encode())
                stderr.write(b'do-not-display-ssh-diagnostic-fixture')
                if mode == 'transfer-error':
                    return SimpleNamespace(returncode=1)
            else:
                self.fail('Unexpected SSH fixture operation.')
            return SimpleNamespace(returncode=0)
        terminal, output = io.BytesIO(), io.StringIO()
        result = error = None
        with patch('builtins.open', return_value=terminal), \
                patch.object(release, 'run_interactive_ssh', side_effect=execute), \
                redirect_stdout(output), redirect_stderr(output):
            try:
                result = release.fetch_settings(checkpoint, folder)
            except release.BuildError as failure:
                error = failure
        return result, error, commands, folder, output.getvalue()

    def test_filtered_values_use_two_plain_connections_and_private_capture(self):
        with tempfile.TemporaryDirectory() as directory:
            result, error, commands, folder, output = self.fetch_fixture(directory)
            self.assertIsNone(error)
            self.assertEqual(result['public'], BUILD_PUBLIC)
            captured = folder / 'public-settings-export.json'
            self.assertEqual(stat.S_IMODE(captured.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE((folder / 'public-settings-ssh.log').stat().st_mode), 0o600)
            self.assertEqual(json.loads(captured.read_text())['public'], BUILD_PUBLIC)
            self.assertEqual(len(commands), 2)
            self.assertIn('-tt', commands[0])
            self.assertIn('-T', commands[1])
            for command in commands:
                self.assertEqual(command[command.index('-S') + 1], 'none')
                self.assertIn('ControlMaster=no', command)
                self.assertIn('ControlPersist=no', command)
                self.assertNotIn('BatchMode=yes', command)
                self.assertNotIn('-O', command)
            remote_command = commands[0][-1]
            self.assertLess(remote_command.index('printf'), remote_command.index('sudo -k'))
            self.assertIn('timeout --foreground 20s', remote_command)
            first_print = release.STAGE_EXPORT.index('print(')
            export_call = release.STAGE_EXPORT.index("scope['export_settings']")
            self.assertLess(first_print, export_call)
            self.assertIn('sudo', release.STAGE_EXPORT[:export_call].lower())
            for value in BUILD_PUBLIC.values():
                self.assertNotIn(value, output)
            self.assertNotIn('do-not-display-', output)

    def test_transfer_or_json_failure_does_not_echo_values_or_request_a_cleanup_login(self):
        for mode in ('transfer-error', 'invalid-json'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                _, error, commands, folder, output = self.fetch_fixture(directory, mode)
                self.assertIsInstance(error, release.BuildError)
                self.assertNotIn('do-not-display-', output + str(error))
                for value in BUILD_PUBLIC.values():
                    self.assertNotIn(value, output + str(error))
                self.assertEqual(len(commands), 2)
                self.assertFalse(any('-O' in command or command[-1].endswith(' remove')
                                     for command in commands))
                if mode == 'transfer-error':
                    self.assertTrue((folder / 'transport-cleanup.json').is_file())


class InteractiveAuthenticationTests(unittest.TestCase):
    def process(self, *, never_finishes=False, needs_kill=False):
        class Child:
            returncode = None
            terminated = False
            killed = False
            waits = 0
            def wait(self, timeout=None):
                if self.terminated:
                    if needs_kill and not self.killed:
                        raise subprocess.TimeoutExpired(['ssh-fixture'], timeout)
                    self.returncode = -9 if self.killed else -15
                    return self.returncode
                self.waits += 1
                if never_finishes or self.waits <= 3:
                    raise subprocess.TimeoutExpired(['ssh-fixture'], timeout)
                self.returncode = 0
                return 0
            def terminate(self):
                self.terminated = True
            def kill(self):
                self.killed = True
            def poll(self):
                return self.returncode
        return Child()

    def test_slow_authentication_waits_silently_then_returns_without_exposing_data(self):
        child = self.process()
        ticks = iter(range(0, 1000, 10))
        terminal, output = io.BytesIO(), io.StringIO()
        arguments, environment = ['ssh', '-S', 'none', 'fixture-host'], {'PATH': '/fixture/bin'}
        with patch.object(release.subprocess, 'Popen', return_value=child) as spawn, \
                patch.object(release.time, 'monotonic', side_effect=lambda: next(ticks)), \
                redirect_stdout(output), redirect_stderr(output):
            result = release.run_interactive_ssh(arguments, terminal, environment,
                                                 'Waiting for fixture authentication', timeout=120)
        self.assertEqual(result.returncode, 0)
        self.assertFalse(child.terminated)
        self.assertFalse(child.killed)
        self.assertEqual(output.getvalue(), '')
        self.assertEqual(spawn.call_args.args[0], arguments)
        self.assertIs(spawn.call_args.kwargs['stdin'], terminal)
        self.assertEqual(spawn.call_args.kwargs['env'], environment)
        self.assertFalse(spawn.call_args.kwargs.get('shell', False))

    def test_authentication_timeout_terminates_only_its_child_and_escalates_when_needed(self):
        for needs_kill in (False, True):
            with self.subTest(needs_kill=needs_kill):
                child = self.process(never_finishes=True, needs_kill=needs_kill)
                ticks = iter(range(0, 10000, 200))
                with patch.object(release.subprocess, 'Popen', return_value=child), \
                        patch.object(release.time, 'monotonic', side_effect=lambda: next(ticks)), \
                        redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    with self.assertRaises(release.BuildError):
                        release.run_interactive_ssh(['ssh', 'fixture-host'], io.BytesIO(), {},
                                                    'Fixture authentication', timeout=120)
                self.assertTrue(child.terminated)
                self.assertEqual(child.killed, needs_kill)

    def test_terminal_state_is_restored_after_success_and_after_timeout_cleanup(self):
        for timeout in (False, True):
            with self.subTest(timeout=timeout):
                child = self.process(never_finishes=timeout)
                descriptor = 87  # Synthetic descriptor; every terminal operation is mocked.
                terminal = SimpleNamespace(fileno=lambda: descriptor)
                saved = [101, 202, 303, 404, 505, 606, [b'fixture-control-character']]
                events = []
                original_wait, original_terminate = child.wait, child.terminate
                def wait(*args, **kwargs):
                    events.append('wait')
                    return original_wait(*args, **kwargs)
                def terminate():
                    events.append('terminate')
                    original_terminate()
                def flush(*args):
                    events.append('flush')
                def restore(*args):
                    events.append('restore')
                ticks = iter(range(0, 10000, 200 if timeout else 10))
                with patch.object(release.os, 'isatty', return_value=True), \
                        patch.object(release.termios, 'tcgetattr', return_value=saved) as read_terminal, \
                        patch.object(release.termios, 'tcflush', side_effect=flush) as flush_terminal, \
                        patch.object(release.termios, 'tcsetattr', side_effect=restore) as restore_terminal, \
                        patch.object(child, 'wait', side_effect=wait), \
                        patch.object(child, 'terminate', side_effect=terminate), \
                        patch.object(release.subprocess, 'Popen', return_value=child), \
                        patch.object(release.time, 'monotonic', side_effect=lambda: next(ticks)), \
                        redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    if timeout:
                        with self.assertRaises(release.BuildError):
                            release.run_interactive_ssh(['ssh', 'fixture-host'], terminal, {},
                                                        'Fixture authentication', timeout=120)
                    else:
                        result = release.run_interactive_ssh(['ssh', 'fixture-host'], terminal, {},
                                                              'Fixture authentication', timeout=120)
                        self.assertEqual(result.returncode, 0)
                read_terminal.assert_called_once_with(descriptor)
                restore_terminal.assert_called_once_with(descriptor, release.termios.TCSANOW, saved)
                self.assertEqual(events[-1], 'restore')
                if timeout:
                    self.assertIn('terminate', events)
                    self.assertLess(events.index('terminate'), events.index('flush'))
                    self.assertLess(events.index('flush'), events.index('restore'))
                    flush_terminal.assert_called_once_with(descriptor, release.termios.TCIFLUSH)
                else:
                    self.assertFalse(child.terminated)
                    flush_terminal.assert_not_called()

    def test_binary_archive_stdin_keeps_terminal_recovery_on_the_separate_terminal(self):
        child = self.process()
        descriptor = 87
        terminal = SimpleNamespace(fileno=lambda: descriptor)
        saved = [1, 2, 3, 4, 5, 6, [b'fixture-control-character']]
        ticks = iter(range(0, 1000, 10))
        with tempfile.TemporaryFile('w+b') as archive:
            archive.write(b'\x00\xffbinary archive fixture\n')
            archive.seek(0)
            with patch.object(release.os, 'isatty', return_value=True) as isatty, \
                    patch.object(release.termios, 'tcgetattr', return_value=saved) as read_terminal, \
                    patch.object(release.termios, 'tcsetattr') as restore_terminal, \
                    patch.object(release.subprocess, 'Popen', return_value=child) as spawn, \
                    patch.object(release.time, 'monotonic', side_effect=lambda: next(ticks)), \
                    redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                result = release.run_interactive_ssh(['ssh', '-T', 'fixture-host'], terminal, {},
                                                     'Binary archive transfer', input_stream=archive)
            self.assertEqual(result.returncode, 0)
            self.assertIs(spawn.call_args.kwargs['stdin'], archive)
            isatty.assert_called_once_with(descriptor)
            read_terminal.assert_called_once_with(descriptor)
            restore_terminal.assert_called_once_with(descriptor, release.termios.TCSANOW, saved)


# Release rehearsal

rehearsal_core = load_script('rehearsal_test_cleanup', 'cleanup-private-release.py')
rehearsal_probes = load_script('rehearsal_test_probes', 'private_install_probes.py')
with patch.dict(sys.modules, {'private_release_cleanup': rehearsal_core, 'private_install_probes': rehearsal_probes}):
    rehearsal = load_script('private_release_rehearsal_under_test', 'private_release_rehearsal.py')


OLD_IMAGE = 'sha256:' + '1' * 64
OLD_CHECK = 'sha256:' + '2' * 64
NEW_IMAGE = 'sha256:' + '3' * 64
NEW_CHECK = 'sha256:' + '4' * 64
SAVED_IMAGE = 'sha256:' + '5' * 64
SAVED_CHECK = 'sha256:' + '6' * 64
STOPPED_TOKEN = '903306d893a3'


def values(revision, runtime, checker):
    return {'DEPLOY_REVISION': revision, 'DEPLOY_IMAGE': runtime, 'DATASTORE_CHECK_IMAGE': checker}


def identifiers(data):
    return ''.join(key + '=' + value + '\n' for key, value in data.items()).encode()


def rehearsal_environment():
    return {**{key: 'false' for key in rehearsal.FLAGS},
        'NEXT_PUBLIC_SITE_URL': 'https://codexchristi.org',
        'NEXT_PUBLIC_SHOP_SITE_URL': 'https://codexchristi.shop',
        'NEXT_PUBLIC_DJANGO_API_BASE_URL': 'https://codexchristi.org/api/v1',
        'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE': 'sandbox',
        'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID': 'public-fixture-client',
        'NEXT_PUBLIC_CART_KEY': 'public-fixture-cart',
        'PAYPAL_PAYMENT_MODE': 'sandbox', 'PAYPAL_SANDBOX_CLIENT_ID': 'public-fixture-client',
        'PRIVATE_PASSWORD': 'synthetic-private-value',
        'NEXT_PUBLIC_UNREVIEWED_SECRET': 'synthetic-public-prefix-private-value'}


def model(revision, *, modern=False):
    app_environment = {**rehearsal_environment(), 'APP_REVISION': revision,
                       'MERCHIZE_OFFLINE_CATALOG_DATABASE_URL': 'file:/app/data/db/shop/merchizeCatalog.db'}
    result = {'name': 'codex-christi-frontend', 'services': {
        'app': {'image': OLD_IMAGE, 'environment': app_environment,
                'networks': {'app': {}, 'egress': {}},
                'volumes': [{'source': 'catalog', 'target': '/app/data'}]},
        'datastore-check': {'image': OLD_CHECK, 'environment': rehearsal_environment(), 'profiles': ['verify']}},
        'networks': {'app': {'external': True, 'name': 'codex-christi-network'},
                     'egress': {'name': 'codex-christi-frontend-egress'}},
        'volumes': {'catalog': {'external': True, 'name': 'codex-christi-next-data'}}}
    if modern:
        result['services']['release-settings-check'] = {
            'image': NEW_IMAGE, 'profiles': ['verify'], 'network_mode': 'none', 'read_only': True}
    return result


class SettingsTests(unittest.TestCase):
    def test_release_identifiers_require_exact_unique_names_and_image_ids(self):
        expected = values(rehearsal.BASELINE, OLD_IMAGE, OLD_CHECK)
        self.assertEqual(rehearsal.release_values(identifiers(expected)), expected)
        for data in (identifiers(expected) + b'DEPLOY_IMAGE=' + OLD_IMAGE.encode() + b'\n',
                     b'PRIVATE_PASSWORD=synthetic-private-value\n',
                     identifiers({**expected, 'DEPLOY_IMAGE': 'moving:latest'}),
                     identifiers({**expected, 'DEPLOY_REVISION': 'short'}), b'\xff'):
            with self.subTest(data=data):
                with self.assertRaises(rehearsal.RehearsalError) as caught:
                    rehearsal.release_values(data)
                self.assertNotIn('synthetic-private-value', str(caught.exception))

    def test_only_approved_public_settings_are_selected(self):
        original = rehearsal_environment()
        selected = rehearsal.public_settings(original)
        self.assertEqual(set(selected), set(original) & rehearsal.PUBLIC_KEYS)
        self.assertNotIn('PRIVATE_PASSWORD', selected)
        self.assertNotIn('NEXT_PUBLIC_UNREVIEWED_SECRET', selected)
        self.assertNotIn('synthetic-private-value', json.dumps(selected))
        self.assertEqual(original, rehearsal_environment())

    def test_private_flags_urls_payment_pair_and_controls_are_refused(self):
        changes = [{flag: 'true'} for flag in rehearsal.FLAGS]
        changes += [{'NEXT_PUBLIC_SITE_URL': 'https://unapproved.invalid'},
                    {'PAYPAL_PAYMENT_MODE': 'live'}, {'PAYPAL_SANDBOX_CLIENT_ID': 'different'},
                    {'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID': ''}, {'NEXT_PUBLIC_CART_KEY': ''},
                    {'NEXT_PUBLIC_CART_KEY': 'bad$value'}, {'NEXT_PUBLIC_CART_KEY': 'bad\nvalue'}]
        for change in changes:
            with self.subTest(change=change):
                with self.assertRaises(rehearsal.RehearsalError):
                    rehearsal.public_settings({**rehearsal_environment(), **change})

    def test_public_serialization_is_literal_and_refuses_ambiguous_single_quotes(self):
        selected = rehearsal.public_settings(rehearsal_environment())
        selected['NEXT_PUBLIC_CART_KEY'] = 'cart"with\\literal-backslash'
        result = rehearsal.serialize_public(selected)
        self.assertIn(b"NEXT_PUBLIC_CART_KEY='cart\"with\\literal-backslash'\n", result)
        self.assertNotIn(b'PRIVATE_PASSWORD', result)
        with self.assertRaises(rehearsal.RehearsalError):
            rehearsal.serialize_public({**selected, 'NEXT_PUBLIC_CART_KEY': "ambiguous'quote"})


class ReleaseRehearsalComposeTests(unittest.TestCase):
    def test_only_app_revision_and_isolated_checker_changes_are_allowed(self):
        before = model(rehearsal.BASELINE)
        after = model(rehearsal.REVISION, modern=True)
        saved = copy.deepcopy((before, after))
        rehearsal.compare_models(before, after, rehearsal.REVISION)
        self.assertEqual((before, after), saved)

    def test_existing_settings_topology_or_exposed_port_changes_are_refused(self):
        mutations = [lambda m: m['services']['app'].update(ports=['3000:3000']),
                     lambda m: m['services']['app'].update(image=NEW_IMAGE),
                     lambda m: m['services']['app']['environment'].update(APP_REVISION=rehearsal.BASELINE),
                     lambda m: m['services']['app']['environment'].update(PRIVATE_PASSWORD='changed'),
                     lambda m: m['networks']['app'].update(name='replacement-network'),
                     lambda m: m['volumes']['catalog'].update(name='empty-new-volume'),
                     lambda m: m['services']['release-settings-check'].update(network_mode='host'),
                     lambda m: m['services']['release-settings-check'].update(volumes=['catalog:/app/data'])]
        for mutate in mutations:
            after = model(rehearsal.REVISION, modern=True)
            mutate(after)
            with self.subTest(after=after):
                with self.assertRaises(rehearsal.RehearsalError):
                    rehearsal.compare_models(model(rehearsal.BASELINE), after, rehearsal.REVISION)


class ReleaseRehearsalArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()

    def context(self, members):
        memory = io.BytesIO()
        with tarfile.open(fileobj=memory, mode='w') as archive:
            for member, data in members:
                archive.addfile(member, io.BytesIO(data) if data is not None else None)
        content = memory.getvalue()
        class FixtureContext:
            checkpoint = self.root
            owner = fixture_owner(self.root)
            def git(self, directory, arguments, output=None):
                if arguments != ['archive', '--format=tar', rehearsal.REVISION]:
                    raise AssertionError(arguments)
                output.write(content)
        return FixtureContext()

    @staticmethod
    def file(name, data=b'fixture', mode=0o644):
        member = tarfile.TarInfo(name)
        member.size, member.mode = len(data), mode
        return member, data

    def test_source_files_have_runtime_readable_modes_without_private_inputs(self):
        directory = tarfile.TarInfo('public')
        directory.type = tarfile.DIRTYPE
        source, archive = rehearsal.export_context(self.context([
            (directory, None), self.file('public/image.svg'), self.file('run.sh', b'#!/bin/sh\n', 0o755),
            self.file('.env.example', b'PUBLIC_EXAMPLE=unused\n')]))
        self.assertEqual(stat.S_IMODE((source / 'public').stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE((source / 'public/image.svg').stat().st_mode), 0o644)
        self.assertEqual(stat.S_IMODE((source / 'run.sh').stat().st_mode), 0o755)
        self.assertTrue(archive.is_file())

    def test_private_umask_keeps_source_readable_without_broadening_private_inputs(self):
        original_umask = os.umask(0o077)
        try:
            self.root.chmod(0o700)
            private = self.root / 'private-input.env'
            rehearsal.write(private, b'PRIVATE_FIXTURE=retained\n', fixture_owner(self.root))
            readable = self.root / 'requested-readable.mjs'
            rehearsal.write(readable, b'export const fixture = true;\n', fixture_owner(self.root), mode=0o644)
            self.assertEqual(stat.S_IMODE(readable.stat().st_mode), 0o644)
            # Deliberately omit directory members to exercise implicit parents.
            source, archive = rehearsal.export_context(self.context([
                self.file('scripts/nested/check.mjs', b'export const fixture = true;\n'),
                self.file('scripts/run.sh', b'#!/bin/sh\n', 0o755)]))
            self.assertEqual(stat.S_IMODE(self.root.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(private.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(archive.stat().st_mode), 0o600)
            for path in (source, source / 'scripts', source / 'scripts/nested'):
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o755, str(path))
            self.assertEqual(stat.S_IMODE((source / 'scripts/nested/check.mjs').stat().st_mode), 0o644)
            self.assertEqual(stat.S_IMODE((source / 'scripts/run.sh').stat().st_mode), 0o755)
        finally:
            os.umask(original_umask)

    def test_case_distinct_sources_are_kept_on_a_case_sensitive_filesystem(self):
        probe = write_fixture(self.root / 'case-probe', b'fixture')
        if (self.root / 'CASE-PROBE').exists():
            self.skipTest('Case-distinct extraction requires a case-sensitive filesystem, as on the VPS.')
        probe.unlink()
        source, _ = rehearsal.export_context(self.context([
            self.file('Logo.jpg', b'upper'), self.file('logo.jpg', b'lower')]))
        self.assertEqual((source / 'Logo.jpg').read_bytes(), b'upper')
        self.assertEqual((source / 'logo.jpg').read_bytes(), b'lower')

    def test_traversal_links_duplicate_paths_and_private_environment_are_refused(self):
        for name in ('../outside', '/absolute', '.env.production', 'private.key.pem', '.git/config'):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as temporary:
                original = self.root
                self.root = Path(temporary).resolve()
                try:
                    with self.assertRaises(rehearsal.RehearsalError):
                        rehearsal.export_context(self.context([self.file(name)]))
                finally:
                    self.root = original
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temporary:
                original = self.root
                self.root = Path(temporary).resolve()
                link = tarfile.TarInfo('link')
                link.type, link.linkname = kind, '../outside'
                try:
                    with self.assertRaises(rehearsal.RehearsalError):
                        rehearsal.export_context(self.context([(link, None)]))
                finally:
                    self.root = original
        with self.assertRaises(rehearsal.RehearsalError):
            rehearsal.export_context(self.context([self.file('same'), self.file('same')]))


class ReleaseRehearsalBuildTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.commands = []
        self.secret_seen = None
        self.failure = None
        fixture = self
        class FixtureContext:
            checkpoint = self.root
            owner = fixture_owner(self.root)
            token = '123456abcdef'
            def capture(self, command, **kwargs):
                fixture.commands.append(command)
                if '--format' in command:
                    return subprocess.CompletedProcess(command, 0, b'linux/amd64\n')
                return subprocess.CompletedProcess(command, 1, b'')
            def execute(self, command, stage, timeout):
                fixture.commands.append(command)
                if '--target' in command and command[command.index('--target') + 1] == 'runtime':
                    fixture.secret_seen = (fixture.root / 'public-build.env').read_bytes()
                    if fixture.failure == 'runtime':
                        raise rehearsal.RehearsalError('Synthetic runtime build failure.')
        self.context = FixtureContext()

    def export(self, ctx):
        source = self.root / 'build-context'
        source.mkdir()
        write_fixture(source / 'public/source.js', b'committed fixture')
        archive = write_fixture(self.root / 'source.tar', b'fixture source archive')
        if self.failure == 'export':
            raise rehearsal.RehearsalError('Synthetic archive failure.')
        return source, archive

    def build(self):
        with patch.object(rehearsal, 'export_context', side_effect=self.export), \
             patch.object(rehearsal, 'image', side_effect=lambda ctx, name, runtime=False: NEW_IMAGE if runtime else NEW_CHECK):
            return rehearsal.build(self.context, rehearsal.public_settings(rehearsal_environment()))

    def assert_generated_inputs_removed(self):
        for name in ('build-context', 'source.tar', 'public-build.env'):
            self.assertFalse((self.root / name).exists(), name)

    def test_build_uses_exact_pin_public_only_secret_and_uncached_builder_then_cleans_inputs(self):
        preserved = write_fixture(self.root / 'owner-retained.txt', b'preserved')
        result = self.build()
        self.assertEqual(result['runtime']['id'], NEW_IMAGE)
        self.assertEqual(result['checker']['id'], NEW_CHECK)
        builds = [command for command in self.commands if 'buildx' in command]
        self.assertEqual(len(builds), 2)
        runtime, checker = builds
        self.assertIn('NODE_IMAGE=' + rehearsal.NODE_IMAGE, runtime)
        self.assertIn('APP_REVISION=' + rehearsal.REVISION, runtime)
        self.assertEqual(runtime[runtime.index('--no-cache-filter') + 1], 'builder')
        self.assertEqual(runtime[runtime.index('--platform') + 1], 'linux/amd64')
        self.assertEqual(runtime[runtime.index('--target') + 1], 'runtime')
        self.assertEqual(checker[checker.index('--target') + 1], 'datastore-check')
        self.assertNotIn('--secret', checker)
        self.assertNotIn(b'PRIVATE_PASSWORD', self.secret_seen)
        self.assertNotIn(b'synthetic-private-value', self.secret_seen)
        self.assertTrue(all(line.split(b'=', 1)[0].decode() in rehearsal.PUBLIC_KEYS
                            for line in self.secret_seen.splitlines()))
        self.assertFalse(any(set(command) & {'prune', 'migrate', 'down', 'db', 'volume'} for command in self.commands))
        self.assert_generated_inputs_removed()
        self.assertEqual(preserved.read_bytes(), b'preserved')

    def test_export_and_runtime_failures_remove_only_generated_build_inputs(self):
        for failure in ('export', 'runtime'):
            with self.subTest(failure=failure):
                self.failure = failure
                with self.assertRaises(rehearsal.RehearsalError):
                    self.build()
                self.assert_generated_inputs_removed()

    def test_preexisting_generated_input_is_preserved_before_build(self):
        path = write_fixture(self.root / 'public-build.env', b'owner retained input')
        with patch.object(rehearsal, 'export_context') as export:
            with self.assertRaisesRegex(rehearsal.RehearsalError, 'already exists'):
                rehearsal.build(self.context, rehearsal.public_settings(rehearsal_environment()))
        export.assert_not_called()
        self.assertEqual(path.read_bytes(), b'owner retained input')

    def test_image_identity_platform_revision_owner_and_feature_are_checked(self):
        data = {'Id': NEW_IMAGE, 'Os': 'linux', 'Architecture': 'amd64', 'Config': {
            'Env': ['APP_REVISION=' + rehearsal.REVISION], 'Labels': {
                'org.opencontainers.image.revision': rehearsal.REVISION,
                rehearsal.LABEL: self.context.token, 'org.codex-christi.release-settings': '1'}}}
        def capture(command):
            return subprocess.CompletedProcess(command, 0, json.dumps([data]).encode())
        with patch.object(self.context, 'capture', side_effect=capture):
            self.assertEqual(rehearsal.image(self.context, 'fixture', runtime=True), NEW_IMAGE)
            original = copy.deepcopy(data)
            mutations = [lambda: data.update(Architecture='arm64'),
                         lambda: data['Config']['Labels'].update({rehearsal.LABEL: 'another-owner'}),
                         lambda: data['Config']['Labels'].update({'org.codex-christi.release-settings': '0'}),
                         lambda: data['Config'].update(Env=['APP_REVISION=' + rehearsal.PARENT])]
            for mutate in mutations:
                data.clear()
                data.update(copy.deepcopy(original))
                mutate()
                with self.assertRaises(rehearsal.RehearsalError):
                    rehearsal.image(self.context, 'fixture', runtime=True)


class RetainedReportTests(unittest.TestCase):
    def test_resume_requires_the_exact_verified_stopped_run_and_saved_image_roles(self):
        with tempfile.TemporaryDirectory() as temporary:
            project = Path(temporary).resolve()
            folder = project / 'backups' / ('frontend-release-rehearsal-' + STOPPED_TOKEN)
            folder.mkdir(parents=True)
            baseline = {'status': 'stopped-original-release-ready', 'token': STOPPED_TOKEN,
                        'source_revision': rehearsal.REVISION, 'previous_revision': rehearsal.BASELINE,
                        'checkpoint': str(folder), 'node_image': rehearsal.NODE_IMAGE,
                        'recovery': {'status': 'private-integration-ready', 'source_revision': rehearsal.BASELINE},
                        'images': {'runtime': {'id': SAVED_IMAGE, 'reference': 'codex-christi-next:rehearsal-' + STOPPED_TOKEN},
                                   'checker': {'id': SAVED_CHECK, 'reference': 'codex-christi-datastore-check:rehearsal-' + STOPPED_TOKEN}}}
            path = write_fixture(folder / 'rehearsal-report.json', json.dumps(baseline).encode())
            request = {'token': '123456abcdef', 'resume_token': STOPPED_TOKEN}
            with patch.object(rehearsal, 'PROJECT', project):
                self.assertEqual(rehearsal.retained_rehearsal(request), baseline)
                mutations = [lambda item: item.update(status='stopped-recovery-needs-review'),
                             lambda item: item.update(node_image='moving:latest'),
                             lambda item: item['recovery'].update(source_revision=rehearsal.REVISION),
                             lambda item: item['images']['runtime'].update(reference='unapproved:latest'),
                             lambda item: item['images']['checker'].update(id='not-an-image-id'),
                             lambda item: item['images'].pop('checker')]
                for mutate in mutations:
                    value = copy.deepcopy(baseline)
                    mutate(value)
                    path.write_text(json.dumps(value))
                    with self.subTest(value=value), self.assertRaises(rehearsal.RehearsalError):
                        rehearsal.retained_rehearsal(request)
                path.write_text(json.dumps(baseline))
                for invalid in ({**request, 'resume_token': 'abcdefabcdef'},
                                {**request, 'token': STOPPED_TOKEN}):
                    with self.assertRaises(rehearsal.RehearsalError):
                        rehearsal.retained_rehearsal(invalid)


class PermissionRepairTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.previous = {'images': {
            'runtime': {'id': SAVED_IMAGE, 'reference': 'codex-christi-next:rehearsal-' + STOPPED_TOKEN},
            'checker': {'id': SAVED_CHECK, 'reference': 'codex-christi-datastore-check:rehearsal-' + STOPPED_TOKEN}}}
        self.commands, self.recipes, self.built = [], {}, set()
        self.bad_original = False
        self.bad_derived = None
        fixture = self
        class FixtureContext:
            checkpoint = self.root
            owner = fixture_owner(self.root)
            token = '123456abcdef'
            def capture(self, command, **kwargs):
                fixture.commands.append(command)
                reference = command[-1]
                role = next(role for role, item in fixture.previous['images'].items()
                            if reference in {item['id'], item['reference'], fixture.new_reference(role),
                                             NEW_IMAGE if role == 'runtime' else NEW_CHECK})
                adjusted = reference in {fixture.new_reference(role), NEW_IMAGE if role == 'runtime' else NEW_CHECK}
                if adjusted and role not in fixture.built:
                    return subprocess.CompletedProcess(command, 1, b'')
                data = fixture.metadata(role, adjusted=adjusted)
                return subprocess.CompletedProcess(command, 0, json.dumps([data]).encode())
            def execute(self, command, stage, timeout):
                fixture.commands.append(command)
                role = 'runtime' if ':rehearsal-' in command[command.index('--tag') + 1] and 'next:' in command[command.index('--tag') + 1] else 'checker'
                context = Path(command[-1])
                fixture.recipes[role] = (context / 'Dockerfile').read_text()
                fixture.built.add(role)
        self.context = FixtureContext()

    def new_reference(self, role):
        return 'codex-christi-' + ('next' if role == 'runtime' else 'datastore-check') + ':rehearsal-123456abcdef'

    def metadata(self, role, *, adjusted):
        original = self.previous['images'][role]['id']
        data = {'Id': (NEW_IMAGE if role == 'runtime' else NEW_CHECK) if adjusted else original,
                'Os': 'linux', 'Architecture': 'amd64',
                'RootFS': {'Layers': ['sha256:' + '7' * 64]},
                'Config': {'User': 'node', 'Env': ['APP_REVISION=' + rehearsal.REVISION],
                           'Cmd': ['node', 'server.js'] if role == 'runtime' else ['node', '--import', 'tsx', 'scripts/check-production-datastores.mjs'],
                           'Entrypoint': ['docker-entrypoint.sh'], 'WorkingDir': '/app',
                           'Labels': {'org.opencontainers.image.revision': rehearsal.REVISION,
                                      rehearsal.LABEL: self.context.token if adjusted else STOPPED_TOKEN,
                                      'org.codex-christi.release-settings': '1'}}}
        if adjusted:
            data['RootFS']['Layers'].append('sha256:' + '8' * 64)
            data['Config']['Labels']['org.codex-christi.permissions-from'] = original
            if self.bad_derived == 'user':
                data['Config']['User'] = 'root'
            elif self.bad_derived == 'cmd':
                data['Config']['Cmd'] = ['unreviewed', 'command']
            elif self.bad_derived == 'layers':
                data['RootFS']['Layers'][0] = 'sha256:' + '9' * 64
        elif self.bad_original:
            data['Config']['Labels'][rehearsal.LABEL] = 'abcdefabcdef'
        return data

    def test_permissions_only_images_keep_original_layers_settings_and_nonroot_user(self):
        result = rehearsal.repair_saved_images(self.context, self.previous)
        self.assertEqual(set(result), {'runtime', 'checker'})
        for role, item in result.items():
            self.assertEqual(item['permissions_from'], self.previous['images'][role]['id'])
            self.assertEqual(item['reference'], self.new_reference(role))
            recipe = self.recipes[role]
            self.assertTrue(recipe.startswith('FROM ' + self.previous['images'][role]['reference'] + '\nUSER root\n'))
            self.assertTrue(recipe.endswith('USER node\n'))
            self.assertIn('find /app -type d', recipe)
            self.assertIn('chmod a+rx', recipe)
            self.assertIn('chmod a+r', recipe)
            self.assertNotRegex(recipe, r'\b(?:yarn|npm|next|prisma|apt-get|chown)\s')
            self.assertNotIn('/home/', recipe)
            self.assertFalse((self.root / ('permissions-' + role)).exists())
        builds = [command for command in self.commands if 'buildx' in command]
        self.assertEqual(len(builds), 2)
        for command in builds:
            self.assertIn('--pull=false', command)
            self.assertEqual(command[command.index('--network') + 1], 'none')
            self.assertNotIn('--secret', command)
            self.assertNotIn('--build-arg', command)
            self.assertFalse(set(command) & {'run', 'exec', 'prune', 'migrate', 'down', 'volume'})

    def test_unverified_original_or_changed_application_settings_stop_the_adjustment(self):
        self.bad_original = True
        with self.assertRaises(rehearsal.RehearsalError):
            rehearsal.repair_saved_images(self.context, self.previous)
        self.assertFalse(self.built)
        self.bad_original = False
        for mismatch in ('user', 'cmd', 'layers'):
            with self.subTest(mismatch=mismatch):
                self.bad_derived = mismatch
                self.built.clear()
                with self.assertRaises(rehearsal.RehearsalError):
                    rehearsal.repair_saved_images(self.context, self.previous)
                self.assertFalse((self.root / 'permissions-runtime').exists())


class ReleaseRehearsalRunTests(unittest.TestCase):
    def setUp(self):
        self.original_umask = os.umask(0o022)
        os.umask(self.original_umask)
        self.addCleanup(os.umask, self.original_umask)
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.project = self.root / 'project'
        self.frontend, self.nginx, self.edge = (self.project / name for name in ('frontend', 'nginx', 'edge'))
        self.checkpoint = self.project / 'backups/frontend-release-rehearsal-123456abcdef'
        for directory in (self.frontend, self.nginx, self.edge, self.checkpoint):
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            directory.chmod(0o700)
        self.owner = fixture_owner(self.project)
        self.old = values(rehearsal.BASELINE, OLD_IMAGE, OLD_CHECK)
        self.new = values(rehearsal.REVISION, NEW_IMAGE, NEW_CHECK)
        self.original_runtime = b'PRIVATE_PASSWORD=synthetic-private-value\nAPP_REVISION=' + rehearsal.BASELINE.encode() + b'\n'
        self.saved = {'current.env': identifiers(self.old), 'current-compose.yml': b'old recovery compose\n',
                      'current-runtime.env': self.original_runtime}
        for name, data in self.saved.items():
            write_fixture(self.frontend / '.deploy' / name, data)
        write_fixture(self.frontend / '.env.production', self.original_runtime)
        for directory in (self.frontend, self.nginx, self.edge):
            write_fixture(directory / '.env.preview', b'PREVIEW_FIXTURE=unchanged\n')
            write_fixture(directory / 'compose.preview.json', b'{}\n')
        for directory in (self.nginx, self.edge):
            write_fixture(directory / '.env', b'FIXTURE_IMAGE=pinned\n')
            write_fixture(directory / 'private/certs/certificate.pem', b'fixture public certificate\n')
        write_fixture(self.nginx / 'nginx/production.conf', b'unchanged proxy config\n')
        write_fixture(self.edge / 'config/Caddyfile.private', b'unchanged private edge config\n')
        write_fixture(self.edge / 'private/Caddyfile.preview', b'unchanged active guard\n')
        bundle = b'synthetic local Git bundle'
        write_fixture(self.checkpoint / 'frontend-revision-env.bundle', bundle)
        self.request = {'schema': 1, 'operation': 'private-release-rehearsal', 'token': '123456abcdef',
                        'revision': rehearsal.REVISION, 'parent': rehearsal.PARENT,
                        'adoption_token': rehearsal.ADOPTION, 'bundle_bytes': len(bundle),
                        'bundle_sha256': rehearsal.sha(bundle)}
        self.repos = {'frontend': (self.frontend, rehearsal.PARENT, 'review/leaseweb'),
                      'nginx': (self.nginx, rehearsal.REPOSITORIES['nginx'][1], 'review/leaseweb'),
                      'edge': (self.edge, rehearsal.REPOSITORIES['edge'][1], 'main')}
        self.rows = [{'name': '/' + name, 'id': str(index) * 64, 'running': True,
                      'mounts': [{'Name': name + '-fixture-volume'}]}
                     for index, name in enumerate(('codex-christi-next', 'codex-christi-nginx',
                         'jambo-codex-dev-edge', 'codex-christi-django', 'codex-christi-postgres'), 1)]
        self.adoption = {'status': 'adopted', 'adoption_token': rehearsal.ADOPTION,
                         'repositories': {role: {'revision': data[1]} for role, data in self.repos.items()},
                         'checks_after': {'containers': {row['name'][1:]: row['id'] for row in self.rows[:3]}}}
        self.adoption_file = write_fixture(self.project / 'backups' / ('repository-adoption-' + rehearsal.ADOPTION)
                                   / 'adoption-report.json', json.dumps(self.adoption).encode())
        self.state = {'head': rehearsal.PARENT, 'values': self.old.copy(), 'dirty': False,
                      'calls': [], 'probes': [], 'builds': 0, 'build_failure': False,
                      'fail_forward_probe': False, 'probe_failure_used': False, 'wrong_flags': False,
                      'git_calls': [], 'repairs': 0, 'repair_failure': False}
        fixture = self
        class FixtureContext:
            def __init__(self, request, checkpoint, fixture_owner):
                self.request, self.checkpoint, self.owner = request, checkpoint, fixture_owner
                self.frontend_dir, self.nginx_dir, self.edge_dir = fixture.frontend, fixture.nginx, fixture.edge
                self.environment = {}
                self.first_checkpoint = None
                self.token = request['token']
                fixture.context = self
            def git(self, directory, arguments, output=None):
                role = next(role for role, row in fixture.repos.items() if row[0] == directory)
                fixture.state['git_calls'].append((role, arguments.copy()))
                if arguments == ['rev-parse', 'HEAD']:
                    return (fixture.state['head'] if role == 'frontend' else fixture.repos[role][1]).encode()
                if arguments == ['symbolic-ref', '--short', 'HEAD']:
                    return fixture.repos[role][2].encode()
                if arguments[:1] == ['status']:
                    return b' M owner-edit\n' if fixture.state['dirty'] else b''
                if arguments == ['rev-parse', rehearsal.REVISION + '^']:
                    return rehearsal.PARENT.encode()
                if arguments[:2] == ['diff', '--name-only']:
                    return b'docker-compose.yml\nscripts/tests/test_frontend_release.py\n'
                if arguments[:1] in (['bundle'], ['fetch']):
                    return b''
                if arguments == ['merge', '--ff-only', '--no-edit', rehearsal.REVISION]:
                    fixture.state['head'] = rehearsal.REVISION
                    return b''
                raise AssertionError(arguments)
            def capture(self, command, **kwargs):
                if command[-1] == 'codex-christi-next' and '{{.Image}}' in command:
                    return subprocess.CompletedProcess(command, 0, (fixture.state['values']['DEPLOY_IMAGE'] + '\n').encode())
                if command[-1] == 'codex-christi-next' and '{{.Image}} {{.State.Status}} {{.State.Health.Status}}' in command:
                    return subprocess.CompletedProcess(command, 0,
                        (fixture.state['values']['DEPLOY_IMAGE'] + ' running '
                         + fixture.state.get('actual_health', 'healthy') + '\n').encode())
                raise AssertionError(command)
            def execute(self, command, stage, timeout, *, output_path, extra_environment, inherited):
                fixture.assertTrue(inherited)
                fixture.assertEqual(extra_environment['DEPLOYMENT_LOCK_FD'], '9')
                fixture.assertEqual(extra_environment['GIT_CONFIG_COUNT'], '1')
                fixture.assertEqual(extra_environment['GIT_CONFIG_KEY_0'], 'safe.directory')
                fixture.assertEqual(extra_environment['GIT_CONFIG_VALUE_0'], str(fixture.frontend))
                fixture.assertNotEqual(extra_environment['GIT_CONFIG_VALUE_0'], '*')
                phase = output_path.name.removesuffix('-command.log')
                call = {'phase': phase, 'command': command, 'environment': extra_environment.copy()}
                fixture.state['calls'].append(call)
                number = len(fixture.state['calls'])
                checkpoint = fixture.frontend / '.deploy/checkpoints' / ('release-' + str(number).zfill(8))
                checkpoint.mkdir(parents=True)
                for destination, original in (('previous.env', 'current.env'), ('docker-compose.yml', 'current-compose.yml'),
                                               ('previous-runtime.env', 'current-runtime.env')):
                    write_fixture(checkpoint / destination, (fixture.frontend / '.deploy' / original).read_bytes())
                selected = {key: extra_environment[key] for key in fixture.old}
                fixture.state['values'] = selected
                fixture.state['actual_health'] = 'healthy'
                write_fixture(fixture.frontend / '.deploy/current.env', identifiers(selected))
                if '--rollback' in command:
                    rollback = Path(command[-1])
                    compose_data = (rollback / 'docker-compose.yml').read_bytes()
                    runtime_data = (rollback / 'previous-runtime.env').read_bytes()
                else:
                    compose_data, runtime_data = b'new selected compose\n', fixture.original_runtime
                write_fixture(fixture.frontend / '.deploy/current-compose.yml', compose_data)
                write_fixture(fixture.frontend / '.deploy/current-runtime.env', runtime_data)
                fixture.rows[0]['id'] = str(number + 5) * 64
                write_fixture(output_path, ('Private deployment checkpoint=' + str(checkpoint) + '\n').encode())
        self.FixtureContext = FixtureContext

    def compose(self, ctx, selected, *, filename=None):
        result = model(selected['DEPLOY_REVISION'], modern=filename is None)
        if self.state['wrong_flags']:
            result['services']['app']['environment'][rehearsal.FLAGS[0]] = 'true'
        return result

    def build(self, ctx, settings):
        self.state['builds'] += 1
        self.assertNotIn('PRIVATE_PASSWORD', settings)
        if self.state['build_failure']:
            raise rehearsal.RehearsalError('Synthetic build failure.')
        return {'runtime': {'reference': 'fixture-runtime', 'id': NEW_IMAGE},
                'checker': {'reference': 'fixture-checker', 'id': NEW_CHECK}}

    def repair(self, ctx, previous_report):
        self.state['repairs'] += 1
        self.assertEqual(previous_report['token'], STOPPED_TOKEN)
        self.assertEqual(previous_report['images']['runtime']['id'], SAVED_IMAGE)
        if self.state['repair_failure']:
            raise rehearsal.RehearsalError('Synthetic permission repair failure.')
        return {'runtime': {'reference': 'fixture-repaired-runtime', 'id': NEW_IMAGE},
                'checker': {'reference': 'fixture-repaired-checker', 'id': NEW_CHECK}}

    def prepare_resume(self):
        self.request.update(operation='private-release-rehearsal-resume', resume_token=STOPPED_TOKEN)
        self.state['head'] = rehearsal.REVISION
        directory = self.project / 'backups' / ('frontend-release-rehearsal-' + STOPPED_TOKEN)
        directory.mkdir(mode=0o700)
        report = {'status': 'stopped-original-release-ready', 'token': STOPPED_TOKEN,
                  'checkpoint': str(directory), 'source_revision': rehearsal.REVISION,
                  'previous_revision': rehearsal.BASELINE, 'node_image': rehearsal.NODE_IMAGE,
                  'backend_changed': False, 'proxy_containers_replaced': False,
                  'public_traffic_changed': False, 'database_migrations_run': False,
                  'github_credentials_used': False,
                  'images': {
                      'runtime': {'reference': 'codex-christi-next:rehearsal-' + STOPPED_TOKEN,
                                  'id': SAVED_IMAGE},
                      'checker': {'reference': 'codex-christi-datastore-check:rehearsal-' + STOPPED_TOKEN,
                                  'id': SAVED_CHECK}},
                  'phases': {'baseline': {'status': 'private-integration-ready',
                                         'source_revision': rehearsal.BASELINE,
                                         'containers': self.adoption['checks_after']['containers']}},
                  'recovery': {'status': 'private-integration-ready',
                               'source_revision': rehearsal.BASELINE}}
        path = write_fixture(directory / 'rehearsal-report.json', json.dumps(report).encode())
        return path, report

    def probe(self, ctx, revision):
        self.state['probes'].append(revision)
        if self.state['fail_forward_probe'] and revision == rehearsal.REVISION and not self.state['probe_failure_used']:
            self.state['probe_failure_used'] = True
            if self.state.get('old_manifest_on_failure'):
                write_fixture(self.frontend / '.deploy/current.env', identifiers(self.old))
                if self.state.get('unhealthy_old_image_on_failure'):
                    self.state['values'] = self.old.copy()
                    self.state['actual_health'] = 'unhealthy'
            raise rehearsal.probes.ProbeError('Synthetic private HTTPS failure.')
        self.assertEqual(self.state['values']['DEPLOY_REVISION'], revision)
        return {'status': 'private-integration-ready', 'source_revision': revision}

    def run_fixture(self):
        with ExitStack() as stack:
            for name, value in (('PROJECT', self.project), ('FRONTEND', self.frontend), ('NGINX', self.nginx),
                                ('EDGE', self.edge), ('REPOSITORIES', self.repos), ('Context', self.FixtureContext)):
                stack.enter_context(patch.object(rehearsal, name, value))
            stack.enter_context(patch.object(rehearsal.os, 'geteuid', return_value=0))
            stack.enter_context(patch.object(rehearsal.os, 'uname', return_value=SimpleNamespace(sysname='Linux', machine='x86_64')))
            stack.enter_context(patch.object(rehearsal.pwd, 'getpwnam', return_value=self.owner))
            stack.enter_context(patch.object(rehearsal, 'deployment_lock', side_effect=lambda _: nullcontext(9)))
            stack.enter_context(patch.object(rehearsal, 'cancellation', side_effect=nullcontext))
            stack.enter_context(patch.object(rehearsal.core, 'release_lock', side_effect=lambda *_: nullcontext()))
            stack.enter_context(patch.object(rehearsal.core, 'containers', side_effect=lambda: copy.deepcopy(self.rows)))
            stack.enter_context(patch.object(rehearsal, 'compose', side_effect=self.compose))
            stack.enter_context(patch.object(rehearsal, 'build', side_effect=self.build))
            stack.enter_context(patch.object(rehearsal, 'repair_saved_images', side_effect=self.repair, create=True))
            stack.enter_context(patch.object(rehearsal.probes, 'run_checks', side_effect=self.probe))
            stack.enter_context(redirect_stdout(io.StringIO()))
            return rehearsal.run(self.request, self.checkpoint)

    def receipt(self):
        return json.loads((self.checkpoint / 'rehearsal-report.json').read_bytes())

    def private_snapshot(self):
        return {path: (path.read_bytes(), path.stat().st_ino) for path in (
            self.frontend / '.env.production', self.nginx / '.env', self.edge / '.env',
            self.edge / 'private/Caddyfile.preview')}

    def test_success_runs_forward_then_first_checkpoint_rollback_then_redeploy(self):
        private = self.private_snapshot()
        other = copy.deepcopy(self.rows[1:])
        result = self.run_fixture()
        self.assertEqual(result['status'], 'rehearsed')
        self.assertEqual([call['phase'] for call in self.state['calls']], ['forward', 'rollback', 'redeploy'])
        first = self.frontend / '.deploy/checkpoints/release-00000001'
        self.assertEqual(self.state['calls'][1]['command'][-2:], ['--rollback', str(first)])
        self.assertEqual(result['private_recovery_checkpoint'], str(first))
        for saved, original in (('previous.env', 'current.env'), ('docker-compose.yml', 'current-compose.yml'),
                                 ('previous-runtime.env', 'current-runtime.env')):
            self.assertEqual((first / saved).read_bytes(), self.saved[original])
        self.assertEqual(self.private_snapshot(), private)
        self.assertEqual(self.rows[1:], other)
        self.assertEqual(self.state['values'], self.new)
        self.assertEqual(self.state['probes'], [rehearsal.BASELINE, rehearsal.REVISION, rehearsal.BASELINE, rehearsal.REVISION])
        self.assertNotIn('synthetic-private-value', json.dumps(result))

    def test_resume_reuses_saved_images_and_current_source_then_rehearses_all_three_switches(self):
        path, previous = self.prepare_resume()
        previous_bytes = path.read_bytes()
        private = self.private_snapshot()
        other = copy.deepcopy(self.rows[1:])
        result = self.run_fixture()
        self.assertEqual(result['status'], 'rehearsed')
        self.assertEqual(self.state['builds'], 0)
        self.assertEqual(self.state['repairs'], 1)
        self.assertEqual([call['phase'] for call in self.state['calls']], ['forward', 'rollback', 'redeploy'])
        self.assertFalse(any(arguments[0] in {'bundle', 'fetch', 'merge'}
                             for role, arguments in self.state['git_calls']))
        self.assertEqual(path.read_bytes(), previous_bytes)
        self.assertEqual(self.private_snapshot(), private)
        self.assertEqual(self.rows[1:], other)
        self.assertEqual(self.state['values'], self.new)

    def test_resume_refuses_unverified_saved_run_before_permission_repair_or_service_replacement(self):
        path, previous = self.prepare_resume()
        for changed in ({'status': 'stopped-recovery-needs-review'},
                        {'source_revision': rehearsal.PARENT}, {'previous_revision': 'f' * 40},
                        {'token': 'abcdefabcdef'}, {'node_image': 'moving:latest'}):
            with self.subTest(changed=changed):
                path.write_text(json.dumps({**previous, **changed}))
                with self.assertRaises(rehearsal.RehearsalError):
                    self.run_fixture()
                self.assertEqual(self.state['repairs'], 0)
                self.assertEqual(self.state['builds'], 0)
                self.assertEqual(self.state['calls'], [])
                report = self.checkpoint / 'rehearsal-report.json'
                if report.exists():
                    report.unlink()

    def test_resume_permission_repair_failure_keeps_original_frontend_and_saved_run(self):
        path, _ = self.prepare_resume()
        previous = path.read_bytes()
        self.state['repair_failure'] = True
        with self.assertRaisesRegex(rehearsal.RehearsalError, 'permission repair failure'):
            self.run_fixture()
        self.assertEqual(self.state['builds'], 0)
        self.assertEqual(self.state['calls'], [])
        self.assertEqual(self.state['values'], self.old)
        self.assertEqual(path.read_bytes(), previous)

    def test_post_forward_https_failure_recovers_the_original_release(self):
        private = self.private_snapshot()
        self.state['fail_forward_probe'] = True
        with self.assertRaises(rehearsal.probes.ProbeError):
            self.run_fixture()
        self.assertEqual([call['phase'] for call in self.state['calls']], ['forward', 'recovery'])
        self.assertEqual(self.state['values'], self.old)
        self.assertEqual(self.receipt()['status'], 'stopped-original-release-ready')
        self.assertEqual(self.private_snapshot(), private)

    def test_build_failure_never_runs_a_release_or_replaces_the_frontend(self):
        self.state['build_failure'] = True
        with self.assertRaisesRegex(rehearsal.RehearsalError, 'build failure'):
            self.run_fixture()
        self.assertEqual(self.state['calls'], [])
        self.assertEqual(self.state['values'], self.old)
        self.assertEqual(self.state['head'], rehearsal.REVISION)
        self.assertEqual(self.receipt()['status'], 'stopped')

    def test_recovery_does_not_trust_old_manifest_while_new_image_is_running(self):
        self.state.update(fail_forward_probe=True, old_manifest_on_failure=True)
        with self.assertRaises(rehearsal.probes.ProbeError):
            self.run_fixture()
        self.assertEqual([call['phase'] for call in self.state['calls']], ['forward', 'recovery'])
        self.assertEqual(self.state['values'], self.old)
        self.assertEqual(self.receipt()['status'], 'stopped-original-release-ready')

    def test_recovery_does_not_skip_an_unhealthy_old_image_with_old_manifest(self):
        self.state.update(fail_forward_probe=True, old_manifest_on_failure=True,
                          unhealthy_old_image_on_failure=True)
        with self.assertRaises(rehearsal.probes.ProbeError):
            self.run_fixture()
        self.assertEqual([call['phase'] for call in self.state['calls']], ['forward', 'recovery'])
        self.assertEqual(self.state['actual_health'], 'healthy')
        self.assertEqual(self.receipt()['status'], 'stopped-original-release-ready')

    def test_stale_adoption_is_refused_before_source_or_service_changes(self):
        self.adoption['repositories']['frontend']['revision'] = 'f' * 40
        self.adoption_file.write_text(json.dumps(self.adoption))
        with self.assertRaisesRegex(rehearsal.RehearsalError, 'Git adoption'):
            self.run_fixture()
        self.assertEqual(self.state['head'], rehearsal.PARENT)
        self.assertEqual(self.state['calls'], [])
        self.assertEqual(self.state['builds'], 0)

    def test_changed_canonical_environment_is_refused_before_source_or_service_changes(self):
        changed = b'PRIVATE_PASSWORD=owner-new-value\n'
        write_fixture(self.frontend / '.env.production', changed)
        with self.assertRaisesRegex(rehearsal.RehearsalError, 'canonical frontend environment'):
            self.run_fixture()
        self.assertEqual((self.frontend / '.env.production').read_bytes(), changed)
        self.assertEqual(self.state['head'], rehearsal.PARENT)
        self.assertEqual(self.state['builds'], 0)
        self.assertEqual(self.state['calls'], [])

    def test_dirty_source_or_enabled_private_flag_stops_before_build_or_replacement(self):
        for name in ('dirty', 'wrong_flags'):
            with self.subTest(name=name):
                self.state[name] = True
                with self.assertRaises(rehearsal.RehearsalError):
                    self.run_fixture()
                self.state[name] = False
                self.assertEqual(self.state['head'], rehearsal.PARENT)
                self.assertEqual(self.state['calls'], [])
                self.assertEqual(self.state['builds'], 0)
                report = self.checkpoint / 'rehearsal-report.json'
                if report.exists():
                    report.unlink()

    def test_checkpoint_parser_rejects_missing_duplicate_and_outside_paths(self):
        with patch.object(rehearsal, 'FRONTEND', self.frontend):
            valid = self.frontend / '.deploy/checkpoints/release-abcdefgh'
            valid.mkdir(parents=True)
            output = write_fixture(self.checkpoint / 'fixture-output.log', ('Private deployment checkpoint=' + str(valid) + '\n').encode())
            self.assertEqual(rehearsal.checkpoint_from_output(output), valid)
            for content in (b'no checkpoint\n', output.read_bytes() * 2,
                            b'Private deployment checkpoint=/tmp/release-abcdefgh\n'):
                output.write_bytes(content)
                with self.assertRaises(rehearsal.RehearsalError):
                    rehearsal.checkpoint_from_output(output)


# Release transfer

transfer = load_script('transfer_private_release', 'transfer-private-release.py')
archive_api = load_script('transfer_test_archive', 'release_archive.py')
with patch.dict(sys.modules, {'release_archive': archive_api}):
    transfer_remote = load_script('release_transfer_remote', 'release_transfer_remote.py')
TRANSFER_TOKEN = 'a' * 12
PAYLOAD = b'synthetic gzip archive bytes; never passed to Docker\n'
RECEIVER_TOKEN = 'abcdef123456'
PRIVATE = 'private-native-diagnostic-fixture'


class TransferTests(unittest.TestCase):
    def fixture(self, directory):
        root = Path(directory).resolve() / 'frontend'
        folder = root / '.deploy/releases' / ('prepared-' + TRANSFER_TOKEN)
        folder.mkdir(parents=True)
        archive = folder / 'frontend-release.tar.gz'
        archive.write_bytes(b'\x1f\x8bsynthetic archive boundary fixture\x00\xff')
        manifest = {'source_revision': archive_api.REVISION, 'node_image': archive_api.NODE_IMAGE,
                    'qualification_sha256': '1' * 64, 'files': {'frontend/Dockerfile': '2' * 64}}
        receipt = {'status': 'built', 'prepared_token': TRANSFER_TOKEN,
                   'source_kind': 'deployed-baseline-with-reviewed-deployment-overlays',
                   'full_source_is_git_commit': False, 'vps_installed': False,
                   'source_revision': archive_api.REVISION, 'base_source_revision': archive_api.REVISION,
                   'node_image': archive_api.NODE_IMAGE, 'platform': 'linux/amd64',
                   'source_context_sha256': '3' * 64, 'public_settings_sha256': '4' * 64,
                   'overlay_sha256': {name: '5' * 64 for name in (
                       'Dockerfile', '.dockerignore', 'scripts/check-production-datastores.mjs',
                       'scripts/tests/check-production-datastores.test.mjs',
                       'scripts/tests/check-node-image-runtime.mjs',
                       'scripts/tests/check-postgres19-compatibility.mjs')},
                   'input_manifest': manifest,
                   'archive': {'filename': archive.name, 'bytes': archive.stat().st_size,
                               'sha256': hashlib.sha256(archive.read_bytes()).hexdigest(),
                               'uncompressed_sha256': '6' * 64},
                   'images': {role: {'reference': repository + ':prepared-' + TRANSFER_TOKEN,
                                     'id': 'sha256:' + digest * 64, 'platform': 'linux/amd64',
                                     'node_version': '26.13.1', 'bytes': 1234}
                              for role, repository, digest in (
                                  ('runtime', 'codex-christi-next', '7'),
                                  ('checker', 'codex-christi-datastore-check', '8'))}}
        source = {key: receipt[key] for key in ('base_source_revision', 'node_image', 'overlay_sha256',
                                               'source_context_sha256', 'public_settings_sha256')}
        receipt['source_package_sha256'] = hashlib.sha256(json.dumps(
            source, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        path = folder / 'release.json'
        path.write_text(json.dumps(receipt))
        return SimpleNamespace(root=root, folder=folder, archive=archive, path=path, receipt=receipt,
                               manifest=manifest, metadata=archive_api.validate_receipt(receipt))

    def confirmation(self, metadata):
        return {'status': 'received', 'token': metadata['token'],
                'directory': '/home/codex-christi/backups/frontend-release-prepared-' + metadata['token'],
                'archive_sha256': metadata['archive']['sha256'],
                'archive_bytes': metadata['archive']['bytes']}

    def test_release_inputs_require_canonical_path_matching_token_and_current_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            preparation = SimpleNamespace(local_inputs=lambda: fixture.manifest)
            with patch.object(transfer, 'ROOT', fixture.root):
                self.assertEqual(transfer.release_inputs(fixture.path, archive_api, preparation),
                                 (fixture.folder, fixture.archive, fixture.metadata))
                for path in (fixture.folder / 'other.json', fixture.folder / '../release.json'):
                    with self.subTest(path=path.name), self.assertRaises(transfer.TransferPreparationError):
                        transfer.release_inputs(path, archive_api, preparation)
                changed = SimpleNamespace(local_inputs=lambda: {'changed': True})
                with self.assertRaises(transfer.TransferPreparationError):
                    transfer.release_inputs(fixture.path, archive_api, changed)
                fixture.receipt['prepared_token'] = 'b' * 12
                for role, repository in archive_api.REPOSITORIES.items():
                    fixture.receipt['images'][role]['reference'] = repository + ':prepared-' + 'b' * 12
                fixture.path.write_text(json.dumps(fixture.receipt))
                with self.assertRaises(transfer.TransferPreparationError):
                    transfer.release_inputs(fixture.path, archive_api, preparation)

    def test_confirmation_requires_one_marker_with_exact_archive_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            log = fixture.folder / 'synthetic-receive.log'
            valid = self.confirmation(fixture.metadata)
            marker = transfer.MARKER + json.dumps(valid)
            log.write_text('private-transcript-fixture 192.0.2.5\n' + marker + '\n')
            self.assertEqual(transfer.receive_confirmation(log, fixture.metadata), valid)
            for changes in ({'token': 'b' * 12}, {'archive_sha256': 'f' * 64}, {'archive_bytes': 1},
                            {'directory': '/other/directory'}, {'status': 'imported'}):
                log.write_text(transfer.MARKER + json.dumps({**valid, **changes}))
                with self.subTest(fields=tuple(changes)), self.assertRaises(transfer.TransferPreparationError):
                    transfer.receive_confirmation(log, fixture.metadata)
            for text in ('missing confirmation', marker + '\n' + marker):
                log.write_text(text)
                with self.assertRaises(transfer.TransferPreparationError):
                    transfer.receive_confirmation(log, fixture.metadata)

    def test_ssh_receive_is_binary_without_sudo_and_import_is_interactive_sudo(self):
        metadata = {'token': TRANSFER_TOKEN, 'archive': {'sha256': 'a' * 64, 'bytes': 12}}
        with patch.object(transfer, 'package', return_value='bounded-package-fixture'):
            receive = transfer.ssh_command('receive', metadata)
            imported = transfer.ssh_command('load', metadata)
        self.assertIn('-T', receive)
        self.assertNotIn('-tt', receive)
        self.assertEqual(shlex.split(receive[-1])[:3], ['python3', '-u', '-c'])
        self.assertIn('-tt', imported)
        self.assertIn('sudo -k && sudo timeout --foreground 900s', imported[-1])
        for command in (receive, imported):
            self.assertEqual(command[command.index('-S') + 1], 'none')
            self.assertIn('ControlMaster=no', command)
            self.assertIn('ControlPersist=no', command)
            self.assertIn('StrictHostKeyChecking=yes', command)
            self.assertEqual(command[-2], 'codex-christi@216.22.53.127')

    def test_package_checksums_and_bootstrap_bounds_are_checked_before_execution(self):
        metadata = {'token': TRANSFER_TOKEN}
        payload = json.loads(zlib.decompress(base64.b64decode(transfer.package('receive', metadata))))
        self.assertEqual(set(payload), {'modules', 'mode', 'metadata'})
        self.assertEqual(set(payload['modules']), {'release_archive', 'release_transfer_remote'})
        for item in payload['modules'].values():
            self.assertEqual(hashlib.sha256(item['source'].encode()).hexdigest(), item['sha256'])
        payload['modules']['release_archive'] = {
            'source': 'raise AssertionError("Unverified source executed")', 'sha256': 'f' * 64}
        bad_hash = base64.b64encode(zlib.compress(json.dumps(payload).encode())).decode()
        trailing = base64.b64encode(zlib.compress(b'{}') + b'trailing-data').decode()
        oversized = base64.b64encode(zlib.compress(b' ' * 250001)).decode()
        for encoded in (bad_hash, trailing, oversized):
            output = io.StringIO()
            with patch.object(sys, 'argv', ['transfer-bootstrap-fixture', encoded]), \
                    redirect_stdout(output), redirect_stderr(output), self.assertRaises(SystemExit):
                exec(compile(transfer.BOOTSTRAP, '<transfer-bootstrap-fixture>', 'exec'), {})
            self.assertNotIn('Unverified source executed', output.getvalue())

    def invoke(self, fixture, *, flags=(), mode='success'):
        calls = []
        portable = {role: {'manifest_digest': 'sha256:' + digit * 64,
                           'config_digest': 'sha256:' + digit * 64}
                    for role, digit in (('runtime', '7'), ('checker', '8'))}
        boundary = SimpleNamespace(validate_receipt=archive_api.validate_receipt,
                                   inspect_archive=Mock(return_value=portable))
        def ssh(arguments, terminal, environment, stage, **kwargs):
            calls.append((arguments, kwargs))
            self.assertEqual(environment, {'PATH': '/synthetic/bin'})
            if '-T' in arguments:
                incoming = kwargs['input_stream']
                self.assertEqual(incoming.read(), fixture.archive.read_bytes())
                kwargs['stdout'].write(b'private-transcript-fixture\n')
                if mode != 'missing-confirmation':
                    kwargs['stdout'].write((transfer.MARKER + json.dumps(
                        self.confirmation(fixture.metadata)) + '\n').encode())
                return SimpleNamespace(returncode=1 if mode == 'receive-failure' else 0)
            self.assertIn('-tt', arguments)
            self.assertNotIn('input_stream', kwargs)
            return SimpleNamespace(returncode=1 if mode == 'import-failure' else 0)
        transport = SimpleNamespace(preparation=SimpleNamespace(local_inputs=lambda: fixture.manifest),
                                    qa=SimpleNamespace(clean_environment=lambda: {'PATH': '/synthetic/bin'}),
                                    run_interactive_ssh=ssh)
        modules = lambda name, filename: boundary if name == 'release_archive' else transport
        terminal, output = io.BytesIO(), io.StringIO()
        code = 0
        with patch.object(transfer, 'ROOT', fixture.root), patch.object(transfer, 'module', side_effect=modules), \
                patch.object(transfer, 'package', return_value='synthetic-package') as package, \
                patch.object(transfer.sys, 'platform', 'darwin'), \
                patch.object(transfer.os, 'geteuid', return_value=501), \
                patch.object(sys, 'argv', ['transfer-private-release.py', str(fixture.path), *flags]), \
                patch('builtins.open', return_value=terminal) as opened, \
                redirect_stdout(output), redirect_stderr(output):
            try:
                transfer.main()
            except SystemExit as error:
                code = error.code
        self.assertNotIn('private-transcript-fixture', output.getvalue())
        return SimpleNamespace(code=code, calls=calls, opened=opened, package=package,
                               inspect=boundary.inspect_archive, output=output.getvalue())

    def test_check_mode_verifies_locally_without_authentication_or_transfer_records(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            result = self.invoke(fixture, flags=('--check',))
            self.assertEqual(result.code, 0)
            self.assertEqual(result.calls, [])
            result.opened.assert_not_called()
            result.inspect.assert_called_once()
            self.assertEqual(result.package.call_count, 2)
            self.assertFalse((fixture.folder / 'transfer.json').exists())
            self.assertFalse((fixture.folder / 'transfer.lock').exists())

    def test_success_records_confirmed_upload_and_import_without_service_installation(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            result = self.invoke(fixture)
            report = json.loads((fixture.folder / 'transfer.json').read_text())
            self.assertEqual(result.code, 0)
            self.assertEqual(len(result.calls), 2)
            self.assertEqual(report['status'], 'imported')
            self.assertTrue(report['uploaded'])
            self.assertFalse(report['vps_installed'])
            self.assertEqual(report['archive_sha256'], fixture.metadata['archive']['sha256'])
            self.assertEqual(stat.S_IMODE((fixture.folder / 'transfer.json').stat().st_mode), 0o600)

    def test_failed_import_keeps_upload_confirmation_for_a_load_only_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            failed = self.invoke(fixture, mode='import-failure')
            report = json.loads((fixture.folder / 'transfer.json').read_text())
            self.assertEqual(failed.code, 1)
            self.assertTrue(report['uploaded'])
            self.assertEqual(report['status'], 'failed')
            retried = self.invoke(fixture, flags=('--load-only',))
            self.assertEqual(retried.code, 0)
            self.assertEqual(len(retried.calls), 1)
            self.assertIn('-tt', retried.calls[0][0])
            self.assertEqual(json.loads((fixture.folder / 'transfer.json').read_text())['status'], 'imported')

    def test_load_only_requires_a_confirmed_upload_and_missing_marker_never_confirms_it(self):
        for mode in ('receive-failure', 'missing-confirmation'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                fixture = self.fixture(directory)
                failed = self.invoke(fixture, mode=mode)
                self.assertEqual(failed.code, 1)
                self.assertEqual(len(failed.calls), 1)
                self.assertFalse(json.loads((fixture.folder / 'transfer.json').read_text())['uploaded'])
                retried = self.invoke(fixture, flags=('--load-only',))
                self.assertEqual(retried.code, 1)
                self.assertEqual(retried.calls, [])


def metadata():
    return archive_api.validate_metadata({
        'token': RECEIVER_TOKEN, 'source_revision': archive_api.REVISION,
        'node_image': archive_api.NODE_IMAGE, 'platform': 'linux/amd64',
        'source_package_sha256': 'a' * 64, 'source_context_sha256': 'b' * 64,
        'public_settings_sha256': 'c' * 64,
        'archive': {'filename': 'frontend-release.tar.gz', 'bytes': len(PAYLOAD),
                    'sha256': hashlib.sha256(PAYLOAD).hexdigest(), 'uncompressed_sha256': 'd' * 64},
        'images': {role: {'reference': archive_api.REPOSITORIES[role] + ':prepared-' + RECEIVER_TOKEN,
                          'id': 'sha256:' + digit * 64, 'platform': 'linux/amd64',
                          'node_version': archive_api.NODE_VERSION, 'bytes': 128}
                   for role, digit in (('runtime', '1'), ('checker', '2'))},
    })


def portable():
    return {role: {'manifest_digest': 'sha256:' + manifest * 64,
                   'config_digest': 'sha256:' + config * 64}
            for role, manifest, config in (('runtime', '1', '3'), ('checker', '2', '4'))}


def image_details(value):
    result = {}
    for role, expected in value['images'].items():
        env = ['APP_REVISION=' + archive_api.REVISION, 'NODE_VERSION=' + archive_api.NODE_VERSION,
               'NODE_ENV=production', 'NEXT_TELEMETRY_DISABLED=1']
        if role == 'runtime':
            env.extend(['PORT=3000', 'HOSTNAME=0.0.0.0'])
        result[expected['reference']] = {
            'Id': portable()[role]['config_digest'], 'Os': 'linux', 'Architecture': 'amd64',
            'RepoTags': [expected['reference']],
            'Config': {'Env': env, 'User': 'node', 'WorkingDir': '/app',
                       'Entrypoint': ['docker-entrypoint.sh'],
                       'Cmd': (['node', 'server.js'] if role == 'runtime' else
                               ['node', '--import', 'tsx', 'scripts/check-production-datastores.mjs']),
                       'Labels': {'org.opencontainers.image.revision': archive_api.REVISION,
                                  archive_api.RELEASE_LABEL: RECEIVER_TOKEN,
                                  archive_api.SOURCE_LABEL: value['source_package_sha256']}},
        }
    return result


class ReleaseTransferFixture:
    def prepare(self, directory):
        project = Path(directory).resolve() / 'project'
        project.mkdir(mode=0o700)
        (project / 'backups').mkdir(mode=0o700)
        owner = SimpleNamespace(pw_uid=os.geteuid(), pw_gid=os.getegid(), pw_dir=str(project))
        return project, owner

    def context(self, project, owner):
        return patch.multiple(transfer_remote, PROJECT=project), patch.object(transfer_remote.pwd, 'getpwnam', return_value=owner)


class ReceiveTests(ReleaseTransferFixture, unittest.TestCase):
    def test_exact_transfer_is_private_verified_and_keeps_only_the_final_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            project, owner = self.prepare(directory)
            root, account = self.context(project, owner)
            with root, account, redirect_stderr(io.StringIO()), patch.object(transfer_remote, '_docker') as docker:
                report = transfer_remote.receive(metadata(), io.BytesIO(PAYLOAD))
                target = transfer_remote.destination(metadata())
            docker.assert_not_called()
            self.assertEqual(report['status'], 'received')
            self.assertFalse(report['services_changed'])
            self.assertEqual((target / 'frontend-release.tar.gz').read_bytes(), PAYLOAD)
            self.assertFalse((target / 'frontend-release.tar.gz.partial').exists())
            self.assertEqual(json.loads((target / 'metadata.json').read_text()), metadata())
            self.assertEqual(json.loads((target / 'received-release.json').read_text()), report)
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o700)
            for path in target.iterdir():
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_short_wrong_or_extra_transfers_retain_partial_and_failure_receipt(self):
        for data in (PAYLOAD[:-1], b'x' * len(PAYLOAD), PAYLOAD + b'extra'):
            with self.subTest(bytes=len(data)), tempfile.TemporaryDirectory() as directory:
                project, owner = self.prepare(directory)
                root, account = self.context(project, owner)
                with root, account, redirect_stderr(io.StringIO()):
                    with self.assertRaises(transfer_remote.TransferError):
                        transfer_remote.receive(metadata(), io.BytesIO(data))
                    target = transfer_remote.destination(metadata())
                self.assertFalse((target / 'frontend-release.tar.gz').exists())
                self.assertTrue((target / 'frontend-release.tar.gz.partial').is_file())
                failure = json.loads((target / 'receive-failure.json').read_text())
                self.assertEqual(failure['status'], 'failed')
                self.assertFalse(failure['services_changed'])

    def test_an_existing_destination_is_not_modified(self):
        with tempfile.TemporaryDirectory() as directory:
            project, owner = self.prepare(directory)
            root, account = self.context(project, owner)
            with root, account:
                target = transfer_remote.destination(metadata())
                target.mkdir(mode=0o700)
                sentinel = target / 'keep-existing'
                sentinel.write_bytes(b'original bytes')
                with self.assertRaises(transfer_remote.TransferError):
                    transfer_remote.receive(metadata(), io.BytesIO(PAYLOAD))
            self.assertEqual(list(target.iterdir()), [sentinel])
            self.assertEqual(sentinel.read_bytes(), b'original bytes')

    def test_final_archive_collision_preserves_both_existing_file_and_partial(self):
        with tempfile.TemporaryDirectory() as directory:
            project, owner = self.prepare(directory)
            root, account = self.context(project, owner)
            target = project / 'backups' / ('frontend-release-prepared-' + RECEIVER_TOKEN)
            class Race(io.BytesIO):
                def read(self, size=-1):
                    if not (target / 'frontend-release.tar.gz').exists():
                        (target / 'frontend-release.tar.gz').write_bytes(b'preserved collision')
                    return super().read(size)
            with root, account, redirect_stderr(io.StringIO()):
                with self.assertRaises(FileExistsError):
                    transfer_remote.receive(metadata(), Race(PAYLOAD))
            self.assertEqual((target / 'frontend-release.tar.gz').read_bytes(), b'preserved collision')
            self.assertEqual((target / 'frontend-release.tar.gz.partial').read_bytes(), PAYLOAD)
            self.assertTrue((target / 'receive-failure.json').is_file())


class ImportTests(ReleaseTransferFixture, unittest.TestCase):
    def fixture(self, directory, *, existing=False, failure=None):
        project, owner = self.prepare(directory)
        root, account = self.context(project, owner)
        value = metadata()
        with root, account, redirect_stderr(io.StringIO()):
            transfer_remote.receive(value, io.BytesIO(PAYLOAD))
        target = project / 'backups' / ('frontend-release-prepared-' + RECEIVER_TOKEN)
        details = image_details(value)
        present = copy.deepcopy(details) if existing else {}
        commands, sources = [], []
        def verify(source, received, progress=None):
            self.assertEqual(received, value)
            self.assertEqual(source.read(), PAYLOAD)
            sources.append(source)
            if failure == 'archive':
                raise archive_api.ArchiveError(PRIVATE)
            return portable()
        def execute(arguments, log, *, output=None, source=None, **kwargs):
            commands.append(arguments)
            log.write((PRIVATE + '\n').encode())
            if arguments == ['info', '--format', '{{.ServerVersion}}']:
                return 0
            if arguments[:2] == ['image', 'ls']:
                self.assertEqual(arguments[2:4], ['--no-trunc', '--filter'])
                reference = arguments[4].removeprefix('reference=')
                self.assertEqual(arguments[5:], ['--format', '{{json .}}'])
                if failure == 'presence':
                    return 1
                if reference in present:
                    repository, tag = reference.rsplit(':', 1)
                    output.write((json.dumps({'Repository': repository, 'Tag': tag,
                                              'ID': present[reference]['Id']}) + '\n').encode())
                return 0
            if arguments[:2] == ['image', 'inspect']:
                if failure == 'inspect':
                    return 1
                output.write(json.dumps([present[arguments[2]]]).encode())
                return 0
            if arguments == ['image', 'load', '--platform', 'linux/amd64']:
                self.assertIs(source, sources[0])
                self.assertFalse(source.closed)
                self.assertEqual(source.tell(), 0)
                self.assertEqual(source.read(), PAYLOAD)
                present.update(copy.deepcopy(details))
                return 0
            self.fail('Unexpected Docker command: ' + repr(arguments))
        if failure == 'conflict':
            first = next(iter(present.values()))
            first['Config']['Labels'][archive_api.SOURCE_LABEL] = 'f' * 64
        return project, owner, value, target, commands, verify, execute

    def invoke(self, fixture):
        project, owner, value, target, commands, verify, execute = fixture
        output = io.StringIO()
        root, account = self.context(project, owner)
        with root, account, patch.object(transfer_remote.os, 'geteuid', return_value=0), \
                patch.object(transfer_remote.release_archive, 'inspect_archive', side_effect=verify), \
                patch.object(transfer_remote, '_docker', side_effect=execute), \
                redirect_stdout(output), redirect_stderr(output):
            try:
                result, error = transfer_remote.load(value), None
            except transfer_remote.TransferError as failure:
                result, error = None, failure
        self.assertNotIn(PRIVATE, output.getvalue() + str(error))
        return result, error

    def test_import_uses_same_verified_descriptor_and_records_destination_config_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory)
            result, error = self.invoke(fixture)
            self.assertIsNone(error)
            self.assertEqual(result['status'], 'imported')
            self.assertFalse(result['services_changed'])
            for role in ('runtime', 'checker'):
                self.assertEqual(result['images'][role]['id'], portable()[role]['config_digest'])
                self.assertNotEqual(result['images'][role]['id'], fixture[2]['images'][role]['id'])
            self.assertEqual(json.loads((fixture[3] / 'imported-release.json').read_text()), result)
            self.assertEqual(sum(command[:2] == ['image', 'load'] for command in fixture[4]), 1)

    def test_exact_existing_pair_is_reused_without_another_import(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory, existing=True)
            result, error = self.invoke(fixture)
            self.assertIsNone(error)
            self.assertEqual(result['status'], 'imported')
            self.assertFalse(any(command[:2] == ['image', 'load'] for command in fixture[4]))

    def test_conflict_presence_failure_and_inspection_failure_stop_before_import(self):
        for failure in ('conflict', 'presence', 'inspect'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                fixture = self.fixture(directory, existing=True, failure=failure)
                result, error = self.invoke(fixture)
                self.assertIsNone(result)
                self.assertIsInstance(error, transfer_remote.TransferError)
                self.assertFalse(any(command[:2] == ['image', 'load'] for command in fixture[4]))
                self.assertTrue((fixture[3] / 'import-failure.json').is_file())
                self.assertFalse((fixture[3] / 'imported-release.json').exists())

    def test_archive_failure_stops_before_any_docker_command(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = self.fixture(directory, failure='archive')
            result, error = self.invoke(fixture)
            self.assertIsNone(result)
            self.assertIsInstance(error, transfer_remote.TransferError)
            self.assertEqual(fixture[4], [])


# Repository adoption

adoption_wrapper = load_script('adoption_wrapper_under_test', 'adopt-private-repositories.py')
adoption_core = load_script('adoption_test_cleanup', 'cleanup-private-release.py')
adoption_probes = load_script('adoption_test_probes', 'private_install_probes.py')
with patch.dict(sys.modules, {'private_release_cleanup': adoption_core, 'private_install_probes': adoption_probes}):
    adoption = load_script('private_repository_adoption_under_test', 'private_repository_adoption.py')

ADOPTION_TOKEN = 'a' * 12
GIT_DIRS = ('.git', '.git/objects', '.git/objects/pack', '.git/refs', '.git/refs/heads')


def record(name, data, mode='100644'):
    return {'path': name, 'git_mode': mode, 'object_id': 'a' * 40,
            'bytes': len(data), 'sha256': sha256_hex(data)}


def make_tar(path, files, *, directories=(), extra=(), mode='w'):
    with tarfile.open(path, mode) as output:
        for name in directories:
            member = tarfile.TarInfo(name)
            member.type = tarfile.DIRTYPE
            member.mode = 0o700
            output.addfile(member)
        for name, data in files.items():
            member = tarfile.TarInfo(name)
            member.size, member.mode = len(data), 0o600
            output.addfile(member, io.BytesIO(data))
        for member in extra:
            output.addfile(member)
    return {'filename': path.name, 'bytes': path.stat().st_size, 'sha256': sha256_hex(path.read_bytes())}


def checkpoint_archive(path, files):
    descriptor = make_tar(path, files)
    return {'bytes': descriptor['bytes'], 'sha256': descriptor['sha256']}


def captured_files(root):
    return {path.relative_to(root).as_posix(): (path.read_bytes(), path.stat().st_ino,
                                              stat.S_IMODE(path.stat().st_mode))
            for path in root.rglob('*') if path.is_file()}


class FilePlanningTests(unittest.TestCase):
    def test_matching_active_file_and_private_inputs_are_preserved(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            config = write_fixture(root / 'nginx/production.conf', b'reviewed active config')
            private = write_fixture(root / 'private/key.pem', b'synthetic-private-fixture')
            before = captured_files(root)
            plan = adoption.plan_files('nginx', root, root, [record('nginx/production.conf', config.read_bytes())], {})
            self.assertEqual(plan['changes'], [])
            self.assertEqual(plan['additions'], [])
            adoption.verify_preserved(root, plan['before'], set(), git_added=False)
            self.assertEqual(captured_files(root), before)
            self.assertEqual(private.read_bytes(), b'synthetic-private-fixture')

    def test_only_known_old_content_can_be_replaced(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            path = write_fixture(root / 'README.md', b'owner changed this file')
            new = record('README.md', b'reviewed replacement')
            with self.assertRaisesRegex(adoption.AdoptionError, 'differs from the reviewed installation'):
                adoption.plan_files('nginx', root, root, [new], {'nginx/README.md': sha256_hex(b'original installed file')})
            self.assertEqual(path.read_bytes(), b'owner changed this file')
            with self.assertRaisesRegex(adoption.AdoptionError, 'differs from the reviewed installation'):
                adoption.plan_files('frontend', root, root, [new], {'frontend/README.md': sha256_hex(path.read_bytes())})

    def test_generated_ignore_allowance_is_explicit_and_replacement_keeps_inode(self):
        old = b'# Private deployment inputs; review during repository adoption.\n.deploy/\n.env\n.env.*\nprivate/\n'
        self.assertIn(sha256_hex(old), adoption.IGNORE_HASHES['frontend'])
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            path = write_fixture(root / '.gitignore', old)
            new = b'.env\n.env.*\n.deploy/\n'
            plan = adoption.plan_files('frontend', root, root, [record('.gitignore', new)], {})
            self.assertEqual(plan['changes'], ['.gitignore'])
            inode, mode = path.stat().st_ino, stat.S_IMODE(path.stat().st_mode)
            adoption.overwrite_same_inode(path, plan['before']['entries']['.gitignore']['identity'], new)
            self.assertEqual(path.read_bytes(), new)
            self.assertEqual(path.stat().st_ino, inode)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
            adoption.verify_preserved(root, plan['before'], {'.gitignore'}, git_added=False)

    def test_symlinks_and_parent_file_collisions_stop_before_writes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            outside = write_fixture(root / 'outside.txt', b'preserved')
            (root / 'source-link').symlink_to(outside)
            with self.assertRaisesRegex(adoption.AdoptionError, 'redirected'):
                adoption.plan_files('frontend', root, root, [], {})
            (root / 'source-link').unlink()
            write_fixture(root / 'src', b'existing owner file')
            with self.assertRaisesRegex(adoption.AdoptionError, 'parent path'):
                adoption.plan_files('frontend', root, root, [record('src/index.ts', b'new')], {})
            self.assertEqual(outside.read_bytes(), b'preserved')
            self.assertEqual((root / 'src').read_bytes(), b'existing owner file')

    def test_changed_file_identity_is_checked_before_overwrite(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            path = write_fixture(root / 'Dockerfile', b'old')
            before = adoption_core.identity(path.stat())
            path.write_bytes(b'owner edit after check')
            with self.assertRaisesRegex(adoption.AdoptionError, 'changed before replacement'):
                adoption.overwrite_same_inode(path, before, b'new')
            self.assertEqual(path.read_bytes(), b'owner edit after check')

    def test_partial_write_recognition_requires_candidate_prefix_and_original_tail(self):
        previous = b'old retained contents'
        for candidate in (b'NEW', b'NEW candidate that is longer than the original'):
            for count in (0, 1, min(3, len(candidate)), len(candidate)):
                current = candidate[:count] + previous[count:]
                with self.subTest(candidate=candidate, count=count):
                    self.assertTrue(adoption.own_partial_write(previous, candidate, current))
        for current in (b'N', b'NEW foreign edit', b'old retained contents!', b'old retained content'):
            with self.subTest(current=current):
                self.assertFalse(adoption.own_partial_write(previous, b'NEW candidate', current))


class RepositoryAdoptionArchiveTests(unittest.TestCase):
    def test_regular_paths_and_executable_mode_are_retained(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            destination = root / 'stage'
            destination.mkdir(mode=0o700)
            files = {'src/Item.ts': b'upper', 'src/other.ts': b'other', 'scripts/check.sh': b'#!/bin/sh\ntrue\n'}
            records = [record(name, data, '100755' if name.endswith('.sh') else '100644')
                       for name, data in files.items()]
            path = root / 'source.tar'
            make_tar(path, files)
            adoption.extract_archive(path, destination, records, fixture_owner(root))
            for name, data in files.items():
                self.assertEqual((destination / name).read_bytes(), data)
            self.assertNotEqual(adoption.relative_path('src/Item.ts'), adoption.relative_path('src/item.ts'))
            self.assertTrue((destination / 'scripts/check.sh').stat().st_mode & 0o100)

    def test_traversal_hardlink_and_git_source_entries_are_refused(self):
        for kind in ('traversal', 'hardlink', 'git-source'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary).resolve()
                destination = root / 'stage'
                destination.mkdir(mode=0o700)
                path = root / 'source.tar'
                if kind == 'traversal':
                    make_tar(path, {'../outside.txt': b'bad'})
                    records = [record('../outside.txt', b'bad')]
                elif kind == 'git-source':
                    make_tar(path, {'.git/config': b'bad'})
                    records = [record('.git/config', b'bad')]
                else:
                    member = tarfile.TarInfo('README.md')
                    member.type = tarfile.LNKTYPE
                    member.linkname = '../outside.txt'
                    make_tar(path, {}, extra=[member])
                    records = [record('README.md', b'')]
                with self.assertRaises(adoption.AdoptionError):
                    adoption.extract_archive(path, destination, records, fixture_owner(root))
                self.assertFalse((root / 'outside.txt').exists())

    def test_bad_checksum_and_private_key_source_are_refused(self):
        for data, checksum in ((b'changed', sha256_hex(b'expected')), (b'-----BEGIN PRIVATE KEY-----\nsynthetic\n', None)):
            with self.subTest(data=data[:7]), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary).resolve()
                destination = root / 'stage'
                destination.mkdir(mode=0o700)
                path = root / 'source.tar'
                make_tar(path, {'README.md': data})
                expected = record('README.md', data)
                expected['sha256'] = checksum or expected['sha256']
                with self.assertRaises(adoption.AdoptionError):
                    adoption.extract_archive(path, destination, [expected], fixture_owner(root))
                self.assertFalse((destination / 'README.md').exists())


class RepositoryAdoptionComposeTests(unittest.TestCase):
    def model(self):
        return {'services': {'app': {'image': 'sha256:old', 'volumes': ['catalog:/app/data']},
                             'datastore-check': {'profiles': ['verify'], 'read_only': True}},
                'volumes': {'catalog': {'external': True}},
                'networks': {'backend': {'external': True}}}

    def invoke(self, before, after):
        results = [SimpleNamespace(returncode=0, stdout=json.dumps(value).encode()) for value in (before, after)]
        with patch.object(adoption.subprocess, 'run', side_effect=results) as command:
            adoption.compare_compose('frontend', Path('/reviewed/frontend'), Path('/private/staged'), Path('/private/checkpoint'))
        for call in command.call_args_list:
            arguments = call.args[0]
            self.assertEqual(arguments[-3:], ['config', '--format', 'json'])
            self.assertIn('--project-directory', arguments)
            self.assertNotIn('up', arguments)

    def test_only_isolated_settings_service_can_be_added(self):
        before = self.model()
        after = copy.deepcopy(before)
        after['services']['release-settings-check'] = {'profiles': ['verify'], 'network_mode': 'none'}
        self.invoke(before, after)
        for field, value in (('ports', ['8080:8080']), ('volumes', ['catalog:/app/data']), ('networks', ['backend'])):
            changed = copy.deepcopy(after)
            changed['services']['release-settings-check'][field] = value
            with self.subTest(field=field), self.assertRaisesRegex(adoption.AdoptionError, 'isolated verification-only'):
                self.invoke(before, changed)

    def test_existing_app_or_topology_changes_are_refused(self):
        before = self.model()
        after = copy.deepcopy(before)
        after['services']['release-settings-check'] = {'profiles': ['verify'], 'network_mode': 'none'}
        for kind in ('app', 'volume', 'network'):
            changed = copy.deepcopy(after)
            if kind == 'app':
                changed['services']['app']['image'] = 'sha256:different'
            elif kind == 'volume':
                changed['volumes']['catalog']['external'] = False
            else:
                changed['networks']['backend']['external'] = False
            with self.subTest(kind=kind), self.assertRaisesRegex(adoption.AdoptionError, 'would change a current service'):
                self.invoke(before, changed)


class RepositoryAdoptionRunTests(unittest.TestCase):
    def fixture(self, temporary):
        base = Path(temporary).resolve()
        project = base / 'project'
        project.mkdir(mode=0o700)
        write_fixture(project / '.codex-christi-release.lock', b'lock fixture')
        directories = {name: project / name for name in ('frontend', 'nginx', 'edge')}
        token = '1' * 12
        checkpoint = project / 'backups' / ('repository-adoption-' + token)
        checkpoint.mkdir(parents=True, mode=0o700)
        installed, repository_data, private_files = {}, {}, []
        originals, new_paths = {}, []
        source_files = {
            'frontend': {'Dockerfile': b'new frontend build\n', 'docker-compose.yml': b'candidate adds offline checker\n', 'active.conf': b'active stays\n', 'src/new.ts': b'new frontend source\n'},
            'nginx': {'README.md': b'new nginx guide\n', 'nginx/production.conf': b'active nginx stays\n', 'tests/new.py': b'new nginx source\n'},
            'edge': {'README.md': b'new edge guide\n', 'config/Caddyfile.private': b'guarded private base\n', 'tests/new.py': b'new edge source\n'},
        }
        existing = {
            'frontend': {'Dockerfile': b'old frontend build\n', 'docker-compose.yml': b'old two-service recovery compose\n', 'active.conf': b'active stays\n'},
            'nginx': {'README.md': b'old nginx guide\n', 'nginx/production.conf': b'active nginx stays\n'},
            'edge': {'README.md': b'old edge guide\n', 'config/Caddyfile.private': b'old inactive base\n'},
        }
        for role, root in directories.items():
            root.mkdir(mode=0o700)
            for name, data in existing[role].items():
                write_fixture(root / name, data)
                installed[role + '/' + name] = sha256_hex(data)
            for name, data in {
                '.env.production' if role == 'frontend' else '.env': b'SYNTHETIC_PRIVATE_VALUE=preserved\n',
                '.env.preview': b'preview identifiers\n', 'compose.preview.json': b'{"preview":true}\n',
                'private/cert.key.pem': b'synthetic retained key fixture\n',
            }.items():
                private_files.append(write_fixture(root / name, data))
            if role == 'frontend':
                for name, data in {
                    '.deploy/current.env': ('DEPLOY_REVISION=' + adoption.BASE_REVISION + '\nDEPLOY_IMAGE=sha256:' + '2' * 64 + '\nDATASTORE_CHECK_IMAGE=sha256:' + '3' * 64 + '\n').encode(),
                    '.deploy/current-compose.yml': b'old two-service recovery compose\n',
                    '.deploy/current-runtime.env': b'SYNTHETIC_PRIVATE_VALUE=old-recovery\n',
                }.items():
                    private_files.append(write_fixture(root / name, data))
            if role == 'edge':
                private_files.append(write_fixture(root / 'private/Caddyfile.preview', source_files['edge']['config/Caddyfile.private']))
            originals[role] = captured_files(root)
            new_paths.extend(root / name for name in source_files[role] if name not in existing[role])
            source_records = [record(name, data) for name, data in source_files[role].items()]
            metadata = {'.git/HEAD': ('ref: refs/heads/' + adoption.BRANCHES[role] + '\n').encode()}
            repository_data[role] = {'revision': adoption.REVISIONS[role], 'branch': adoption.BRANCHES[role],
                'files': source_records, 'git_files': [record(name, data) for name, data in metadata.items()],
                'source_archive': checkpoint_archive(checkpoint / (role + '-source.tar'), source_files[role]),
                'git_archive': checkpoint_archive(checkpoint / (role + '-git.tar'), metadata)}
        payload = {'schema': 1, 'operation': 'adopt-private-repositories', 'adoption_token': token,
                   'repositories': repository_data, 'installation': {'token': adoption.INSTALL_TOKEN},
                   'installed_hashes': installed}
        rows = [{'id': '4' * 64, 'name': '/unchanged-service', 'running': True}]
        return SimpleNamespace(project=project, directories=directories, checkpoint=checkpoint,
            payload=payload, owner=fixture_owner(project), rows=rows, installed=installed,
            private_files=private_files, originals=originals, sources=source_files, new_paths=new_paths)

    def invoke(self, fixture, *, post_error=None, post_action=None, write_failure=None):
        checks = [{'status': 'ready-before'}, post_error or {'status': 'ready-after'}]
        def run_checks(*arguments, **kwargs):
            if len(checks) == 1 and post_action is not None:
                post_action()
            result = checks.pop(0)
            if isinstance(result, BaseException):
                raise result
            return result
        def command(arguments, **kwargs):
            if arguments[-1:] == ['codex-christi-next']:
                return SimpleNamespace(returncode=0, stdout=('sha256:' + '2' * 64 + '\n').encode())
            if arguments[-1:] == ['sha256:' + '3' * 64]:
                return SimpleNamespace(returncode=0, stdout=('sha256:' + '3' * 64 + ' linux/amd64\n').encode())
            raise AssertionError('Unexpected command; no real service or Git command is permitted.')
        with ExitStack() as stack:
            for target, value in ((adoption, {'PROJECT': fixture.project, 'DIRECTORIES': fixture.directories}),):
                for name, item in value.items():
                    stack.enter_context(patch.object(target, name, item))
            stack.enter_context(patch.object(adoption.os, 'geteuid', return_value=0))
            stack.enter_context(patch.object(adoption.os, 'uname', return_value=SimpleNamespace(sysname='Linux')))
            stack.enter_context(patch.object(adoption.pwd, 'getpwnam', return_value=fixture.owner))
            stack.enter_context(patch.object(adoption, 'cancellation_signals', return_value=nullcontext()))
            stack.enter_context(patch.object(adoption, 'validate_installation', return_value=(fixture.rows, {'configuration_sha256': fixture.installed})))
            stack.enter_context(patch.object(adoption.probes, 'run_checks', side_effect=run_checks))
            stack.enter_context(patch.object(adoption, 'compare_compose', return_value=None))
            stack.enter_context(patch.object(adoption, 'verify_git', return_value=None))
            stack.enter_context(patch.object(adoption.core, 'containers', return_value=fixture.rows))
            stack.enter_context(patch.object(adoption.subprocess, 'run', side_effect=command))
            if write_failure:
                stack.enter_context(patch.object(adoption, 'write_new', side_effect=write_failure))
            with redirect_stdout(io.StringIO()):
                return adoption.run(fixture.payload, fixture.checkpoint)

    def assert_recovered(self, fixture):
        for role, root in fixture.directories.items():
            self.assertFalse((root / '.git').exists())
            self.assertEqual(captured_files(root), fixture.originals[role])
        for path in fixture.new_paths:
            self.assertFalse(path.exists())
        receipt = json.loads((fixture.checkpoint / 'adoption-report.json').read_text())
        self.assertEqual(receipt['status'], 'files-recovered')
        self.assertEqual(receipt['recovery_conflicts'], [])
        self.assertFalse(receipt['containers_changed'])
        self.assertFalse(receipt['databases_changed'])

    def test_success_retains_private_files_mount_inodes_and_recovery_baseline(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = self.fixture(temporary)
            private = {path: (path.read_bytes(), adoption_core.identity(path.stat())) for path in fixture.private_files}
            result = self.invoke(fixture)
            self.assertEqual(result['status'], 'adopted')
            self.assertEqual(set(result['repositories']), set(fixture.directories))
            for role, root in fixture.directories.items():
                self.assertTrue((root / '.git/HEAD').is_file())
                for name, data in fixture.sources[role].items():
                    self.assertEqual((root / name).read_bytes(), data)
                    if name in fixture.originals[role]:
                        self.assertEqual((root / name).stat().st_ino, fixture.originals[role][name][1])
            for path, before in private.items():
                self.assertEqual((path.read_bytes(), adoption_core.identity(path.stat())), before)

    def test_failed_post_probe_recovers_all_source_files_and_keeps_private_inputs(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = self.fixture(temporary)
            with self.assertRaisesRegex(adoption.AdoptionError, 'post-check fixture'):
                self.invoke(fixture, post_error=adoption.AdoptionError('post-check fixture'))
            self.assert_recovered(fixture)

    def test_last_repository_collision_stops_before_any_target_is_changed(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = self.fixture(temporary)
            path = fixture.directories['edge'] / 'README.md'
            path.write_bytes(b'owner edit after original installation\n')
            before = {role: captured_files(root) for role, root in fixture.directories.items()}
            with self.assertRaisesRegex(adoption.AdoptionError, 'differs from the reviewed installation'):
                self.invoke(fixture)
            for role, root in fixture.directories.items():
                self.assertEqual(captured_files(root), before[role])
                self.assertFalse((root / '.git').exists())

    def test_changed_guard_or_recovery_compose_stops_before_any_target_is_changed(self):
        for kind in ('guard', 'recovery-compose'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temporary:
                fixture = self.fixture(temporary)
                path = (fixture.directories['edge'] / 'private/Caddyfile.preview' if kind == 'guard'
                        else fixture.directories['frontend'] / '.deploy/current-compose.yml')
                path.write_bytes(b'owner changed retained configuration\n')
                before = {role: captured_files(root) for role, root in fixture.directories.items()}
                with self.assertRaisesRegex(adoption.AdoptionError, 'guard differs|recovery Compose differs'):
                    self.invoke(fixture)
                for role, root in fixture.directories.items():
                    self.assertEqual(captured_files(root), before[role])
                    self.assertFalse((root / '.git').exists())

    def test_partial_new_file_write_is_recorded_and_removed_during_recovery(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = self.fixture(temporary)
            failing = fixture.directories['frontend'] / 'src/new.ts'
            original_write = adoption.write_new
            def interrupted(path, data, user, mode=0o600, *, created=None):
                if path != failing:
                    return original_write(path, data, user, mode, created=created)
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
                with os.fdopen(fd, 'wb') as output:
                    os.fchown(output.fileno(), user.pw_uid, user.pw_gid)
                    self.assertIsNotNone(created)
                    created(os.fstat(output.fileno()))
                    output.write(data[:3])
                    output.flush()
                    raise OSError('synthetic interrupted write')
            with self.assertRaisesRegex(OSError, 'synthetic interrupted write'):
                self.invoke(fixture, write_failure=interrupted)
            self.assert_recovered(fixture)

    def test_partial_existing_file_write_recovers_exact_original_without_replacing_inode(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = self.fixture(temporary)
            failing = fixture.directories['frontend'] / 'Dockerfile'
            original_overwrite = adoption.overwrite_same_inode
            failed = False
            def interrupted(path, before, data):
                nonlocal failed
                if path != failing or failed:
                    return original_overwrite(path, before, data)
                failed = True
                fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW)
                with os.fdopen(fd, 'wb') as output:
                    self.assertEqual(adoption_core.identity(os.fstat(output.fileno())), tuple(before))
                    output.write(data[:1])
                    output.flush()
                    raise OSError('synthetic interrupted existing-file write')
            with patch.object(adoption, 'overwrite_same_inode', side_effect=interrupted):
                with self.assertRaisesRegex(OSError, 'synthetic interrupted existing-file write'):
                    self.invoke(fixture)
            self.assertTrue(failed)
            self.assert_recovered(fixture)

    def test_recovery_preserves_foreign_replacement_and_foreign_content_for_review(self):
        for kind in ('replacement', 'content'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temporary:
                fixture = self.fixture(temporary)
                path = fixture.directories['frontend'] / 'Dockerfile'
                private = {item: (item.read_bytes(), adoption_core.identity(item.stat())) for item in fixture.private_files}
                observed = {}
                def owner_change():
                    if kind == 'replacement':
                        replacement = write_fixture(path.with_name('owner-replacement.tmp'), path.read_bytes())
                        os.replace(replacement, path)
                    else:
                        path.write_bytes(b'owner changed this while adoption was running\n')
                    observed['state'] = (path.read_bytes(), adoption_core.identity(path.stat()))
                with self.assertRaisesRegex(adoption.AdoptionError, 'post-check fixture'):
                    self.invoke(fixture, post_action=owner_change, post_error=adoption.AdoptionError('post-check fixture'))
                self.assertEqual((path.read_bytes(), adoption_core.identity(path.stat())), observed['state'])
                report = json.loads((fixture.checkpoint / 'adoption-report.json').read_text())
                self.assertEqual(report['status'], 'recovery-needs-review')
                self.assertEqual(report['recovery_conflicts'], [str(path)])
                for role, root in fixture.directories.items():
                    self.assertFalse((root / '.git').exists())
                    actual = captured_files(root)
                    expected = dict(fixture.originals[role])
                    if role == 'frontend':
                        actual.pop('Dockerfile')
                        expected.pop('Dockerfile')
                    self.assertEqual(actual, expected)
                for item, before in private.items():
                    self.assertEqual((item.read_bytes(), adoption_core.identity(item.stat())), before)


class RepositoryAdoptionPackageTests(unittest.TestCase):
    def fixture(self, temporary):
        root = Path(temporary).resolve()
        review = root / 'review'
        review.mkdir(mode=0o700)
        installed = root / 'installed'
        installed.mkdir(mode=0o700)
        modules = root / 'tools'
        modules.mkdir(mode=0o700)
        for name, filename in adoption_wrapper.MODULES.items():
            write_fixture(modules / filename, ('"""Synthetic package module."""\nNAME = ' + repr(name) + '\n').encode())
        state = {'github_actions_run': 'Verification and container-build passed; release skipped.'}
        for role, revision in adoption_wrapper.REVISIONS.items():
            state[role] = {'review_commit': revision, 'branch': adoption_wrapper.BRANCHES[role]}
        write_fixture(review / 'review-state.json', json.dumps(state).encode())
        identities = {name: str(index) * 64 for index, name in enumerate(('codex-christi-next', 'codex-christi-nginx', 'jambo-codex-dev-edge'), 1)}
        release = {'prepared_token': 'fb8dbe1be29b', 'source_package_sha256': 'c' * 64,
                   'input_manifest': {'files': {'frontend/docker-compose.yml': 'd' * 64}}}
        confirmation = {'status': 'ready', 'token': 'fb8dbe1be29b', 'source_package_sha256': 'c' * 64,
                        'checks': {'containers': identities}}
        write_fixture(installed / 'release.json', json.dumps(release).encode())
        write_fixture(installed / 'installation-confirmation.json', json.dumps(confirmation).encode())
        calls = []
        def snapshot(source, revision, branch, output, *, remote_url=None):
            role = source.name
            calls.append((role, revision, branch, remote_url))
            output.mkdir(mode=0o700)
            data = (role + ' reviewed source\n').encode()
            source_archive = make_tar(output / 'source.tar', {'README.md': data})
            git_files = {'HEAD': ('ref: refs/heads/' + branch + '\n').encode(),
                         'config': b'[core]\n\tbare = false\n', 'index': b'synthetic-index'}
            metadata = make_tar(output / 'git-metadata.tar', {'.git/' + name: body for name, body in git_files.items()},
                                directories=GIT_DIRS)
            return {'version': 1, 'status': 'packaged', 'revision': revision, 'tree': 'e' * 40,
                    'branch': branch, 'origin': remote_url, 'shallow': [revision],
                    'object_count': 4, 'directories': [],
                    'files': [{'path': 'README.md', 'git_mode': '100644', 'object_id': 'f' * 40,
                               'bytes': len(data), 'sha256': sha256_hex(data)}],
                    'source': source_archive, 'git_metadata': metadata, 'git_metadata_files': list(git_files)}
        return SimpleNamespace(root=root, review=review, installed=installed, tools=modules,
            package=review / 'adoption', state=state, calls=calls, snapshot=snapshot)

    def prepare(self, fixture, *, snapshot=None):
        with patch.multiple(adoption_wrapper, ROOT=fixture.root, REVIEW=fixture.review,
                            PACKAGE=fixture.package, INSTALLED=fixture.installed, DIRECTORY=fixture.tools), \
                patch.object(adoption_wrapper, 'module', return_value=SimpleNamespace(create_snapshot=snapshot or fixture.snapshot)), \
                redirect_stdout(io.StringIO()):
            return adoption_wrapper.prepare()

    def test_package_preserves_fixed_revisions_archive_mapping_and_module_hashes(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = self.fixture(temporary)
            result = self.prepare(fixture)
            self.assertEqual(result['revisions'], adoption_wrapper.REVISIONS)
            self.assertFalse(result['github_credentials_used'])
            self.assertEqual(len(fixture.calls), 3)
            for role, revision, branch, origin in fixture.calls:
                self.assertEqual((revision, branch, origin), (adoption_wrapper.REVISIONS[role], adoption_wrapper.BRANCHES[role], adoption_wrapper.ORIGINS[role]))
            archive_path = fixture.package / 'repositories.tar.gz'
            self.assertEqual(result['archive_sha256'], sha256_hex(archive_path.read_bytes()))
            self.assertEqual(stat.S_IMODE(archive_path.stat().st_mode), 0o600)
            expected = {'payload.json', *(name + '.py' for name in adoption_wrapper.MODULES),
                        *(role + '-' + kind + '.tar' for role in adoption_wrapper.REVISIONS for kind in ('source', 'git'))}
            with tarfile.open(archive_path, 'r:gz') as archive:
                self.assertEqual(set(archive.getnames()), expected)
                payload = json.load(archive.extractfile('payload.json'))
                for name in adoption_wrapper.MODULES:
                    self.assertEqual(sha256_hex(archive.extractfile(name + '.py').read()), result['source_hashes'][name])
                for role, item in payload['repositories'].items():
                    for kind, field in (('source', 'source_archive'), ('git', 'git_archive')):
                        body = archive.extractfile(role + '-' + kind + '.tar').read()
                        self.assertEqual((len(body), sha256_hex(body)), (item[field]['bytes'], item[field]['sha256']))
                    self.assertEqual({record['path'] for record in item['git_files']}, {'.git/HEAD', '.git/config', '.git/index'})
            self.assertEqual({path.name for path in fixture.package.iterdir()}, {'adoption.json', 'repositories.tar.gz'})
            self.assertEqual(self.prepare(fixture), result)
            self.assertEqual(len(fixture.calls), 3, 'A verified cached package must not be rebuilt.')

    def test_stale_ci_or_changed_module_stops_before_repackaging(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = self.fixture(temporary)
            fixture.state['github_actions_run'] = 'pending'
            write_fixture(fixture.review / 'review-state.json', json.dumps(fixture.state).encode())
            with self.assertRaisesRegex(adoption_wrapper.PreparationError, 'CI result'):
                self.prepare(fixture)
            self.assertEqual(fixture.calls, [])
            self.assertFalse(fixture.package.exists())
            fixture.state['github_actions_run'] = 'Verification and container-build passed; release skipped.'
            write_fixture(fixture.review / 'review-state.json', json.dumps(fixture.state).encode())
            result = self.prepare(fixture)
            before = (fixture.package / 'repositories.tar.gz').read_bytes()
            write_fixture(fixture.tools / adoption_wrapper.MODULES['private_repository_adoption'], b'# updated helper\n')
            with self.assertRaisesRegex(adoption_wrapper.PreparationError, 'existing adoption package differs'):
                self.prepare(fixture)
            self.assertEqual((fixture.package / 'repositories.tar.gz').read_bytes(), before)
            self.assertEqual(result['archive_sha256'], sha256_hex(before))

    def test_unexpected_snapshot_artifact_name_is_refused(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = self.fixture(temporary)
            def changed(*args, **kwargs):
                item = fixture.snapshot(*args, **kwargs)
                item['source']['filename'] = '../unreviewed-source.tar'
                return item
            with self.assertRaisesRegex(adoption_wrapper.PreparationError, 'artifact names differ'):
                self.prepare(fixture, snapshot=changed)
            self.assertFalse((fixture.package / 'adoption.json').exists())

    def test_metadata_file_whitelist_refuses_extra_missing_and_hardlinked_members(self):
        for kind in ('extra', 'missing', 'hardlink'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary).resolve()
                path = root / 'git-metadata.tar'
                files = {'.git/HEAD': b'head', '.git/index': b'index'}
                item = {'git_metadata_files': ['HEAD', 'index']}
                extra = []
                if kind == 'extra':
                    files['.git/hooks/post-checkout'] = b'unexpected hook'
                elif kind == 'missing':
                    files.pop('.git/index')
                else:
                    files.pop('.git/index')
                    link = tarfile.TarInfo('.git/index')
                    link.type, link.linkname = tarfile.LNKTYPE, '.git/HEAD'
                    extra.append(link)
                make_tar(path, files, directories=GIT_DIRS, extra=extra)
                with self.assertRaises(adoption_wrapper.PreparationError):
                    adoption_wrapper.metadata_records(path, item)

    def test_check_mode_never_loads_transport_or_opens_a_terminal(self):
        result = {'archive_bytes': 1024 * 1024}
        with patch.object(adoption_wrapper, 'prepare', return_value=result), \
                patch.object(adoption_wrapper, 'module', side_effect=AssertionError('Transport must not load.')) as transport, \
                patch.object(adoption_wrapper, 'open', side_effect=AssertionError('No terminal may open.'), create=True), \
                patch.object(adoption_wrapper.sys, 'argv', ['adopt-private-repositories.py', '--check']), \
                patch.object(adoption_wrapper.sys, 'platform', 'linux'), redirect_stdout(io.StringIO()) as output:
            adoption_wrapper.main()
        transport.assert_not_called()
        self.assertIn('package=OK', output.getvalue())


class RepositoryAdoptionTransportTests(unittest.TestCase):
    def test_commands_use_only_owner_entered_vps_passwords(self):
        value = {'adoption_token': ADOPTION_TOKEN, 'archive_bytes': 1234, 'archive_sha256': 'b' * 64}
        for mode in ('receive', 'apply'):
            command = adoption_wrapper.ssh_command(mode, value)
            self.assertEqual(command[0], 'ssh')
            self.assertEqual(command[-2], 'codex-christi@216.22.53.127')
            for setting in ('PubkeyAuthentication=no', 'PasswordAuthentication=yes',
                            'PreferredAuthentications=password', 'StrictHostKeyChecking=yes',
                            'ControlMaster=no', 'ControlPersist=no'):
                self.assertIn(setting, command)
            self.assertNotIn('-i', command)
            self.assertNotIn('github.com', command[-1])
            self.assertNotIn('credential.helper', command[-1])
            self.assertEqual('sudo -k' in command[-1], mode == 'apply')
            self.assertIn('-T' if mode == 'receive' else '-tt', command)
        with self.assertRaises(adoption_wrapper.PreparationError):
            adoption_wrapper.ssh_command('unknown', value)
        compile(adoption_wrapper.RECEIVE, '<reviewed-receiver>', 'exec')
        compile(adoption_wrapper.APPLY, '<reviewed-apply>', 'exec')


class RepositoryAdoptionBootstrapTests(unittest.TestCase):
    def fixture(self, temporary):
        home = Path(temporary).resolve() / 'home'
        home.mkdir(mode=0o700)
        (home / 'backups').mkdir(mode=0o700)
        return home

    def execute(self, code, home, arguments, data=b'', *, privileged=False):
        path_type = type(home)
        original = path_type('/home/codex-christi')
        def redirected(*parts):
            path = path_type(*parts)
            if path == original or original in path.parents:
                return home / path.relative_to(original)
            return path
        account = SimpleNamespace(pw_uid=os.getuid(), pw_gid=os.getgid(),
                                  pw_name='codex-christi', pw_dir='/home/codex-christi')
        stream, output, errors = io.BytesIO(data), io.StringIO(), io.StringIO()
        previous_umask = os.umask(0o077)
        try:
            with ExitStack() as stack:
                stack.enter_context(patch.object(pathlib, 'Path', side_effect=redirected))
                stack.enter_context(patch.object(pwd, 'getpwuid', return_value=account))
                stack.enter_context(patch.object(pwd, 'getpwnam', return_value=account))
                if privileged:
                    stack.enter_context(patch.object(os, 'geteuid', return_value=0))
                stack.enter_context(patch.object(sys, 'argv', ['bootstrap', *arguments]))
                stack.enter_context(patch.object(sys, 'stdin', SimpleNamespace(buffer=stream)))
                stack.enter_context(patch.dict(sys.modules, {}, clear=False))
                stack.enter_context(redirect_stdout(output))
                stack.enter_context(redirect_stderr(errors))
                exec(compile(code, '<reviewed-bootstrap-fixture>', 'exec'), {'__name__': '__bootstrap_fixture__'})
            return output.getvalue(), errors.getvalue(), stream.tell()
        finally:
            os.umask(previous_umask)

    def test_receiver_verifies_stream_and_reuses_only_identical_archive(self):
        with tempfile.TemporaryDirectory() as temporary:
            home = self.fixture(temporary)
            data = b'bounded synthetic repository package\n'
            arguments = [ADOPTION_TOKEN, str(len(data)), sha256_hex(data)]
            output, _, consumed = self.execute(adoption_wrapper.RECEIVE, home, arguments, data)
            target = home / 'backups' / ('repository-adoption-' + ADOPTION_TOKEN) / 'repositories.tar.gz'
            self.assertEqual(target.read_bytes(), data)
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
            self.assertEqual(consumed, len(data))
            self.assertIn('REPOSITORIES_RECEIVED=', output)
            identity = (target.stat().st_ino, target.stat().st_mtime_ns)
            self.execute(adoption_wrapper.RECEIVE, home, arguments, data)
            self.assertEqual((target.stat().st_ino, target.stat().st_mtime_ns), identity)
            with self.assertRaisesRegex(SystemExit, 'different repository package'):
                self.execute(adoption_wrapper.RECEIVE, home, [ADOPTION_TOKEN, str(len(data)), sha256_hex(b'different')], data)
            self.assertEqual(target.read_bytes(), data)

    def test_receiver_rejects_invalid_identity_bounds_and_corrupted_stream(self):
        cases = [(['bad-token', '1', 'b' * 64], b'x', 'identity'),
                 ([ADOPTION_TOKEN, str(adoption_wrapper.MAX_PACKAGE + 1), 'b' * 64], b'', 'bound'),
                 ([ADOPTION_TOKEN, '3', sha256_hex(b'abc')], b'ab', 'checksum'),
                 ([ADOPTION_TOKEN, '3', sha256_hex(b'abc')], b'abcd', 'longer')]
        for arguments, data, message in cases:
            with self.subTest(message=message), tempfile.TemporaryDirectory() as temporary:
                home = self.fixture(temporary)
                with self.assertRaisesRegex(SystemExit, message):
                    self.execute(adoption_wrapper.RECEIVE, home, arguments, data)
                target = home / 'backups' / ('repository-adoption-' + ADOPTION_TOKEN) / 'repositories.tar.gz'
                self.assertFalse(target.exists())

    def test_receiver_rejects_fifo_before_attempting_to_hash_it(self):
        self.assertIn('os.O_NONBLOCK', adoption_wrapper.RECEIVE)
        with tempfile.TemporaryDirectory() as temporary:
            home = self.fixture(temporary)
            folder = home / 'backups' / ('repository-adoption-' + ADOPTION_TOKEN)
            folder.mkdir(mode=0o700)
            os.mkfifo(folder / 'repositories.tar.gz', mode=0o600)
            with self.assertRaisesRegex(SystemExit, 'unexpected repository package file'):
                self.execute(adoption_wrapper.RECEIVE, home, [ADOPTION_TOKEN, '1', 'b' * 64], b'x')

    def apply_package(self, home, *, kind='valid'):
        folder = home / 'backups' / ('repository-adoption-' + ADOPTION_TOKEN)
        folder.mkdir(mode=0o700)
        files = {'payload.json': json.dumps({'adoption_token': ADOPTION_TOKEN}).encode(),
                 'private_release_cleanup.py': b'NAME = "fixture-cleanup"\n',
                 'private_install_probes.py': b'NAME = "fixture-probes"\n',
                 'private_repository_adoption.py': b'def run(payload, folder):\n    return {"status":"adopted-fixture"}\n'}
        files.update({role + '-' + part + '.tar': b'synthetic inner archive'
                      for role in ('frontend', 'nginx', 'edge') for part in ('source', 'git')})
        extra = []
        if kind == 'traversal':
            files['../outside.py'] = b'not permitted'
        elif kind == 'incomplete':
            del files['edge-source.tar']
        elif kind == 'hardlink':
            files.pop('edge-source.tar')
            link = tarfile.TarInfo('edge-source.tar')
            link.type, link.linkname = tarfile.LNKTYPE, 'frontend-source.tar'
            extra.append(link)
        archive = folder / 'repositories.tar.gz'
        descriptor = make_tar(archive, files, extra=extra, mode='w:gz')
        return folder, descriptor

    def test_apply_unpacks_only_the_complete_allowlisted_package_and_calls_reviewed_module(self):
        with tempfile.TemporaryDirectory() as temporary:
            home = self.fixture(temporary)
            folder, descriptor = self.apply_package(home)
            output, _, _ = self.execute(adoption_wrapper.APPLY, home, [ADOPTION_TOKEN, descriptor['sha256']], privileged=True)
            self.assertIn('PRIVATE_REPOSITORY_ADOPTION={"status":"adopted-fixture"}', output)
            self.assertTrue((folder / 'payload.json').is_file())
            self.assertTrue((folder / 'edge-git.tar').is_file())
            self.assertEqual(stat.S_IMODE((folder / 'payload.json').stat().st_mode), 0o600)

    def test_apply_refuses_archive_mutation_traversal_hardlink_and_missing_member(self):
        for kind, message in (('checksum', 'checksum'), ('traversal', 'Unexpected'),
                              ('hardlink', 'Unexpected'), ('incomplete', 'incomplete')):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temporary:
                home = self.fixture(temporary)
                folder, descriptor = self.apply_package(home, kind=kind)
                expected = 'f' * 64 if kind == 'checksum' else descriptor['sha256']
                with self.assertRaisesRegex(SystemExit, message):
                    self.execute(adoption_wrapper.APPLY, home, [ADOPTION_TOKEN, expected], privileged=True)
                self.assertFalse((folder.parent / 'outside.py').exists())
                self.assertFalse((folder / 'adoption-error.log').exists(), 'Invalid outer input must fail before module execution.')


# Login diagnostics

diagnostic = load_script('project_login_diagnostic', 'project_login_diagnostic.py')
login_wrapper = load_script('check_project_login', 'check-project-login.py')
ACCOUNT = 'codex-christi'


def journal(message, identifier='sshd'):
    return json.dumps({'SYSLOG_IDENTIFIER': identifier, 'MESSAGE': message})


class FilterTests(unittest.TestCase):
    def test_password_status_returns_only_fixed_categories(self):
        for value, expected in ((None, 'unavailable'), ('other-user P', 'unavailable'),
                                (ACCOUNT + ' P 11/24/2026 extra-private-fixture', 'password-set'),
                                (ACCOUNT + ' L', 'locked'), (ACCOUNT + ' NP', 'no-password'),
                                (ACCOUNT + ' $y$private-hash-fixture', 'unavailable')):
            with self.subTest(expected=expected):
                self.assertEqual(diagnostic.password_status(value), expected)

    def test_dates_and_policy_are_restricted_to_reviewed_fields_and_safe_values(self):
        dates = diagnostic.password_dates(
            'Last password change : Nov 21, 2026\nAccount expires : never\n'
            'Password expires : $y$private-hash-fixture\nPrivate hash : private-value-fixture\n')
        self.assertEqual(dates, {'Last password change': 'Nov 21, 2026', 'Account expires': 'never'})
        policy = diagnostic.ssh_policy(
            'passwordauthentication yes\nusepam yes\nauthenticationmethods publickey,password\n'
            'hostkey /private-value-fixture\nallowusers unsafe;private-value-fixture\n')
        self.assertEqual(policy, {'passwordauthentication': 'yes', 'usepam': 'yes',
                                  'authenticationmethods': 'publickey,password'})

    def test_journal_returns_categories_without_messages_addresses_or_other_users(self):
        output = '\n'.join([
            journal('Failed password for codex-christi from 192.0.2.25 private-message-fixture'),
            journal('pam_faillock(sshd:auth): user codex-christi temporarily locked', 'sshd-auth'),
            journal('Accepted publickey for codex-christi from 2001:db8::7', 'sshd-session'),
            journal('Accepted password for unrelated-user from 192.0.2.99'),
            journal('User codex-christi-backup not allowed'),
            journal('User notcodex-christi account has expired'),
            journal('User codex-christi not allowed', 'sudo'),
            json.dumps({'SYSLOG_IDENTIFIER': 'sshd', 'MESSAGE': {'invalid': 'private-message-fixture'}}),
            'not-valid-json-private-message-fixture',
        ])
        result = diagnostic.login_events(output)
        self.assertEqual(result, ['key-login-accepted', 'pam-failure-counter',
                                  'password-rejected', 'temporary-authentication-lockout'])
        for value in ('private-message-fixture', '192.0.2.', '2001:db8', 'unrelated-user'):
            self.assertNotIn(value, json.dumps(result))

    def test_connection_context_refuses_invalid_addresses_ports_or_injected_fields(self):
        self.assertEqual(diagnostic.connection_context('192.0.2.25 55000 198.51.100.7 22'),
                         'user=codex-christi,addr=192.0.2.25,host=192.0.2.25,laddr=198.51.100.7,lport=22')
        for value in ('hostname 55000 198.51.100.7 22', '192.0.2.25 0 198.51.100.7 22',
                      '192.0.2.25 55000 198.51.100.7 65536', '192.0.2.25 5 198.51.100.7 22 extra'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                diagnostic.connection_context(value)


class CollectionTests(unittest.TestCase):
    def collect_fixture(self, unavailable=False):
        commands = []
        def execute(arguments, **kwargs):
            commands.append(arguments)
            self.assertEqual(kwargs['timeout'], 5)
            self.assertTrue(kwargs['capture_output'])
            self.assertTrue(kwargs['text'])
            self.assertEqual(set(kwargs['env']), {'PATH', 'LC_ALL', 'LANG'})
            self.assertFalse(kwargs.get('shell', False))
            if arguments == ['/usr/bin/passwd', '-S', ACCOUNT]:
                output = ACCOUNT + ' P 11/21/2026 private-value-fixture\n'
            elif arguments == ['/usr/bin/chage', '-l', ACCOUNT]:
                output = 'Account expires : never\nPrivate field : private-value-fixture\n'
            elif arguments[:3] == ['/usr/sbin/sshd', '-T', '-C']:
                self.assertEqual(arguments[3], diagnostic.connection_context('192.0.2.25 55000 198.51.100.7 22'))
                output = 'passwordauthentication yes\nusepam yes\nhostkey private-value-fixture\n'
            elif arguments == ['journalctl', '-u', 'ssh.service', '-u', 'sshd.service', '--since=-15min',
                               '--no-pager', '-n', '160', '-o', 'json']:
                output = journal('Failed password for codex-christi from 192.0.2.25 private-value-fixture')
                output += '\n' + journal('Accepted password for unrelated-user from 192.0.2.99')
            elif (arguments[:2] == ['systemctl', 'show']
                  and arguments[2] in {ACCOUNT + '-password-expiry.timer', ACCOUNT + '-password-expiry.service'}
                  and arguments[3] == '--property=LoadState,ActiveState,SubState,NextElapseUSecRealtime,LastTriggerUSec,Result'):
                output = 'LoadState=loaded\nActiveState=active\nResult=success\nEnvironment=private-value-fixture\n'
            else:
                self.fail('Unexpected or mutating diagnostic command: ' + repr(arguments))
            return SimpleNamespace(returncode=7 if unavailable else 0,
                                   stdout='private-error-fixture' if unavailable else output,
                                   stderr='private-error-fixture')
        account = SimpleNamespace(pw_shell='/bin/bash', pw_passwd='$y$private-hash-fixture',
                                  pw_gecos='private-person-fixture')
        with patch.object(diagnostic.os, 'geteuid', return_value=0), \
                patch.object(diagnostic.pwd, 'getpwnam', return_value=account), \
                patch.object(diagnostic.os, 'access', return_value=True), \
                patch.object(diagnostic, 'read_command', wraps=diagnostic.read_command) as read, \
                patch.object(diagnostic.subprocess, 'run', side_effect=execute):
            report = diagnostic.collect('192.0.2.25 55000 198.51.100.7 22')
        self.assertEqual(read.call_count, 6)
        for value in ('private-value-fixture', 'private-error-fixture', 'private-hash-fixture',
                      'private-person-fixture', 'unrelated-user', '192.0.2.', '198.51.100.'):
            self.assertNotIn(value, json.dumps(report))
        self.assertEqual(len(commands), 6)
        return report

    def test_collect_queries_only_account_metadata_with_read_only_commands(self):
        report = self.collect_fixture()
        self.assertEqual(report['account'], ACCOUNT)
        self.assertEqual(report['scope'], 'read-only-login-metadata')
        self.assertEqual(report['password_status'], 'password-set')
        self.assertEqual(report['recent_login_event_categories'], ['password-rejected'])
        self.assertEqual(report['password_cutoff_timer'],
                         {'LoadState': 'loaded', 'ActiveState': 'active', 'Result': 'success'})
        self.assertEqual(report['unavailable_checks'], [])

    def test_failed_commands_are_unavailable_without_raw_errors(self):
        report = self.collect_fixture(unavailable=True)
        self.assertEqual(report['password_status'], 'unavailable')
        self.assertEqual(len(report['unavailable_checks']), 6)
        self.assertEqual(report['effective_ssh_policy'], {})
        self.assertEqual(report['recent_login_event_categories'], [])
        for error in (FileNotFoundError('private-error-fixture'),
                      subprocess.TimeoutExpired(['private-error-fixture'], 5)):
            with patch.object(diagnostic.subprocess, 'run', side_effect=error):
                self.assertIsNone(diagnostic.read_command(['synthetic-read-only-command']))

    def test_local_check_does_not_load_transport_or_run_remote_processes(self):
        output = io.StringIO()
        with patch.object(sys, 'argv', ['check-project-login.py', '--check']), \
                patch.object(login_wrapper.importlib.util, 'spec_from_file_location') as transport, \
                patch.object(subprocess, 'run') as run, patch.object(subprocess, 'Popen') as spawn, \
                patch.object(login_wrapper.Path, 'home') as home, redirect_stdout(output):
            login_wrapper.main()
        transport.assert_not_called()
        run.assert_not_called()
        spawn.assert_not_called()
        home.assert_not_called()
        self.assertIn('syntax=OK', output.getvalue())


class OwnerEnvironmentTests(unittest.TestCase):
    def test_owner_ssh_keeps_only_the_agent_addition_and_leaves_shared_filter_unchanged(self):
        transport = load_script('owner_environment_transport', 'build-private-release.py')
        fixture = {'PATH': '/fixture/bin', 'HOME': '/fixture/home',
                   'SSH_AUTH_SOCK': '/fixture/agent.sock', 'SSH_AGENT_PID': '1234',
                   'SESSION_SECRET': 'private-fixture', 'UNRELATED_SETTING': 'unrelated-fixture',
                   'DOCKER_HOST': 'ssh://unrelated-fixture'}
        with patch.dict(login_wrapper.os.environ, fixture, clear=True):
            before = transport.qa.clean_environment()
            environment = login_wrapper.owner_ssh_environment(transport)
            self.assertEqual(transport.qa.clean_environment(), before)
            self.assertEqual(dict(login_wrapper.os.environ), fixture)
        self.assertEqual(before, {'PATH': '/fixture/bin', 'HOME': '/fixture/home'})
        self.assertEqual(environment, {**before, 'SSH_AUTH_SOCK': '/fixture/agent.sock'})

    def test_missing_or_empty_agent_is_not_injected(self):
        baseline = {'PATH': '/fixture/bin', 'HOME': '/fixture/home'}
        transport = SimpleNamespace(qa=SimpleNamespace(clean_environment=lambda: dict(baseline)))
        for fixture in ({}, {'SSH_AUTH_SOCK': ''}):
            with self.subTest(agent_present=bool(fixture)), patch.dict(login_wrapper.os.environ, fixture, clear=True):
                self.assertEqual(login_wrapper.owner_ssh_environment(transport), baseline)
        self.assertEqual(baseline, {'PATH': '/fixture/bin', 'HOME': '/fixture/home'})

    def test_owner_invocation_forwards_the_agent_to_the_ssh_child(self):
        transport = SimpleNamespace(
            qa=SimpleNamespace(clean_environment=lambda: {'PATH': '/fixture/bin'}),
            run_interactive_ssh=Mock(return_value=SimpleNamespace(returncode=0)), BuildError=RuntimeError)
        spec = SimpleNamespace(loader=SimpleNamespace(exec_module=Mock()))
        terminal = io.BytesIO()
        with patch.object(sys, 'argv', ['check-project-login.py']), \
                patch.object(login_wrapper.sys, 'platform', 'darwin'), \
                patch.object(login_wrapper.os, 'geteuid', return_value=501), \
                patch.dict(login_wrapper.os.environ, {'SSH_AUTH_SOCK': '/fixture/agent.sock',
                                               'SESSION_SECRET': 'private-fixture'}, clear=True), \
                patch.object(login_wrapper.Path, 'home', return_value=Path('/fixture/home')), \
                patch.object(login_wrapper.Path, 'is_file', return_value=True), \
                patch.object(login_wrapper.importlib.util, 'spec_from_file_location', return_value=spec), \
                patch.object(login_wrapper.importlib.util, 'module_from_spec', return_value=transport), \
                patch('builtins.open', return_value=terminal), redirect_stdout(io.StringIO()):
            login_wrapper.main()
        arguments, used_terminal, environment, stage = transport.run_interactive_ssh.call_args.args
        self.assertIs(used_terminal, terminal)
        self.assertEqual(environment, {'PATH': '/fixture/bin', 'SSH_AUTH_SOCK': '/fixture/agent.sock'})
        self.assertIn('leaseadmin@216.22.53.127', arguments)
        self.assertIn('PubkeyAuthentication=yes', arguments)
        self.assertIn('PasswordAuthentication=no', arguments)
        self.assertEqual(stage, 'Owner login diagnostic')


# Rehearsal command

rehearsal_cli_wrapper = load_script('rehearse_private_release', 'rehearse-private-release.py')
REHEARSAL_CLI_TOKEN = 'a' * 12
RESUME_TOKEN = '903306d893a3'
ROOT_HELPER = '''def run(request, checkpoint):
    return {"status": "fixture-completed", "token": request["token"], "checkpoint": str(checkpoint)}
'''
REHEARSAL_CLI_SECRET = 'secret-canary-must-never-be-printed'
IMAGE = 'sha256:' + '1' * 64
REHEARSAL_CLI_NEW = 'sha256:' + '2' * 64


def encode(value):
    return base64.b64encode(zlib.compress(json.dumps(value, sort_keys=True).encode())).decode('ascii')


class RehearsalCommandPackageTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='codex-rehearsal-package-test-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.directory = self.root / 'scripts'
        self.directory.mkdir()
        self.review = self.root / 'review'
        self.review.mkdir()
        (self.review / 'bundles').mkdir()
        (self.review / 'adoption').mkdir()
        self.package = self.review / 'rehearsal'
        for filename in rehearsal_cli_wrapper.MODULES.values():
            (self.directory / filename).write_text('VALUE = "reviewed fixture"\n')
        self.state = {'frontend': {'review_commit': rehearsal_cli_wrapper.REVISION, 'branch': 'review/leaseweb'},
                      'github_actions_run': 'Verification and container-build passed; release skipped.'}
        self.save_state()
        (self.review / 'adoption/completed.json').write_text(json.dumps({
            'status': 'command-completed', 'remote_receipt':
            '/home/codex-christi/backups/repository-adoption-' + rehearsal_cli_wrapper.ADOPTION_TOKEN + '/adoption-report.json'}))
        self.bundle = self.review / 'bundles/frontend-revision-env.bundle'
        self.bundle.write_bytes(b'fixture Git bundle\n')
        self.git_calls = []
        self.addCleanup(patch.stopall)
        patch.object(rehearsal_cli_wrapper, 'DIRECTORY', self.directory).start()
        patch.object(rehearsal_cli_wrapper, 'REVIEW', self.review).start()
        patch.object(rehearsal_cli_wrapper, 'PACKAGE', self.package).start()
        patch.object(rehearsal_cli_wrapper, 'git', side_effect=self.git).start()

    def save_state(self):
        (self.review / 'review-state.json').write_text(json.dumps(self.state))

    def git(self, arguments):
        self.git_calls.append(arguments)
        if arguments == ['rev-parse', 'HEAD']:
            return rehearsal_cli_wrapper.REVISION + '\n'
        if arguments == ['symbolic-ref', '--short', 'HEAD']:
            return 'review/leaseweb\n'
        if arguments == ['rev-parse', 'HEAD^']:
            return rehearsal_cli_wrapper.PARENT + '\n'
        if arguments == ['status', '--porcelain=v1', '--untracked-files=normal']:
            return ''
        if arguments == ['bundle', 'verify', str(self.bundle)]:
            return ''
        if arguments == ['bundle', 'list-heads', str(self.bundle)]:
            return rehearsal_cli_wrapper.REVISION + ' refs/heads/review/leaseweb\n'
        self.fail('Unsupported local Git fixture call: ' + repr(arguments))

    def test_exact_request_helpers_and_bundle_are_packaged_without_expanded_files(self):
        value, encoded = rehearsal_cli_wrapper.prepare()
        payload = rehearsal_cli_wrapper.decode_payload(encoded)
        self.assertEqual(payload['request']['revision'], rehearsal_cli_wrapper.REVISION)
        self.assertEqual(payload['request']['parent'], rehearsal_cli_wrapper.PARENT)
        self.assertEqual(payload['request']['adoption_token'], rehearsal_cli_wrapper.ADOPTION_TOKEN)
        self.assertEqual(set(payload['modules']), set(rehearsal_cli_wrapper.MODULES))
        for name, item in payload['modules'].items():
            self.assertEqual(hashlib.sha256(item['source'].encode()).hexdigest(), item['sha256'])
            self.assertEqual(item['sha256'], value['source_hashes'][name])
        data = base64.b64decode(payload['bundle']['data'], validate=True)
        self.assertEqual(data, self.bundle.read_bytes())
        self.assertEqual(payload['request']['bundle_sha256'], hashlib.sha256(data).hexdigest())
        self.assertEqual(payload['request']['bundle_bytes'], len(data))
        self.assertEqual({path.name for path in self.package.iterdir()}, {'request.b64', 'rehearsal.json'})
        self.assertEqual(os.stat(self.package).st_mode & 0o777, 0o700)
        self.assertTrue(all(os.stat(path).st_mode & 0o777 == 0o600 for path in self.package.iterdir()))
        before = {path.name: (path.stat().st_ino, path.read_bytes()) for path in self.package.iterdir()}
        self.assertEqual(rehearsal_cli_wrapper.prepare(), (value, encoded))
        self.assertEqual(before, {path.name: (path.stat().st_ino, path.read_bytes()) for path in self.package.iterdir()})
        self.assertTrue(all(arguments[0] in {'rev-parse', 'symbolic-ref', 'status', 'bundle'}
                            for arguments in self.git_calls))

    def test_pending_ci_or_wrong_adoption_stops_before_any_package_is_written(self):
        self.state['github_actions_run'] = 'pending'
        self.save_state()
        with self.assertRaises(rehearsal_cli_wrapper.PreparationError):
            rehearsal_cli_wrapper.prepare()
        self.assertFalse(self.package.exists())
        self.state['github_actions_run'] = 'Verification and container-build passed; release skipped.'
        self.save_state()
        (self.review / 'adoption/completed.json').write_text(json.dumps({'status': 'not-completed'}))
        with self.assertRaises(rehearsal_cli_wrapper.PreparationError):
            rehearsal_cli_wrapper.prepare()
        self.assertFalse(self.package.exists())

    def test_dirty_or_moved_review_and_wrong_bundle_ref_are_refused(self):
        for changed, result in ((['rev-parse', 'HEAD'], 'f' * 40 + '\n'),
                                (['status', '--porcelain=v1', '--untracked-files=normal'], ' M owner-edit\n'),
                                (['bundle', 'list-heads', str(self.bundle)], rehearsal_cli_wrapper.REVISION + ' refs/heads/main\n')):
            with self.subTest(changed=changed):
                def altered(arguments):
                    return result if arguments == changed else self.git(arguments)
                with patch.object(rehearsal_cli_wrapper, 'git', side_effect=altered), self.assertRaises(rehearsal_cli_wrapper.PreparationError):
                    rehearsal_cli_wrapper.prepare()
                self.assertFalse(self.package.exists())

    def test_changed_helper_and_corrupted_cached_data_are_preserved_for_review(self):
        rehearsal_cli_wrapper.prepare()
        path = self.package / 'request.b64'
        original = path.read_bytes()
        helper = self.directory / rehearsal_cli_wrapper.MODULES['private_release_rehearsal']
        helper.write_text('VALUE = "new owner helper"\n')
        with self.assertRaises(rehearsal_cli_wrapper.PreparationError):
            rehearsal_cli_wrapper.prepare()
        self.assertEqual(path.read_bytes(), original)
        helper.write_text('VALUE = "reviewed fixture"\n')
        path.write_bytes(original[:-4] + b'AAAA')
        with self.assertRaises(rehearsal_cli_wrapper.PreparationError):
            rehearsal_cli_wrapper.prepare()
        self.assertEqual(path.read_bytes(), original[:-4] + b'AAAA')

    def test_cached_payload_is_compared_with_current_source_even_if_descriptor_hash_is_changed(self):
        rehearsal_cli_wrapper.prepare()
        path = self.package / 'request.b64'
        payload = rehearsal_cli_wrapper.decode_payload(path.read_bytes())
        payload['request']['revision'] = 'f' * 40
        encoded = base64.b64encode(zlib.compress(json.dumps(payload).encode()))
        path.write_bytes(encoded)
        descriptor = self.package / 'rehearsal.json'
        value = json.loads(descriptor.read_text())
        value['encoded_bytes'] = len(encoded)
        value['encoded_sha256'] = hashlib.sha256(encoded).hexdigest()
        descriptor.write_text(json.dumps(value))
        with self.assertRaises(rehearsal_cli_wrapper.PreparationError):
            rehearsal_cli_wrapper.prepare()

    def test_check_mode_does_not_load_transport_or_open_a_terminal(self):
        with patch('sys.argv', ['rehearse-private-release.py', '--check']), \
                patch.object(rehearsal_cli_wrapper, 'module', side_effect=AssertionError('transport was loaded')), \
                patch('builtins.open', side_effect=AssertionError('terminal was opened')), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            rehearsal_cli_wrapper.main()
        self.assertIn('package=OK', output.getvalue())
        self.assertFalse((self.package / 'completed.json').exists())

    def test_nonregular_and_redirected_local_inputs_are_refused_without_blocking(self):
        for kind in ('fifo', 'symlink'):
            with self.subTest(kind=kind):
                target = self.root / ('input-' + kind)
                if kind == 'fifo':
                    os.mkfifo(target)
                else:
                    target.symlink_to(self.bundle)
                with self.assertRaises(rehearsal_cli_wrapper.PreparationError):
                    rehearsal_cli_wrapper.read(target)

    def original_recipe(self):
        with patch.object(os, 'urandom', return_value=bytes.fromhex(rehearsal_cli_wrapper.RESUME_TOKEN)):
            rehearsal_cli_wrapper.prepare()
        return {path.name: (path.stat().st_ino, path.read_bytes()) for path in self.package.iterdir()}

    def assert_original_recipe(self, before):
        self.assertEqual(before, {name: ((self.package / name).stat().st_ino,
                                        (self.package / name).read_bytes()) for name in before})

    def test_resume_uses_a_separate_frozen_recipe_and_preserves_original_inputs(self):
        before = self.original_recipe()
        helper = self.directory / rehearsal_cli_wrapper.MODULES['private_release_rehearsal']
        helper.write_text('VALUE = "updated resume fixture"\n')
        with patch.object(rehearsal_cli_wrapper, 'prepare', side_effect=AssertionError('old preparation must not run')):
            value, encoded = rehearsal_cli_wrapper.prepare_resume()
        payload = rehearsal_cli_wrapper.decode_payload(encoded)
        self.assertEqual(payload['request']['operation'], 'private-release-rehearsal-resume')
        self.assertEqual(payload['request']['resume_token'], rehearsal_cli_wrapper.RESUME_TOKEN)
        self.assertNotEqual(payload['request']['token'], rehearsal_cli_wrapper.RESUME_TOKEN)
        self.assertEqual(len(payload['request']), 9)
        self.assertEqual(payload['modules']['private_release_rehearsal']['source'], helper.read_text())
        self.assertEqual(value['resume_token'], rehearsal_cli_wrapper.RESUME_TOKEN)
        self.assertEqual(set(path.name for path in (self.package / 'resume').iterdir()),
                         {'request.b64', 'rehearsal.json'})
        self.assertEqual(rehearsal_cli_wrapper.prepare_resume(), (value, encoded))
        self.assertEqual(rehearsal_cli_wrapper.diagnostic_identity()['token'], rehearsal_cli_wrapper.RESUME_TOKEN)
        self.assert_original_recipe(before)
        with self.assertRaises(rehearsal_cli_wrapper.PreparationError):
            rehearsal_cli_wrapper.prepare()

    def test_resume_refuses_changed_original_identity_or_encoded_data(self):
        self.original_recipe()
        descriptor = self.package / 'rehearsal.json'
        original = descriptor.read_bytes()
        value = json.loads(original)
        value.update(token='b' * 12,
                     remote_directory='/home/codex-christi/backups/frontend-release-rehearsal-' + 'b' * 12)
        descriptor.write_text(json.dumps(value))
        with self.assertRaises(rehearsal_cli_wrapper.PreparationError):
            rehearsal_cli_wrapper.prepare_resume()
        self.assertFalse((self.package / 'resume').exists())
        descriptor.write_bytes(original)
        request = self.package / 'request.b64'
        request.write_bytes(request.read_bytes()[:-4] + b'AAAA')
        with self.assertRaises(rehearsal_cli_wrapper.PreparationError):
            rehearsal_cli_wrapper.prepare_resume()
        self.assertFalse((self.package / 'resume').exists())

    def test_resume_cache_refuses_new_helper_edits_without_regenerating_either_recipe(self):
        original = self.original_recipe()
        rehearsal_cli_wrapper.prepare_resume()
        resumed = self.package / 'resume'
        retained = {path.name: (path.stat().st_ino, path.read_bytes()) for path in resumed.iterdir()}
        (self.directory / rehearsal_cli_wrapper.MODULES['private_release_rehearsal']).write_text('VALUE = "later owner edit"\n')
        with self.assertRaises(rehearsal_cli_wrapper.PreparationError):
            rehearsal_cli_wrapper.prepare_resume()
        self.assertEqual(retained, {path.name: (path.stat().st_ino, path.read_bytes()) for path in resumed.iterdir()})
        self.assert_original_recipe(original)

    def test_resume_check_bypasses_old_prepare_transport_and_terminal(self):
        before = self.original_recipe()
        with patch('sys.argv', ['rehearse-private-release.py', '--resume', '--check']), \
                patch.object(rehearsal_cli_wrapper, 'prepare', side_effect=AssertionError('old preparation must not run')), \
                patch.object(rehearsal_cli_wrapper, 'module', side_effect=AssertionError('transport must not load')), \
                patch('builtins.open', side_effect=AssertionError('terminal must not open')), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            rehearsal_cli_wrapper.main()
        self.assertIn('resume package=OK', output.getvalue())
        self.assert_original_recipe(before)
        self.assertFalse((self.package / 'completed.json').exists())
        self.assertFalse((self.package / 'resume/completed.json').exists())


class RehearsalCommandTransportTests(unittest.TestCase):
    def test_owner_password_only_ssh_and_sudo_use_pinned_host_and_bounded_timeout(self):
        arguments = rehearsal_cli_wrapper.ssh_command(base64.b64encode(b'reviewed code').decode())
        self.assertEqual(arguments[0], 'ssh')
        self.assertEqual(arguments[-2], rehearsal_cli_wrapper.HOST)
        for value in ('ControlMaster=no', 'ControlPersist=no', 'StrictHostKeyChecking=yes',
                      'PubkeyAuthentication=no', 'PasswordAuthentication=yes',
                      'PreferredAuthentications=password', 'NumberOfPasswordPrompts=2'):
            self.assertIn(value, arguments)
        self.assertIn('-tt', arguments)
        self.assertNotIn('-i', arguments)
        self.assertNotIn('BatchMode=yes', arguments)
        self.assertIn('sudo -k', arguments[-1])
        self.assertIn('sudo timeout --foreground --signal=TERM --kill-after=360s 3300s', arguments[-1])
        self.assertNotIn('still waiting', arguments[-1])

    def test_invalid_transport_payload_is_rejected(self):
        for value in ('', 'x' * (rehearsal_cli_wrapper.MAX_ENCODED + 1), 'not-shell;data'):
            with self.subTest(value=value[:20]), self.assertRaises(rehearsal_cli_wrapper.PreparationError):
                rehearsal_cli_wrapper.ssh_command(value)

    def test_local_git_environment_disables_network_helpers_and_optional_index_writes(self):
        with patch.object(rehearsal_cli_wrapper.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, b'fixture')) as run:
            self.assertEqual(rehearsal_cli_wrapper.git(['rev-parse', 'HEAD']), 'fixture')
        command = run.call_args.args[0]
        environment = run.call_args.kwargs['env']
        self.assertIn('credential.helper=', command)
        self.assertEqual(environment['GIT_CONFIG_GLOBAL'], '/dev/null')
        self.assertEqual(environment['GIT_ALLOW_PROTOCOL'], 'file')
        self.assertEqual(environment['GIT_SSH_COMMAND'], '/bin/false')
        self.assertEqual(environment['GIT_OPTIONAL_LOCKS'], '0')
        self.assertNotIn('HOME', environment)


class MainTests(unittest.TestCase):
    def invoke(self, directory, code, arguments=()):
        value = {'remote_directory': '/home/codex-christi/backups/frontend-release-rehearsal-' + 'a' * 12}
        transport = SimpleNamespace(
            qa=SimpleNamespace(clean_environment=lambda: {'PATH': '/fixture/bin'}),
            run_interactive_ssh=lambda *args, **kwargs: None)
        with patch.object(rehearsal_cli_wrapper, 'PACKAGE', directory), \
                patch.object(rehearsal_cli_wrapper, 'prepare', return_value=(value, 'cmV2aWV3ZWQ=')), \
                patch.object(rehearsal_cli_wrapper, 'prepare_resume', return_value=(value, 'cmV2aWV3ZWQ=')), \
                patch.object(rehearsal_cli_wrapper, 'module', return_value=transport) as load, \
                patch.object(transport, 'run_interactive_ssh',
                             return_value=subprocess.CompletedProcess([], code)) as run, \
                patch('sys.argv', ['rehearse-private-release.py', *arguments]), \
                patch('sys.platform', 'darwin'), patch.object(os, 'geteuid', return_value=1001), \
                patch('builtins.open', return_value=io.BytesIO()) as terminal, \
                contextlib.redirect_stdout(io.StringIO()) as output, \
                contextlib.redirect_stderr(io.StringIO()) as diagnostic:
            error = None
            try:
                rehearsal_cli_wrapper.main()
            except SystemExit as caught:
                error = caught
        return SimpleNamespace(error=error, output=output.getvalue(), diagnostic=diagnostic.getvalue(),
                               run=run, load=load, terminal=terminal)

    def test_only_successful_owner_command_records_completion(self):
        with tempfile.TemporaryDirectory(prefix='codex-rehearsal-main-test-') as temporary:
            directory = Path(temporary).resolve()
            result = self.invoke(directory, 1)
            self.assertEqual(result.error.code, 1)
            self.assertFalse((directory / 'completed.json').exists())
            result = self.invoke(directory, 0)
            self.assertIsNone(result.error)
            result.run.assert_called_once()
            self.assertEqual(result.run.call_args.kwargs['timeout'], 3780)
            self.assertEqual(result.run.call_args.args[0][-2], rehearsal_cli_wrapper.HOST)
            self.assertEqual(result.terminal.call_args.args[0], '/dev/tty')
            value = json.loads((directory / 'completed.json').read_bytes())
            self.assertEqual(value['status'], 'command-completed')
            self.assertTrue(value['remote_receipt'].endswith('/rehearsal-report.json'))
            self.assertIn('command completed', result.output)

    def test_completed_command_refuses_to_open_another_ssh_session(self):
        with tempfile.TemporaryDirectory(prefix='codex-rehearsal-main-test-') as temporary:
            directory = Path(temporary).resolve()
            path = directory / 'completed.json'
            path.write_bytes(b'{"status":"owner-retained"}\n')
            result = self.invoke(directory, 0)
            self.assertEqual(result.error.code, 1)
            result.load.assert_not_called()
            result.run.assert_not_called()
            result.terminal.assert_not_called()
            self.assertEqual(path.read_bytes(), b'{"status":"owner-retained"}\n')

    def test_resume_uses_the_same_owner_transport_and_its_own_completion_record(self):
        with tempfile.TemporaryDirectory(prefix='codex-rehearsal-main-test-') as temporary:
            directory = Path(temporary).resolve()
            (directory / 'resume').mkdir()
            original = directory / 'completed.json'
            original.write_bytes(b'{"status":"original-owner-record"}\n')
            result = self.invoke(directory, 0, ['--resume'])
            self.assertIsNone(result.error)
            result.run.assert_called_once()
            self.assertEqual(result.run.call_args.kwargs['timeout'], 3780)
            self.assertIn('Resuming the built private frontend release', result.output)
            self.assertEqual(original.read_bytes(), b'{"status":"original-owner-record"}\n')
            self.assertEqual(json.loads((directory / 'resume/completed.json').read_bytes())['status'], 'command-completed')


class RehearsalCommandBootstrapTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='codex-rehearsal-bootstrap-test-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.home = self.root / 'home'
        self.base = self.home / 'backups'
        self.base.mkdir(parents=True, mode=0o700)
        self.folder = self.base / ('frontend-release-rehearsal-' + REHEARSAL_CLI_TOKEN)
        self.owner = SimpleNamespace(pw_name='codex-christi', pw_dir=str(self.home),
                                     pw_uid=os.getuid(), pw_gid=os.getgid())
        self.payload = self.make_payload()

    def make_payload(self, root_helper=ROOT_HELPER):
        bundle = b'# inert Git bundle fixture\n'
        sources = {'private_release_cleanup': 'VALUE = "fixture-core"\n',
                   'private_install_probes': 'VALUE = "fixture-probes"\n',
                   'private_release_rehearsal': root_helper}
        request = {'schema': 1, 'operation': 'private-release-rehearsal', 'token': REHEARSAL_CLI_TOKEN,
                   'revision': rehearsal_cli_wrapper.REVISION, 'parent': rehearsal_cli_wrapper.PARENT,
                   'adoption_token': rehearsal_cli_wrapper.ADOPTION_TOKEN,
                   'bundle_bytes': len(bundle), 'bundle_sha256': sha256_hex(bundle)}
        return {'schema': 1, 'request': request,
                'modules': {name: {'source': source, 'sha256': sha256_hex(source.encode())}
                            for name, source in sources.items()},
                'bundle': {'data': base64.b64encode(bundle).decode('ascii'),
                           'bytes': len(bundle), 'sha256': sha256_hex(bundle)}}

    def execute(self, payload=None, *, encoded=None):
        source = rehearsal_cli_wrapper.BOOTSTRAP.replace('/home/codex-christi', str(self.home))
        output, diagnostic = io.StringIO(), io.StringIO()
        error = None
        previous_umask = os.umask(0o077)
        try:
            with ExitStack() as stack:
                stack.enter_context(patch.object(sys, 'argv', ['bootstrap', encoded if encoded is not None
                                                               else encode(payload or self.payload)]))
                stack.enter_context(patch.object(os, 'geteuid', return_value=0))
                stack.enter_context(patch.object(pwd, 'getpwnam', return_value=self.owner))
                stack.enter_context(patch.object(os, 'chown', return_value=None))
                stack.enter_context(patch.object(os, 'fchown', return_value=None))
                stack.enter_context(patch.dict(sys.modules))
                stack.enter_context(redirect_stdout(output))
                stack.enter_context(redirect_stderr(diagnostic))
                try:
                    exec(compile(source, '<private-rehearsal-bootstrap-test>', 'exec'), {})
                except BaseException as caught:
                    error = caught
        finally:
            os.umask(previous_umask)
        return SimpleNamespace(error=error, output=output.getvalue(), diagnostic=diagnostic.getvalue())

    def assert_refused(self, result, text=None):
        self.assertIsNotNone(result.error)
        self.assertNotIn('PRIVATE_RELEASE_REHEARSAL=', result.output)
        if text is not None:
            self.assertIn(text, str(result.error))

    def test_complete_allowlisted_payload_invokes_only_inert_helpers(self):
        result = self.execute()
        self.assertIsNone(result.error, result.diagnostic)
        lines = result.output.splitlines()
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith('PRIVATE_RELEASE_REHEARSAL='))
        report = json.loads(lines[0].split('=', 1)[1])
        self.assertEqual(report, {'status': 'fixture-completed', 'token': REHEARSAL_CLI_TOKEN,
                                  'checkpoint': str(self.folder)})
        expected = {'request.json', 'frontend-revision-env.bundle',
                    *(name + '.py' for name in rehearsal_cli_wrapper.MODULES)}
        self.assertEqual({path.name for path in self.folder.iterdir()}, expected)
        self.assertEqual(json.loads((self.folder / 'request.json').read_bytes()), self.payload['request'])
        self.assertEqual(stat.S_IMODE(self.folder.stat().st_mode), 0o700)
        self.assertTrue(all(stat.S_IMODE(path.stat().st_mode) == 0o600 for path in self.folder.iterdir()))

    def test_resume_request_is_passed_exactly_to_the_inert_helper(self):
        helper = ('def run(request, checkpoint):\n'
                  '    return {"status": "fixture-resumed", "request": request, "checkpoint": str(checkpoint)}\n')
        payload = self.make_payload(helper)
        payload['request'].update(operation='private-release-rehearsal-resume', resume_token=RESUME_TOKEN)
        self.assertEqual(len(payload['request']), 9)
        result = self.execute(payload)
        self.assertIsNone(result.error, result.diagnostic)
        report = json.loads(result.output.split('=', 1)[1])
        self.assertEqual(report, {'status': 'fixture-resumed', 'request': payload['request'],
                                  'checkpoint': str(self.folder)})
        self.assertEqual(json.loads((self.folder / 'request.json').read_bytes()), payload['request'])
        self.assertNotEqual(payload['request']['token'], payload['request']['resume_token'])

    def test_normal_and_resume_requests_refuse_extra_missing_or_unreviewed_resume_fields(self):
        resume = copy.deepcopy(self.payload)
        resume['request'].update(operation='private-release-rehearsal-resume', resume_token=RESUME_TOKEN)
        changes = []
        normal_extra = copy.deepcopy(self.payload)
        normal_extra['request']['resume_token'] = RESUME_TOKEN
        changes.append(normal_extra)
        missing = copy.deepcopy(resume)
        missing['request'].pop('resume_token')
        changes.append(missing)
        extra = copy.deepcopy(resume)
        extra['request']['unreviewed'] = True
        changes.append(extra)
        wrong = copy.deepcopy(resume)
        wrong['request']['resume_token'] = 'b' * 12
        changes.append(wrong)
        identical = copy.deepcopy(resume)
        identical['request']['token'] = RESUME_TOKEN
        changes.append(identical)
        for index, payload in enumerate(changes):
            with self.subTest(case=index):
                self.assert_refused(self.execute(payload), 'differs from the reviewed release')
                self.assertEqual(list(self.base.iterdir()), [])

    def test_invalid_encoding_decompressed_bound_and_trailing_stream_are_refused(self):
        encoded_cases = ('*invalid*', '', 'A' * 120001,
                         base64.b64encode(zlib.compress(b'x' * 1000001)).decode(),
                         base64.b64encode(zlib.compress(json.dumps(self.payload).encode()) + b'trailing').decode())
        for encoded in encoded_cases:
            with self.subTest(length=len(encoded)):
                self.assert_refused(self.execute(encoded=encoded))
                self.assertFalse(self.folder.exists())

    def test_duplicate_json_fields_are_refused_before_writes(self):
        encoded = base64.b64encode(zlib.compress(b'{"schema":1,"schema":1}')).decode()
        self.assert_refused(self.execute(encoded=encoded), 'duplicate fields')
        self.assertFalse(self.folder.exists())

    def test_missing_extra_invalid_and_changed_helpers_are_refused(self):
        changes = []
        missing = copy.deepcopy(self.payload)
        missing['modules'].pop('private_release_cleanup')
        changes.append(missing)
        extra = copy.deepcopy(self.payload)
        extra['modules']['unreviewed'] = {'source': 'pass\n', 'sha256': sha256_hex(b'pass\n')}
        changes.append(extra)
        changed = copy.deepcopy(self.payload)
        changed['modules']['private_release_cleanup']['source'] += '# unreviewed edit\n'
        changes.append(changed)
        syntax = copy.deepcopy(self.payload)
        syntax['modules']['private_release_cleanup'] = {'source': 'def incomplete(',
                                                       'sha256': sha256_hex(b'def incomplete(')}
        changes.append(syntax)
        for index, payload in enumerate(changes):
            with self.subTest(case=index):
                self.assert_refused(self.execute(payload))
                self.assertFalse(self.folder.exists())

    def test_unreviewed_request_revision_parent_adoption_and_token_are_refused(self):
        for key, value in (('revision', 'f' * 40), ('parent', 'e' * 40),
                           ('adoption_token', 'b' * 12), ('token', '../elsewhere'),
                           ('token', None), ('operation', 'activate-public')):
            with self.subTest(field=key, value=value):
                payload = copy.deepcopy(self.payload)
                payload['request'][key] = value
                self.assert_refused(self.execute(payload), 'differs from the reviewed release')
                self.assertFalse(self.folder.exists())

    def test_bundle_encoding_size_and_checksums_are_refused(self):
        for field, value in (('data', '*invalid*'), ('bytes', 0), ('bytes', True),
                             ('sha256', 'f' * 64)):
            with self.subTest(field=field):
                payload = copy.deepcopy(self.payload)
                payload['bundle'][field] = value
                self.assert_refused(self.execute(payload))
                self.assertFalse(self.folder.exists())
        payload = copy.deepcopy(self.payload)
        payload['request']['bundle_sha256'] = 'f' * 64
        self.assert_refused(self.execute(payload), 'checksum or size differs')
        self.assertFalse(self.folder.exists())

    def test_existing_identical_inputs_keep_their_inodes(self):
        self.assertIsNone(self.execute().error)
        identities = {path: (path.stat().st_ino, path.read_bytes()) for path in self.folder.iterdir()}
        result = self.execute()
        self.assertIsNone(result.error, result.diagnostic)
        self.assertEqual({path: (path.stat().st_ino, path.read_bytes()) for path in self.folder.iterdir()}, identities)

    def test_foreign_retained_input_is_preserved_and_not_executed(self):
        self.assertIsNone(self.execute().error)
        path = self.folder / 'private_release_cleanup.py'
        path.write_bytes(b'foreign\n')
        identity = path.stat().st_ino
        result = self.execute()
        self.assert_refused(result, 'retained rehearsal input differs')
        self.assertEqual((path.stat().st_ino, path.read_bytes()), (identity, b'foreign\n'))

    def test_symlink_input_is_not_followed(self):
        self.folder.mkdir(mode=0o700)
        outside = self.root / 'outside.py'
        outside.write_bytes(b'outside retained\n')
        path = self.folder / 'private_release_cleanup.py'
        path.symlink_to(outside)
        result = self.execute()
        self.assert_refused(result)
        self.assertIsInstance(result.error, OSError)
        self.assertTrue(path.is_symlink())
        self.assertEqual(outside.read_bytes(), b'outside retained\n')

    @unittest.skipUnless(hasattr(os, 'mkfifo'), 'FIFO creation is unavailable.')
    def test_fifo_input_is_refused_without_blocking(self):
        self.folder.mkdir(mode=0o700)
        path = self.folder / 'private_release_cleanup.py'
        os.mkfifo(path, 0o600)
        started = time.monotonic()
        result = self.execute()
        self.assert_refused(result, 'unsupported type or metadata')
        self.assertLess(time.monotonic() - started, 1)
        self.assertTrue(stat.S_ISFIFO(path.lstat().st_mode))

    def test_existing_receipt_prevents_another_run(self):
        self.folder.mkdir(mode=0o700)
        path = self.folder / 'rehearsal-report.json'
        path.write_bytes(b'{"status":"retained"}\n')
        result = self.execute()
        self.assert_refused(result, 'already has a receipt')
        self.assertEqual(path.read_bytes(), b'{"status":"retained"}\n')
        self.assertFalse((self.folder / 'request.json').exists())

    def test_unknown_exception_details_stay_in_private_log(self):
        secret = 'fixture-hidden-exception-detail'
        payload = self.make_payload('def run(request, checkpoint):\n    raise ValueError(' + repr(secret) + ')\n')
        result = self.execute(payload)
        self.assert_refused(result)
        self.assertIsInstance(result.error, SystemExit)
        self.assertEqual(result.error.code, 1)
        self.assertIn('stopped: ValueError', result.diagnostic)
        self.assertNotIn(secret, result.output + result.diagnostic)
        log = self.folder / 'rehearsal-error.log'
        self.assertIn(secret, log.read_text())
        self.assertEqual(stat.S_IMODE(log.stat().st_mode), 0o600)

    def test_fixed_rehearsal_error_is_printed_without_traceback(self):
        source = ('class RehearsalError(RuntimeError): pass\n'
                  'def run(request, checkpoint):\n    raise RehearsalError("Fixture check stopped.")\n')
        result = self.execute(self.make_payload(source))
        self.assert_refused(result)
        self.assertIn('stopped: Fixture check stopped.', result.diagnostic)
        self.assertNotIn('Traceback', result.diagnostic)


class RehearsalCommandDiagnosticTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='codex-readonly-diagnostic-test-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.home = self.root / 'home'
        self.folder = self.home / 'backups' / ('frontend-release-rehearsal-' + REHEARSAL_CLI_TOKEN)
        self.folder.mkdir(parents=True, mode=0o700)
        self.frontend = self.home / 'codexchristi'
        self.checkpoint = self.frontend / '.deploy/checkpoints/release-ABCDEFGH'
        self.checkpoint.mkdir(parents=True, mode=0o700)
        self.owner = SimpleNamespace(pw_name='codex-christi', pw_dir=str(self.home),
                                     pw_uid=os.getuid(), pw_gid=os.getgid())
        self.journal = {'status':'stopped-original-release-ready','source_revision':rehearsal_cli_wrapper.REVISION,
            'previous_revision':'e7a7599e93338d1d6b270d1aeee5f68d21e34848',
            'images':{'runtime':{'id':REHEARSAL_CLI_NEW,'reference':REHEARSAL_CLI_SECRET}},'backend_changed':False,
            'phases':{'baseline':{'status':'private-integration-ready','frontend_readiness':True}},
            'recovery':{'status':'private-integration-ready','frontend_readiness':True},REHEARSAL_CLI_SECRET:REHEARSAL_CLI_SECRET}
        self.write(self.folder/'rehearsal-report.json',json.dumps(self.journal))
        self.write(self.folder/'forward-command.log','Private deployment checkpoint='+str(self.checkpoint)+'\n'
            +'Checking immutable image identities, repository configuration and current service ownership...\n'+REHEARSAL_CLI_SECRET+'\n')
        self.write(self.folder/'rehearsal-error.log','RehearsalError: '+REHEARSAL_CLI_SECRET+'\n'
            +'  File "/private/'+REHEARSAL_CLI_SECRET+'/private_release_rehearsal.py", line 439, in run\n')
        self.write(self.checkpoint/'deployment.log','Proxy configuration verification failed; no environment values were printed.\n'
            +'Permission denied: '+REHEARSAL_CLI_SECRET+'\n')
        self.write(self.checkpoint/'runtime.env',REHEARSAL_CLI_SECRET)
        self.write(self.frontend/'.deploy/current.env','DEPLOY_REVISION='+self.journal['previous_revision']
            +'\nDEPLOY_IMAGE='+IMAGE+'\nDATASTORE_CHECK_IMAGE=sha256:'+'3'*64+'\n')
        self.calls=[]

    @staticmethod
    def write(path,data):
        path.write_text(data)
        path.chmod(0o600)

    def docker(self,arguments,**kwargs):
        self.calls.append(arguments)
        self.assertEqual(arguments[:3],['docker','--host','unix:///var/run/docker.sock'])
        self.assertIn(arguments[3:5],[['container','inspect'],['image','inspect']])
        self.assertIn('--format',arguments)
        if arguments[3:5]==['image','inspect']:
            data=rehearsal_cli_wrapper.REVISION+'\n'
        else:
            name=arguments[-1]
            data=json.dumps({'id':'a'*64,'name':'/'+name,'image':IMAGE,'running':True,
                             'health':'healthy','ports':{}})
        return subprocess.CompletedProcess(arguments,0,data.encode(),b'')

    def run_diagnostic(self):
        source=rehearsal_cli_wrapper.DIAGNOSTIC.replace('/home/codex-christi',str(self.home))
        with ExitStack() as stack:
            stack.enter_context(patch.object(sys,'argv',['diagnostic',REHEARSAL_CLI_TOKEN]))
            stack.enter_context(patch.object(os,'geteuid',return_value=0))
            stack.enter_context(patch.object(pwd,'getpwnam',return_value=self.owner))
            stack.enter_context(patch.object(subprocess,'run',side_effect=self.docker))
            output=stack.enter_context(redirect_stdout(io.StringIO()))
            exec(compile(source,'<diagnostic-fixture>','exec'),{})
        text=output.getvalue()
        self.assertNotIn(REHEARSAL_CLI_SECRET,text)
        self.assertTrue(text.startswith('PRIVATE_REHEARSAL_DIAGNOSTIC='))
        return json.loads(text.split('=',1)[1])

    def test_metadata_and_fixed_failure_are_reported_without_values_or_writes(self):
        before={path:(path.stat().st_ino,path.read_bytes()) for path in self.root.rglob('*') if path.is_file()}
        value=self.run_diagnostic()
        after={path:(path.stat().st_ino,path.read_bytes()) for path in self.root.rglob('*') if path.is_file()}
        self.assertEqual(before,after)
        self.assertEqual(value['journal']['status'],'stopped-original-release-ready')
        self.assertEqual(value['journal']['completed_phases'],['baseline'])
        self.assertEqual(value['logs']['first_deployment']['known_messages'],[
            'Proxy configuration verification failed; no environment values were printed.'])
        self.assertIn('permissions',value['logs']['first_deployment']['error_categories'])
        self.assertEqual(value['logs']['rehearsal_error']['frames'],[{'file':'private_release_rehearsal.py','line':439}])
        self.assertTrue(value['running_frontend_matches_current_record'])
        self.assertFalse(value['running_frontend_matches_built_candidate'])
        self.assertEqual(len(self.calls),6)

    def test_unsafe_checkpoint_and_fifo_are_refused_without_opening_private_targets(self):
        self.write(self.folder/'forward-command.log','Private deployment checkpoint='+str(self.root/REHEARSAL_CLI_SECRET)+'\n')
        log=self.folder/'rehearsal-error.log'
        log.unlink();os.mkfifo(log,0o600)
        value=self.run_diagnostic()
        self.assertNotIn('first_checkpoint',value)
        self.assertFalse(value['forward_checkpoint_line_valid'])
        self.assertEqual(value['logs']['rehearsal_error']['file']['status'],'not-regular')
        self.assertTrue(stat.S_ISFIFO(log.lstat().st_mode))

    def test_invalid_json_and_unexpected_journal_types_do_not_echo_details(self):
        self.write(self.folder/'rehearsal-report.json','invalid '+REHEARSAL_CLI_SECRET)
        value=self.run_diagnostic()
        self.assertEqual(value['journal_file']['status'],'invalid-json')
        self.write(self.folder/'rehearsal-report.json',json.dumps({'status':{},'recovery_error_type':[],
            'phases':{REHEARSAL_CLI_SECRET:REHEARSAL_CLI_SECRET},'images':{REHEARSAL_CLI_SECRET:REHEARSAL_CLI_SECRET}}))
        value=self.run_diagnostic()
        self.assertEqual(value['journal']['status'],'unrecognized')

    def test_symlinked_journal_is_not_followed(self):
        path=self.folder/'rehearsal-report.json';path.unlink()
        outside=self.root/'outside.json';self.write(outside,json.dumps({REHEARSAL_CLI_SECRET:REHEARSAL_CLI_SECRET}))
        path.symlink_to(outside)
        value=self.run_diagnostic()
        self.assertEqual(value['journal_file']['status'],'redirected')
        self.assertEqual(outside.read_text(),json.dumps({REHEARSAL_CLI_SECRET:REHEARSAL_CLI_SECRET}))


class ModeTests(unittest.TestCase):
    def test_diagnose_precedes_prepare_and_does_not_write_operator_files(self):
        with patch.object(sys,'argv',['rehearse-private-release.py','--diagnose']), \
                patch.object(rehearsal_cli_wrapper,'prepare',side_effect=AssertionError('must not prepare')), \
                patch.object(rehearsal_cli_wrapper,'private_json',side_effect=AssertionError('must not write')), \
                patch.object(rehearsal_cli_wrapper,'diagnose') as diagnose:
            rehearsal_cli_wrapper.main()
        diagnose.assert_called_once_with()

    def test_diagnostic_identity_and_transport_are_bounded_and_password_only(self):
        value={'schema':1,'token':REHEARSAL_CLI_TOKEN,'revision':rehearsal_cli_wrapper.REVISION,'parent':rehearsal_cli_wrapper.PARENT,
               'remote_directory':'/home/codex-christi/backups/frontend-release-rehearsal-'+REHEARSAL_CLI_TOKEN}
        with patch.object(rehearsal_cli_wrapper,'read',return_value=json.dumps(value).encode()):
            selected=rehearsal_cli_wrapper.diagnostic_identity()
        command=rehearsal_cli_wrapper.diagnostic_ssh_command(selected)
        self.assertIn('StrictHostKeyChecking=yes',command)
        self.assertIn('PubkeyAuthentication=no',command)
        self.assertIn('-tt',command)
        self.assertIn('180s python3',command[-1])
        self.assertNotIn('request.b64',command[-1])
        self.assertNotIn(rehearsal_cli_wrapper.BOOTSTRAP,command[-1])
        value['remote_directory']='/unexpected/'+REHEARSAL_CLI_TOKEN
        with patch.object(rehearsal_cli_wrapper,'read',return_value=json.dumps(value).encode()), \
                self.assertRaises(rehearsal_cli_wrapper.PreparationError):
            rehearsal_cli_wrapper.diagnostic_identity()

    def test_resume_diagnostic_selects_its_checkpoint_without_preparing_or_changing_either_package(self):
        with tempfile.TemporaryDirectory(prefix='codex-resume-diagnostic-mode-test-') as temporary:
            package=Path(temporary).resolve()
            resumed=package/'resume';resumed.mkdir()
            original={'schema':1,'token':rehearsal_cli_wrapper.RESUME_TOKEN,'revision':rehearsal_cli_wrapper.REVISION,'parent':rehearsal_cli_wrapper.PARENT,
                'remote_directory':'/home/codex-christi/backups/frontend-release-rehearsal-'+rehearsal_cli_wrapper.RESUME_TOKEN}
            selected={**original,'token':'b'*12,
                'remote_directory':'/home/codex-christi/backups/frontend-release-rehearsal-'+'b'*12}
            (package/'rehearsal.json').write_text(json.dumps(original))
            (resumed/'rehearsal.json').write_text(json.dumps(selected))
            before={path:(path.stat().st_ino,path.read_bytes()) for path in package.rglob('*') if path.is_file()}
            transport=SimpleNamespace(qa=SimpleNamespace(clean_environment=lambda:{}),
                run_interactive_ssh=lambda *args,**kwargs:None)
            with patch.object(sys,'argv',['rehearse-private-release.py','--resume','--diagnose']), \
                    patch.object(sys,'platform','darwin'),patch.object(os,'geteuid',return_value=1001), \
                    patch.object(rehearsal_cli_wrapper,'PACKAGE',package), \
                    patch.object(rehearsal_cli_wrapper,'prepare',side_effect=AssertionError('must not prepare')), \
                    patch.object(rehearsal_cli_wrapper,'prepare_resume',side_effect=AssertionError('must not prepare resume')), \
                    patch.object(rehearsal_cli_wrapper,'private_json',side_effect=AssertionError('must not write')), \
                    patch.object(rehearsal_cli_wrapper,'module',return_value=transport), \
                    patch.object(transport,'run_interactive_ssh',return_value=subprocess.CompletedProcess([],0)) as run, \
                    patch('builtins.open',return_value=io.BytesIO()),redirect_stdout(io.StringIO()):
                rehearsal_cli_wrapper.main()
            run.assert_called_once()
            self.assertTrue(run.call_args.args[0][-1].endswith(' '+'b'*12))
            self.assertEqual(before,{path:(path.stat().st_ino,path.read_bytes())
                for path in package.rglob('*') if path.is_file()})

    def test_check_and_diagnose_are_refused_before_any_preparation(self):
        with patch.object(sys,'argv',['rehearse-private-release.py','--resume','--diagnose','--check']), \
                patch.object(rehearsal_cli_wrapper,'prepare',side_effect=AssertionError('must not prepare')), \
                patch.object(rehearsal_cli_wrapper,'prepare_resume',side_effect=AssertionError('must not prepare resume')), \
                patch('sys.stderr',new=io.StringIO()),self.assertRaises(SystemExit) as error:
            rehearsal_cli_wrapper.main()
        self.assertEqual(error.exception.code,2)


# Release archive

archive = load_script('release_archive_under_test', 'release_archive.py')

ARCHIVE_REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
ARCHIVE_NODE = ('node:26.13.1-bookworm-slim@sha256:'
        '5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1')
ARCHIVE_TOKEN = 'a1b2c3d4e5f6'
ARCHIVE_SECRET = 'private-environment-must-never-be-emitted'
OCI_INDEX = 'application/vnd.oci.image.index.v1+json'
OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
OCI_CONFIG = 'application/vnd.oci.image.config.v1+json'
OCI_LAYER = 'application/vnd.oci.image.layer.v1.tar'
ARCHIVE_OVERLAYS = (
    'Dockerfile', '.dockerignore', 'scripts/check-production-datastores.mjs',
    'scripts/tests/check-production-datastores.test.mjs',
    'scripts/tests/check-node-image-runtime.mjs', 'scripts/tests/check-postgres19-compatibility.mjs',
)


def archive_encoded(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def tar_bytes(members):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode='w') as bundle:
        for name, payload, kind in members:
            item = tarfile.TarInfo(name)
            item.type = kind
            if kind == tarfile.SYMTYPE:
                item.linkname = '../must-not-be-extracted'
                bundle.addfile(item)
            else:
                item.size = len(payload)
                bundle.addfile(item, io.BytesIO(payload))
    return output.getvalue()


def write_archive(path, receipt, files, extra=(), corrupt_gzip=False):
    raw = tar_bytes([(name, data, tarfile.REGTYPE) for name, data in files.items()] + list(extra))
    compressed = gzip.compress(raw, mtime=0)
    if corrupt_gzip:
        broken = bytearray(compressed)
        broken[-8] ^= 1  # Break the gzip CRC while keeping the outer checksum honest.
        compressed = bytes(broken)
    path.write_bytes(compressed)
    receipt['archive'] = {'filename': 'frontend-release.tar.gz', 'bytes': len(compressed),
                          'sha256': sha256_hex(compressed), 'uncompressed_sha256': sha256_hex(raw)}


def archive_fixture(directory, configure=None):
    root = Path(directory).resolve()
    source = {'base_source_revision': ARCHIVE_REVISION, 'node_image': ARCHIVE_NODE,
              'overlay_sha256': {name: sha256_hex(name.encode()) for name in ARCHIVE_OVERLAYS},
              'source_context_sha256': 'b' * 64, 'public_settings_sha256': 'c' * 64}
    fingerprint = sha256_hex(archive_encoded(source))
    receipt = {'status': 'built', 'source_kind': 'deployed-baseline-with-reviewed-deployment-overlays',
               'full_source_is_git_commit': False, 'vps_installed': False,
               'source_revision': ARCHIVE_REVISION, 'prepared_token': ARCHIVE_TOKEN, 'platform': 'linux/amd64',
               'source_package_sha256': fingerprint, **source, 'images': {},
               'private_note_not_part_of_transport': ARCHIVE_SECRET}
    files, index, legacy, portable, configs = {}, [], [], {}, {}

    def blob(data, media):
        checksum = sha256_hex(data)
        files['blobs/sha256/' + checksum] = data
        return {'mediaType': media, 'digest': 'sha256:' + checksum, 'size': len(data)}

    for role, repository in [('runtime', 'codex-christi-next'), ('checker', 'codex-christi-datastore-check')]:
        reference = repository + ':prepared-' + ARCHIVE_TOKEN
        layer = blob(tar_bytes([(role + '.txt', b'synthetic layer\n', tarfile.REGTYPE)]), OCI_LAYER)
        config = {
            'User': 'node', 'WorkingDir': '/app', 'Entrypoint': ['docker-entrypoint.sh'],
            'Cmd': ['node', 'server.js'] if role == 'runtime' else
                   ['node', '--import', 'tsx', 'scripts/check-production-datastores.mjs'],
            'Labels': {'org.opencontainers.image.revision': ARCHIVE_REVISION,
                       'codex.christi.prepared-release': ARCHIVE_TOKEN,
                       'codex.christi.source-package': fingerprint},
            'Env': ['NODE_VERSION=26.13.1', 'NODE_ENV=production', 'NEXT_TELEMETRY_DISABLED=1',
                    'APP_REVISION=' + ARCHIVE_REVISION, 'UNRELATED_PRIVATE_SETTING=' + ARCHIVE_SECRET],
        }
        if role == 'runtime':
            config['Env'] += ['PORT=3000', 'HOSTNAME=0.0.0.0']
        document = {'architecture': 'amd64', 'os': 'linux', 'config': config,
                    'rootfs': {'type': 'layers', 'diff_ids': [layer['digest']]}}
        if configure:
            configure(role, document)
        configs[role] = copy.deepcopy(document['config'])
        config_descriptor = blob(archive_encoded(document), OCI_CONFIG)
        manifest = blob(archive_encoded({'schemaVersion': 2, 'mediaType': OCI_MANIFEST,
                                 'config': config_descriptor, 'layers': [layer]}), OCI_MANIFEST)
        index.append({**manifest, 'platform': {'architecture': 'amd64', 'os': 'linux'},
                      'annotations': {'io.containerd.image.name': 'docker.io/library/' + reference,
                                      'org.opencontainers.image.ref.name': 'prepared-' + ARCHIVE_TOKEN}})
        legacy.append({'Config': 'blobs/sha256/' + config_descriptor['digest'][7:],
                       'Layers': ['blobs/sha256/' + layer['digest'][7:]], 'RepoTags': [reference]})
        portable[role] = {'manifest_digest': manifest['digest'], 'config_digest': config_descriptor['digest']}
        receipt['images'][role] = {'reference': reference, 'id': manifest['digest'],
                                   'platform': 'linux/amd64', 'node_version': '26.13.1', 'bytes': 12345}
    files.update({'oci-layout': archive_encoded({'imageLayoutVersion': '1.0.0'}),
                  'index.json': archive_encoded({'schemaVersion': 2, 'mediaType': OCI_INDEX, 'manifests': index}),
                  'manifest.json': archive_encoded(legacy)})
    path = root / 'frontend-release.tar.gz'
    write_archive(path, receipt, files)
    return SimpleNamespace(root=root, path=path, receipt=receipt, files=files,
                           portable=portable, configs=configs)


def loaded(release, role, identity='manifest_digest'):
    return {'Id': release.portable[role][identity], 'Os': 'linux', 'Architecture': 'amd64',
            'Config': copy.deepcopy(release.configs[role]),
            'RepoTags': [release.receipt['images'][role]['reference']]}


class ReleaseArchiveTests(unittest.TestCase):
    def inspect(self, release):
        # Reading tar members is allowed; writing extracted files is never needed.
        with patch.object(tarfile.TarFile, 'extract', side_effect=AssertionError('unexpected extraction')), \
                patch.object(tarfile.TarFile, 'extractall', side_effect=AssertionError('unexpected extraction')):
            return archive.inspect_archive(release.path, release.receipt)

    def test_two_roles_validate_and_only_portable_identities_are_returned(self):
        with tempfile.TemporaryDirectory() as directory:
            release = archive_fixture(directory)
            result = self.inspect(release)
            self.assertEqual(result, release.portable)
            normalized = archive.validate_receipt(release.receipt)
            self.assertEqual(archive.validate_metadata(normalized), normalized)
            self.assertNotIn(ARCHIVE_SECRET, json.dumps(normalized))
            self.assertNotIn('Env', json.dumps(result))
            notices = []
            with release.path.open('rb') as source:
                self.assertEqual(archive.inspect_archive(source, normalized, notices.append), result)
                self.assertFalse(source.closed)
                self.assertEqual(source.tell(), source.seek(0, 2))
            self.assertEqual(notices[-1]['processed_bytes'], release.path.stat().st_size)
            self.assertNotIn(ARCHIVE_SECRET, json.dumps(notices))

    def test_manifest_and_config_ids_are_portable_but_unrelated_or_wrong_role_is_not(self):
        with tempfile.TemporaryDirectory() as directory:
            release = archive_fixture(directory)
            for role in ('runtime', 'checker'):
                for receipt_kind in ('manifest_digest', 'config_digest'):
                    release.receipt['images'][role]['id'] = release.portable[role][receipt_kind]
                    portable = self.inspect(release)
                    for destination_kind in ('manifest_digest', 'config_digest'):
                        detail = loaded(release, role, destination_kind)
                        self.assertEqual(archive.verify_loaded_image(detail, role, release.receipt, portable), detail['Id'])
                for detail in (dict(loaded(release, role), Id='sha256:' + '0' * 64),
                               loaded(release, 'checker' if role == 'runtime' else 'runtime')):
                    with self.assertRaises(archive.ArchiveError) as caught:
                        archive.verify_loaded_image(detail, role, release.receipt, release.portable)
                    self.assertNotIn(ARCHIVE_SECRET, str(caught.exception))
            wrong_command = loaded(release, 'runtime')
            wrong_command['Config'] = copy.deepcopy(release.configs['checker'])
            with self.assertRaises(archive.ArchiveError):
                archive.verify_loaded_image(wrong_command, 'runtime', release.receipt, release.portable)

    def test_role_configuration_platform_labels_environment_and_commands_are_enforced(self):
        mutations = {
            'platform': lambda config: config.update(architecture='arm64'),
            'labels': lambda config: config['config']['Labels'].update({'codex.christi.prepared-release': '0' * 12}),
            'environment': lambda config: config['config']['Env'].append('NODE_VERSION=' + ARCHIVE_SECRET),
            'runtime port': lambda config: config['config']['Env'].__setitem__(-2, 'PORT=3001'),
            'command': lambda config: config['config'].update(Cmd=['node', ARCHIVE_SECRET]),
            'user': lambda config: config['config'].update(User='root'),
        }
        for name, mutate in mutations.items():
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                release = archive_fixture(directory, lambda role, config: mutate(config) if role == 'runtime' else None)
                with self.assertRaises(archive.ArchiveError) as caught:
                    self.inspect(release)
                self.assertNotIn(ARCHIVE_SECRET, str(caught.exception))

    def test_archive_and_gzip_checksums_and_blob_content_are_verified(self):
        for corruption in ('compressed checksum', 'uncompressed checksum', 'gzip crc', 'blob'):
            with self.subTest(corruption=corruption), tempfile.TemporaryDirectory() as directory:
                release = archive_fixture(directory)
                if corruption == 'gzip crc':
                    write_archive(release.path, release.receipt, release.files, corrupt_gzip=True)
                elif corruption == 'blob':
                    name = next(name for name in release.files if name.startswith('blobs/'))
                    release.files[name] += b'changed content'
                    write_archive(release.path, release.receipt, release.files)
                else:
                    key = 'sha256' if corruption == 'compressed checksum' else 'uncompressed_sha256'
                    release.receipt['archive'][key] = '0' * 64
                with self.assertRaises(archive.ArchiveError):
                    self.inspect(release)

    def test_descriptor_and_tag_graph_rejects_missing_extra_or_wrong_images(self):
        def dangling(files):
            index = json.loads(files['index.json'])
            index['manifests'][0]['digest'] = 'sha256:' + '0' * 64
            files['index.json'] = archive_encoded(index)
        def extra_image(files):
            index = json.loads(files['index.json'])
            index['manifests'].append(copy.deepcopy(index['manifests'][0]))
            files['index.json'] = archive_encoded(index)
        def wrong_tag(files):
            index = json.loads(files['index.json'])
            index['manifests'][0]['annotations']['io.containerd.image.name'] = 'docker.io/library/unrelated:tag'
            files['index.json'] = archive_encoded(index)
        def extra_legacy_tag(files):
            legacy = json.loads(files['manifest.json'])
            legacy[0]['RepoTags'].append('unrelated:tag')
            files['manifest.json'] = archive_encoded(legacy)
        for mutate in (dangling, extra_image, wrong_tag, extra_legacy_tag):
            with self.subTest(mutation=mutate.__name__), tempfile.TemporaryDirectory() as directory:
                release = archive_fixture(directory)
                mutate(release.files)
                write_archive(release.path, release.receipt, release.files)
                with self.assertRaises(archive.ArchiveError):
                    self.inspect(release)

    def test_traversal_symlinks_duplicate_members_and_duplicate_json_fields_are_rejected(self):
        for kind in ('traversal', 'symlink', 'duplicate member', 'duplicate JSON'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                release = archive_fixture(directory)
                extra = []
                if kind == 'traversal':
                    extra = [('../must-not-be-extracted', b'synthetic', tarfile.REGTYPE)]
                elif kind == 'symlink':
                    extra = [('unexpected-link', b'', tarfile.SYMTYPE)]
                elif kind == 'duplicate member':
                    extra = [('index.json', release.files['index.json'], tarfile.REGTYPE)]
                else:
                    release.files['index.json'] = release.files['index.json'].replace(
                        b'"schemaVersion":2', b'"schemaVersion":2,"schemaVersion":2', 1)
                write_archive(release.path, release.receipt, release.files, extra)
                with self.assertRaises(archive.ArchiveError):
                    self.inspect(release)
                self.assertEqual(set(release.root.iterdir()), {release.path})

    def test_receipt_fingerprint_and_archive_path_cannot_be_substituted(self):
        with tempfile.TemporaryDirectory() as directory:
            release = archive_fixture(directory)
            broken = copy.deepcopy(release.receipt)
            broken['overlay_sha256']['Dockerfile'] = '0' * 64
            with self.assertRaises(archive.ArchiveError):
                archive.validate_receipt(broken)
            broken = copy.deepcopy(release.receipt)
            broken['images']['runtime']['id'] = 'sha256:' + '0' * 64
            with self.assertRaises(archive.ArchiveError):
                archive.inspect_archive(release.path, broken)
            alias = release.root / 'linked-release.tar.gz'
            alias.symlink_to(release.path.name)
            with self.assertRaises(archive.ArchiveError):
                archive.inspect_archive(alias, release.receipt)

    def test_nonzero_trailing_data_and_a_second_tar_or_gzip_member_are_rejected(self):
        for kind in ('bytes after tar', 'second tar', 'second gzip member'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                release = archive_fixture(directory)
                original = release.path.read_bytes()
                raw = gzip.decompress(original)
                tail = (b'not tar padding' if kind == 'bytes after tar' else
                        tar_bytes([('hidden-extra-image', b'synthetic', tarfile.REGTYPE)]))
                combined = raw + tail
                compressed = (original + gzip.compress(tail, mtime=0) if kind == 'second gzip member'
                              else gzip.compress(combined, mtime=0))
                release.path.write_bytes(compressed)
                release.receipt['archive'].update(bytes=len(compressed), sha256=sha256_hex(compressed),
                                                  uncompressed_sha256=sha256_hex(combined))
                with self.assertRaises(archive.ArchiveError):
                    self.inspect(release)
                self.assertEqual(set(release.root.iterdir()), {release.path})

    def test_many_small_json_documents_share_one_aggregate_memory_budget(self):
        with tempfile.TemporaryDirectory() as directory:
            release = archive_fixture(directory)
            sizes = [len(data) for data in release.files.values() if data.lstrip().startswith((b'{', b'['))]
            budget = sum(sizes) - 1
            self.assertLess(max(sizes), budget)
            with patch.object(archive, 'MAX_JSON_TOTAL', budget), self.assertRaises(archive.ArchiveError):
                self.inspect(release)


# Repository snapshot

snapshot = load_script('repository_snapshot_under_test', 'repository_snapshot.py')
SNAPSHOT_SECRET = b'-----BEGIN PRIVATE KEY-----\nprivate-history-fixture\n-----END PRIVATE KEY-----\n'


class SnapshotTests(unittest.TestCase):
    def repository(self, directory):
        root = Path(directory).resolve()
        repo = root / 'source'
        repo.mkdir()
        env = snapshot._environment(root)
        env.update(GIT_AUTHOR_NAME='Snapshot Test', GIT_AUTHOR_EMAIL='snapshot@example.invalid',
                   GIT_COMMITTER_NAME='Snapshot Test', GIT_COMMITTER_EMAIL='snapshot@example.invalid')
        subprocess.run(['git', 'init', '--initial-branch=review/leaseweb', str(repo)],
                       env=env, check=True, capture_output=True)
        return repo, env

    def git(self, repo, env, *args, data=None):
        return subprocess.check_output(['git', '-c', 'core.hooksPath=' + os.devnull, *args],
                                       cwd=repo, env=env, input=data, stderr=subprocess.DEVNULL)

    def commit(self, repo, env, message='Reviewed snapshot'):
        self.git(repo, env, 'add', '--all')
        self.git(repo, env, '-c', 'commit.gpgsign=false', 'commit', '-m', message)
        return self.git(repo, env, 'rev-parse', 'HEAD').decode().strip()

    def read_tar(self, path):
        with tarfile.open(path) as archive:
            return {member.name: archive.extractfile(member).read() for member in archive
                    if member.isfile()}

    def restore_metadata(self, source, destination):
        with tarfile.open(source) as archive:
            for member in archive:
                target = destination / member.name
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                self.assertTrue(member.isfile())
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.extractfile(member).read())
                target.chmod(member.mode)

    def test_portable_snapshot_has_exact_tree_without_deleted_key_history_or_local_secrets(self):
        with tempfile.TemporaryDirectory() as directory:
            repo, env = self.repository(directory)
            key = repo / 'origin.key.pem'
            key.write_bytes(SNAPSHOT_SECRET)
            self.commit(repo, env, 'Private historical fixture')
            old_object = self.git(repo, env, 'rev-parse', 'HEAD:origin.key.pem').decode().strip()
            key.unlink()
            (repo / '.gitignore').write_text('.env\n')
            (repo / 'README.md').write_text('Reviewed source\n')
            script = repo / 'run.sh'
            script.write_text('#!/bin/sh\nexit 0\n')
            script.chmod(0o755)
            revision = self.commit(repo, env)
            (repo / '.env').write_text('OWNER_TOKEN=must-never-be-packaged\n')
            (repo / 'README.md').write_text('Uncommitted source must stay local\n')
            self.git(repo, env, 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: fixture-secret')
            self.git(repo, env, 'remote', 'add', 'origin', 'https://user:fixture-secret@github.com/private/repo.git')
            output = Path(directory).resolve() / 'snapshot'
            result = snapshot.create_snapshot(repo, revision, 'review/leaseweb', output,
                                              remote_url='https://github.com/example/review.git')
            self.assertEqual(result['revision'], revision)
            self.assertEqual(result['shallow'], [revision])
            source = self.read_tar(output / result['source']['filename'])
            self.assertEqual(source['README.md'], b'Reviewed source\n')
            self.assertNotIn('.env', source)
            self.assertNotIn('origin.key.pem', source)
            metadata = self.read_tar(output / result['git_metadata']['filename'])
            self.assertNotIn(b'fixture-secret', metadata['.git/config'])
            self.assertNotIn(b'alternates', json.dumps(result).encode())
            self.assertIn(b'https://github.com/example/review.git', metadata['.git/config'])
            restored = Path(directory).resolve() / 'restored'
            restored.mkdir()
            for name, data in source.items():
                target = restored / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            self.restore_metadata(output / 'git-metadata.tar', restored)
            for record in result['files']:
                (restored / record['path']).chmod(0o755 if record['git_mode'] == '100755' else 0o644)
                self.assertEqual(hashlib.sha256(source[record['path']]).hexdigest(), record['sha256'])
            self.assertEqual(self.git(restored, env, 'rev-parse', 'HEAD').decode().strip(), revision)
            self.assertEqual(self.git(restored, env, 'status', '--porcelain'), b'')
            self.assertEqual(self.git(restored, env, 'rev-list', 'HEAD').decode().splitlines(), [revision])
            objects = self.git(restored, env, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)').decode().splitlines()
            self.assertNotIn(old_object, objects)
            self.assertEqual(len(objects), result['object_count'])
            self.assertFalse(list(output.glob('.snapshot-*')))
            self.assertTrue(all((output / name).stat().st_mode & 0o777 == 0o600
                                for name in ('source.tar', 'git-metadata.tar', 'snapshot.json')))

    def test_case_distinct_paths_are_kept_without_a_filesystem_checkout(self):
        with tempfile.TemporaryDirectory() as directory:
            repo, env = self.repository(directory)
            for name, data in [('artwork/Logo.jpg', b'UPPER'), ('artwork/logo.jpg', b'lower')]:
                oid = self.git(repo, env, 'hash-object', '-w', '--stdin', data=data).decode().strip()
                self.git(repo, env, 'update-index', '--add', '--cacheinfo', '100644,' + oid + ',' + name)
            tree = self.git(repo, env, 'write-tree').decode().strip()
            revision = self.git(repo, env, 'commit-tree', tree, '-m', 'Case-sensitive source').decode().strip()
            self.git(repo, env, 'update-ref', 'refs/heads/review/leaseweb', revision)
            output = Path(directory).resolve() / 'snapshot'
            result = snapshot.create_snapshot(repo, revision, 'review/leaseweb', output)
            source = self.read_tar(output / 'source.tar')
            self.assertEqual(source, {'artwork/Logo.jpg': b'UPPER', 'artwork/logo.jpg': b'lower'})
            self.assertIn(result['shallow'], ([], [revision]))
            self.assertIsNone(result['origin'])
            self.assertEqual({record['path'] for record in result['files']}, set(source))

    def test_restored_snapshot_accepts_a_later_main_without_fetching_deleted_key_history(self):
        with tempfile.TemporaryDirectory() as directory:
            repo, env = self.repository(directory)
            key = repo / 'old.key.pem'
            key.write_bytes(SNAPSHOT_SECRET)
            self.commit(repo, env, 'Historical private fixture')
            key_object = self.git(repo, env, 'rev-parse', 'HEAD:old.key.pem').decode().strip()
            key.unlink()
            (repo / 'README.md').write_text('Reviewed source\n')
            revision = self.commit(repo, env)
            output = Path(directory).resolve() / 'snapshot'
            manifest = snapshot.create_snapshot(repo, revision, 'review/leaseweb', output)
            restored = Path(directory).resolve() / 'restored'
            restored.mkdir()
            for name, data in self.read_tar(output / 'source.tar').items():
                target = restored / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            self.restore_metadata(output / 'git-metadata.tar', restored)
            self.git(repo, env, 'checkout', '-b', 'main')
            (repo / 'README.md').write_text('Accepted main update\n')
            latest = self.commit(repo, env)
            self.git(restored, env, 'fetch', repo.as_uri(), 'main')
            self.git(restored, env, 'merge-base', '--is-ancestor', revision, 'FETCH_HEAD')
            self.git(restored, env, 'merge', '--ff-only', 'FETCH_HEAD')
            self.assertEqual(self.git(restored, env, 'rev-parse', 'HEAD').decode().strip(), latest)
            self.assertEqual((restored / 'README.md').read_text(), 'Accepted main update\n')
            objects = self.git(restored, env, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)').decode().splitlines()
            self.assertNotIn(key_object, objects)
            self.assertEqual(manifest['shallow'], [revision])

    def test_private_key_or_runtime_environment_in_current_tree_is_refused_and_cleaned(self):
        for name, data in [('secret.txt', SNAPSHOT_SECRET),
                           ('secret-pgp.txt', b'-----BEGIN PGP PRIVATE KEY BLOCK-----\nfixture\n'),
                           ('.env.production', b'PASSWORD=fixture\n'),
                           ('origin.key.pem', b'fixture key data')]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                repo, env = self.repository(directory)
                (repo / name).write_bytes(data)
                revision = self.commit(repo, env)
                output = Path(directory).resolve() / 'snapshot'
                with self.assertRaises(snapshot.SnapshotError) as caught:
                    snapshot.create_snapshot(repo, revision, 'review/leaseweb', output)
                self.assertNotIn(data.decode(), str(caught.exception))
                self.assertFalse(output.exists())

    def test_symlink_in_tree_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            repo, env = self.repository(directory)
            (repo / 'link').symlink_to('/outside-owner-file')
            revision = self.commit(repo, env)
            output = Path(directory).resolve() / 'snapshot'
            with self.assertRaises(snapshot.SnapshotError):
                snapshot.create_snapshot(repo, revision, 'review/leaseweb', output)
            self.assertFalse(output.exists())

    def test_export_ignored_content_is_not_silently_dropped(self):
        with tempfile.TemporaryDirectory() as directory:
            repo, env = self.repository(directory)
            (repo / '.gitattributes').write_text('required.txt export-ignore\n')
            (repo / 'required.txt').write_text('must be included\n')
            revision = self.commit(repo, env)
            output = Path(directory).resolve() / 'snapshot'
            with self.assertRaises(snapshot.SnapshotError):
                snapshot.create_snapshot(repo, revision, 'review/leaseweb', output)
            self.assertFalse(output.exists())

    def test_moved_branch_or_existing_destination_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            repo, env = self.repository(directory)
            (repo / 'README.md').write_text('first\n')
            first = self.commit(repo, env)
            (repo / 'README.md').write_text('second\n')
            second = self.commit(repo, env)
            output = Path(directory).resolve() / 'snapshot'
            with self.assertRaises(snapshot.SnapshotError):
                snapshot.create_snapshot(repo, first, 'review/leaseweb', output)
            self.assertFalse(output.exists())
            output.mkdir()
            retained = output / 'owner-file'
            retained.write_text('preserve\n')
            with self.assertRaises(snapshot.SnapshotError):
                snapshot.create_snapshot(repo, second, 'review/leaseweb', output)
            self.assertEqual(retained.read_text(), 'preserve\n')

    def test_credential_origins_and_unsafe_branches_are_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            repo, env = self.repository(directory)
            (repo / 'README.md').write_text('source\n')
            revision = self.commit(repo, env)
            for origin in ['https://user:token@github.com/owner/repo.git',
                           'https://github.com/owner/repo.git?token=secret',
                           'ssh://git@github.com/owner/repo.git', 'https://outside.invalid/owner/repo']:
                with self.subTest(origin=origin), self.assertRaises(snapshot.SnapshotError):
                    snapshot.create_snapshot(repo, revision, 'review/leaseweb', Path(directory) / 'out', remote_url=origin)
            for branch in ['../main', 'main.lock', 'main//other', '-main', 'main@{1}', '.hidden/main']:
                with self.subTest(branch=branch), self.assertRaises(snapshot.SnapshotError):
                    snapshot.create_snapshot(repo, revision, branch, Path(directory) / 'out')


# Deployment access

access_remote = load_script('test_restricted_deploy_access_remote', 'restricted_deploy_access.py')
access_wrapper = load_script('test_restricted_deploy_access_wrapper', 'install-restricted-deploy-access.py')


def fixture_key(byte):
    # Synthetic public-key wire format; no private key material is used.
    blob = b'\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20' + bytes([byte]) * 32
    return 'ssh-ed25519 ' + base64.b64encode(blob).decode()


KEYS = {name: fixture_key(number) for number, name in enumerate(access_remote.ROLES, 1)}


class AccessTests(unittest.TestCase):
    def test_public_key_normalization_and_malformed_refusal(self):
        key = fixture_key(1)
        self.assertEqual(access_remote.public_key(key + ' comment\n'), key)
        self.assertTrue(access_remote.fingerprint(key).startswith('SHA256:'))
        for invalid in ('command="status" ' + key, key + '\n' + key,
                        'ssh-rsa ' + key.split()[1], 'ssh-ed25519 AAAA', key + '\x00'):
            with self.subTest(invalid=invalid), self.assertRaises(access_remote.AccessError):
                access_remote.public_key(invalid)
        with self.assertRaises(access_remote.AccessError):
            access_remote.validate_keys(dict.fromkeys(access_remote.ROLES, key))

    def test_effective_policy_requires_fixed_command_no_forwarding_or_alternate_keys(self):
        account = next(iter(access_remote.ROLES))
        settings = {key.lower(): value for key, value in access_remote.ssh_policy_settings().items()}
        settings.update(usepam='yes', permituserenvironment='no')
        render = lambda values: '\n'.join(f'{key} {value}' for key, value in values.items())
        access_remote.verify_effective_policy(render(settings), account)
        for key, value in (('authorizedkeyscommand', '/wrong-command'),
                           ('trustedusercakeys', '/wrong-ca'), ('disableforwarding', 'no'),
                           ('permittty', 'yes'), ('forcecommand', 'internal-sftp'),
                           ('passwordauthentication', 'yes'), ('acceptenv', '*')):
            with self.subTest(key=key), self.assertRaises(access_remote.AccessError):
                access_remote.verify_effective_policy(render({**settings, key: value}), account)
        for key in KEYS.values():
            self.assertEqual(access_remote.authorized_key(key),
                             f'restrict,command="{access_remote.DISPATCHER}" {key}\n'.encode())
        self.assertTrue(access_remote.ssh_policy().endswith(b'Match all\n'))

    def test_effective_environment_checks_every_matching_pattern(self):
        account = next(iter(access_remote.ROLES))
        settings = {key.lower(): value for key, value in access_remote.ssh_policy_settings().items()}
        settings.update(usepam='yes', permituserenvironment='no')
        policy = '\n'.join(f'{key} {value}' for key, value in settings.items())
        access_remote.verify_effective_policy(policy, account)
        for extra in ('acceptenv LC_*', 'acceptenv COLORTERM', 'acceptenv NO_COLOR', 'acceptenv *', 'acceptenv LANG'):
            with self.subTest(extra=extra), self.assertRaisesRegex(access_remote.AccessError, 'LANG-only policy'):
                access_remote.verify_effective_policy(extra + '\n' + policy, account)
        with self.assertRaisesRegex(access_remote.AccessError, 'LANG-only policy'):
            access_remote.verify_effective_policy(policy.replace('acceptenv LANG\n', ''), account)

    @unittest.skipUnless(Path('/usr/sbin/sshd').is_file() and Path('/usr/bin/ssh-keygen').is_file(),
                         'Local OpenSSH tools are unavailable')
    def test_real_sshd_configuration_test_restricts_only_deployment_accounts(self):
        # Generate a disposable host key and ask sshd to print configuration.
        # This opens no listeners and reads no actual SSH keys/configuration.
        with tempfile.TemporaryDirectory(prefix='codex-ssh-policy-test-') as directory:
            root = Path(directory)
            hostkey = root / 'test_host_key'
            subprocess.run(['/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(hostkey)],
                           capture_output=True, check=True, timeout=10)
            settings = f'HostKey {hostkey}\nUsePAM yes\nAcceptEnv LANG LC_* COLORTERM NO_COLOR\n'
            baseline = root / 'baseline.conf'
            baseline.write_text(settings)
            include = root / 'restricted.conf'
            include.write_bytes(access_remote.ssh_policy())
            proposed = root / 'proposed.conf'
            proposed.write_text(f'Include {include}\n' + settings)

            def effective(config, account):
                process = subprocess.run(['/usr/sbin/sshd', '-T', '-f', str(config), '-C',
                                          f'user={account},host=localhost,addr=127.0.0.1,laddr=127.0.0.1,lport=22'],
                                         capture_output=True, check=True, timeout=10)
                return process.stdout.decode()

            for account in access_remote.EXISTING_ACCOUNTS:
                self.assertEqual(effective(proposed, account), effective(baseline, account))
            for account in access_remote.ROLES:
                access_remote.verify_effective_policy(effective(proposed, account), account)

    def test_status_dispatcher_uses_actual_identity_and_accepts_exact_request(self):
        import os
        import pwd
        dispatcher = compile(access_remote.status_dispatcher(), '<status>', 'exec')
        for name, role in access_remote.ROLES.items():
            for command, expected, code in (('status', f'CODEX_DEPLOY_ACCESS={role}:status-only', 0),
                                             ('status extra', 'CODEX_DEPLOY_ACCESS=denied', 126),
                                             ('', 'CODEX_DEPLOY_ACCESS=denied', 126)):
                output = io.StringIO()
                with patch.object(pwd, 'getpwuid', return_value=SimpleNamespace(pw_name=name)), \
                        patch.dict(os.environ, {'SSH_ORIGINAL_COMMAND': command, 'USER': 'root'}), \
                        redirect_stdout(output), self.assertRaises(SystemExit) as stopped:
                    exec(dispatcher, {})
                self.assertEqual(stopped.exception.code, code)
                self.assertEqual(output.getvalue().strip(), expected)

    def test_owner_request_contains_only_public_payload(self):
        source = 'print("fixture")'
        arguments = access_wrapper.owner_request(source, KEYS, Path('/fixture/owner-key'), vars(access_remote))
        tokens = shlex.split(arguments[-1])
        encoded = tokens[tokens.index(source) + 1]
        self.assertEqual(json.loads(base64.b64decode(encoded)), KEYS)
        self.assertEqual(tokens[-1], '$SSH_CONNECTION')
        self.assertIn('StrictHostKeyChecking=yes', arguments)
        self.assertIn('leaseadmin@' + access_remote.HOST, arguments)

    def test_status_and_rejection_require_exact_noninteractive_results(self):
        account = next(iter(access_remote.ROLES))
        responses = [subprocess.CompletedProcess([], 0, b'CODEX_DEPLOY_ACCESS=frontend:status-only\n', b''),
                     subprocess.CompletedProcess([], 126, b'CODEX_DEPLOY_ACCESS=denied\n', b'')]
        with patch.object(access_wrapper.subprocess, 'run', side_effect=responses) as operation, redirect_stdout(io.StringIO()):
            access_wrapper.check_identity(account, Path('/fixture/key'), vars(access_remote), {})
        self.assertEqual([call.args[0][-1] for call in operation.call_args_list], ['status', 'unsupported'])
        self.assertTrue(all('BatchMode=yes' in call.args[0] for call in operation.call_args_list))
        with patch.object(access_wrapper.subprocess, 'run', return_value=responses[0]), self.assertRaises(RuntimeError):
            access_wrapper.check_identity(account, Path('/fixture/key'), vars(access_remote), {})

    def test_partial_local_pair_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            parent = Path(folder)
            account = next(iter(access_remote.ROLES))
            path = parent / (access_remote.local_key_name(account) + '.pub')
            path.write_text(KEYS[account])
            with patch.object(access_wrapper, 'keygen') as keygen, self.assertRaises(RuntimeError):
                access_wrapper.prepare_keys(parent, vars(access_remote))
            keygen.assert_not_called()
            self.assertEqual(path.read_text(), KEYS[account])

    def test_check_mode_does_not_generate_keys_load_transport_or_connect(self):
        with patch.object(sys, 'argv', ['install-restricted-deploy-access.py', '--check']), \
                patch.object(access_wrapper, 'prepare_keys') as keys, \
                patch.object(access_wrapper, 'load_transport') as transport, \
                redirect_stdout(io.StringIO()) as output:
            access_wrapper.main()
        keys.assert_not_called()
        transport.assert_not_called()
        self.assertIn('no key or SSH operations', output.getvalue())

    def test_sudo_denial_accepts_only_complete_account_specific_messages(self):
        account = next(iter(access_remote.ROLES))
        messages = (
            f'User {account} is not allowed to run sudo on server.example.',
            f'sudo: Sorry, user {account} may not run sudo on server.example.',
            f'sudo-rs: Sorry, user {account} may not run sudo on server.example.',
            f'sudo.ws: {account} is not in the sudoers file.',
        )
        for message in messages:
            data = (message + '\n').encode()
            for stdout, stderr in ((data, b''), (b'', data)):
                with self.subTest(message=message, stdout=bool(stdout)):
                    self.assertTrue(access_remote.sudo_denial(account, subprocess.CompletedProcess([], 1, stdout, stderr)))
                    self.assertFalse(access_remote.sudo_denial(account, subprocess.CompletedProcess([], 0, stdout, stderr)))
                    self.assertFalse(access_remote.sudo_denial(account, subprocess.CompletedProcess([], 2, stdout, stderr)))

    def test_sudo_denial_refuses_ambiguous_errors_and_grants(self):
        account = next(iter(access_remote.ROLES))
        messages = (
            '',
            'sudo: a password is required',
            'sudo: PAM account management error',
            f"sudo: Sorry, user root is not allowed to execute 'list' as {account} on server.example.",
            f"sudo: I'm sorry {account}. I'm afraid I can't do that.",
            'sudo: Sorry, user another-user may not run sudo on server.example.',
            f'User {account} is not allowed to run sudo on server.example.\n    (ALL) ALL',
            f'User {account} may run the following commands on server.example:\n    (ALL) ALL',
        )
        for message in messages:
            with self.subTest(message=message):
                self.assertFalse(access_remote.sudo_denial(account, subprocess.CompletedProcess([], 1, b'', message.encode())))

    def test_success_is_denial_only_with_known_provider_exact_stdout_and_no_stderr(self):
        account = next(iter(access_remote.ROLES))
        message = f'User {account} is not allowed to run sudo on host.\n'.encode()
        result = subprocess.CompletedProcess([], 0, message, b'')
        self.assertFalse(access_remote.sudo_denial(account, result))
        self.assertFalse(access_remote.sudo_denial(account, result, provider='unknown'))
        for provider in ('sudo-rs', 'sudo.ws'):
            self.assertTrue(access_remote.sudo_denial(account, result, provider=provider))
            for stdout, stderr in ((b'', b''), (b'', message),
                                   (message, b'warning'), (message + b'    (ALL) ALL\n', b''),
                                   (message.replace(account.encode(), b'someone-else'), b''),
                                   (f'User {account} may run the following commands on host:\n    (ALL) ALL\n'.encode(), b'')):
                with self.subTest(provider=provider, stdout=stdout, stderr=stderr):
                    self.assertFalse(access_remote.sudo_denial(account, subprocess.CompletedProcess([], 0, stdout, stderr), provider=provider))

    def test_sudo_provider_identification_requires_version_banner(self):
        for data in (b'sudo-rs 0.2.13-0ubuntu1\n', b'sudo-rs 0.2.15\n'):
            self.assertEqual(access_remote.sudo_provider(subprocess.CompletedProcess([], 0, data, b'')), 'sudo-rs')
        original = b'Sudo version 1.9.17p2\nConfigure options: example\nSudoers policy plugin version 1.9.17p2\nSudoers file grammar version 50\n'
        self.assertEqual(access_remote.sudo_provider(subprocess.CompletedProcess([], 0, original, b'')), 'sudo.ws')
        for data in (b'', b'Sudo version 1.9.17\n', b'unknown sudo-rs 0.2.13', b'sudo-rs 0.2.13\nwarning'):
            self.assertIsNone(access_remote.sudo_provider(subprocess.CompletedProcess([], 0, data, b'')))
        self.assertIsNone(access_remote.sudo_provider(subprocess.CompletedProcess([], 0, original, b'warning')))

    def test_verify_account_checks_successful_sudo_rs_denial_and_original_sudo(self):
        account = next(iter(access_remote.ROLES))
        password = subprocess.CompletedProcess([], 0, f'{account} L 11/21/2026 0 99999 7 -1'.encode(), b'')
        text = f'User {account} is not allowed to run sudo on host.\n'.encode()
        denied = subprocess.CompletedProcess([], 0, text, b'')
        version = subprocess.CompletedProcess([], 0, b'sudo-rs 0.2.13-0ubuntu1\n', b'')
        original = subprocess.CompletedProcess([], 0, text, b'')
        classic = subprocess.CompletedProcess([], 0, b'Sudo version 1.9.17p2\nSudoers policy plugin version 1.9.17p2\n', b'')
        granted = subprocess.CompletedProcess([], 0, f'User {account} may run the following commands on host:\n    (ALL) ALL\n'.encode(), b'')
        for secondary_version in (classic, version):
            with patch.object(access_remote, 'account_matches', return_value=True), \
                    patch.object(Path, 'is_file', return_value=True), \
                    patch.object(access_remote, 'command', side_effect=[password, denied, version, original, secondary_version]) as command, \
                    redirect_stdout(io.StringIO()):
                access_remote.verify_account(account)
            self.assertEqual(command.call_args_list[2].args[0], ['/usr/bin/sudo', '--version'])
            self.assertEqual(command.call_args_list[3].args[0], ['/usr/bin/sudo.ws', '-n', '-l', '-U', account])
            self.assertEqual(command.call_args_list[4].args[0], ['/usr/bin/sudo.ws', '--version'])
        for results in ([password, granted, version], [password, denied, version, granted, classic],
                        [password, denied, version, original, subprocess.CompletedProcess([], 0, b'unrecognized\n', b'')],
                        [password, denied, subprocess.CompletedProcess([], 0, b'Sudo version 1.9.17\n', b'')]):
            with patch.object(access_remote, 'account_matches', return_value=True), \
                    patch.object(Path, 'is_file', return_value=True), \
                    patch.object(access_remote, 'command', side_effect=results), \
                    self.assertRaises(access_remote.AccessError):
                access_remote.verify_account(account)

    def test_verify_account_cross_checks_installed_original_sudo(self):
        account = next(iter(access_remote.ROLES))
        password = subprocess.CompletedProcess([], 0, f'{account} L 11/21/2026 0 99999 7 -1'.encode(), b'')
        denied = subprocess.CompletedProcess([], 1, b'', f'sudo: Sorry, user {account} may not run sudo on host.'.encode())
        original = subprocess.CompletedProcess([], 1, f'User {account} is not allowed to run sudo on host.'.encode(), b'')
        version = subprocess.CompletedProcess([], 0, b'sudo-rs 0.2.13-0ubuntu1\n', b'')
        classic = subprocess.CompletedProcess([], 0, b'Sudo version 1.9.17p2\nSudoers policy plugin version 1.9.17p2\n', b'')
        granted = subprocess.CompletedProcess([], 0, f'User {account} may run the following commands on host:\n    (ALL) ALL\n'.encode(), b'')
        with patch.object(access_remote, 'account_matches', return_value=True), \
                patch.object(Path, 'is_file', return_value=True), \
                patch.object(access_remote, 'command', side_effect=[password, denied, version, original, classic]) as command, \
                redirect_stdout(io.StringIO()):
            access_remote.verify_account(account)
        self.assertEqual(command.call_args_list[-2].args[0], ['/usr/bin/sudo.ws', '-n', '-l', '-U', account])
        with patch.object(access_remote, 'account_matches', return_value=True), \
                patch.object(Path, 'is_file', return_value=True), \
                patch.object(access_remote, 'command', side_effect=[password, denied, version, granted, classic]), \
                self.assertRaisesRegex(access_remote.AccessError, 'permissions listed'):
            access_remote.verify_account(account)


# Release intake

dispatcher = load_script('restricted_release_dispatcher', 'restricted_release_dispatcher.py')
intake_remote = load_script('release_intake_installer_test', 'restricted_release_intake_install.py')
intake_wrapper = load_script('release_intake_wrapper_test', 'install-restricted-release-intake.py')
base = intake_remote.baseline_module((DEPLOYMENT_DIR / 'restricted_deploy_access.py').read_text())
INTAKE_NEW = b'#!/usr/bin/python3 -I\nprint("test dispatcher")\n'
INTAKE_REVISION = 'a' * 40
ARTIFACT = b'synthetic-rehearsal-artifact\x00\n'
CHECKSUM = hashlib.sha256(ARTIFACT).hexdigest()


class IntakeTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='codex-release-stage-test-')
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name) / 'inbox'
        self.root.mkdir(mode=0o755)
        self.root.chmod(0o755)
        self.uid = os.getuid()
        self.gid = os.getgid()
        for role in dispatcher.LIMITS:
            child = self.root / role
            child.mkdir(mode=0o700)
            lock = child / 'stage.lock'
            lock.touch()
            lock.chmod(0o444)
        self.root_fd = os.open(self.root, dispatcher.DIRECTORY_FLAGS)
        self.addCleanup(os.close, self.root_fd)

    def stage(self, role='frontend', stream=None, request=None, reserve=0):
        return dispatcher.stage(role, request or (INTAKE_REVISION, len(ARTIFACT), CHECKSUM),
                                io.BytesIO(ARTIFACT) if stream is None else stream,
                                self.root_fd, self.uid, self.gid,
                                owner_uid=self.uid, owner_gid=self.gid, reserve=reserve)

    def assert_empty(self, role='frontend'):
        self.assertEqual({path.name for path in (self.root / role).iterdir()}, {'stage.lock'})

    def test_exact_canonical_command(self):
        command = f'stage {INTAKE_REVISION} {len(ARTIFACT)} {CHECKSUM}'
        self.assertEqual(dispatcher.parse_request(command), (INTAKE_REVISION, len(ARTIFACT), CHECKSUM))
        for malformed in ('', 'status', command + '\n', command + ' ', f' {command}',
                          command.replace('stage ', 'stage\t'), command.replace(INTAKE_REVISION, INTAKE_REVISION.upper()),
                          command.replace(CHECKSUM, CHECKSUM.upper()), command.replace(str(len(ARTIFACT)), '0'),
                          f'stage {INTAKE_REVISION} 01 {CHECKSUM}', f'stage {INTAKE_REVISION} +1 {CHECKSUM}',
                          f'stage {INTAKE_REVISION} 10000000000 {CHECKSUM}', 'stage ../other 1 ' + CHECKSUM):
            with self.subTest(malformed=malformed):
                self.assertIsNone(dispatcher.parse_request(malformed))

    def test_exact_artifact_and_receipt_staged_separately_by_role(self):
        for role in dispatcher.LIMITS:
            with self.subTest(role=role):
                receipt = self.stage(role)
                expected = {'role': role, 'revision': INTAKE_REVISION, 'bytes': len(ARTIFACT), 'sha256': CHECKSUM}
                self.assertEqual(receipt, expected)
                candidate = self.root / role / 'candidate'
                self.assertEqual(set(path.name for path in candidate.iterdir()), {'artifact', 'receipt.json'})
                self.assertEqual(candidate.joinpath('artifact').read_bytes(), ARTIFACT)
                self.assertEqual(json.loads(candidate.joinpath('receipt.json').read_bytes()), expected)
                self.assertEqual(stat.S_IMODE(candidate.stat().st_mode), 0o700)
                for path in candidate.iterdir():
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_existing_candidate_never_overwritten(self):
        self.stage()
        candidate = self.root / 'frontend' / 'candidate'
        original = candidate.joinpath('artifact').read_bytes()
        with self.assertRaises(dispatcher.Refused):
            self.stage()
        self.assertEqual(candidate.joinpath('artifact').read_bytes(), original)

    def test_short_extra_or_wrong_checksum_cleans_only_new_partial(self):
        for data, checksum in ((ARTIFACT[:-1], CHECKSUM), (ARTIFACT+b'x', CHECKSUM), (ARTIFACT, '0' * 64)):
            with self.subTest(data=data, checksum=checksum), self.assertRaises(dispatcher.Refused):
                self.stage(stream=io.BytesIO(data), request=(INTAKE_REVISION, len(ARTIFACT), checksum))
            self.assert_empty()

    def test_limits_and_free_space_checked_without_reading(self):
        class Unreadable:
            def read(self, size):
                raise AssertionError('Oversize or low-space request must not read stdin')
        for role, limit in dispatcher.LIMITS.items():
            for count in (0, limit+1):
                with self.subTest(role=role, count=count), self.assertRaises(dispatcher.Refused):
                    self.stage(role=role, request=(INTAKE_REVISION, count, CHECKSUM), stream=Unreadable())
                self.assert_empty(role)
        with patch.object(os, 'fstatvfs', return_value=SimpleNamespace(f_bavail=1, f_frsize=1)):
            with self.assertRaises(dispatcher.Refused):
                self.stage(stream=Unreadable(), reserve=100)
        self.assert_empty()

    def test_busy_lock_refuses_concurrent_stage(self):
        lock = self.root / 'frontend' / 'stage.lock'
        with lock.open('rb') as fd:
            fcntl.flock(fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(OSError):
                self.stage()
        self.assert_empty()

    def test_stale_partial_and_symlink_candidate_untouched(self):
        role = self.root / 'frontend'
        unexpected = role / '.incoming-preserve'
        unexpected.mkdir()
        unexpected.joinpath('sentinel').write_bytes(b'preserved')
        with self.assertRaises(dispatcher.Refused):
            self.stage()
        self.assertEqual(unexpected.joinpath('sentinel').read_bytes(), b'preserved')
        candidate = self.root / 'nginx' / 'candidate'
        candidate.symlink_to(unexpected)
        with self.assertRaises(dispatcher.Refused):
            self.stage('nginx')
        self.assertTrue(candidate.is_symlink())
        self.assertEqual(unexpected.joinpath('sentinel').read_bytes(), b'preserved')

    def test_symlink_role_or_lock_and_insecure_modes_refused(self):
        path = self.root / 'frontend'
        path.chmod(0o755)
        with self.assertRaises(dispatcher.Refused):
            self.stage()
        path.chmod(0o700)
        lock = path / 'stage.lock'
        lock.chmod(0o644)
        with self.assertRaises(dispatcher.Refused):
            self.stage()
        lock.unlink()
        lock.symlink_to(self.root / 'nginx' / 'stage.lock')
        with self.assertRaises(OSError):
            self.stage()
        lock.unlink()
        path.rmdir()
        path.symlink_to(self.root / 'nginx')
        with self.assertRaises(OSError):
            self.stage()
        self.assert_empty('nginx')

    def test_native_no_replace_preserves_even_empty_existing_target(self):
        role_fd = os.open(self.root / 'frontend', dispatcher.DIRECTORY_FLAGS)
        try:
            os.mkdir('partial', dir_fd=role_fd)
            os.mkdir('candidate', dir_fd=role_fd)
            candidate = os.stat('candidate', dir_fd=role_fd)
            with self.assertRaises(dispatcher.Refused):
                dispatcher.publish_no_replace(role_fd, 'partial')
            after = os.stat('candidate', dir_fd=role_fd)
            self.assertEqual((after.st_dev, after.st_ino), (candidate.st_dev, candidate.st_ino))
            self.assertTrue((self.root / 'frontend' / 'partial').is_dir())
        finally:
            os.close(role_fd)

    def test_timeout_interrupts_stalled_transfer_and_releases_lock(self):
        read_fd, write_fd = os.pipe()
        try:
            with os.fdopen(read_fd, 'rb') as stream, patch.dict(dispatcher.TIMEOUTS, {'frontend': 1}):
                with self.assertRaises(dispatcher.Refused):
                    self.stage(stream=stream)
        finally:
            os.close(write_fd)
        self.assert_empty()
        self.assertEqual(self.stage()['sha256'], CHECKSUM)

    def test_actual_identity_matters_and_status_remains_exact(self):
        for account, role in dispatcher.ROLES.items():
            for command, expected, code in (('status', f'CODEX_DEPLOY_ACCESS={role}:status-only\n', 0),
                                             ('status extra', 'CODEX_DEPLOY_ACCESS=denied\n', 126),
                                             ('stage invalid', 'CODEX_DEPLOY_ACCESS=denied\n', 126)):
                with patch.dict(os.environ, {'SSH_ORIGINAL_COMMAND': command, 'USER': 'root'}, clear=True), \
                        patch.object(os, 'getuid', return_value=123), patch.object(os, 'geteuid', return_value=123), \
                        patch.object(dispatcher.pwd, 'getpwuid', return_value=SimpleNamespace(pw_name=account)), \
                        patch.object(os, 'umask'), contextlib.redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(dispatcher.main(), code)
                    self.assertEqual(output.getvalue(), expected)
        with patch.dict(os.environ, {'SSH_ORIGINAL_COMMAND': 'status'}, clear=True), \
                patch.object(dispatcher.pwd, 'getpwuid', return_value=SimpleNamespace(pw_name='other')), \
                patch.object(os, 'umask'), contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(dispatcher.main(), 126)
            self.assertEqual(output.getvalue(), 'CODEX_DEPLOY_ACCESS=denied\n')

    def test_success_receipt_and_refusal_have_fixed_safe_output(self):
        account = 'codex-christi-nginx-deploy'
        command = f'stage {INTAKE_REVISION} {len(ARTIFACT)} {CHECKSUM}'
        receipt = {'role': 'nginx', 'revision': INTAKE_REVISION, 'bytes': len(ARTIFACT), 'sha256': CHECKSUM}
        for result_or_error, code, expected in ((receipt, 0, f'CODEX_RELEASE_STAGED=nginx:{INTAKE_REVISION}:{CHECKSUM}:{len(ARTIFACT)}\n'),
                                               (dispatcher.Refused('never emit payload or diagnostic'), 1,
                                                'CODEX_RELEASE_STAGE=refused\n')):
            with self.subTest(code=code), patch.dict(os.environ, {'SSH_ORIGINAL_COMMAND': command}, clear=True), \
                    patch.object(os, 'getuid', return_value=123), patch.object(os, 'geteuid', return_value=123), \
                    patch.object(os, 'getgid', return_value=456), patch.object(os, 'getegid', return_value=456), \
                    patch.object(dispatcher.pwd, 'getpwuid', return_value=SimpleNamespace(pw_name=account, pw_gid=456)), \
                    patch.object(os, 'umask'), patch.object(dispatcher, 'protected_spool_root', return_value=contextlib.nullcontext(9)), \
                    patch.object(dispatcher, 'stage', side_effect=[result_or_error]), \
                    patch.object(dispatcher.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(ARTIFACT))), \
                    contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(dispatcher.main(), code)
                self.assertEqual(output.getvalue(), expected)


class RestrictedIntakeInstallerTests(unittest.TestCase):
    def test_owner_request_contains_public_payload_and_pinned_ssh_options(self):
        keys = {role: 'public-placeholder-' + role for role in base.ROLES}
        access = intake_wrapper.access_wrapper()
        source = intake_wrapper.build_remote_source('x = 1', INTAKE_NEW, 'y = 2')
        cmd = intake_wrapper.owner_request(source, keys, '/tmp/fictional-administrator-key', vars(base), access)
        self.assertIn('StrictHostKeyChecking=yes', cmd)
        self.assertIn('leaseadmin@' + base.HOST, cmd)
        words = shlex.split(cmd[-1])
        self.assertIn(source, words)
        self.assertEqual(json.loads(base64.b64decode(words[-2])), keys)
        self.assertEqual(words[-1], '$SSH_CONNECTION')

    def test_missing_existing_key_does_not_create_or_derive_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            access = intake_wrapper.access_wrapper()
            with patch.object(access, 'keygen') as keygen:
                with self.assertRaisesRegex(RuntimeError, 'no keys were created'):
                    intake_wrapper.existing_keys(Path(tmp), vars(base), access)
                keygen.assert_not_called()

    def test_local_check_does_not_load_keys_or_transport(self):
        with tempfile.TemporaryDirectory() as tmp:
            dispatch = Path(tmp) / 'fixture.py'
            dispatch.write_bytes(INTAKE_NEW)
            with patch.object(intake_wrapper, 'DISPATCHER', dispatch), \
                    patch.object(intake_wrapper.sys, 'argv', ['installer', '--check']), \
                    patch.object(intake_wrapper, 'access_wrapper') as load_access, redirect_stdout(io.StringIO()) as output:
                intake_wrapper.main()
                self.assertIn('syntax=OK', output.getvalue())
                load_access.assert_not_called()

    def test_malformed_probe_never_sends_payload(self):
        access = intake_wrapper.access_wrapper()
        response = subprocess.CompletedProcess([], 126, b'CODEX_DEPLOY_ACCESS=denied\n', b'')
        with patch.object(intake_wrapper.subprocess, 'run', return_value=response) as run, redirect_stdout(io.StringIO()):
            intake_wrapper.check_malformed(next(iter(base.ROLES)), '/tmp/fictional-key', vars(base), {}, access)
        self.assertEqual(run.call_args.args[0][-1], 'stage')
        self.assertEqual(run.call_args.kwargs['stdin'], subprocess.DEVNULL)

    def test_failed_new_installation_rolls_back_only_created_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            foreign = root / 'preserve'
            foreign.write_text('keep')
            baseline = SimpleNamespace(exists=os.path.lexists, secure_parent=Mock())
            with patch.object(intake_remote, 'INBOX', root / 'inbox'), \
                    patch.object(intake_remote.os, 'chown'), patch.object(intake_remote.os, 'fchown'):
                transaction = intake_remote.NewInbox(baseline)
                transaction.create({'frontend': (os.getuid(), os.getgid()), 'nginx': (os.getuid(), os.getgid())})
                self.assertTrue((intake_remote.INBOX / 'frontend' / intake_remote.LOCK_NAME).is_file())
                self.assertEqual(stat.S_IMODE((intake_remote.INBOX / 'frontend' / intake_remote.LOCK_NAME).stat().st_mode), 0o444)
                self.assertTrue(transaction.rollback())
                self.assertFalse(intake_remote.INBOX.exists())
            self.assertEqual(foreign.read_text(), 'keep')

    def test_existing_candidate_is_preserved_and_foreign_path_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            inbox = Path(tmp) / 'inbox'
            inbox.mkdir(mode=0o755)
            role = inbox / 'frontend'
            role.mkdir(mode=0o700)
            lock = role / intake_remote.LOCK_NAME
            lock.touch(mode=0o444)
            lock.chmod(0o444)
            candidate = role / 'candidate'
            candidate.mkdir(mode=0o700)
            artifact = candidate / 'artifact'
            artifact.write_bytes(b'candidate bytes')
            real_fstat = os.fstat
            lock_inode = intake_remote.inode(lock.stat())

            def root_lock(fd):
                info = real_fstat(fd)
                if intake_remote.inode(info) == lock_inode:
                    values = {key: getattr(info, key) for key in ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_size')}
                    return SimpleNamespace(**values, st_uid=0, st_gid=0)
                return info

            baseline = SimpleNamespace(AccessError=base.AccessError, verify_directory=Mock())
            accounts = {'frontend': (os.getuid(), os.getgid())}
            with patch.object(intake_remote, 'INBOX', inbox), patch.object(intake_remote.os, 'fstat', root_lock):
                with ExitStack() as stack:
                    intake_remote.hold_and_verify_inbox(accounts, baseline, stack, allow_candidate=True)
                with self.assertRaises(base.AccessError), ExitStack() as stack:
                    intake_remote.hold_and_verify_inbox(accounts, baseline, stack, allow_candidate=False)
                (role / 'unexpected').touch()
                with self.assertRaises(base.AccessError), ExitStack() as stack:
                    intake_remote.hold_and_verify_inbox(accounts, baseline, stack, allow_candidate=True)
            self.assertEqual(artifact.read_bytes(), b'candidate bytes')
            self.assertTrue((role / 'unexpected').exists())

    def test_dispatcher_and_inbox_collision_stops_before_writing(self):
        baseline = SimpleNamespace(validate_keys=lambda keys: keys, AccessError=base.AccessError,
                                   exists=lambda path: True)
        with patch.object(intake_remote, 'verify_existing_installation',
                          return_value=({}, {}, None, base.status_dispatcher())), \
                patch.object(intake_remote, 'NewInbox') as transaction:
            with self.assertRaisesRegex(base.AccessError, 'all paths were preserved'):
                intake_remote.install(baseline, {}, 'fixture', INTAKE_NEW)
            transaction.assert_not_called()

    def test_dispatcher_atomic_replacement_requires_exact_known_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            destination = Path(tmp) / 'dispatcher'
            old = base.status_dispatcher()
            destination.write_bytes(old)
            destination.chmod(0o755)

            def read_root_fixture(path, maximum):
                info = path.stat()
                values = {key: getattr(info, key) for key in ('st_dev', 'st_ino', 'st_mode')}
                return SimpleNamespace(**values, st_gid=0), path.read_bytes()

            baseline = SimpleNamespace(AccessError=base.AccessError, DISPATCHER=destination,
                                       secure_parent=Mock(), read_root_file=read_root_fixture,
                                       exists=os.path.lexists)
            previous_info = destination.stat()
            transaction = intake_remote.NewInbox(baseline)
            with patch.object(intake_remote.os, 'fchown'):
                with self.assertRaises(base.AccessError):
                    intake_remote.replace_dispatcher(baseline, previous_info, b'wrong expected bytes', INTAKE_NEW, transaction)
                self.assertFalse(transaction.committed)
                self.assertEqual(destination.read_bytes(), old)
                intake_remote.replace_dispatcher(baseline, previous_info, old, INTAKE_NEW, transaction)
            self.assertTrue(transaction.committed)
            self.assertEqual(destination.read_bytes(), INTAKE_NEW)
            self.assertEqual(stat.S_IMODE(destination.stat().st_mode), 0o755)
            self.assertEqual(list(Path(tmp).iterdir()), [destination])

    def test_idempotent_install_does_not_replace_dispatcher_or_inbox(self):
        baseline = SimpleNamespace(validate_keys=lambda keys: keys, AccessError=base.AccessError,
                                   exists=lambda path: True)
        with patch.object(intake_remote, 'verify_existing_installation', return_value=({}, {}, None, INTAKE_NEW)), \
                patch.object(intake_remote, 'hold_and_verify_inbox') as verify, \
                patch.object(intake_remote, 'NewInbox') as transaction, \
                patch.object(intake_remote, 'replace_dispatcher') as replace, redirect_stdout(io.StringIO()) as output:
            intake_remote.install(baseline, {}, 'fixture', INTAKE_NEW)
        replace.assert_not_called()
        transaction.return_value.create.assert_not_called()
        self.assertTrue(verify.call_args.kwargs['allow_candidate'])
        self.assertIn('RESTRICTED_RELEASE_INTAKE=already-installed', output.getvalue())


# Staging settings

STAGING_SOURCE = Path(__file__).resolve().parents[1] / 'show-staging-public-settings.py'
MODULE = load_script('show_public_settings', STAGING_SOURCE)


def staging_fixture():
    values = {key: 'fixture-public' for key in MODULE.PUBLIC}
    values.update(NEXT_PUBLIC_SITE_URL='https://codexchristi.org',
                  NEXT_PUBLIC_SHOP_SITE_URL='https://codexchristi.shop',
                  NEXT_PUBLIC_DJANGO_API_BASE_URL='https://codexchristi.org/api/v1',
                  NEXT_PUBLIC_PAYPAL_PAYMENT_MODE='sandbox', PAYPAL_PAYMENT_MODE='sandbox',
                  NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID='fixture-client', PAYPAL_SANDBOX_CLIENT_ID='fixture-client',
                  APP_REVISION=MODULE.REVISION, PRIVATE_TEST_SECRET='must-not-be-exported',
                  NEXT_PUBLIC_UNREVIEWED='must-not-be-exported')
    values.update(dict.fromkeys(MODULE.FLAGS, 'false'))
    return [{'Name': '/codex-christi-next', 'Image': MODULE.IMAGE,
             'State': {'Running': True, 'Health': {'Status': 'healthy'}},
             'Config': {'Labels': {'com.docker.compose.project': 'codex-christi-frontend',
                                   'com.docker.compose.service': 'app'},
                        'Env': [f'{key}={value}' for key, value in values.items()]}}]


class PublicSettingsTests(unittest.TestCase):
    def test_exact_allowlist_and_no_server_variables(self):
        result = MODULE.public_assignments(staging_fixture())
        self.assertEqual({line.split('=', 1)[0] for line in result.splitlines()}, MODULE.PUBLIC)
        self.assertNotIn('must-not-be-exported', result)
        self.assertNotIn('\nPAYPAL_', result)

    def test_changed_container_or_unsafe_settings_refuse(self):
        wrong_image = staging_fixture()
        wrong_image[0]['Image'] = 'sha256:' + '0' * 64
        for key, value in [('APP_REVISION', 'a' * 40), ('PAYPAL_SANDBOX_CLIENT_ID', 'mismatch'),
                           ('NEXT_PUBLIC_SITE_URL', 'https://example.invalid'),
                           ('NEXT_PUBLIC_CART_KEY', "bad'quote"), (next(iter(MODULE.FLAGS)), 'true')]:
            changed = staging_fixture()
            changed[0]['Config']['Env'] = [f'{key}={value}' if line.startswith(key + '=') else line
                                          for line in changed[0]['Config']['Env']]
            with self.subTest(key=key), self.assertRaises(ValueError):
                MODULE.public_assignments(changed)
        with self.assertRaises(ValueError):
            MODULE.public_assignments(wrong_image)

    def test_duplicate_or_missing_reviewed_key_refuses(self):
        value = staging_fixture()
        value[0]['Config']['Env'].append('NEXT_PUBLIC_CART_KEY=another')
        with self.assertRaises(ValueError):
            MODULE.public_assignments(value)
        value = staging_fixture()
        value[0]['Config']['Env'] = [line for line in value[0]['Config']['Env']
                                    if not line.startswith('NEXT_PUBLIC_CART_KEY=')]
        with self.assertRaises(ValueError):
            MODULE.public_assignments(value)


class ConfigImportTests(unittest.TestCase):
    def setUp(self):
        self.payload = MODULE.public_assignments(staging_fixture()).encode()
        self.frame = MODULE.EXPORT_MARKER + base64.b64encode(self.payload) + b'\r\n'

    def test_round_trip_and_unsafe_values_refused(self):
        self.assertEqual(MODULE.validate_export(self.payload), self.payload)
        for bad in (self.payload + b'PRIVATE_KEY=secret\n', self.payload[:-1],
                    self.payload + self.payload, self.payload.replace(b'fixture-client', b'bad\\value'),
                    self.payload.replace(b'fixture-client', b'$(command)'), self.payload.replace(b'sandbox', b'live'),
                    self.payload.replace(b'fixture-public', '\u2028bad'.encode()),
                    self.payload.replace(b'fixture-public', '\u0085bad'.encode())):
            with self.subTest(), self.assertRaises(ValueError):
                MODULE.validate_export(bad)

    def test_capture_split_marker_and_prompt_relay(self):
        relayed = []
        capture = MODULE.ExportCapture(relayed.append)
        capture.feed(b'[sudo: authenticate] Password: ')
        self.assertEqual(b''.join(relayed), b'[sudo: authenticate] Password: ')
        capture.feed(b'\r\n')
        for byte in self.frame:
            capture.feed(bytes([byte]))
        capture.feed(b'Connection closed.\r\n')
        self.assertEqual(capture.finish(), self.payload)
        self.assertNotIn(self.payload, b''.join(relayed))
        self.assertNotIn(base64.b64encode(self.payload), b''.join(relayed))

    def test_absent_oversized_duplicate_and_malformed_frames_fail(self):
        for output in (b'no frame\r\n', self.frame * 2, self.frame[:-1],
                       MODULE.EXPORT_MARKER + b'a' * (MODULE.MAX_EXPORT + 1) + b'\n',
                       MODULE.EXPORT_MARKER + b'!\n'):
            capture = MODULE.ExportCapture(lambda _: None)
            capture.feed(output)
            with self.subTest(), self.assertRaises(ValueError):
                capture.finish()

    def test_synthetic_transport_success_and_failed_return(self):
        for code in (0, 1):
            def fake_ssh(*args, stdout, **kwargs):
                os.write(stdout, b'Password: \r\n' + self.frame)
                return types.SimpleNamespace(returncode=code)

            output = io.BytesIO()
            with patch.object(MODULE.sys, 'stdout', types.SimpleNamespace(buffer=output)):
                transport = types.SimpleNamespace(run_interactive_ssh=fake_ssh)
                if code:
                    with self.assertRaises(ValueError):
                        MODULE.capture_export(transport, [], None, {})
                else:
                    self.assertEqual(MODULE.capture_export(transport, [], None, {}), self.payload)
            self.assertEqual(output.getvalue(), b'Password: \r\n')

    def test_new_file_creation_and_no_overwrite(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root.joinpath(*MODULE.REVIEW_CONFIG)
            config.mkdir(parents=True)
            with MODULE.review_config_dir(root) as fd:
                with self.assertRaises(ValueError):
                    MODULE.write_config(fd, b'invalid')
                self.assertFalse((config / MODULE.CONFIG_NAME).exists())
                MODULE.write_config(fd, self.payload)
                with self.assertRaises(FileExistsError):
                    MODULE.write_config(fd, self.payload)
            self.assertEqual((config / MODULE.CONFIG_NAME).read_bytes(), self.payload)
            with self.assertRaises(ValueError), MODULE.review_config_dir(root):
                self.fail('existing file should be refused')

    def test_parent_or_destination_symlink_refused(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root.joinpath(*MODULE.REVIEW_CONFIG)
            config.parent.mkdir(parents=True)
            other = root / 'other'
            other.mkdir()
            config.symlink_to(other, target_is_directory=True)
            with self.assertRaises(OSError), MODULE.review_config_dir(root):
                self.fail('parent symlink should be refused')
            config.unlink()
            config.mkdir()
            (config / MODULE.CONFIG_NAME).symlink_to(other / 'missing.env')
            with self.assertRaises(ValueError), MODULE.review_config_dir(root):
                self.fail('destination symlink should be refused')

    def test_check_mode_is_read_only(self):
        result = subprocess.run([os.sys.executable, str(STAGING_SOURCE), '--check'], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('no key, SSH or Docker operations', result.stdout)


if __name__ == '__main__':
    unittest.main()
