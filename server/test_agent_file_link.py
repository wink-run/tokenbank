"""本机成品换公网下载地址（/api/agent-files/link）：给不在那台电脑上的接口调用方。"""

import base64
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

import agent_artifacts
import server

KEY = "agent-media/hire/abcdefghijklmnopqrstuvwx/a.png"


class AgentFileLinkTest(unittest.TestCase):
    def setUp(self):
        server.app.dependency_overrides[server.auth_api_key_or_jwt] = lambda: 7
        self.client = TestClient(server.app)

    def tearDown(self):
        server.app.dependency_overrides.clear()

    def test_cos_key_becomes_presigned_link(self):
        with mock.patch("hire_files.cos_media.object_size", return_value=3), \
                mock.patch("hire_files.cos_media.presign_get", return_value="https://cos.example/a.png?sign=1"):
            r = self.client.post("/api/agent-files/link", json={"cos_key": KEY, "name": "画.png", "mime": "image/png"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["url"], "https://cos.example/a.png?sign=1")
        self.assertEqual(r.json()["name"], "画.png")

    def test_bad_key_rejected(self):
        r = self.client.post("/api/agent-files/link", json={"cos_key": "../../etc/passwd"})
        self.assertEqual(r.status_code, 400)

    def test_inline_content_lands_on_media_agent(self):
        tmp = Path(tempfile.mkdtemp())
        real = agent_artifacts.publish_agent_artifacts

        def publish(task, raw):
            return real(task, raw, media_dir=tmp, origin="https://tb.example")

        data = "data:image/png;base64," + base64.b64encode(b"png").decode()
        with mock.patch("agent_artifacts.publish_agent_artifacts", side_effect=publish):
            r = self.client.post("/api/agent-files/link", json={"data_url": data, "name": "画.png", "mime": "image/png"})
        self.assertEqual(r.status_code, 200, r.text)
        url = r.json()["url"]
        self.assertRegex(url, r"^https://tb\.example/media/agent/out-7-[A-Za-z0-9_-]+/png$|^https://tb\.example/media/agent/out-7-[A-Za-z0-9_-]+/[^/]+\.png$")
        task, name = url.split("/media/agent/")[1].split("/")
        self.assertEqual((tmp / task / name).read_bytes(), b"png")

    def test_needs_something_to_link(self):
        r = self.client.post("/api/agent-files/link", json={"name": "x"})
        self.assertEqual(r.status_code, 400)


if __name__ == "__main__":
    unittest.main()
