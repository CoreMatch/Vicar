#!/usr/bin/env python3
"""The server-side production release for the Armorial and Vicar deployment."""
import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import shlex
import signal
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from uuid import uuid4

import yaml

VICAR = Path("/www/wwwroot/vicar")
CORE = Path("/www/wwwroot/ha")
SDKHANDLER = Path("/www/wwwroot/sdkh")
CONFIG = Path("/etc/vicar")
RUNUSER = Path("/usr/sbin/runuser")
PANEL = Path("/www/server/panel")
GUARD = PANEL / "plugin/ha_service_guard"
NODE_PROJECTS = Path("/www/server/nodejs/vhost")
GO_UNIT = Path("/etc/systemd/system/vicar-go@.service")
ROLES = {"ha": 8362, "mc": 8361, "bridge": 8360}
CORE_URL = "http://127.0.0.1:2778"
SDK_URL = CORE_URL + "/services/sdk-packages"
BUILD_URL = "http://127.0.0.1:2704/api/build"
TEMPLATE_URL = "http://127.0.0.1:2705/api/maintenance/template/pull"


class DeployError(RuntimeError):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def http(url, *, method="GET", headers=None, data=None, statuses=(200,), timeout=5):
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        response = urllib.request.build_opener(NoRedirect()).open(request, timeout=timeout)
    except urllib.error.HTTPError as error:
        response = error
    except (OSError, TimeoutError) as error:
        raise DeployError(f"{method} {url}: {type(error).__name__}") from None
    with response:
        if response.status not in statuses:
            raise DeployError(f"{method} {url}: HTTP {response.status}")
        return response.status, response.read()


def api(url, **kwargs):
    status, body = http(url, **kwargs)
    return status, json.loads(body)


def run(*args, cwd=None, capture=False, quiet=False, timeout=900, env=None):
    result = subprocess.run(args, cwd=cwd, env=env, timeout=timeout, check=True, text=True,
                            stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE if capture else subprocess.DEVNULL if quiet else None,
                            stderr=subprocess.STDOUT if quiet else None)
    return result.stdout.strip() if capture else None


def git(template, *args):
    return run(RUNUSER, "-u", "www", "--", "git", "-C", template, *args, capture=True)


def checksum(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def release_link(root):
    current = root / "current"
    live = current.resolve(strict=True)
    if not current.is_symlink() or live.parent != root / "releases" or not live.is_dir():
        raise DeployError(f"Expected {current} to point to a release directory")
    return os.readlink(current)


def switch(root, target):
    link = root / (".current-" + uuid4().hex)
    try:
        link.symlink_to(target)
        link.replace(root / "current")
    finally:
        link.unlink(missing_ok=True)


def guard(action):
    exe = CORE / "current/Armorial"
    run(PANEL / "pyenv/bin/python", GUARD / "cli.py", "--config", GUARD / "config.json",
        action, "--project", "hrpauth", "--expected-exe", exe,
        "--expected-sha256", checksum(exe), "--health-url", CORE_URL + "/health",
        quiet=True, timeout=120)


def ready(url, timeout=45):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        try:
            http(url)
            return
        except DeployError:
            time.sleep(1)
    raise DeployError(f"Readiness check timed out at {url}")


def panel_pid_file(role):
    return NODE_PROJECTS / "pids" / f"vicar_{role}.pid"


def role_pid(role):
    path = panel_pid_file(role)
    try:
        pid = int(path.read_text().strip())
        proc = Path("/proc") / str(pid)
        argv = (proc / "cmdline").read_bytes().split(b"\0")
    except FileNotFoundError:
        return None
    if os.fsencode(VICAR / "launch" / f"{role}.cjs") not in argv:
        if not argv or not argv[0]:
            return None
        raise DeployError(f"Panel PID file for {role} does not point to its launcher")
    return pid


def go_pid(role):
    value = run("systemctl", "show", f"vicar-go@{role}.service", "--property=MainPID", "--value", capture=True)
    return int(value) if value else 0


def stop_panel_role(role):
    pid = role_pid(role)
    if pid:
        os.kill(pid, signal.SIGTERM)
        until = time.monotonic() + 30
        while role_pid(role) == pid:
            if time.monotonic() >= until:
                raise DeployError(f"{role} did not stop after SIGTERM")
            time.sleep(0.25)
        path = panel_pid_file(role)
        if path.is_file() and path.read_text().strip() == str(pid):
            path.unlink(missing_ok=True)


def is_go_release(root):
    return all((root / "bin" / role).is_file() for role in ROLES)


def restart_role(role):
    unit = f"vicar-go@{role}.service"
    native = is_go_release(VICAR / "current")
    if native:
        stop_panel_role(role)
        run("systemctl", "enable", unit, quiet=True, timeout=30)
        run("systemctl", "restart", unit, quiet=True, timeout=45)
    else:
        if GO_UNIT.is_file():
            run("systemctl", "disable", "--now", unit, quiet=True, timeout=45)
        stop_panel_role(role)
        run("/bin/bash", NODE_PROJECTS / "scripts" / f"vicar_{role}.sh", quiet=True, timeout=15)
    ready(f"http://127.0.0.1:{ROLES[role]}/readyz")
    if not (go_pid(role) if native else role_pid(role)):
        raise DeployError(f"The supervisor did not record the new {role} process")
    print(f"Vicar {role} ready", flush=True)


def install_unit(path):
    if GO_UNIT.is_file():
        if checksum(GO_UNIT) != checksum(path):
            raise DeployError(f"Existing {GO_UNIT} differs from the release unit")
    else:
        with tempfile.NamedTemporaryFile(dir=GO_UNIT.parent, delete=False) as pending:
            temporary = Path(pending.name)
            try:
                pending.write(path.read_bytes())
                pending.flush()
                os.fsync(pending.fileno())
                temporary.chmod(0o644)
                temporary.replace(GO_UNIT)
            finally:
                temporary.unlink(missing_ok=True)
    run("systemctl", "daemon-reload", quiet=True, timeout=30)


def load_context():
    core = yaml.safe_load((CORE / "config.yaml").read_text())
    sdk = yaml.safe_load((SDKHANDLER / "config.yaml").read_text())
    template = SDKHANDLER / sdk["build"]["template_dir"]
    state = SDKHANDLER / sdk["state_dir"] / "builds.json"
    manage = {"Authorization": "Bearer " + core["manage"]["token"]}
    build = {"X-Internal-Key": sdk["hrpauth"]["internal_key"]}
    return core, template, state, manage, build


def preflight(core, template, state, manage, build):
    core_old = release_link(CORE)
    vicar_old = release_link(VICAR)
    native = is_go_release(VICAR / vicar_old)
    guard("dry-run")
    if git(template, "branch", "--show-current") != "104" or git(template, "status", "--porcelain"):
        raise DeployError("The production WebUI template must be a clean checkout of branch 104")
    for role, port in ROLES.items():
        if native:
            if not GO_UNIT.is_file() or not go_pid(role):
                raise DeployError(f"The systemd launcher for {role} is unavailable")
        elif role_pid(role) is None or not (NODE_PROJECTS / "scripts" / f"vicar_{role}.sh").is_file():
            raise DeployError(f"Panel launcher for {role} is unavailable")
        if not (VICAR / "panel" / role).is_dir() or not (CONFIG / f"{role}.env").is_file():
            raise DeployError(f"Missing working directory or environment file for {role}")
        role_config = json.loads((CONFIG / f"{role}.json").read_text())
        if not Path(role_config["database"]).is_absolute():
            raise DeployError(f"Expected an absolute SQLite path for {role}")
        http(f"http://127.0.0.1:{port}/healthz")
    http(CORE_URL + "/health")
    http(SDK_URL + "/vicar", headers=manage, statuses=(200, 404))
    http(BUILD_URL + "/status", headers=build)
    if not isinstance(json.loads(state.read_text()), list):
        raise DeployError("Expected SDKHandler build history to be an array")
    print(f"Preflight passed (Core {Path(core_old).name}, Vicar {Path(vicar_old).name}, WebUI {git(template, 'rev-parse', '--short', 'HEAD')})", flush=True)
    if not json.loads((CONFIG / "bridge.json").read_text())["accounts"].get("profileLookup"):
        if not all(core["oauth2"].get(key) for key in ("super_client_id", "super_client_secret")):
            raise DeployError("Core needs its built-in OAuth client to provision Vicar's profile lookup")
        print("Apply will provision a dedicated Vicar profile lookup client", flush=True)
    return core_old, vicar_old


def atomic_write(path, content):
    mode = path.stat()
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as temp:
        temporary = Path(temp.name)
        try:
            temp.write(content)
            temp.flush()
            os.fsync(temp.fileno())
            os.chmod(temporary, mode.st_mode & 0o777)
            os.chown(temporary, mode.st_uid, mode.st_gid)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def basic(client_id, secret):
    return {"Authorization": "Basic " + base64.b64encode(f"{client_id}:{secret}".encode()).decode(),
            "Content-Type": "application/json"}


def profile_lookup(core):
    config = CONFIG / "bridge.json"
    env_file = CONFIG / "bridge.env"
    bridge = json.loads(config.read_text())
    accounts = bridge["accounts"]
    lookup = accounts.get("profileLookup")
    id_key = lookup["clientIdEnv"] if lookup else "VICAR_PROFILE_CLIENT_ID"
    secret_key = lookup["clientSecretEnv"] if lookup else "VICAR_PROFILE_CLIENT_SECRET"
    credentials = {}
    expected = {id_key, secret_key}
    for line in env_file.read_text().splitlines():
        key, sep, value = line.partition("=")
        if sep and key.strip() in expected:
            parts = shlex.split(value, comments=True)
            if len(parts) != 1:
                raise DeployError("Expected a single Vicar profile credential value")
            credentials[key.strip()] = parts[0]
    client_id, secret = (credentials.get(key, "") for key in (id_key, secret_key))
    if not client_id and not secret and not lookup:
        oauth = core["oauth2"]
        client_id = "vicar-profile-" + uuid4().hex[:12]
        _, issued = api(CORE_URL + "/internal/oauth/clients", method="POST",
                        headers=basic(oauth["super_client_id"], oauth["super_client_secret"]),
                        data=json.dumps({"client_id": client_id, "credential_id": uuid4().hex,
                                         "scopes": ["ops.users.read"]}).encode(), statuses=(201,))
        secret = issued["data"]["client_secret"]
        if not re.fullmatch(r"[A-Za-z0-9_-]+", secret):
            raise DeployError("Armorial returned an unexpected service secret format")
        atomic_write(env_file, env_file.read_text().rstrip("\n") + f"\n{id_key}={client_id}\n{secret_key}={secret}\n")
    if not client_id or not secret:
        raise DeployError("Vicar profile lookup credentials are incomplete")
    _, token = api(CORE_URL + "/oauth/token", method="POST", headers=basic(client_id, secret),
                   data=b'{"grant_type":"client_credentials","scope":"ops.users.read"}')
    status, user = api(CORE_URL + "/services/users/by-uid/1",
                       headers={"Authorization": "Bearer " + token["data"]["access_token"]}, statuses=(200, 404))
    if status == 200 and "locale" not in user["data"]:
        raise DeployError("Armorial UID lookup did not return the locale field")
    if not lookup:
        accounts["profileLookup"] = {"clientIdEnv": id_key, "clientSecretEnv": secret_key}
        atomic_write(config, json.dumps(bridge, ensure_ascii=False, indent=2) + "\n")
    return not lookup


def revisions(stage):
    commits = [(stage / key).read_text().strip() for key in ("core-revision", "vicar-revision", "webui-revision",
                                                "ha-revision", "mc-revision", "bridge-revision")]
    if not all(re.fullmatch(r"[a-f0-9]{40}", commit) for commit in commits):
        raise DeployError("Expected full Git commit IDs in the release bundle")
    return commits


def prepare(stage, core_commit, vicar_commit, role_commits):
    binary = stage / "Armorial"
    core_target = f"releases/{core_commit[:12]}-{checksum(binary)[:12]}"
    core_release = CORE / core_target
    if not core_release.exists():
        with tempfile.TemporaryDirectory(prefix=".stage-", dir=CORE / "releases") as temp:
            source = Path(temp) / "release"
            source.mkdir(mode=0o700)
            shutil.copyfile(binary, source / "Armorial")
            shutil.chown(source / "Armorial", "www", "www")
            (source / "Armorial").chmod(0o755)
            shutil.chown(source, "www", "www")
            source.rename(core_release)
    if checksum(core_release / "Armorial") != checksum(binary):
        raise DeployError("Existing Core release does not match the supplied binary")

    archive = stage / "vicar-sdk.tar.gz"
    for role in ROLES:
        libraries = run("ldd", stage / "bin" / role, capture=True, timeout=10,
                        env=dict(os.environ, LC_ALL="C"))
        if "not found" in libraries:
            raise DeployError(f"The {role} binary needs an unavailable system library")
    metadata = {
        "orchestrator": vicar_commit,
        "roles": dict(zip(ROLES, role_commits, strict=True)),
        "binaries": {role: checksum(stage / "bin" / role) for role in ROLES},
        "sdk": checksum(archive),
    }
    manifest = json.dumps(metadata, sort_keys=True) + "\n"
    digest = hashlib.sha256(manifest.encode()).hexdigest()
    vicar_target = f"releases/{digest}"
    vicar_release = VICAR / vicar_target
    if not vicar_release.exists():
        with tempfile.TemporaryDirectory(prefix=".stage-", dir=VICAR / "releases") as temp:
            source = Path(temp) / "release"
            source.mkdir()
            source.chmod(0o755)
            shutil.copytree(stage / "bin", source / "bin")
            (source / "bin").chmod(0o755)
            for role in ROLES:
                (source / "bin" / role).chmod(0o755)
            (source / "manifest.json").write_text(manifest)
            source.rename(vicar_release)
    if (vicar_release / "manifest.json").read_text() != manifest or any(
            checksum(vicar_release / "bin" / role) != metadata["binaries"][role] for role in ROLES):
        raise DeployError("Existing Vicar release does not match the supplied binaries")
    return core_target, vicar_target, archive


def upload(archive, manage):
    boundary = uuid4().hex
    data = archive.read_bytes()
    filename = "vicar.zip" if data.startswith(b"PK\x03\x04") else "vicar.tar.gz"
    prefix = (f'--{boundary}\r\nContent-Disposition: form-data; name="package"; filename="{filename}"\r\n'
              'Content-Type: application/octet-stream\r\n\r\n').encode()
    _, body = api(SDK_URL, method="POST", headers={**manage, "Content-Type": "multipart/form-data; boundary=" + boundary},
                  data=prefix + data + f"\r\n--{boundary}--\r\n".encode(), statuses=(201,), timeout=30)
    if body["data"]["sha256"] != checksum(archive):
        raise DeployError("Core reported a different SDK digest after upload")


def publish_webui(template, state, manage, build, archive, webui_commit, previous_sdk):
    before = api(BUILD_URL + "/status", headers=build)[1]["build_id"]
    previous = git(template, "rev-parse", "HEAD")
    expected = checksum(archive)
    if previous != webui_commit:
        http(TEMPLATE_URL, method="POST", headers=manage, timeout=120)
    if git(template, "rev-parse", "HEAD") != webui_commit:
        raise DeployError("SDKHandler did not pull the expected WebUI commit")
    status, current = api(SDK_URL + "/vicar", headers=manage, statuses=(200, 404))
    current_sum = current["data"]["sha256"] if status == 200 else None
    if current_sum != expected:
        if current_sum != previous_sdk:
            raise DeployError("The registered Vicar SDK changed during staging")
        if status == 200:
            http(SDK_URL + "/vicar", method="DELETE", headers=manage)
        upload(archive, manage)
    wait_for_webui(state, build, expected, before if previous != webui_commit else None)


def wait_for_webui(state, build, expected_sdk, previous_build=None):
    until = time.monotonic() + 900
    while time.monotonic() < until:
        # The status API omits package digests. The published build ID and its
        # persisted record together verify that the new Vicar SDK is live.
        _, revision = api("http://127.0.0.1:2704/api/revision", headers=build)
        current_id = revision["build_id"]
        records = json.loads(state.read_text())
        matching = next((row for row in records if row["build_id"] == current_id), {})
        if (revision["exists"] and current_id != previous_build and matching.get("status") == "success"
                and (SDKHANDLER / "dist/index.html").is_file()
                and matching.get("manifest_sums", {}).get("vicar") == expected_sdk):
            return
        if not records or records[0].get("status") != "building":
            http(BUILD_URL + "/trigger", method="POST", headers=build, statuses=(200, 409), timeout=900)
        time.sleep(3)
    raise DeployError("SDKHandler did not publish a build with the requested Vicar SDK")


def rollback_webui(template, state, manage, build, previous, target, archive, attempted_sdk):
    head = git(template, "rev-parse", "HEAD")
    if head == target and head != previous and not git(template, "status", "--porcelain"):
        git(template, "reset", "--hard", previous)
    status, current = api(SDK_URL + "/vicar", headers=manage, statuses=(200, 404))
    if status == 200 and (not archive.exists() or current["data"]["sha256"] != checksum(archive)):
        if current["data"]["sha256"] != attempted_sdk:
            raise DeployError("The registered Vicar SDK has changed outside this deployment")
        http(SDK_URL + "/vicar", method="DELETE", headers=manage)
        status = 404
    if status == 404 and archive.exists():
        upload(archive, manage)
    wait_for_webui(state, build, checksum(archive) if archive.exists() else None)


def deploy(stage, core, template, state, manage, build, core_old, vicar_old):
    core_commit, vicar_commit, webui_commit, *role_commits = revisions(stage)
    core_target, vicar_target, archive = prepare(stage, core_commit, vicar_commit, role_commits)
    webui_old = git(template, "rev-parse", "HEAD")
    remote = git(template, "ls-remote", "--exit-code", "origin", "refs/heads/104").split()[0]
    if remote != webui_commit:
        raise DeployError("WebUI branch 104 moved while staging. Run again to resolve its current commit.")

    backups = VICAR / "deploy-backups"
    backups.mkdir(mode=0o700, exist_ok=True)
    recovery = Path(tempfile.mkdtemp(prefix=time.strftime("%Y%m%d-"), dir=backups))
    previous_sdk = recovery / "previous-sdk.archive"
    status, previous = http(SDK_URL + "/vicar/download", headers=manage, statuses=(200, 404))
    if status == 200:
        previous_sdk.write_bytes(previous)
    (recovery / "previous.json").write_text(json.dumps({"core": core_old, "vicar": vicar_old, "webui": webui_old}) + "\n")
    rollback = []
    try:
        if core_target != core_old:
            def restore_core():
                switch(CORE, core_old)
                guard("ensure")
            rollback.append(("Core", restore_core))
            switch(CORE, core_target)
            guard("ensure")
        http(CORE_URL + "/user/locale", method="PUT", statuses=(401,))
        profile_changed = profile_lookup(core)

        if vicar_target != vicar_old:
            install_unit(stage / "source/scripts/vicar-go@.service")

            def restore_vicar():
                switch(VICAR, vicar_old)
                for role in ("bridge", "mc", "ha"):
                    restart_role(role)
            rollback.append(("Vicar", restore_vicar))
            switch(VICAR, vicar_target)
            for role in ROLES:
                restart_role(role)
        elif profile_changed:
            restart_role("bridge")

        rollback.append(("WebUI and SDK", lambda: rollback_webui(
            template, state, manage, build, webui_old, webui_commit, previous_sdk, checksum(archive))))
        publish_webui(template, state, manage, build, archive, webui_commit,
                      checksum(previous_sdk) if previous_sdk.exists() else None)
    except BaseException:
        for label, restore in reversed(rollback):
            try:
                restore()
                print(f"Restored {label}", flush=True)
            except (OSError, ValueError, KeyError, subprocess.SubprocessError, DeployError):
                print(f"Could not restore {label}. Recovery files: {recovery}", flush=True)
        raise
    print(f"Production ready: Core {core_commit[:12]}, Vicar {vicar_commit[:12]}, WebUI {webui_commit[:12]}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    operation = parser.add_mutually_exclusive_group(required=True)
    operation.add_argument("--check", action="store_true")
    operation.add_argument("--apply", type=Path)
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error("This deployment must run as root on the panel host")
    context = load_context()
    if args.check:
        preflight(*context)
        return

    def interrupted(signum, _frame):
        raise DeployError(f"Interrupted by {signal.Signals(signum).name}")

    signal.signal(signal.SIGHUP, interrupted)
    signal.signal(signal.SIGTERM, interrupted)
    with open("/run/lock/vicar-production.lock", "a", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        previous = preflight(*context)
        deploy(args.apply, *context, *previous)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError, DeployError) as error:
        raise SystemExit(f"Deployment failed: {error}") from None
