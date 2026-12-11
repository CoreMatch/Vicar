"""Exercise production cutover and rollback without touching panel services."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "deploy_production", Path(__file__).resolve().parents[1] / "scripts/deploy-production.py"
)
deployment = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deployment)


class ReleaseTest(unittest.TestCase):
    def exercise(self, fail_bridge=False):
        completed = []
        core_old, vicar_old = "releases/core-old", "releases/vicar-old"
        core_new, vicar_new = "releases/core-new", "releases/vicar-new"
        commits = ("a" * 40, "b" * 40, "c" * 40, "d" * 40, "e" * 40, "f" * 40)

        def restart(role):
            completed.append(role)
            if fail_bridge and role == "bridge" and completed.count("bridge") == 1:
                raise deployment.DeployError("Bridge readiness timed out")

        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            archive = root / "sdk.tar.gz"
            archive.write_bytes(b"test archive")
            with patch.multiple(
                deployment,
                VICAR=root,
                revisions=lambda stage: commits,
                prepare=lambda *args: (core_new, vicar_new, archive),
                git=lambda template, command, *args: "webui-old" if command == "rev-parse" else commits[2],
                http=lambda url, **kwargs: (404, b"") if url.endswith("/download") else (401, b""),
                switch=lambda root, target: completed.append(target),
                guard=lambda action: completed.append("core-ready"),
                profile_lookup=lambda core: completed.append("profile-lookup"),
                restart_role=restart,
                snapshot_legacy=lambda path: None,
                retire_legacy=lambda path: None,
                publish_webui=lambda *args: completed.append("webui"),
                rollback_webui=lambda *args: completed.append("restore-webui"),
            ):
                args = (root, {}, root, root, {}, {}, core_old, vicar_old)
                if fail_bridge:
                    with self.assertRaisesRegex(deployment.DeployError, "Bridge readiness"):
                        deployment.deploy(*args)
                else:
                    deployment.deploy(*args)
            self.assertEqual(len(list((root / "deploy-backups").glob("*/previous.json"))), 1)
        return completed

    def test_status_receivers_are_ready_before_bridge_and_webui(self):
        self.assertEqual(self.exercise(), [
            "releases/core-new", "core-ready", "profile-lookup", "releases/vicar-new",
            "ha", "mc", "bridge", "webui",
        ])

    def test_bridge_failure_restores_previous_releases_without_replacing_sdk(self):
        self.assertEqual(self.exercise(fail_bridge=True), [
            "releases/core-new", "core-ready", "profile-lookup", "releases/vicar-new",
            "ha", "mc", "bridge", "releases/vicar-old", "bridge", "mc", "ha",
            "releases/core-old", "core-ready",
        ])

    def test_rollback_reuploads_the_saved_sdk_when_the_upload_was_interrupted(self):
        with tempfile.TemporaryDirectory() as work:
            state = Path(work) / "builds.json"
            saved = Path(work) / "previous-sdk.archive"
            saved.write_bytes(b"previous Vicar SDK")
            with patch.multiple(deployment, git=lambda *args: "previous"), \
                    patch.object(deployment, "api", return_value=(404, {})), \
                    patch.object(deployment, "upload") as upload, \
                    patch.object(deployment, "wait_for_webui") as wait:
                deployment.rollback_webui(Path(work), state, {}, {}, "previous", "target", saved, "attempted")
            upload.assert_called_once_with(saved, {})
            wait.assert_called_once_with(state, {}, deployment.checksum(saved))


if __name__ == "__main__":
    unittest.main()
