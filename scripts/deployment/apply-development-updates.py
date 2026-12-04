#!/usr/bin/env python3
"""Apply reviewed local Nginx and writing-tool updates; no services are changed."""

import argparse
import base64
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile


SPEC = importlib.util.spec_from_file_location(
    'edge_update_files', Path(__file__).with_name('install-edge-repository.py'))
FILES_HELPER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FILES_HELPER)
UpdateError = FILES_HELPER.InstallError
fingerprint = FILES_HELPER.fingerprint
safe_path = FILES_HELPER.safe_path
replace_file = FILES_HELPER.replace_file
write_new = FILES_HELPER.write_new

LANGUAGE_FILES = {
    'SKILL.md', 'scripts/vale.mjs', 'scripts/reply-vale.ini',
    'scripts/reply-hook.mjs', 'references/vale/.vale.ini',
    'references/vale/catalog.ini', 'references/vale/proselint-package.json',
    'references/vale/Proselint.LICENSE',
    'references/vale/styles/proselint/CorporateSpeak.yml',
    'references/vale/styles/proselint/Jargon.yml',
    'tests/language-review.test.mjs', 'references/provenance.json',
}
ALLOWED_FILES = {
    'codex-nginx/.github/workflows/push-to-main.yml',
    'codex-nginx/devScripts/production.sh',
    'codex-nginx/devScripts/verify-configuration.py',
    'codex-nginx/tests/test_proxy_release.py', 'codex-nginx/README.md',
    'codex_christi/.codex/hooks.json',
} | {
    'jambo-finance/' + folder + '/' + name
    for folder in ('docs/skills/jambo-language-review', '.agents/skills/jambo-language-review')
    for name in LANGUAGE_FILES
}


def read_regular(path, limit=300000):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, 'rb') as source:
        metadata = os.fstat(source.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > limit:
            raise UpdateError('An expected input is not a small regular file.')
        return source.read(limit + 1), stat.S_IMODE(metadata.st_mode)


def load_manifest(path):
    value = json.loads(read_regular(path, 2000000)[0])
    if (not isinstance(value, dict) or set(value) != {'format', 'files'}
            or value['format'] != 1 or not isinstance(value['files'], dict)
            or not value['files'] or not set(value['files']) <= ALLOWED_FILES):
        raise UpdateError('The update file list differs from the reviewed scope.')
    decoded = {}
    for name, item in value['files'].items():
        if not isinstance(item, dict) or set(item) != {'before_sha256', 'after_sha256', 'data', 'mode'}:
            raise UpdateError('Unexpected update metadata.')
        for digest in (item['before_sha256'], item['after_sha256']):
            if digest is not None and (not isinstance(digest, str) or not re.fullmatch('[0-9a-f]{64}', digest)):
                raise UpdateError('An update checksum is invalid.')
        data = base64.b64decode(item['data'], validate=True)
        if len(data) > 300000 or fingerprint(data) != item['after_sha256']:
            raise UpdateError('An update payload failed its checksum or size check.')
        if item['mode'] not in (0o644, 0o755) or b'PRIVATE KEY-----' in data:
            raise UpdateError('An update contains an unsupported mode or private key.')
        decoded[name] = (item, data)
    return decoded


def apply(projects, manifest, check_only=False):
    if projects.is_symlink() or not projects.is_dir():
        raise UpdateError('The local projects directory is missing or redirected.')
    decoded = load_manifest(manifest)
    pending = []
    for name, (item, data) in decoded.items():
        if not (projects / Path(name).parts[0]).is_dir():
            raise UpdateError('An expected project directory is missing.')
        path = safe_path(projects, name)
        if path.exists():
            original, mode = read_regular(path)
            if fingerprint(original) == item['after_sha256'] and mode == item['mode']:
                continue
            if item['before_sha256'] is None or fingerprint(original) != item['before_sha256']:
                raise UpdateError('A reviewed local file changed; preserved without edits: ' + name)
        else:
            if item['before_sha256'] is not None:
                raise UpdateError('A reviewed local file is missing: ' + name)
            original, mode = None, None
        pending.append((name, original, mode, data, item['mode']))
    if check_only:
        print('Development update preflight=OK; pending files=' + str(len(pending)) + '; no files changed')
        return
    if not pending:
        print('Reviewed local development updates already match; no files changed.')
        return

    backup = Path(tempfile.mkdtemp(prefix='codex-christi-development-update-'))
    backup.chmod(0o700)
    recovery = {}
    for name, original, mode, _, _ in pending:
        recovery[name] = {'existed': original is not None, 'mode': mode}
        if original is not None:
            write_new(backup / name, original, 0o600)
    write_new(backup / 'recovery.json', (json.dumps(recovery, indent=2) + '\n').encode(), 0o600)
    changed, directories = [], set()
    try:
        for item in pending:
            name, original, mode, data, new_mode = item
            path = safe_path(projects, name)
            if original is not None:
                if read_regular(path) != (original, mode):
                    raise UpdateError('A reviewed file changed during installation; stopping.')
                changed.append(item)
                replace_file(path, data, new_mode)
            else:
                if path.exists():
                    raise UpdateError('A new local file appeared during installation; stopping.')
                for parent in path.parents:
                    if parent == projects or parent.exists():
                        break
                    directories.add(parent)
                write_new(path, data, new_mode)
                changed.append(item)
        for name, (item, _) in decoded.items():
            data, mode = read_regular(safe_path(projects, name))
            if fingerprint(data) != item['after_sha256'] or mode != item['mode']:
                raise UpdateError('A final update checksum or permission check differs.')
    except BaseException:
        conflicts = []
        for name, original, mode, data, new_mode in reversed(changed):
            try:
                path = safe_path(projects, name)
                if original is None and not path.exists():
                    continue
                if read_regular(path) == (data, new_mode):
                    if original is None:
                        path.unlink()
                    else:
                        replace_file(path, original, mode)
                elif original is None or read_regular(path) != (original, mode):
                    conflicts.append(name)
            except (OSError, UpdateError):
                conflicts.append(name)
        for folder in sorted(directories, key=lambda item: len(item.parts), reverse=True):
            try:
                folder.rmdir()
            except OSError:
                pass
        print('Local update stopped; original files retained at: ' + str(backup))
        if conflicts:
            print('Concurrent edits preserved; inspect recovery copies for: ' + ', '.join(conflicts))
        raise
    print('Reviewed local development updates applied; files changed=' + str(len(pending)))
    print('Original configuration copies: ' + str(backup))
    print('Git history/index, VPS services, credentials and public traffic=unchanged')
    print('Hook definitions updated locally; desktop trust and activation were not changed.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Read-only checksum preflight')
    args = parser.parse_args()
    if sys.platform != 'darwin' or os.geteuid() == 0:
        raise SystemExit('Run on your Mac as its normal user.')
    scripts = Path(__file__).resolve().parent
    try:
        apply(scripts.parents[2], scripts / 'development-updates.json', args.check)
    except (UpdateError, OSError, ValueError, TypeError) as error:
        print('Development update stopped: ' + (str(error) if isinstance(error, UpdateError) else type(error).__name__), file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
