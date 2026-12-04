"""Verify the prepared frontend archive without extracting or running images."""

import gzip
from contextlib import nullcontext
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tarfile
import time


REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
NODE_IMAGE = ('node:26.13.1-bookworm-slim@sha256:'
              '5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1')
NODE_VERSION = '26.13.1'
RELEASE_LABEL = 'codex.christi.prepared-release'
SOURCE_LABEL = 'codex.christi.source-package'
CHUNK = 1024 * 1024
MAX_JSON = 2 * CHUNK
MAX_JSON_TOTAL = 16 * CHUNK
MAX_COMPRESSED = 8 * 1024 ** 3
MAX_UNCOMPRESSED = 16 * 1024 ** 3
MAX_ENTRIES = 4096
MINIMAL_KEYS = frozenset({
    'token', 'source_revision', 'node_image', 'platform', 'source_package_sha256',
    'source_context_sha256', 'public_settings_sha256', 'archive', 'images',
})
ROLES = ('runtime', 'checker')
REPOSITORIES = {'runtime': 'codex-christi-next', 'checker': 'codex-christi-datastore-check'}
OCI_INDEX = 'application/vnd.oci.image.index.v1+json'
OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
OCI_CONFIG = 'application/vnd.oci.image.config.v1+json'
OCI_LAYERS = frozenset({
    'application/vnd.oci.image.layer.v1.tar',
    'application/vnd.oci.image.layer.v1.tar+gzip',
    'application/vnd.oci.image.layer.v1.tar+zstd',
})


class ArchiveError(RuntimeError):
    """A fixed diagnostic which never includes image environment values."""


def _fail():
    raise ArchiveError('The prepared release metadata or archive identity is invalid.')


def _hex(value):
    return isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value) is not None


def _digest(value):
    return isinstance(value, str) and re.fullmatch(r'sha256:[a-f0-9]{64}', value) is not None


def _positive(value, maximum=None):
    return (type(value) is int and value > 0
            and (maximum is None or value <= maximum))


def validate_receipt(receipt):
    """Return minimal validated metadata; this function also accepts its output."""
    if not isinstance(receipt, dict):
        _fail()
    minimal = set(receipt) == MINIMAL_KEYS
    if minimal:
        token = receipt.get('token')
    else:
        if (receipt.get('status') != 'built'
                or receipt.get('source_kind') != 'deployed-baseline-with-reviewed-deployment-overlays'
                or receipt.get('full_source_is_git_commit') is not False
                or receipt.get('vps_installed') is not False
                or receipt.get('base_source_revision') != REVISION):
            _fail()
        token = receipt.get('prepared_token')
    if (not isinstance(token, str) or not re.fullmatch(r'[a-f0-9]{12}', token)
            or receipt.get('source_revision') != REVISION
            or receipt.get('node_image') != NODE_IMAGE
            or receipt.get('platform') != 'linux/amd64'
            or any(not _hex(receipt.get(key)) for key in (
                'source_package_sha256', 'source_context_sha256', 'public_settings_sha256'))):
        _fail()
    archive = receipt.get('archive')
    if (not isinstance(archive, dict)
            or set(archive) != {'filename', 'bytes', 'sha256', 'uncompressed_sha256'}
            or archive.get('filename') != 'frontend-release.tar.gz'
            or not _positive(archive.get('bytes'), MAX_COMPRESSED)
            or not _hex(archive.get('sha256')) or not _hex(archive.get('uncompressed_sha256'))):
        _fail()
    images = receipt.get('images')
    if not isinstance(images, dict) or set(images) != set(ROLES):
        _fail()
    clean_images = {}
    for role in ROLES:
        image = images[role]
        if (not isinstance(image, dict)
                or not {'reference', 'id', 'platform', 'node_version'} <= set(image)
                or set(image) - {'reference', 'id', 'platform', 'node_version', 'bytes'}
                or image.get('reference') != REPOSITORIES[role] + ':prepared-' + token
                or not _digest(image.get('id')) or image.get('platform') != 'linux/amd64'
                or image.get('node_version') != NODE_VERSION
                or ('bytes' in image and not _positive(image['bytes'], MAX_UNCOMPRESSED))):
            _fail()
        clean_images[role] = dict(image)
    if clean_images['runtime']['id'] == clean_images['checker']['id']:
        _fail()
    if not minimal:
        overlays = receipt.get('overlay_sha256')
        expected = {
            'Dockerfile', '.dockerignore', 'scripts/check-production-datastores.mjs',
            'scripts/tests/check-production-datastores.test.mjs',
            'scripts/tests/check-node-image-runtime.mjs',
            'scripts/tests/check-postgres19-compatibility.mjs',
        }
        if (not isinstance(overlays, dict) or set(overlays) != expected
                or any(not _hex(value) for value in overlays.values())):
            _fail()
        source = {key: receipt[key] for key in (
            'base_source_revision', 'node_image', 'overlay_sha256',
            'source_context_sha256', 'public_settings_sha256')}
        fingerprint = hashlib.sha256(json.dumps(
            source, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        if fingerprint != receipt['source_package_sha256']:
            _fail()
    return {'token': token, 'source_revision': REVISION, 'node_image': NODE_IMAGE,
            'platform': 'linux/amd64',
            **{key: receipt[key] for key in (
                'source_package_sha256', 'source_context_sha256', 'public_settings_sha256')},
            'archive': dict(archive), 'images': clean_images}


def validate_metadata(metadata):
    """Alias for callers receiving the normalized transport metadata."""
    return validate_receipt(metadata)


def _object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            _fail()
        result[key] = value
    return result


def _json(data):
    try:
        return json.loads(data, object_pairs_hook=_object_pairs)
    except (ValueError, UnicodeError, RecursionError) as error:
        raise ArchiveError('The prepared archive contains invalid image metadata.') from error


class _Progress:
    def __init__(self, callback, total):
        self.callback, self.total = callback, total
        self.last = 0

    def update(self, count, force=False):
        now = time.monotonic()
        if self.callback and (force or now - self.last >= 10):
            self.callback({'phase': 'verify-archive', 'processed_bytes': count,
                           'total_bytes': self.total})
            self.last = now


class _HashReader:
    def __init__(self, source, limit, progress=None):
        self.source, self.limit, self.progress = source, limit, progress
        self.hash, self.count = hashlib.sha256(), 0

    def read(self, size=-1):
        if size < 0:
            size = CHUNK
        data = self.source.read(min(size, CHUNK))
        self.count += len(data)
        if self.count > self.limit:
            raise ArchiveError('The prepared archive exceeds its verified size limit.')
        self.hash.update(data)
        if self.progress:
            self.progress.update(self.count)
        return data

    def tell(self):
        return self.count


def _environment(config):
    values = config.get('Env')
    if not isinstance(values, list) or len(values) > 256:
        _fail()
    result = {}
    for entry in values:
        if not isinstance(entry, str) or '\0' in entry:
            _fail()
        key, separator, value = entry.partition('=')
        if (not separator or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key)
                or key in result):
            _fail()
        result[key] = value
    return result


def _config(config, role, metadata):
    if not isinstance(config, dict):
        _fail()
    labels = config.get('Labels')
    if (not isinstance(labels, dict)
            or labels.get('org.opencontainers.image.revision') != metadata['source_revision']
            or labels.get(RELEASE_LABEL) != metadata['token']
            or labels.get(SOURCE_LABEL) != metadata['source_package_sha256']):
        _fail()
    env = _environment(config)
    if (env.get('APP_REVISION') != metadata['source_revision']
            or env.get('NODE_VERSION') != NODE_VERSION
            or env.get('NODE_ENV') != 'production'
            or env.get('NEXT_TELEMETRY_DISABLED') != '1'
            or config.get('User') != 'node' or config.get('WorkingDir') != '/app'
            or config.get('Entrypoint') != ['docker-entrypoint.sh']):
        _fail()
    command = (['node', 'server.js'] if role == 'runtime' else
               ['node', '--import', 'tsx', 'scripts/check-production-datastores.mjs'])
    if config.get('Cmd') != command:
        _fail()
    if role == 'runtime' and (env.get('PORT') != '3000' or env.get('HOSTNAME') != '0.0.0.0'):
        _fail()


def _descriptor(value, media, files):
    if (not isinstance(value, dict) or set(value) != {'mediaType', 'digest', 'size'}
            or value.get('mediaType') not in media or not _digest(value.get('digest'))
            or type(value.get('size')) is not int or value['size'] < 0):
        _fail()
    name = 'blobs/sha256/' + value['digest'][7:]
    if name not in files or files[name] != (value['size'], value['digest'][7:]):
        _fail()
    return name


def _graph(metadata, files, documents):
    if documents.get('oci-layout') != {'imageLayoutVersion': '1.0.0'}:
        _fail()
    index = documents.get('index.json')
    legacy = documents.get('manifest.json')
    if (not isinstance(index, dict) or set(index) != {'schemaVersion', 'mediaType', 'manifests'}
            or index.get('schemaVersion') != 2 or index.get('mediaType') != OCI_INDEX
            or not isinstance(index.get('manifests'), list) or len(index['manifests']) != 2
            or not isinstance(legacy, list) or len(legacy) != 2):
        _fail()
    expected = {image['reference']: role for role, image in metadata['images'].items()}
    portable, compatibility, reachable = {}, {}, set()
    for item in index['manifests']:
        if (not isinstance(item, dict)
                or set(item) != {'mediaType', 'digest', 'size', 'annotations', 'platform'}
                or item.get('platform') != {'architecture': 'amd64', 'os': 'linux'}):
            _fail()
        annotations = item.get('annotations')
        if (not isinstance(annotations, dict)
                or set(annotations) != {'io.containerd.image.name', 'org.opencontainers.image.ref.name'}
                or annotations.get('org.opencontainers.image.ref.name') != 'prepared-' + metadata['token']):
            _fail()
        canonical = annotations.get('io.containerd.image.name')
        if not isinstance(canonical, str) or not canonical.startswith('docker.io/library/'):
            _fail()
        reference = canonical.removeprefix('docker.io/library/')
        role = expected.get(reference)
        if role is None or role in portable:
            _fail()
        manifest_name = _descriptor({key: item[key] for key in ('mediaType', 'digest', 'size')},
                                    {OCI_MANIFEST}, files)
        manifest = documents.get(manifest_name)
        if (not isinstance(manifest, dict)
                or set(manifest) != {'schemaVersion', 'mediaType', 'config', 'layers'}
                or manifest.get('schemaVersion') != 2 or manifest.get('mediaType') != OCI_MANIFEST
                or not isinstance(manifest.get('layers'), list) or not manifest['layers']):
            _fail()
        config_name = _descriptor(manifest['config'], {OCI_CONFIG}, files)
        config = documents.get(config_name)
        if (not isinstance(config, dict) or config.get('os') != 'linux'
                or config.get('architecture') != 'amd64' or config.get('variant') not in (None, '')):
            _fail()
        _config(config.get('config'), role, metadata)
        rootfs = config.get('rootfs')
        if (not isinstance(rootfs, dict) or set(rootfs) != {'type', 'diff_ids'}
                or rootfs.get('type') != 'layers' or not isinstance(rootfs.get('diff_ids'), list)
                or len(rootfs['diff_ids']) != len(manifest['layers'])
                or any(not _digest(value) for value in rootfs['diff_ids'])):
            _fail()
        layer_names = [_descriptor(layer, OCI_LAYERS, files) for layer in manifest['layers']]
        identity = {'manifest_digest': item['digest'], 'config_digest': manifest['config']['digest']}
        if metadata['images'][role]['id'] not in identity.values():
            _fail()
        portable[role] = identity
        compatibility[reference] = {'Config': config_name, 'Layers': layer_names,
                                    'RepoTags': [reference]}
        reachable.update((manifest_name, config_name, *layer_names))
    if set(portable) != set(ROLES):
        _fail()
    found = set()
    for item in legacy:
        if not isinstance(item, dict) or set(item) != {'Config', 'Layers', 'RepoTags'}:
            _fail()
        tags = item.get('RepoTags')
        if not isinstance(tags, list) or len(tags) != 1 or not isinstance(tags[0], str):
            _fail()
        reference = tags[0]
        if reference in found or item != compatibility.get(reference):
            _fail()
        found.add(reference)
    if (found != set(expected)
            or set(files) != reachable | {'oci-layout', 'index.json', 'manifest.json'}):
        _fail()
    return portable


def _finish_tar(archive):
    # Read through tarfile's own stream, including bytes it read ahead. Going
    # straight to the underlying gzip reader could miss a buffered second tar.
    while chunk := archive.fileobj.read(CHUNK):
        if chunk.strip(b'\0'):
            raise ArchiveError('The prepared archive contains data after its tar terminator.')


def inspect_archive(path, metadata, progress=None):
    """Hash and inspect a path or open binary file using bounded memory.

    An open file remains open at EOF; its caller must rewind before Docker load.
    This lets validation and import use one unchanged descriptor.
    """
    metadata = validate_receipt(metadata)
    expected = metadata['archive']
    notifier = _Progress(progress, expected['bytes'])
    notifier.update(0, force=True)
    try:
        if hasattr(path, 'read') and hasattr(path, 'fileno'):
            source_context = nullcontext(path)
        else:
            path = Path(path)
            if any(parent.is_symlink() for parent in (path, *path.parents)):
                raise ArchiveError('The prepared archive path contains a symbolic link.')
            descriptor = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
            source_context = os.fdopen(descriptor, 'rb')
        with source_context as source:
            source.seek(0)
            before = os.fstat(source.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_size != expected['bytes']:
                _fail()
            compressed = _HashReader(source, expected['bytes'], notifier)
            files, documents, names = {}, {}, set()
            document_bytes = 0
            with gzip.GzipFile(fileobj=compressed, mode='rb') as decoded:
                expanded = _HashReader(decoded, MAX_UNCOMPRESSED)
                with tarfile.open(fileobj=expanded, mode='r|', bufsize=CHUNK) as archive:
                    for count, member in enumerate(archive, 1):
                        name = member.name
                        if count > MAX_ENTRIES or name in names or member.linkname or member.sparse:
                            _fail()
                        names.add(name)
                        if member.isdir():
                            if name not in {'blobs', 'blobs/sha256'}:
                                _fail()
                            continue
                        if (member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE)
                                or not (name in {'oci-layout', 'index.json', 'manifest.json'}
                                        or re.fullmatch(r'blobs/sha256/[a-f0-9]{64}', name))
                                or member.size < 0 or member.size > MAX_UNCOMPRESSED):
                            _fail()
                        digest, captured, read = hashlib.sha256(), [], 0
                        with archive.extractfile(member) as content:
                            while chunk := content.read(CHUNK):
                                digest.update(chunk)
                                read += len(chunk)
                                if member.size <= MAX_JSON:
                                    captured.append(chunk)
                        if read != member.size:
                            _fail()
                        value = digest.hexdigest()
                        if name.startswith('blobs/sha256/') and not name.endswith(value):
                            _fail()
                        files[name] = (member.size, value)
                        if name in {'oci-layout', 'index.json', 'manifest.json'}:
                            if member.size > MAX_JSON:
                                _fail()
                            document_bytes += member.size
                            if document_bytes > MAX_JSON_TOTAL:
                                _fail()
                            documents[name] = _json(b''.join(captured))
                        elif member.size <= MAX_JSON:
                            raw = b''.join(captured)
                            if raw.lstrip().startswith(b'{'):
                                document_bytes += member.size
                                if document_bytes > MAX_JSON_TOTAL:
                                    _fail()
                                documents[name] = _json(raw)
                    _finish_tar(archive)
                # tar stops at its terminator. Consume remaining padding and the
                # gzip trailer so both checksums cover their complete streams.
                while chunk := expanded.read(CHUNK):
                    if chunk.strip(b'\0'):
                        raise ArchiveError('The prepared archive contains data after its tar terminator.')
            while compressed.read(CHUNK):
                pass
            after = os.fstat(source.fileno())
            if ((before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns)
                    != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns)
                    or compressed.count != expected['bytes']
                    or compressed.hash.hexdigest() != expected['sha256']
                    or expanded.hash.hexdigest() != expected['uncompressed_sha256']):
                _fail()
        result = _graph(metadata, files, documents)
        notifier.update(expected['bytes'], force=True)
        return result
    except ArchiveError:
        raise
    except (OSError, EOFError, ValueError, KeyError, TypeError, RecursionError, tarfile.TarError) as error:
        raise ArchiveError('The prepared release archive could not be verified.') from error


def verify_loaded_image(detail, role, metadata, portable):
    """Accept only that role's verified manifest/config identity after loading."""
    metadata = validate_receipt(metadata)
    if (role not in ROLES or not isinstance(portable, dict) or set(portable) != set(ROLES)
            or not isinstance(detail, dict)):
        _fail()
    identity = portable[role]
    if (not isinstance(identity, dict) or set(identity) != {'manifest_digest', 'config_digest'}
            or any(not _digest(value) for value in identity.values())
            or metadata['images'][role]['id'] not in identity.values()
            or detail.get('Id') not in identity.values()
            or detail.get('Os') != 'linux' or detail.get('Architecture') != 'amd64'
            or detail.get('Variant') not in (None, '')):
        _fail()
    _config(detail.get('Config'), role, metadata)
    tags = detail.get('RepoTags')
    if not isinstance(tags, list) or metadata['images'][role]['reference'] not in tags:
        _fail()
    return detail['Id']
