#!/usr/bin/env python3
"""Apply the reviewed Pass 1 files to the adjacent Nginx repository.

No containers, databases, remotes, commits, DNS, or services are changed. Existing
private key files remain on disk; only their Git tracking is removed. Run this
on the Mac because the Nginx repository is outside the frontend editing workspace.
"""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile


class ApplyError(RuntimeError):
    pass


def git(directory, *arguments):
    result = subprocess.run(["git", "-C", str(directory), *arguments],
                            capture_output=True, text=True, check=False)
    if result.returncode:
        raise ApplyError("A Git safety check failed; no Git error text is printed because it may contain private data.")
    return result.stdout.strip()


def regular(path):
    if path.is_symlink() or not path.is_file():
        raise ApplyError("An expected regular file is missing or redirected: " + path.name)
    return path.read_bytes()


def safe_path(root, name):
    relative = Path(name)
    if relative.is_absolute() or not relative.parts or any(p in ("..", ".git") for p in relative.parts):
        raise ApplyError("The update contains an unsafe path.")
    destination = root / relative
    for component in (destination, *destination.parents):
        if component == root:
            break
        if component.is_symlink():
            raise ApplyError("An update path is redirected by a symlink.")
    return destination


def load_update(path):
    payload = json.loads(regular(path))
    if set(payload) != {"format", "base_revision", "files", "untrack_private_keys"} or payload["format"] != 1:
        raise ApplyError("The update manifest has an unsupported format.")
    decoded = {}
    for name, item in payload["files"].items():
        if set(item) != {"before_sha256", "after_sha256", "data", "mode"}:
            raise ApplyError("An update file has unexpected metadata.")
        data = base64.b64decode(item["data"], validate=True)
        if hashlib.sha256(data).hexdigest() != item["after_sha256"]:
            raise ApplyError("An update file failed its checksum.")
        if item["mode"] not in (0o644, 0o755) or b"PRIVATE KEY-----" in data:
            raise ApplyError("The update contains a private key or an unsupported file mode.")
        decoded[name] = (item, data)
    if not decoded or len(decoded) > 40:
        raise ApplyError("The update has an unexpected number of files.")
    expected_keys = {"certs/cloudflare.key.pem", "certs/codex_shop/cloudflare.key.pem"}
    if set(payload["untrack_private_keys"]) != expected_keys:
        raise ApplyError("The private key tracking list differs from the reviewed repository.")
    if expected_keys.intersection(decoded):
        raise ApplyError("Private key contents must never be part of this update.")
    return payload, decoded


def apply(directory, manifest_path, check_only=False):
    if directory.is_symlink() or not directory.is_dir():
        raise ApplyError("The Nginx repository is missing or redirected.")
    directory = directory.resolve()
    if Path(git(directory, "rev-parse", "--show-toplevel")).resolve() != directory:
        raise ApplyError("The destination is not the root of the Nginx repository.")
    payload, decoded = load_update(manifest_path)
    if git(directory, "rev-parse", "HEAD") != payload["base_revision"]:
        raise ApplyError("The Nginx revision changed. Regenerate the update against its current revision.")
    if git(directory, "status", "--porcelain=v1", "--untracked-files=no"):
        raise ApplyError("Nginx has tracked changes. Preserve and review them before applying this update.")
    index_path = Path(git(directory, "rev-parse", "--path-format=absolute", "--git-path", "index"))
    if index_path.with_name("index.lock").exists():
        raise ApplyError("Another Git operation is active.")
    for name, (item, _) in decoded.items():
        path = safe_path(directory, name)
        before = item["before_sha256"]
        if before is None:
            if path.exists() or path.is_symlink():
                raise ApplyError("A new update file already exists: " + name)
        elif hashlib.sha256(regular(path)).hexdigest() != before:
            raise ApplyError("A source file changed: " + name)
    for name in payload["untrack_private_keys"]:
        path = safe_path(directory, name)
        if path.is_symlink() or not path.is_file():
            raise ApplyError("An existing private key is missing or redirected; its contents were not read.")
        git(directory, "ls-files", "--error-unmatch", "--", name)
    if check_only:
        print("Nginx update preflight=OK; files and Git index unchanged")
        return

    backup = Path(tempfile.mkdtemp(prefix="codex-christi-nginx-pass1-"))
    backup.chmod(0o700)
    original_index = regular(index_path)
    (backup / "git-index").write_bytes(original_index)
    (backup / "git-index").chmod(0o600)
    originals = {}
    created_directories = []
    applied = []
    try:
        for name, (item, data) in decoded.items():
            path = safe_path(directory, name)
            if item["before_sha256"] is not None:
                originals[name] = (regular(path), stat.S_IMODE(path.stat().st_mode))
                saved = backup / "files" / name
                saved.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, saved)
            missing = []
            parent = path.parent
            while not parent.exists():
                missing.append(parent)
                parent = parent.parent
            for folder in reversed(missing):
                folder.mkdir()
                created_directories.append(folder)
            applied.append(name)
            path.write_bytes(data)
            path.chmod(item["mode"])
        git(directory, "rm", "--cached", "--", *payload["untrack_private_keys"])
        for name, (_, data) in decoded.items():
            if regular(directory / name) != data:
                raise ApplyError("An installed file differs from the reviewed update.")
        for name in payload["untrack_private_keys"]:
            path = directory / name
            if not path.is_file() or path.is_symlink():
                raise ApplyError("A private key did not remain on disk.")
            git(directory, "check-ignore", "--", name)
    except BaseException:
        for name in reversed(applied):
            path = directory / name
            if name in originals:
                data, mode = originals[name]
                path.write_bytes(data)
                path.chmod(mode)
            elif path.exists():
                path.unlink()
        index_path.write_bytes(original_index)
        for folder in reversed(created_directories):
            folder.rmdir()
        raise
    print("Nginx repository update=applied; no commit or push performed")
    print("Private keys=retained on disk and removed from Git tracking")
    print("Containers, databases, ports, DNS and firewall=unchanged")
    print("Local recovery copy: " + str(backup))
    print("Review Git status; avoid displaying the staged private-key deletion diff.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Validate without changing files or Git tracking")
    args = parser.parse_args()
    frontend = Path(__file__).resolve().parents[2]
    try:
        apply(frontend.parent / "codex-nginx", Path(__file__).with_name("nginx-pass1-update.json"), args.check)
    except (ApplyError, OSError, ValueError, subprocess.SubprocessError) as error:
        print("Nginx update stopped: " + (str(error) if isinstance(error, ApplyError) else type(error).__name__))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
