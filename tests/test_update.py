import hashlib
import importlib.util
import io
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("kumoroute_app_update", ROOT / "client" / "app.py")
app = importlib.util.module_from_spec(spec)
spec.loader.exec_module(app)


class UpdateAssetTests(unittest.TestCase):
    def _release(self):
        return {
            "assets": [
                {"name": "KumoRoute-win-x64-setup.exe", "browser_download_url": "https://github.com/cypwlp/kumoroute/releases/download/v0.8.13/KumoRoute-win-x64-setup.exe", "size": 23_000_000},
                {"name": "KumoRoute-win-x64.zip", "browser_download_url": "https://github.com/cypwlp/kumoroute/releases/download/v0.8.13/KumoRoute-win-x64.zip", "size": 30_000_000},
                {"name": "KumoRoute-macos-universal.dmg", "browser_download_url": "https://github.com/cypwlp/kumoroute/releases/download/v0.8.13/KumoRoute-macos-universal.dmg", "size": 54_000_000},
                {"name": "KumoRoute-linux-x86_64.AppImage", "browser_download_url": "https://github.com/cypwlp/kumoroute/releases/download/v0.8.13/KumoRoute-linux-x86_64.AppImage", "size": 108_000_000},
                {"name": "SHA256SUMS.txt", "browser_download_url": "https://github.com/cypwlp/kumoroute/releases/download/v0.8.13/SHA256SUMS.txt", "size": 600},
            ]
        }

    def test_windows_prefers_setup_over_zip(self):
        with mock.patch.object(app.platform, "system", return_value="Windows"):
            asset = app.Api._update_asset(self._release())
        self.assertEqual(asset["filename"], "KumoRoute-win-x64-setup.exe")
        self.assertTrue(asset["sha256_url"].endswith("SHA256SUMS.txt"))

    def test_platform_asset_selection(self):
        with mock.patch.object(app.platform, "system", return_value="Darwin"):
            self.assertEqual(app.Api._update_asset(self._release())["filename"], "KumoRoute-macos-universal.dmg")
        with mock.patch.object(app.platform, "system", return_value="Linux"):
            self.assertEqual(app.Api._update_asset(self._release())["filename"], "KumoRoute-linux-x86_64.AppImage")

    def test_portable_windows_build_prefers_zip(self):
        with mock.patch.object(app.platform, "system", return_value="Windows"):
            asset = app.Api._update_asset(self._release(), True)
        self.assertEqual(asset["filename"], "KumoRoute-win-x64.zip")

    def test_checksum_parser_and_url_validation(self):
        digest = "a" * 64
        self.assertEqual(app.parse_sha256sums(f"{digest}  KumoRoute-win-x64-setup.exe\n", "KumoRoute-win-x64-setup.exe"), digest)
        self.assertTrue(app.safe_update_url("https://github.com/cypwlp/kumoroute/releases/download/v0.8.13/file.exe"))
        self.assertFalse(app.safe_update_url("https://evil.example/file.exe"))
        self.assertFalse(app.safe_update_url("http://github.com/file.exe"))
        self.assertTrue(app.safe_update_url("http://kumoroute.cypilu.cloud/downloads/KumoRoute-win-x64-setup.exe"))
        self.assertFalse(app.safe_update_url("http://evil.example/file.exe"))

    def test_check_update_falls_back_to_mirror(self):
        mirrored = {
            "tag_name": "v9.9.9",
            "html_url": "https://github.com/cypwlp/kumoroute/releases/tag/v9.9.9",
            "assets": [{"name": "KumoRoute-win-x64-setup.exe",
                        "browser_download_url": "http://129.204.149.106/downloads/KumoRoute-win-x64-setup.exe",
                        "size": 100}],
        }
        payload = io.BytesIO(json.dumps(mirrored).encode("utf-8"))
        api = app.Api.__new__(app.Api)
        with mock.patch.object(app.platform, "system", return_value="Windows"),              mock.patch.object(app.urllib.request, "urlopen", side_effect=[OSError("github blocked"), payload]):
            info = api.check_update()
        self.assertTrue(info["ok"])
        self.assertEqual(info["latest"], "9.9.9")
        self.assertEqual(info["asset"]["download_url"], mirrored["assets"][0]["browser_download_url"])

    def test_update_ui_has_install_action_and_checksum_argument(self):
        ui = (ROOT / "client" / "ui" / "app.js").read_text(encoding="utf-8")
        html = (ROOT / "client" / "ui" / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="btn-install-update"', html)
        self.assertIn('api("start_update_download", asset.download_url, asset.filename, asset.sha256_url', ui)
        self.assertIn('run_update_installer', ui)

    def test_windows_installer_updates_in_place_without_uninstall(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            downloads = root / "Downloads"
            downloads.mkdir()
            installer = downloads / "KumoRoute-win-x64-setup.exe"
            installer.write_bytes(b"setup")
            api = app.Api.__new__(app.Api)
            with mock.patch.object(app.Path, "home", return_value=root), \
                 mock.patch.object(app, "data_dir", return_value=root / "appdata"), \
                 mock.patch.object(app.platform, "system", return_value="Windows"), \
                 mock.patch.object(api, "_create_update_backup", return_value={"ok": True}), \
                 mock.patch.object(app.subprocess, "Popen") as popen, \
                 mock.patch.object(app.threading, "Thread") as thread:
                result = api.run_update_installer(str(installer), "0.8.13")
        self.assertTrue(result["ok"], result)
        popen.assert_called_once()
        args = popen.call_args.args[0]
        self.assertEqual(Path(args[0]).resolve(), installer.resolve())
        self.assertEqual(args[1:], ["/P", "/UPDATE", "/R"])
        thread.assert_called_once()

    def test_update_prompt_is_shown_once_per_version(self):
        ui = (ROOT / "client" / "ui" / "app.js").read_text(encoding="utf-8")
        html = (ROOT / "client" / "ui" / "index.html").read_text(encoding="utf-8")
        for element_id in ("update-modal", "btn-update-later", "btn-update-view", "btn-update-now"):
            self.assertIn(f'id="{element_id}"', html)
        self.assertIn("lastUpdatePromptVersion", ui)
        self.assertIn("prefs.lastUpdatePromptVersion === latest", ui)
        self.assertIn("maybeShowUpdatePrompt(res)", ui)
        self.assertIn('id="btn-update-later"', html)
        self.assertIn("downloadAndInstallUpdate", ui)
        self.assertIn("start_update_download", ui)
        self.assertIn("update_download_status", ui)
        self.assertIn("cancel_update_download", ui)
        self.assertIn('id="update-progress"', html)
        self.assertIn('id="update-backup-panel"', html)
        self.assertIn('id="update-modal-progress"', html)
        self.assertIn("targetVersion", ui)
        self.assertIn('id="subscription-update-hours"', html)
        self.assertIn('id="btn-export-backup"', html)
        self.assertIn('id="btn-import-backup"', html)


    def test_portable_marker_and_signing_prep_are_wired(self):
        pack = (ROOT / "packaging" / "pack.py").read_text(encoding="utf-8")
        workflow = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        signing_doc = (ROOT / "SIGNING.md").read_text(encoding="utf-8")
        self.assertIn("KumoRoute.portable", pack)
        self.assertIn("WINDOWS_CERTIFICATE_BASE64", workflow)
        self.assertIn("prepare_windows_signing.ps1", workflow)
        self.assertIn("verify_windows_signature.ps1", workflow)
        self.assertIn("certificateThumbprint", signing_doc)

    def test_update_backup_state_tracks_previous_version(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            app_dir = root / "app"
            app_dir.mkdir()
            exe = app_dir / "KumoRoute.exe"
            exe.write_bytes(b"old")
            (app_dir / "core").mkdir()
            (app_dir / "core" / "mihomo.exe").write_bytes(b"core")
            api = app.Api.__new__(app.Api)
            api._current_app_paths = lambda: (exe, app_dir)
            with mock.patch.object(app, "data_dir", return_value=root / "data"):
                state = api._create_update_backup("99.0.0")
                info = api.get_update_state()
            self.assertEqual(state["from_version"], app.APP_VERSION)
            self.assertTrue((root / "data" / "updates" / "previous" / "KumoRoute.exe").is_file())
            self.assertTrue(info["backup_available"])
            self.assertTrue(info["failed"])


class UpdateResumeTests(unittest.TestCase):
    NAME = "KumoRoute-win-x64-setup.exe"

    def test_content_range_parsers(self):
        self.assertEqual(app.parse_content_range("bytes 5-99/100"), (5, 100))
        self.assertEqual(app.parse_content_range("bytes 0-9/*"), (0, None))
        self.assertIsNone(app.parse_content_range("items 0-9/10"))
        self.assertEqual(app.parse_unsatisfied_range_total("bytes */100"), 100)
        self.assertIsNone(app.parse_unsatisfied_range_total("bytes 0-1/100"))

    def _serve(self, asset_handler):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                asset_handler(self)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_address[1]}"
        return server, thread, base

    def test_perform_update_download_resumes_interrupted_partial(self):
        content = bytes((i * 7 + 1) % 256 for i in range(96))
        digest = hashlib.sha256(content).hexdigest()
        requests_seen = []

        def asset_handler(handler):
            if handler.path.endswith("SHA256SUMS.txt"):
                body = f"{digest}  {self.NAME}\n".encode()
                handler.send_response(200)
                handler.send_header("Content-Length", str(len(body)))
                handler.end_headers()
                handler.wfile.write(body)
                return
            headers = {key.lower(): value for key, value in handler.headers.items()}
            requests_seen.append(headers)
            if len(requests_seen) == 1:
                handler.send_response(200)
                handler.send_header("Content-Length", str(len(content)))
                handler.send_header("ETag", '"v1"')
                handler.end_headers()
                handler.wfile.write(content[:20])
                handler.wfile.flush()
                handler.close_connection = True
                return
            body = content[20:]
            handler.send_response(206)
            handler.send_header("Content-Range", f"bytes 20-{len(content) - 1}/{len(content)}")
            handler.send_header("Content-Length", str(len(body)))
            handler.send_header("ETag", '"v1"')
            handler.end_headers()
            handler.wfile.write(body)

        server, thread, base = self._serve(asset_handler)
        url = f"{base}/{self.NAME}"
        checksum_url = f"{base}/SHA256SUMS.txt"
        opener = app.urllib.request.build_opener(app.urllib.request.ProxyHandler({}))
        events = []
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                downloads = root / "Downloads"
                downloads.mkdir()
                api = app.Api.__new__(app.Api)
                with mock.patch.object(app.Path, "home", return_value=root), \
                     mock.patch.object(app.platform, "system", return_value="Windows"), \
                     mock.patch.object(app, "safe_update_url", return_value=True), \
                     mock.patch.object(app.urllib.request, "urlopen", side_effect=lambda req, timeout=30: opener.open(req, timeout=timeout)):
                    with self.assertRaises(ValueError):
                        api._perform_update_download(url, self.NAME, checksum_url, progress=lambda *args: events.append(args))
                    partial = downloads / f"{self.NAME}.part"
                    self.assertEqual(partial.stat().st_size, 20)
                    self.assertTrue((downloads / f"{self.NAME}.part.json").is_file())
                    destination = api._perform_update_download(url, self.NAME, checksum_url, progress=lambda *args: events.append(args))
                self.assertEqual(destination.read_bytes(), content)
                self.assertFalse((downloads / f"{self.NAME}.part").exists())
                self.assertFalse((downloads / f"{self.NAME}.part.json").exists())
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
        self.assertEqual(len(requests_seen), 2)
        self.assertIn("bytes=20-", requests_seen[1].get("range", ""))
        self.assertEqual(requests_seen[1].get("if-range"), '"v1"')
        self.assertTrue(any(len(event) >= 4 and event[2] == "downloading" and event[3] is True for event in events))

    def test_perform_update_download_restarts_when_server_ignores_range(self):
        content = bytes((i * 5 + 3) % 256 for i in range(80))
        digest = hashlib.sha256(content).hexdigest()
        requests_seen = []

        def asset_handler(handler):
            if handler.path.endswith("SHA256SUMS.txt"):
                body = f"{digest}  {self.NAME}\n".encode()
                handler.send_response(200)
                handler.send_header("Content-Length", str(len(body)))
                handler.end_headers()
                handler.wfile.write(body)
                return
            requests_seen.append({key.lower(): value for key, value in handler.headers.items()})
            handler.send_response(200)
            handler.send_header("Content-Length", str(len(content)))
            handler.end_headers()
            handler.wfile.write(content)

        server, thread, base = self._serve(asset_handler)
        url = f"{base}/{self.NAME}"
        checksum_url = f"{base}/SHA256SUMS.txt"
        opener = app.urllib.request.build_opener(app.urllib.request.ProxyHandler({}))
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                downloads = root / "Downloads"
                downloads.mkdir()
                (downloads / f"{self.NAME}.part").write_bytes(content[:12])
                (downloads / f"{self.NAME}.part.json").write_text(json.dumps({
                    "sha256": digest, "url": url, "etag": "", "last_modified": "",
                }), "utf-8")
                api = app.Api.__new__(app.Api)
                with mock.patch.object(app.Path, "home", return_value=root), \
                     mock.patch.object(app.platform, "system", return_value="Windows"), \
                     mock.patch.object(app, "safe_update_url", return_value=True), \
                     mock.patch.object(app.urllib.request, "urlopen", side_effect=lambda req, timeout=30: opener.open(req, timeout=timeout)):
                    destination = api._perform_update_download(url, self.NAME, checksum_url)
                self.assertEqual(destination.read_bytes(), content)
                self.assertFalse((downloads / f"{self.NAME}.part").exists())
                self.assertFalse((downloads / f"{self.NAME}.part.json").exists())
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
        self.assertEqual(len(requests_seen), 1)
        self.assertIn("bytes=12-", requests_seen[0].get("range", ""))


if __name__ == "__main__":
    unittest.main()
