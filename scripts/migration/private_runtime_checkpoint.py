"""Read-only preflight and fresh backups for the private runtime handover.

Imported by the startup orchestrator. This module never stops a container,
creates a Docker resource, changes a volume, restores data, or prints secrets.
The caller provides ``run(args, timeout=45, input=None)`` for text commands and
an already-private backup directory and diagnostic log.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import time


OLD_CONTAINER = "codex-christi-postgres-rehearsal"
POSTGRES_VOLUME = "codex-christi-postgres-rehearsal-data"
CATALOG_VOLUME = "codex-christi-next-data"
POSTGRES_IMAGE = "postgres@sha256:e7d9e6aac7fe3232f7661da103aebc0ce38b04105b46af5e9edd5ef6bc343f20"
CATALOG_SHA256 = "ccebdc2f35077cbf37f8d89e978a26ba40140b79c95e00fda9788b6cfd504cf3"
READ_ONLY_OPTIONS = "-c default_transaction_read_only=on"
_ENV_KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_CONTAINER_ID = re.compile(r"[a-f0-9]{64}")


class CheckpointError(RuntimeError):
    """A fixed diagnostic suitable for a user-facing preparation summary."""


def _call(run, arguments, *, timeout=45, input=None):
    try:
        output = run(arguments, timeout=timeout, input=input)
    except Exception as error:
        raise CheckpointError("A checkpoint check failed; details remain in the private log.") from error
    if not isinstance(output, str):
        raise CheckpointError("A checkpoint command returned an unexpected result.")
    return output


def _json(output):
    try:
        return json.loads(output)
    except (TypeError, ValueError) as error:
        raise CheckpointError("A checkpoint command returned invalid metadata.") from error


def _read_regular(path, maximum=2_000_000):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(descriptor, "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > maximum:
                raise CheckpointError("A checkpoint input has an unexpected file type or size.")
            data = source.read(maximum + 1)
    except OSError as error:
        raise CheckpointError("A checkpoint input is unavailable; existing files were preserved.") from error
    if len(data) > maximum:
        raise CheckpointError("A checkpoint input exceeds its expected size.")
    return data


def _parse_env(data):
    try:
        lines = data.decode("utf-8").splitlines()
    except UnicodeError as error:
        raise CheckpointError("The private database environment needs review.") from error
    result = {}
    for line in lines:
        if not line or line.startswith("#"):
            continue
        key, separator, value = line.partition("=")
        if not separator or not _ENV_KEY.fullmatch(key) or key in result or "\x00" in value:
            raise CheckpointError("The private database environment needs review.")
        result[key] = value
    return result


def _write_new(path, data):
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, "wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
    except OSError as error:
        raise CheckpointError("A checkpoint destination already exists or cannot be written; it was preserved.") from error


def _sha256(path):
    result = hashlib.sha256()
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "rb") as source:
        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
            raise CheckpointError("A checkpoint file is not a regular file.")
        for block in iter(lambda: source.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def _live(container):
    state = container.get("State") or {}
    return bool(state.get("Running") or state.get("Paused") or state.get("Restarting")
                or state.get("Status") in {"running", "paused", "restarting"})


def inspect_existing(run, stage_directory, backup_directory=None, *, include_catalog=True):
    """Inspect PG safety and, optionally, the restored catalog without mutations."""
    if type(include_catalog) is not bool:
        raise CheckpointError("The checkpoint scope must be explicitly selected.")
    identifiers = _call(run, ["docker", "ps", "-aq", "--no-trunc"]).splitlines()
    if not identifiers or any(not _CONTAINER_ID.fullmatch(item) for item in identifiers):
        raise CheckpointError("The existing PostgreSQL container inventory needs review.")
    # Do not copy other projects' environment variables or health-check output
    # into Codex's private log merely to check which volumes they use.
    template = ('{"Id":{{json .Id}},"Name":{{json .Name}},'
                '"State":{"Running":{{json .State.Running}},"Paused":{{json .State.Paused}},'
                '"Restarting":{{json .State.Restarting}},"Status":{{json .State.Status}}},'
                '"Mounts":{{json .Mounts}},"NetworkMode":{{json .HostConfig.NetworkMode}}}')
    containers = [_json(line) for line in _call(
        run, ["docker", "container", "inspect", "--format", template, *identifiers],
    ).splitlines() if line.strip()]
    if (len(containers) != len(identifiers) or any(not isinstance(item, dict) for item in containers)
            or {item.get("Id") for item in containers} != set(identifiers)):
        raise CheckpointError("The Docker container inventory changed during inspection.")
    matches = [item for item in containers if item.get("Name") == "/" + OLD_CONTAINER]
    if len(matches) != 1:
        raise CheckpointError("The original PostgreSQL rehearsal container is unavailable.")
    full = _json(_call(run, ["docker", "container", "inspect", matches[0]["Id"]]))
    if not isinstance(full, list) or len(full) != 1 or full[0].get("Id") != matches[0]["Id"]:
        raise CheckpointError("The original PostgreSQL identity changed during inspection.")
    original = full[0]
    if backup_directory is not None:
        _write_new(Path(backup_directory) / "original-postgres-container.json",
                   (json.dumps(original, indent=2) + "\n").encode())
    state = original.get("State") or {}
    host = original.get("HostConfig") or {}
    networks = (original.get("NetworkSettings") or {}).get("Networks") or {}
    ports = (original.get("NetworkSettings") or {}).get("Ports") or {}
    if (state.get("Running") is not True or state.get("Paused") or state.get("Restarting")
            or state.get("Status") != "running" or host.get("NetworkMode") != "none"
            or set(networks) != {"none"} or host.get("PortBindings")
            or any(ports.values()) or host.get("AutoRemove")):
        raise CheckpointError("The original PostgreSQL container differs from the isolated rehearsal; it was preserved.")
    if (original.get("Config") or {}).get("Cmd") != ["postgres"]:
        raise CheckpointError("The old PostgreSQL startup command changed; preserve it for a developer handoff.")
    approved = _json(_call(run, ["docker", "image", "inspect", "--format",
                                '{"id":{{json .Id}},"os":{{json .Os}},"arch":{{json .Architecture}}}', POSTGRES_IMAGE]))
    if (not isinstance(approved, dict) or approved.get("os") != "linux" or approved.get("arch") != "amd64"
            or original.get("Image") != approved.get("id")):
        raise CheckpointError("The old PostgreSQL runtime image differs from the approved image; it was preserved.")
    restart = host.get("RestartPolicy") or {}
    if (restart.get("Name") not in {"no", "always", "unless-stopped", "on-failure"}
            or not isinstance(restart.get("MaximumRetryCount", 0), int)
            or restart.get("MaximumRetryCount", 0) < 0):
        raise CheckpointError("The original PostgreSQL restart policy needs review.")
    volume_names = [POSTGRES_VOLUME] + ([CATALOG_VOLUME] if include_catalog else [])
    volumes = _json(_call(run, ["docker", "volume", "inspect", *volume_names]))
    if (not isinstance(volumes, list) or len(volumes) != len(volume_names)
            or {item.get("Name") for item in volumes} != set(volume_names)):
        raise CheckpointError("The restored volume inventory needs review.")
    by_name = {item["Name"]: item for item in volumes}
    for name, volume in by_name.items():
        expected = Path("/var/lib/docker/volumes") / name / "_data"
        if volume.get("Driver") != "local" or volume.get("Options") or volume.get("Mountpoint") != str(expected):
            raise CheckpointError("A restored Docker volume has changed storage settings; it was preserved.")
        for ancestor in (expected, *expected.parents):
            if ancestor.is_symlink():
                raise CheckpointError("A restored Docker volume has a symbolic-link path; it was preserved.")
        if not expected.is_dir():
            raise CheckpointError("A restored Docker volume directory is unavailable.")
    mounts = original.get("Mounts") or []
    if (len(mounts) != 1 or mounts[0].get("Type") != "volume"
            or mounts[0].get("Name") != POSTGRES_VOLUME
            or mounts[0].get("Destination") != "/var/lib/postgresql/data"
            or mounts[0].get("Source") != by_name[POSTGRES_VOLUME]["Mountpoint"]
            or mounts[0].get("RW") is not True):
        raise CheckpointError("The original PostgreSQL data mount changed; it was preserved.")
    for item in containers:
        if not _live(item) or item["Id"] == original["Id"]:
            continue
        used = {mount.get("Name") for mount in item.get("Mounts") or [] if mount.get("Type") == "volume"}
        network_mode = item.get("NetworkMode", "")
        if POSTGRES_VOLUME in used or (include_catalog and CATALOG_VOLUME in used):
            raise CheckpointError("Another running container uses restored data; stop for a developer handoff.")
        if network_mode in {"container:" + OLD_CONTAINER, "container:" + original["Id"]}:
            raise CheckpointError("Another running container shares the old database network; stop for a developer handoff.")
    expected_env = _parse_env(_read_regular(Path(stage_directory) / "secrets/postgres.env"))
    required = {"POSTGRES_USER", "POSTGRES_DB", "POSTGRES_PASSWORD"}
    if set(expected_env) != required or any(not expected_env[key] for key in required):
        raise CheckpointError("The staged PostgreSQL credentials need private review.")
    actual_env = _parse_env("\n".join((original.get("Config") or {}).get("Env") or []).encode())
    if actual_env.get("PGDATA") != "/var/lib/postgresql/data":
        raise CheckpointError("The old PostgreSQL data directory environment changed; it was preserved.")
    if any(actual_env.get(key) != expected_env[key] for key in required):
        raise CheckpointError("The original and staged PostgreSQL credentials differ; both were preserved.")
    return original, by_name


def _query(run, sql, container=OLD_CONTAINER):
    command = [
        "docker", "exec", "-i", "-e", "PGOPTIONS=" + READ_ONLY_OPTIONS, container,
        "sh", "-c", 'exec psql -X --no-password -v ON_ERROR_STOP=1 -A -t -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
    ]
    return _json(_call(run, command, timeout=30, input=sql))


def assert_no_clients(run, container=OLD_CONTAINER):
    """Recheck all client sessions and prepared transactions just before stop."""
    value = _query(run, """SELECT json_build_object(
      'clients', (SELECT count(*) FROM pg_stat_activity
                  WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()),
      'prepared', (SELECT count(*) FROM pg_prepared_xacts),
      'read_only', current_setting('transaction_read_only'));
""", container)
    if (not isinstance(value, dict) or value.get("clients") != 0
            or value.get("prepared") != 0 or value.get("read_only") != "on"):
        raise CheckpointError("PostgreSQL has other clients or prepared transactions; it was left running.")


def _database_metadata(run, container=OLD_CONTAINER):
    value = _query(run, """SELECT json_build_object(
      'version', current_setting('server_version'),
      'version_number', current_setting('server_version_num'),
      'data_directory', current_setting('data_directory'),
      'read_only', current_setting('transaction_read_only'),
      'public_tables', (SELECT count(*) FROM information_schema.tables
                         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'),
      'migrations', (SELECT count(*) FROM public.django_migrations),
      'external_tablespaces', (SELECT count(*) FROM pg_tablespace
                                WHERE pg_tablespace_location(oid) <> ''),
      'databases', (SELECT json_agg(datname ORDER BY datname) FROM pg_database WHERE NOT datistemplate),
      'database', current_database());
""", container)
    if (not isinstance(value, dict) or value.get("version_number") != "140025"
            or value.get("data_directory") != "/var/lib/postgresql/data"
            or value.get("read_only") != "on"
            or type(value.get("public_tables")) is not int or value["public_tables"] < 1
            or type(value.get("migrations")) is not int or value["migrations"] < 0):
        raise CheckpointError("The running restored PostgreSQL database needs private review.")
    if value.get("external_tablespaces") != 0:
        raise CheckpointError("PostgreSQL uses custom tablespace storage; preserve it for a developer handoff.")
    databases = value.get("databases")
    if (not isinstance(databases, list) or not isinstance(value.get("database"), str)
            or set(databases) - {"postgres", value["database"]}):
        raise CheckpointError("Additional PostgreSQL databases exist; arrange their backup before handover.")
    return value


def _wait_process(command, *, stdout, log, label, stdin=None, timeout=120):
    log.flush()
    process = subprocess.Popen(command, stdin=stdin, stdout=stdout, stderr=log,
                               env={"PATH": os.environ["PATH"], "HOME": "/root"})
    started = time.monotonic()
    next_update = started + 15
    try:
        while process.poll() is None:
            now = time.monotonic()
            if now - started >= timeout:
                raise CheckpointError("The private database checkpoint exceeded its time limit.")
            if now >= next_update:
                print(label + " (" + str(int(now - started)) + " seconds)...", flush=True)
                next_update = now + 15
            time.sleep(0.2)
        if process.returncode:
            raise CheckpointError("The private database checkpoint failed; details remain in the private log.")
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def _publish_checkpoint(partial, destination):
    digest = _sha256(partial)
    try:
        os.link(partial, destination)
    except FileExistsError as error:
        raise CheckpointError("A database checkpoint appeared at the destination; it was preserved.") from error
    partial.unlink()
    directory_fd = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)
    return digest


def _archive_dump(backup_directory, original, log, *, default_database=False):
    root = Path(backup_directory)
    basename = "default-postgres.dump" if default_database else "current-postgres.dump"
    partial = root / (basename + ".partial")
    destination = root / basename
    if destination.exists() or destination.is_symlink():
        raise CheckpointError("A database checkpoint already exists at this destination; it was preserved.")
    descriptor = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "wb") as output:
        database = "postgres" if default_database else '"$POSTGRES_DB"'
        _wait_process(
            ["docker", "exec", "-e", "PGOPTIONS=" + READ_ONLY_OPTIONS, original["Id"], "sh", "-c",
             'exec pg_dump --no-password --format=custom --lock-wait-timeout=5s -U "$POSTGRES_USER" -d ' + database],
            stdout=output, log=log, label="Still creating the private database checkpoint",
        )
        output.flush()
        os.fsync(output.fileno())
    # Popen passes the OS descriptor directly to Docker. A BufferedReader can
    # prefetch past the header and seek only within its Python buffer, leaving
    # that descriptor at the wrong offset. Use unbuffered I/O for this handoff.
    with partial.open("rb", buffering=0) as source:
        if source.read(5) != b"PGDMP":
            raise CheckpointError("The new database checkpoint is not a PostgreSQL custom archive.")
        source.seek(0)
        _wait_process(
            ["docker", "exec", "-i", original["Id"], "pg_restore", "--list"],
            stdin=source, stdout=log, log=log, label="Still checking the private database archive",
        )
    return _publish_checkpoint(partial, destination)


def _globals_dump(backup_directory, original, log):
    root = Path(backup_directory)
    partial = root / "current-postgres-globals.sql.partial"
    destination = root / "current-postgres-globals.sql"
    if destination.exists() or destination.is_symlink():
        raise CheckpointError("A globals checkpoint already exists at this destination; it was preserved.")
    descriptor = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "wb") as output:
        _wait_process(
            ["docker", "exec", "-e", "PGOPTIONS=" + READ_ONLY_OPTIONS, original["Id"], "sh", "-c",
             'exec pg_dumpall --globals-only --no-password -U "$POSTGRES_USER"'],
            stdout=output, log=log, label="Still creating the private PostgreSQL globals checkpoint",
        )
        output.flush()
        os.fsync(output.fileno())
    with partial.open("rb") as source:
        if b"PostgreSQL database cluster dump" not in source.read(4096):
            raise CheckpointError("The PostgreSQL globals checkpoint has an unexpected format.")
    return _publish_checkpoint(partial, destination)


def backup(run, backup_directory, original, log, *, configured_database=None):
    """Save new logical dumps and globals; never restore or overwrite data."""
    digest = _archive_dump(backup_directory, original, log)
    globals_digest = _globals_dump(backup_directory, original, log)
    default_digest = digest if configured_database == "postgres" else _archive_dump(
        backup_directory, original, log, default_database=True,
    )
    assert_no_clients(run, original["Id"])
    return {"dump_sha256": digest, "globals_sha256": globals_digest,
            "postgres_default_sha256": default_digest}


def _catalog_backup(volume, backup_directory):
    root = Path(volume["Mountpoint"])
    directories = (root, root / "db", root / "db/shop")
    allowed = ({"db"}, {"shop"}, {"merchizeCatalog.db"})
    for directory, accepted in zip(directories, allowed):
        metadata = directory.lstat()
        if (not stat.S_ISDIR(metadata.st_mode) or directory.is_symlink()
                or stat.S_IMODE(metadata.st_mode) != 0o700 or metadata.st_uid != 1000 or metadata.st_gid != 1000
                or set(os.listdir(directory)) != accepted):
            raise CheckpointError("The restored catalog layout or permissions changed; all files were preserved.")
    source = directories[-1] / "merchizeCatalog.db"
    metadata = source.lstat()
    if (not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1
            or stat.S_IMODE(metadata.st_mode) != 0o600 or metadata.st_uid != 1000 or metadata.st_gid != 1000
            or _sha256(source) != CATALOG_SHA256):
        raise CheckpointError("The restored catalog changed; it was preserved for private review.")
    destination = Path(backup_directory) / "current-merchizeCatalog.db"
    descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "wb") as output:
        source_fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(source_fd, "rb") as original:
            for block in iter(lambda: original.read(1024 * 1024), b""):
                output.write(block)
        output.flush()
        os.fsync(output.fileno())
    if _sha256(source) != CATALOG_SHA256 or _sha256(destination) != CATALOG_SHA256:
        raise CheckpointError("The catalog changed during its private checkpoint; all files were preserved.")
    return CATALOG_SHA256


def checkpoint_existing(run, backup_directory, stage_directory, log, *, include_catalog=True):
    """Preserve current PG state and optionally catalog state; return safe metadata.

    ``include_catalog=False`` makes a backend-only checkpoint. It neither
    inspects the SQLite volume nor reads its files, and existing frontend
    containers are independent unless they also use PG's volume or namespace.
    """
    backup_directory = Path(backup_directory)
    metadata = backup_directory.lstat()
    if (not stat.S_ISDIR(metadata.st_mode) or backup_directory.is_symlink()
            or stat.S_IMODE(metadata.st_mode) != 0o700):
        raise CheckpointError("The new checkpoint directory must be a private regular directory.")
    original, volumes = inspect_existing(run, stage_directory, backup_directory,
                                         include_catalog=include_catalog)
    assert_no_clients(run, original["Id"])
    database = _database_metadata(run)
    _write_new(backup_directory / "database-metadata.json",
               (json.dumps(database, indent=2) + "\n").encode())
    catalog_metadata = {}
    if include_catalog:
        catalog_metadata["catalog_sha256"] = _catalog_backup(volumes[CATALOG_VOLUME], backup_directory)
    print("Creating a fresh private database checkpoint...", flush=True)
    digests = backup(run, backup_directory, original, log, configured_database=database["database"])
    return {
        "old_id": original["Id"],
        "old_restart_policy": dict(original["HostConfig"]["RestartPolicy"]),
        **digests,
        "public_tables": database["public_tables"],
        "migrations": database["migrations"],
        **catalog_metadata,
        "volume_names": [POSTGRES_VOLUME] + ([CATALOG_VOLUME] if include_catalog else []),
    }
