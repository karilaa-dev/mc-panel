import json
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch

import check_local_deployment as deploy


class DeploymentProbeTests(unittest.TestCase):
    def test_fresh_plan_uses_available_port_and_handles_collision(self):
        with tempfile.TemporaryDirectory() as work, socket.socket() as occupied:
            path = Path(work)
            occupied.bind(("0.0.0.0", 0))
            preferred = occupied.getsockname()[1]
            prefix = "./mcpanel.sh install --source local --listen-address 0.0.0.0 --port "
            fallback = deploy.plan(path, path, preferred)
            self.assertTrue(fallback.startswith(prefix))
            self.assertNotEqual(fallback, prefix + str(preferred))
            occupied.close()
            self.assertEqual(deploy.plan(path, path, preferred), prefix + str(preferred))

    def test_existing_config_and_installation_are_preserved(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work)
            env = path / "mcpanel.env"
            env.write_text("ASPNETCORE_URLS=http://127.0.0.1:9000\n")
            with self.assertRaises(ValueError):
                deploy.plan(path, path)
            with socket.socket() as occupied:
                occupied.bind(("0.0.0.0", 0))
                env.write_text(f"ASPNETCORE_URLS=http://0.0.0.0:{occupied.getsockname()[1]}\n")
                with self.assertRaises(OSError):
                    deploy.plan(path, path)
            self.assertEqual(deploy.plan(path, path), "./mcpanel.sh install --source local")
            env.write_text("ASPNETCORE_URLS=http://127.0.0.1:9000\n")
            (path / "McPanel.Api").touch()
            self.assertEqual(deploy.plan(path, path), "./mcpanel.sh update --source local")
            self.assertEqual(env.read_text(), "ASPNETCORE_URLS=http://127.0.0.1:9000\n")

    listeners = 'LISTEN 0 512 0.0.0.0:6050 0.0.0.0:* users:(("McPanel.Api",pid=123,fd=42))'

    def test_only_the_panel_wildcard_listener_qualifies(self):
        self.assertEqual(deploy.panel_port("123", self.listeners), 6050)
        for listeners in (self.listeners.replace("0.0.0.0:6050", "127.0.0.1:6050"),
                          self.listeners.replace("pid=123,", "pid=1234,")):
            with self.subTest(listeners=listeners), self.assertRaises(ValueError):
                deploy.panel_port("123", listeners)

    def verify(self, address="192.168.1.2", origin=None, status="ready", auth=None):
        interfaces = [{"addr_info": [{"local": "192.168.1.2"}, {"local": "10.0.1.2"}]}]
        with patch.object(deploy, "output", side_effect=[json.dumps(interfaces), "123", self.listeners]), \
             patch.object(deploy.subprocess, "run") as run, \
             patch.object(deploy, "read_json", side_effect=[
                 {"status": status}, {"setupRequired": False} if auth is None else auth,
             ]) as get:
            result = deploy.verify(address, origin)
        expected = ["mcpanel.service", "mcpanel-runtime.service"] if origin else ["status"]
        self.assertEqual([c.args[0][-1] for c in run.call_args_list], expected)
        return result, get.call_args_list

    def test_http_and_private_https(self):
        origin, calls = self.verify()
        self.assertEqual(origin, "http://192.168.1.2:6050/")
        self.assertEqual(calls[0].args, (origin + "health/ready",))
        origin, calls = self.verify("10.0.1.2", "https://panel.home.arpa")
        self.assertEqual(origin, "https://panel.home.arpa/")
        self.assertEqual(calls[0].args, ("http://10.0.1.2:6050/health/ready", "--header", "Host: panel.home.arpa"))
        self.assertEqual(calls[1].args, (origin + "api/v1/auth/status", "--resolve", "panel.home.arpa:443:10.0.1.2"))

    def test_rejects_wrong_lan_address_failed_readiness_and_unrelated_site(self):
        for args in ({"address": "127.0.0.1"}, {"address": "192.168.1.3"}, {"status": "unavailable"}, {"auth": {}},
                     {"origin": "https://localhost"}, {"origin": "https://127.0.0.1"}):
            with self.subTest(args=args), self.assertRaises(ValueError):
                self.verify(**args)
