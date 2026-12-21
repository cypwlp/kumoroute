import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("kumoroute_app_core_settings", ROOT / "client" / "app.py")
app = importlib.util.module_from_spec(spec)
spec.loader.exec_module(app)


class FakeStore:
    def __init__(self, data=None):
        self.data = dict(data or {})
        self.saved = 0

    def save(self):
        self.saved += 1
        return True


class PortTrackingCore:
    def __init__(self, store, running_port):
        self._store = store
        self.running_port = running_port
        self.probed = []
        self.stopped = 0
        self.started = 0

    def is_up(self):
        port = int(self._store.data["controller_port"])
        self.probed.append(port)
        return port == self.running_port

    def stop(self):
        self.stopped += 1
        self.running_port = None

    def start(self):
        self.started += 1
        self.running_port = int(self._store.data["controller_port"])
        return True, ""


class SaveSettingsPortProbeTests(unittest.TestCase):
    def _api(self, old_ctl=9090, running_port=9090, mixed_port=7890):
        store = FakeStore({"mixed_port": mixed_port, "controller_port": old_ctl})
        core = PortTrackingCore(store, running_port)
        api = app.Api.__new__(app.Api)
        api._store = store
        api._core = core
        return api, store, core

    def test_running_probe_uses_pre_change_controller_port(self):
        api, store, core = self._api()
        with mock.patch.object(app, "is_system_proxy_on", return_value=False):
            result = api.save_settings(7890, 9091)
        self.assertTrue(result["ok"], result)
        self.assertEqual(core.probed, [9090])
        self.assertEqual(core.stopped, 1)
        self.assertEqual(core.started, 1)
        self.assertEqual(store.data["controller_port"], 9091)

    def test_new_controller_port_alone_does_not_count_as_running(self):
        api, store, core = self._api(old_ctl=9090, running_port=9091)
        with mock.patch.object(app, "is_system_proxy_on", return_value=False):
            result = api.save_settings(7890, 9091)
        self.assertTrue(result["ok"], result)
        self.assertEqual(core.probed, [9090])
        self.assertEqual(core.stopped, 0)
        self.assertEqual(core.started, 0)


class CoreStartLifecycleTests(unittest.TestCase):
    def test_start_stops_previous_process_before_spawning(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "logs").mkdir()
            events = []

            old_proc = mock.Mock(pid=111)
            old_proc.poll.return_value = None
            old_proc.terminate.side_effect = lambda: events.append("terminate")
            old_proc.wait.return_value = 0
            new_proc = mock.Mock(pid=222)
            new_proc.poll.return_value = None

            def spawn(*_args, **_kwargs):
                events.append("spawn")
                return new_proc

            store = FakeStore({"controller_port": 9090, "mixed_port": 7890})
            profiles = mock.Mock()
            profiles.build_runtime.return_value = root / "runtime.yaml"
            core = app.Core(store, profiles)
            core.proc = old_proc
            core._wd_running = True

            with mock.patch.object(app, "data_dir", return_value=root), \
                 mock.patch.object(app, "core_binary", return_value=root / "mihomo.exe"), \
                 mock.patch.object(app, "ensure_geo_files"), \
                 mock.patch.object(app, "rotate_core_log"), \
                 mock.patch.object(app, "app_log"), \
                 mock.patch.object(app.time, "sleep"), \
                 mock.patch.object(app.subprocess, "Popen", side_effect=spawn), \
                 mock.patch.object(app.Core, "is_up", side_effect=[False, True]):
                ok, message = core.start()
            if core.logf is not None:
                core.logf.close()
            self.assertTrue(ok, message)
            self.assertEqual(events, ["terminate", "spawn"])
            self.assertEqual(old_proc.terminate.call_count, 1)
            self.assertIs(core.proc, new_proc)


if __name__ == "__main__":
    unittest.main()
