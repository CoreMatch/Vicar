#!/usr/bin/env python3
"""The server-side production release for the Armorial and Vicar deployment."""
import argparse
import base64
import contextlib
import fcntl
import io
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import shlex
import sqlite3
import signal
import ssl
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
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
GO_PIDS = Path("/var/tmp/gopids")
LEGACY_UNIT = Path("/etc/systemd/system/vicar@.service")
ROLES = {"ha": 2804, "mc": 2803, "bridge": 2802}
VICAR_LAN_CA = CONFIG / "tls/lan-ca.crt"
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
    handlers = [NoRedirect()]
    endpoint = urllib.parse.urlsplit(url)
    if (
        endpoint.scheme == "https"
        and endpoint.hostname == "127.0.0.1"
        and endpoint.port in ROLES.values()
        and VICAR_LAN_CA.is_file()
    ):
        context = ssl.create_default_context()
        context.load_verify_locations(cafile=VICAR_LAN_CA)
        handlers.append(urllib.request.HTTPSHandler(context=context))
    try:
        response = urllib.request.build_opener(*handlers).open(request, timeout=timeout)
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


def panel_api():
    for directory in (PANEL / "class_v2", PANEL / "class", PANEL):
        if str(directory) not in sys.path:
            sys.path.append(str(directory))
    import public
    from projectModelV2.goModel import main as GoModel
    from projectModel.nodejsModel import main as NodeModel
    return public, GoModel, NodeModel


def panel_call(model, action, **params):
    public, go_model, node_model = panel_api()
    cls = go_model if model == "Go" else node_model
    # The panel can include raw application logs in a failed start response.
    with contextlib.redirect_stdout(io.StringIO()):
        result = getattr(cls(), action)(public.to_dict_obj(params))
    status = result.get("status") if isinstance(result, dict) else None
    successful = status if isinstance(status, bool) else status == 0
    if not successful:
        raise DeployError(f"aaPanel {action} failed for {params['project_name']}")
    return result


def panel_row(name):
    public, _, _ = panel_api()
    row = public.M("sites").where("name=?", (name,)).find()
    if not row:
        return None
    if not isinstance(row, dict):
        raise DeployError(f"Could not read aaPanel project {name}")
    return row


def go_name(role):
    return f"vicar_go_{role}"


def panel_exe(role):
    return VICAR / "panel" / role / f"vicar-{role}"


def panel_env(role):
    return CONFIG / f"{role}.aapanel"


def go_config(role):
    name, exe = go_name(role), panel_exe(role)
    return {
        "project_name": name,
        "project_exe": str(exe),
        "project_cmd": f"{exe} {CONFIG / (role + '.json')}",
        "project_ps": f"Vicar Go {role}",
        "port": ROLES[role],
        "run_user": "botbridge",
        "env_file": str(panel_env(role)),
        "bind_extranet": 0,
        "release_firewall": 0,
        "is_power_on": 1,
    }


def go_project(role):
    row = panel_row(go_name(role))
    if row is None:
        return None
    desired = go_config(role)
    config = json.loads(row["project_config"])
    fields = ("project_name", "project_exe", "project_cmd", "port", "run_user", "env_file", "bind_extranet")
    if (row["project_type"] != "Go" or row["path"] != str(panel_exe(role).parent)
            or any(config.get(name) != desired[name] for name in fields)
            or config.get("is_power_on") not in (1, True)):
        raise DeployError(f"Unexpected aaPanel Go configuration for {role}")
    return row


def go_pid(role):
    path = GO_PIDS / (go_name(role) + ".pid")
    try:
        pid = int(path.read_text().strip())
        proc = Path("/proc") / str(pid)
        exe = (proc / "exe").readlink()
        argv = (proc / "cmdline").read_bytes().split(b"\0")
    except FileNotFoundError:
        return None
    if exe != panel_exe(role) or argv[1:] != [os.fsencode(CONFIG / (role + ".json")), b""]:
        raise DeployError(f"aaPanel PID file for {role} points to another process")
    return pid


def wait_stopped(reader, role, pid):
    until = time.monotonic() + 30
    while reader(role) == pid:
        if time.monotonic() >= until:
            raise DeployError(f"{role} did not stop after SIGTERM")
        time.sleep(0.25)


def stop_panel_role(role):
    pid = role_pid(role)
    if pid:
        # The Node panel stop method sends SIGKILL. Let Node release its SQLite lock.
        os.kill(pid, signal.SIGTERM)
        wait_stopped(role_pid, role, pid)
        path = panel_pid_file(role)
        if path.is_file() and path.read_text().strip() == str(pid):
            path.unlink(missing_ok=True)


def stop_go_role(role):
    pid = go_pid(role)
    if pid:
        panel_call("Go", "stop_project", project_name=go_name(role))
        # aaPanel removes its pidfile immediately after sending SIGTERM.
        until = time.monotonic() + 30
        while True:
            try:
                exe = (Path("/proc") / str(pid) / "exe").readlink()
            except FileNotFoundError:
                return
            if exe != panel_exe(role):
                return
            if time.monotonic() >= until:
                raise DeployError(f"{role} aaPanel process did not exit")
            time.sleep(0.25)


def install_panel_role(role):
    exe = panel_exe(role)
    binary = VICAR / "current/bin" / role
    with tempfile.NamedTemporaryFile(dir=exe.parent, delete=False) as stream:
        temporary = Path(stream.name)
    try:
        shutil.copyfile(binary, temporary)
        temporary.chmod(0o755)
        temporary.replace(exe)
    finally:
        temporary.unlink(missing_ok=True)

    env = panel_env(role)
    contents = f"umask 077\nset -a\n. {CONFIG / (role + '.env')}\nset +a\n"
    if env.exists() and env.read_text() != contents:
        raise DeployError(f"Unexpected aaPanel environment loader for {role}")
    if not env.exists():
        with tempfile.NamedTemporaryFile(dir=CONFIG, mode="w", delete=False) as stream:
            temporary = Path(stream.name)
            try:
                stream.write(contents)
                stream.flush()
                shutil.chown(temporary, "root", "botbridge")
                temporary.chmod(0o640)
                temporary.replace(env)
            finally:
                temporary.unlink(missing_ok=True)


def is_go_release(root):
    return all((root / "bin" / role).is_file() for role in ROLES)


def role_url(role, path):
    config = json.loads((CONFIG / f"{role}.json").read_text())
    scheme = "https" if config.get("tls") else "http"
    return f"{scheme}://127.0.0.1:{ROLES[role]}{path}"


def verify_go(role):
    if not go_project(role) or not go_pid(role):
        raise DeployError(f"aaPanel did not record the Go process for {role}")
    if checksum(panel_exe(role)) != checksum(VICAR / "current/bin" / role):
        raise DeployError(f"aaPanel binary for {role} differs from the current release")
    ready(role_url(role, "/readyz"))


def restart_role(role):
    native = is_go_release(VICAR / "current")
    if native:
        stop_panel_role(role)
        stop_go_role(role)
        install_panel_role(role)
        if go_project(role):
            panel_call("Go", "start_project", project_name=go_name(role))
        else:
            panel_call("Go", "create_project", **go_config(role))
        verify_go(role)
    else:
        stop_go_role(role)
        if go_project(role):
            panel_call("Go", "remove_project", project_name=go_name(role))
        if role_pid(role) is None:
            run("/bin/bash", NODE_PROJECTS / "scripts" / f"vicar_{role}.sh", quiet=True, timeout=15)
        ready(role_url(role, "/readyz"))
        if not role_pid(role):
            raise DeployError(f"aaPanel did not record the restored Node process for {role}")
    print(f"Vicar {role} ready under aaPanel", flush=True)


def vicar_preflight():
    previous = release_link(VICAR)
    native = is_go_release(VICAR / previous)
    for role, port in ROLES.items():
        if native:
            verify_go(role)
        elif (role_pid(role) is None or not (NODE_PROJECTS / "scripts" / f"vicar_{role}.sh").is_file()
              or go_project(role) is not None or go_pid(role) is not None):
            raise DeployError(f"The aaPanel Node project for {role} is unavailable or a Go project conflicts")
        if not (VICAR / "panel" / role).is_dir() or not (CONFIG / f"{role}.env").is_file():
            raise DeployError(f"Missing working directory or environment file for {role}")
        role_config = json.loads((CONFIG / f"{role}.json").read_text())
        if not Path(role_config["database"]).is_absolute() or role_config["port"] != port:
            raise DeployError(f"Expected an absolute SQLite path and the registered port for {role}")
        http(role_url(role, "/healthz"))
    return previous


def snapshot_legacy(recovery):
    rows = {}
    for role in ROLES:
        name = f"vicar_{role}"
        row = panel_row(name)
        if not row:
            continue
        cfg = json.loads(row["project_config"])
        if row["project_type"] != "Node" or cfg.get("bind_extranet") or cfg.get("domains"):
            raise DeployError(f"Unexpected legacy aaPanel project {name}")
        rows[name] = row
        for path in (NODE_PROJECTS / "scripts" / f"{name}.sh", VICAR / "launch" / f"{role}.cjs",
                     Path("/www/wwwlogs/nodejs") / f"{name}.log"):
            if path.is_file():
                shutil.copy2(path, recovery / path.name)
    (recovery / "legacy-panel-projects.json").write_text(json.dumps(rows) + "\n")
    for role in ROLES:
        filename = Path(json.loads((CONFIG / f"{role}.json").read_text())["database"])
        with contextlib.closing(sqlite3.connect(filename.as_uri() + "?mode=ro", uri=True)) as source:
            with contextlib.closing(sqlite3.connect(recovery / f"{role}.sqlite")) as target:
                source.backup(target)


def retire_legacy(recovery):
    for role in ROLES:
        if role_pid(role) is not None:
            raise DeployError(f"Legacy Node role {role} is still running")
        verify_go(role)
    for role in ROLES:
        name = f"vicar_{role}"
        row = panel_row(name)
        if row:
            if row["project_type"] != "Node":
                raise DeployError(f"Unexpected legacy aaPanel project {name}")
            panel_call("Node", "remove_project", project_name=name)
            if panel_row(name):
                raise DeployError(f"aaPanel retained the legacy project {name}")
        launcher = VICAR / "launch" / f"{role}.cjs"
        if launcher.is_file():
            launcher.replace(recovery / launcher.name)
    if LEGACY_UNIT.is_file() and "node src/main.js %i /etc/vicar/%i.json" in LEGACY_UNIT.read_text():
        for role in ROLES:
            unit = f"vicar@{role}.service"
            pid = run("systemctl", "show", unit, "--property=MainPID", "--value", capture=True)
            if int(pid):
                raise DeployError(f"Legacy unit {unit} is still running")
            run("systemctl", "disable", unit, quiet=True, timeout=15)
        shutil.move(LEGACY_UNIT, recovery / LEGACY_UNIT.name)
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
    vicar_old = vicar_preflight()
    guard("dry-run")
    if git(template, "branch", "--show-current") != "104" or git(template, "status", "--porcelain"):
        raise DeployError("The production WebUI template must be a clean checkout of branch 104")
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

    vicar_target, archive = prepare_vicar(stage, vicar_commit, role_commits)
    return core_target, vicar_target, archive


def prepare_vicar(stage, vicar_commit, role_commits):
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
    return vicar_target, archive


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
            if not is_go_release(VICAR / vicar_old):
                snapshot_legacy(recovery)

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
    retire_legacy(recovery)
    print(f"Production ready: Core {core_commit[:12]}, Vicar {vicar_commit[:12]}, WebUI {webui_commit[:12]}", flush=True)


def sdk_files(raw):
    if raw.startswith(b"PK\x03\x04"):
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            return {item.filename: hashlib.sha256(archive.read(item)).digest()
                    for item in archive.infolist() if not item.is_dir()}
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:*") as archive:
        return {item.name: hashlib.sha256(archive.extractfile(item).read()).digest()
                for item in archive if item.isfile()}


def apply_vicar(stage, previous):
    commits = [(stage / f"{role}-revision").read_text().strip() for role in ("vicar", *ROLES)]
    if not all(re.fullmatch(r"[a-f0-9]{40}", commit) for commit in commits):
        raise DeployError("Expected full Git commit IDs in the release bundle")
    target, archive = prepare_vicar(stage, commits[0], commits[1:])
    core = yaml.safe_load((CORE / "config.yaml").read_text())
    manage = {"Authorization": "Bearer " + core["manage"]["token"]}
    _, installed = api(SDK_URL + "/vicar", headers=manage)
    if installed["data"]["sha256"] != checksum(archive):
        _, deployed = http(SDK_URL + "/vicar/download", headers=manage)
        if sdk_files(deployed) != sdk_files(archive.read_bytes()):
            raise DeployError("The deployed Vicar WebUI SDK differs. Use the combined --apply release.")
    backups = VICAR / "deploy-backups"
    backups.mkdir(mode=0o700, exist_ok=True)
    recovery = Path(tempfile.mkdtemp(prefix=time.strftime("%Y%m%d-"), dir=backups))
    (recovery / "previous.json").write_text(json.dumps({"vicar": previous}) + "\n")
    if target != previous:
        if not is_go_release(VICAR / previous):
            snapshot_legacy(recovery)
        try:
            switch(VICAR, target)
            for role in ROLES:
                restart_role(role)
        except BaseException:
            switch(VICAR, previous)
            for role in ROLES:
                try:
                    restart_role(role)
                except (OSError, ValueError, KeyError, subprocess.SubprocessError, DeployError):
                    print(f"Could not restore {role}. Recovery files: {recovery}", flush=True)
            raise
    retire_legacy(recovery)
    print(f"Vicar ready under aaPanel. Recovery files: {recovery}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    operation = parser.add_mutually_exclusive_group(required=True)
    operation.add_argument("--check", action="store_true")
    operation.add_argument("--apply", type=Path)
    operation.add_argument("--apply-vicar", type=Path)
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error("This deployment must run as root on the panel host")
    os.chdir(PANEL)
    if args.check:
        print(f"Vicar aaPanel preflight passed ({Path(vicar_preflight()).name})", flush=True)
        return

    def interrupted(signum, _frame):
        raise DeployError(f"Interrupted by {signal.Signals(signum).name}")

    signal.signal(signal.SIGHUP, interrupted)
    signal.signal(signal.SIGTERM, interrupted)
    with open("/run/lock/vicar-production.lock", "a", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.apply_vicar:
            apply_vicar(args.apply_vicar, vicar_preflight())
        else:
            context = load_context()
            previous = preflight(*context)
            deploy(args.apply, *context, *previous)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError, DeployError, tarfile.TarError, zipfile.BadZipFile) as error:
        raise SystemExit(f"Deployment failed: {error}") from None
