#!/usr/bin/env python3
"""Apply the reviewed local proxy update, then validate Pass 1 on Leaseweb.

Run on the Mac as its normal user. SSH and sudo ask for the project password.
The VPS operation downloads official images and runs disposable, disconnected
configuration validators. It does not start sites, edit backend files, connect to
Neon, mount database volumes, change ports, or change DNS/firewall/access rules.
"""

import argparse
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import zlib


FILES = (
    "docker-compose.yml", "caddy-compose.yml", "caddy-public-compose.yml",
    "nginx/production.conf", "caddy/Caddyfile.private", "caddy/Caddyfile.production",
)

REMOTE_SCRIPT = r'''
import base64, hashlib, json, os, pwd, re, secrets, stat, subprocess, sys, tempfile, time, traceback, zlib
from pathlib import Path

FILES = {"docker-compose.yml", "caddy-compose.yml", "caddy-public-compose.yml",
         "nginx/production.conf", "caddy/Caddyfile.private", "caddy/Caddyfile.production"}
PROJECT = Path("/home/codex-christi")
CERTS = PROJECT / "backups/hetzner-migration-20261117/codex-christi-migration.6ZS09gVi/nginx/certs"
FRONTEND = "codex-christi-next:hetzner-c5be77ce861c"
FRONTEND_ID = "sha256:c9f9cc2359ad8fb3735e04bd7a8fc5390a20b6135a77c322dec8a63bb1223aea"
ENVIRONMENT = {"PATH": os.environ["PATH"], "HOME": "/root"}

class PreparationError(RuntimeError):
    pass

def read_regular(path, limit=250000):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise PreparationError("An expected input is not a small regular file.")
        return source.read(limit + 1)

def unpack(encoded):
    if len(encoded) > 100000:
        raise PreparationError("The validation package is unexpectedly large.")
    inflater = zlib.decompressobj()
    raw = inflater.decompress(base64.b64decode(encoded, validate=True), 1000001)
    if len(raw) > 1000000 or inflater.unconsumed_tail or not inflater.eof or inflater.unused_data:
        raise PreparationError("The validation package has invalid compression.")
    package = json.loads(raw)
    if not isinstance(package, dict) or set(package) != FILES:
        raise PreparationError("The validation package has unexpected files.")
    decoded = {}
    for name, item in package.items():
        if not isinstance(item, dict) or set(item) != {"data", "sha256"}:
            raise PreparationError("The validation package has unexpected metadata.")
        data = base64.b64decode(item["data"], validate=True)
        if not data or len(data) > 250000 or b"PRIVATE KEY-----" in data:
            raise PreparationError("The validation package contains an unsupported file.")
        if hashlib.sha256(data).hexdigest() != item["sha256"]:
            raise PreparationError("A validation file checksum differs.")
        decoded[name] = data
    return decoded

def write_private(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as output:
        output.write(data)

def run(arguments, log, timeout=60, cwd=None, environment=None):
    result = subprocess.run(arguments, capture_output=True, text=True, timeout=timeout,
                            cwd=cwd, env=environment or ENVIRONMENT)
    log.write(result.stdout)
    log.write(result.stderr)
    log.flush()
    if result.returncode:
        raise PreparationError("A preparation check failed; details remain in the private diagnostic log.")
    return result.stdout

def image_metadata(reference, log):
    template = '{"id":{{json .Id}},"os":{{json .Os}},"architecture":{{json .Architecture}},"digests":{{json .RepoDigests}}}'
    value = json.loads(run(["docker", "image", "inspect", "--format", template, reference], log))
    if value.get("os") != "linux" or value.get("architecture") != "amd64":
        raise PreparationError("An image is not the required Linux amd64 platform.")
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", value.get("id", "")):
        raise PreparationError("An image has an unexpected identity.")
    return value

def pull_and_pin(repository, tag, log):
    print("Downloading official " + tag + " and recording its digest...", flush=True)
    process = subprocess.Popen(["docker", "pull", "--platform", "linux/amd64", tag],
                               stdout=log, stderr=log, env=ENVIRONMENT)
    started = time.monotonic()
    update = started + 15
    try:
        while process.poll() is None:
            now = time.monotonic()
            if now - started > 600:
                raise PreparationError("An official image download exceeded ten minutes.")
            if now >= update:
                print("Still downloading " + repository + " (" + str(int(now - started)) + " seconds)...", flush=True)
                update = now + 15
            time.sleep(0.2)
        if process.returncode:
            raise PreparationError("An official image download failed; details remain in the private log.")
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
    metadata = image_metadata(tag, log)
    candidates = {item for item in metadata.get("digests", [])
                  if re.fullmatch(r"(?:docker\.io/library/)?" + repository + r"@sha256:[a-f0-9]{64}", item)}
    if len(candidates) != 1:
        raise PreparationError("An official image has no unambiguous registry digest.")
    reference = candidates.pop()
    # Keep the approved Node family visible to the build workflow as well as
    # pinning its immutable registry digest. Proxy pins use repository@digest.
    if repository == "node":
        reference = tag + "@" + reference.split("@", 1)[1]
    return {"reference": reference, "id": metadata["id"]}

def backend_state(log):
    template = '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"networks":{{json .NetworkSettings.Networks}},"mounts":{{json .Mounts}},"ports":{{json .HostConfig.PortBindings}}}'
    states = {}
    for name in ("codex-christi-django", "codex-christi-postgres"):
        value = json.loads(run(["docker", "container", "inspect", "--format", template, name], log))
        if value.get("running") is not True or value.get("restarting") is True or value.get("ports"):
            raise PreparationError("The expected private backend runtime needs review before preparation.")
        states[name] = value
    network = json.loads(run(["docker", "network", "inspect", "--format", "{{json .Internal}}", "codex-christi-network"], log))
    if network is not True:
        raise PreparationError("The existing project network is not the verified internal network.")
    if run(["docker", "volume", "inspect", "--format", "{{.Name}}", "codex-christi-next-data"], log).strip() != "codex-christi-next-data":
        raise PreparationError("The restored frontend catalog volume is missing.")
    return states

def validate_compose(directory, pins, log):
    environment = dict(ENVIRONMENT)
    environment.update(NGINX_IMAGE=pins["NGINX_IMAGE"]["reference"], CADDY_IMAGE=pins["CADDY_IMAGE"]["reference"],
                       CODEX_TLS_DIR=str(CERTS), CLOUDFLARE_TRUSTED_PROXIES="192.0.2.0/24 2001:db8::/32")
    configs = {}
    for name in ("docker-compose.yml", "caddy-compose.yml", "caddy-public-compose.yml"):
        configs[name] = json.loads(run(["docker", "compose", "--env-file", str(directory / "empty.env"),
            "-f", str(directory / name), "--profile", "public", "config", "--format", "json"],
            log, cwd=directory, environment=environment))
    nginx = configs["docker-compose.yml"]
    private = configs["caddy-compose.yml"]
    public = configs["caddy-public-compose.yml"]
    if set(nginx.get("services", {})) != {"nginx"} or nginx["services"]["nginx"].get("ports"):
        raise PreparationError("The project proxy would publish an unexpected port or service.")
    if set(private.get("services", {})) != {"caddy"} or set(public.get("services", {})) != {"caddy"}:
        raise PreparationError("The edge configuration has unexpected services.")
    ports = private["services"]["caddy"].get("ports", [])
    if len(ports) != 1 or ports[0].get("host_ip") != "127.0.0.1" or str(ports[0].get("published")) != "8443" or ports[0].get("target") != 443:
        raise PreparationError("The private edge would expose an unexpected host port.")
    if "public" not in public["services"]["caddy"].get("profiles", []):
        raise PreparationError("Public edge activation is not explicitly gated.")
    for config in configs.values():
        if any(service.get("build") or service.get("privileged") or service.get("network_mode") == "host"
               for service in config["services"].values()):
            raise PreparationError("A proxy configuration has an unexpected build or elevated runtime.")

def validate_container(image, entrypoint, arguments, mounts, log):
    token = secrets.token_hex(16)
    name = "codex-christi-pass1-validator-" + token
    command = ["docker", "run", "--rm", "--name", name, "--network", "none",
               "--label", "codex-christi.pass1-validator=" + token, "--entrypoint", entrypoint]
    command += mounts + [image] + arguments
    try:
        return run(command, log, timeout=60)
    finally:
        inspect = subprocess.run(["docker", "container", "inspect", "--format",
            '{{index .Config.Labels "codex-christi.pass1-validator"}}', name],
            capture_output=True, text=True, timeout=15, env=ENVIRONMENT)
        if inspect.returncode == 0 and inspect.stdout.strip() == token:
            cleanup = subprocess.run(["docker", "rm", "-f", name], capture_output=True,
                                     text=True, timeout=20, env=ENVIRONMENT)
            log.write(cleanup.stdout)
            log.write(cleanup.stderr)
            log.flush()
            if cleanup.returncode:
                raise PreparationError("A uniquely labeled disposable validator could not be removed.")

def mount(source, destination):
    return ["--mount", "type=bind,src=" + str(source) + ",dst=" + destination + ",readonly"]

def main():
    if sys.platform != "linux" or os.geteuid() != 0:
        raise SystemExit("Run remote preparation through sudo on Leaseweb.")
    os.umask(0o077)
    package = unpack(sys.argv[1])
    owner = pwd.getpwnam("codex-christi")
    backups = PROJECT / "backups"
    if backups.is_symlink() or not backups.is_dir() or CERTS.is_symlink() or not CERTS.is_dir():
        raise PreparationError("An expected private project directory is missing or redirected.")
    directory = Path(tempfile.mkdtemp(prefix="frontend-proxy-pass1-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + "-", dir=backups))
    log_path = directory / "preparation.log"
    try:
        with log_path.open("x") as log:
            try:
                print("Checking the current private backend and restored frontend image...", flush=True)
                original = backend_state(log)
                if image_metadata(FRONTEND, log)["id"] != FRONTEND_ID:
                    raise PreparationError("The restored frontend tag no longer matches its verified image.")
                for name in ("cloudflare.cert.pem", "cloudflare.key.pem", "codex_shop/cloudflare.cert.pem", "codex_shop/cloudflare.key.pem"):
                    path = CERTS / name
                    if path.is_symlink() or not path.is_file():
                        raise PreparationError("An archived certificate input is missing or redirected.")
                for name, data in package.items():
                    write_private(directory / name, data)
                write_private(directory / "empty.env", b"")
                pins = {"NODE_IMAGE": pull_and_pin("node", "node:24-bookworm-slim", log),
                        "NGINX_IMAGE": pull_and_pin("nginx", "nginx:stable-alpine", log),
                        "CADDY_IMAGE": pull_and_pin("caddy", "caddy:2-alpine", log)}
                write_private(directory / "image-pins.json", (json.dumps(pins, indent=2) + "\n").encode())
                write_private(directory / "image-pins.env", "".join(key + "=" + value["reference"] + "\n" for key, value in pins.items()).encode())
                print("Checking Compose files without creating networks or services...", flush=True)
                validate_compose(directory, pins, log)
                print("Validating Nginx and both Caddy configurations without network access or host ports...", flush=True)
                nginx_mounts = mount(directory / "nginx/production.conf", "/etc/nginx/nginx.conf") + mount(CERTS, "/certs")
                nginx_mounts += ["--add-host", "jambo-codex-dev-edge:127.0.0.1", "--add-host", "codex-christi-next:127.0.0.1", "--add-host", "django:127.0.0.1"]
                validate_container(pins["NGINX_IMAGE"]["reference"], "nginx", ["-t"], nginx_mounts, log)
                private_mounts = mount(directory / "caddy/Caddyfile.private", "/etc/caddy/Caddyfile")
                private_mounts += mount(CERTS / "cloudflare.cert.pem", "/trust/cloudflare.cert.pem")
                private_mounts += mount(CERTS / "codex_shop/cloudflare.cert.pem", "/trust/codex_shop/cloudflare.cert.pem")
                validate_container(pins["CADDY_IMAGE"]["reference"], "caddy", ["validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"], private_mounts, log)
                public_mounts = mount(directory / "caddy/Caddyfile.production", "/etc/caddy/Caddyfile") + mount(CERTS, "/certs")
                public_mounts += ["--env", "CLOUDFLARE_TRUSTED_PROXIES=192.0.2.0/24 2001:db8::/32"]
                validate_container(pins["CADDY_IMAGE"]["reference"], "caddy", ["validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"], public_mounts, log)
                if backend_state(log) != original:
                    raise PreparationError("Backend runtime metadata changed during preparation; no backend recovery action was attempted.")
            except BaseException:
                traceback.print_exc(file=log)
                log.flush()
                raise
        print("Compose structure=OK", flush=True)
        print("Nginx configuration=OK; private/public Caddy syntax=OK", flush=True)
        print("Public Caddy trust ranges=validation placeholders only; public activation remains disabled", flush=True)
        print("Restored frontend image=verified; backend runtime metadata=unchanged", flush=True)
        print("Existing app services, database volumes, networks, ports, DNS and access rules=unchanged", flush=True)
        for name, value in pins.items():
            print(name + "=" + value["reference"], flush=True)
        print("Private checkpoint: " + str(directory), flush=True)
        print("Private diagnostic log: " + str(log_path), flush=True)
    except (PreparationError, OSError, ValueError, subprocess.SubprocessError) as error:
        reason = str(error) if isinstance(error, PreparationError) else type(error).__name__
        print("Pass 1 VPS preparation stopped: " + reason, file=sys.stderr, flush=True)
        print("Private checkpoint: " + str(directory), flush=True)
        print("Private diagnostic log: " + str(log_path), flush=True)
        raise SystemExit(1)
    finally:
        for root, folders, files in os.walk(directory):
            os.chmod(root, 0o700)
            os.chown(root, owner.pw_uid, owner.pw_gid)
            for name in files:
                os.chmod(Path(root) / name, 0o600)
                os.chown(Path(root) / name, owner.pw_uid, owner.pw_gid)

if __name__ == "__main__":
    main()
'''


def load_installer(path):
    spec = importlib.util.spec_from_file_location("codex_nginx_pass1_installer", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def verify_installed(installer, directory, manifest):
    """Allow a VPS retry without reapplying or overwriting reviewed local changes."""
    payload, decoded = installer.load_update(manifest)
    if directory.is_symlink() or not directory.is_dir():
        raise installer.ApplyError("The installed Nginx repository is missing or redirected.")
    if installer.git(directory, "rev-parse", "HEAD") != payload["base_revision"]:
        raise installer.ApplyError("The Nginx revision changed before the VPS retry.")
    for name, (_, content) in decoded.items():
        if installer.regular(installer.safe_path(directory, name)) != content:
            raise installer.ApplyError("An installed Nginx update differs from the reviewed manifest.")
    for name in payload["untrack_private_keys"]:
        path = installer.safe_path(directory, name)
        if path.is_symlink() or not path.is_file():
            raise installer.ApplyError("A private key was not retained on disk.")
        if installer.git(directory, "ls-files", "--", name):
            raise installer.ApplyError("Private key tracking removal is incomplete.")
        installer.git(directory, "check-ignore", "--", name)


def package(directory):
    payload = {}
    for name in FILES:
        path = directory / name
        if path.is_symlink() or not path.is_file():
            raise RuntimeError("A reviewed proxy validation file is missing or redirected.")
        content = path.read_bytes()
        if not content or len(content) > 250000 or b"PRIVATE KEY-----" in content:
            raise RuntimeError("A proxy validation file has unsupported content or size.")
        payload[name] = {"data": base64.b64encode(content).decode(), "sha256": hashlib.sha256(content).hexdigest()}
    encoded = base64.b64encode(zlib.compress(json.dumps(payload, separators=(",", ":")).encode(), 9)).decode()
    if len(encoded) > 100000:
        raise RuntimeError("The proxy validation package is unexpectedly large.")
    return encoded


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vps-only", action="store_true", help="Retry VPS checks after the reviewed local update is already applied")
    args = parser.parse_args()
    if sys.platform != "darwin" or os.geteuid() == 0:
        raise SystemExit("Run this helper on your Mac as its normal user.")
    scripts = Path(__file__).resolve().parent
    frontend = scripts.parents[1]
    nginx = frontend.parent / "codex-nginx"
    try:
        installer = load_installer(scripts / "apply-nginx-pass1.py")
        manifest = scripts / "nginx-pass1-update.json"
        if args.vps_only:
            verify_installed(installer, nginx, manifest)
            print("Installed local Nginx update=verified; retrying VPS preparation only", flush=True)
        else:
            installer.apply(nginx, manifest, check_only=True)
            installer.apply(nginx, manifest)
        encoded = package(nginx)
        command = "sudo -k && sudo python3 -c " + shlex.quote(REMOTE_SCRIPT) + " " + shlex.quote(encoded)
        print("Preparing Pass 1 on Leaseweb; SSH and sudo each ask for the project password.", flush=True)
        with open("/dev/tty", "rb", buffering=0) as terminal:
            result = subprocess.run(["ssh", "-t", "-S", "none", "-o", "PubkeyAuthentication=no",
                "-o", "PreferredAuthentications=password", "codex-christi@216.22.53.127", command], stdin=terminal)
        if result.returncode:
            print("The reviewed local update is retained. Retry VPS preparation with --vps-only after resolving the reported check.", file=sys.stderr)
        raise SystemExit(result.returncode)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        print("Pass 1 could not begin: " + str(error), file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
