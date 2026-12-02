# server/test_catalog_assets.py
# 技能配套资产独立存储测试（不依赖 PostgreSQL）
import sys, os
sys.path.insert(0, os.path.dirname(__file__))
import unittest
import tempfile
import shutil
from pathlib import Path

import catalog_assets


class TestCatalogAssets(unittest.TestCase):
    def setUp(self):
        """每个测试用临时目录。"""
        self.temp_dir = tempfile.mkdtemp()
        # 覆盖模块全局 _ASSET_STORE 指向测试目录
        catalog_assets._ASSET_STORE = Path(self.temp_dir)
    
    def tearDown(self):
        """清理测试目录。"""
        if os.path.exists(self.temp_dir):
            shutil.rmtree(self.temp_dir)
    
    def test_offload_and_load_text_file(self):
        """卸载文本文件，再加载回来。"""
        files = [
            {"path": "README.md", "content": "# Hello\n测试内容"},
            {"path": "docs/guide.txt", "content": "user guide"},
        ]
        manifest = catalog_assets.offload_skill_assets("test-skill-1", files)
        
        self.assertEqual(len(manifest), 2)
        self.assertEqual(manifest[0]["path"], "README.md")
        self.assertGreater(manifest[0]["size"], 0)
        self.assertTrue(manifest[0]["sha256"])
        
        # 加载回来
        content = catalog_assets.load_skill_asset("test-skill-1", "README.md")
        self.assertIsNotNone(content)
        self.assertEqual(content.decode("utf-8"), "# Hello\n测试内容")
        
        content2 = catalog_assets.load_skill_asset("test-skill-1", "docs/guide.txt")
        self.assertIsNotNone(content2)
        self.assertEqual(content2.decode("utf-8"), "user guide")
    
    def test_offload_base64_file(self):
        """卸载 Base64 编码的二进制文件。"""
        import base64
        binary = b"\x89PNG\r\n\x1a\n\x00\x00\x00fake"
        files = [
            {"path": "icon.png", "content": base64.b64encode(binary).decode("ascii"), "encoding": "base64"},
        ]
        manifest = catalog_assets.offload_skill_assets("test-skill-2", files)
        
        self.assertEqual(len(manifest), 1)
        self.assertEqual(manifest[0]["path"], "icon.png")
        self.assertEqual(manifest[0]["size"], len(binary))
        
        loaded = catalog_assets.load_skill_asset("test-skill-2", "icon.png")
        self.assertEqual(loaded, binary)
    
    def test_manifest_only_preserved(self):
        """已经是清单格式（无 content）的条目保留不变。"""
        manifest_input = [
            {"path": "data.json", "size": 123, "sha256": "abc123"},
        ]
        result = catalog_assets.offload_skill_assets("test-skill-3", manifest_input)
        
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["path"], "data.json")
        self.assertEqual(result[0]["size"], 123)
        self.assertEqual(result[0]["sha256"], "abc123")
    
    def test_hydrate_manifest(self):
        """把清单格式补齐 content（用于客户端纳管）。"""
        # 先卸载
        files = [
            {"path": "setup.sh", "content": "#!/bin/bash\necho ok"},
        ]
        manifest = catalog_assets.offload_skill_assets("test-skill-4", files)
        
        # 补齐
        hydrated = catalog_assets.hydrate_skill_files("test-skill-4", manifest)
        
        self.assertEqual(len(hydrated), 1)
        self.assertEqual(hydrated[0]["path"], "setup.sh")
        self.assertIn("content", hydrated[0])
        self.assertEqual(hydrated[0]["content"], "#!/bin/bash\necho ok")
        self.assertNotIn("encoding", hydrated[0])  # 文本不带 encoding
    
    def test_hydrate_binary_manifest(self):
        """补齐二进制文件清单，返回 base64 编码。"""
        import base64
        binary = b"\x00\x01\x02\xff"
        files = [
            {"path": "data.bin", "content": base64.b64encode(binary).decode("ascii"), "encoding": "base64"},
        ]
        manifest = catalog_assets.offload_skill_assets("test-skill-5", files)
        
        hydrated = catalog_assets.hydrate_skill_files("test-skill-5", manifest)
        
        self.assertEqual(len(hydrated), 1)
        self.assertEqual(hydrated[0]["path"], "data.bin")
        self.assertEqual(hydrated[0]["encoding"], "base64")
        self.assertEqual(base64.b64decode(hydrated[0]["content"]), binary)
    
    def test_prepare_catalog_offloads_skills(self):
        """prepare_catalog_for_publish 自动卸载 skills 的 metadata.files。"""
        doc = {
            "version": 1,
            "mcp": [],
            "prompts": [],
            "skills": [
                {
                    "catalog_id": "my-skill",
                    "name": "my-skill",
                    "content": "# Skill\n",
                    "metadata": {
                        "files": [
                            {"path": "helper.py", "content": "def foo(): pass"},
                        ],
                    },
                },
            ],
            "assistants": [],
        }
        
        prepared = catalog_assets.prepare_catalog_for_publish(doc)
        
        # 技能 metadata.files 应该只剩清单
        skill = prepared["skills"][0]
        files = skill["metadata"]["files"]
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0]["path"], "helper.py")
        self.assertNotIn("content", files[0])
        self.assertIn("sha256", files[0])
        self.assertIn("size", files[0])
    
    def test_catalog_item_for_install_hydrates(self):
        """纳管时返回完整条目（补齐 content）。"""
        # 先准备一个清单格式的条目
        files_full = [
            {"path": "util.js", "content": "export const x = 1;"},
        ]
        manifest = catalog_assets.offload_skill_assets("install-test", files_full)
        
        item = {
            "catalog_id": "install-test",
            "type": "skill",
            "name": "install-test",
            "content": "# Test\n",
            "metadata": {
                "files": manifest,
            },
        }
        
        # 纳管
        result = catalog_assets.catalog_item_for_install(item)
        
        # 应该补齐了 content
        files = result["metadata"]["files"]
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0]["path"], "util.js")
        self.assertIn("content", files[0])
        self.assertEqual(files[0]["content"], "export const x = 1;")
    
    def test_load_nonexistent_asset(self):
        """加载不存在的资产返回 None。"""
        result = catalog_assets.load_skill_asset("no-such-skill", "no-file.txt")
        self.assertIsNone(result)
    
    def test_invalid_catalog_id_rejected(self):
        """非法 catalog_id 拒绝。"""
        with self.assertRaises(ValueError):
            catalog_assets.offload_skill_assets("../etc/passwd", [{"path": "x", "content": "y"}])
        
        with self.assertRaises(ValueError):
            catalog_assets.offload_skill_assets("", [{"path": "x", "content": "y"}])
    
    def test_empty_files_list(self):
        """空文件列表返回空清单。"""
        result = catalog_assets.offload_skill_assets("empty-skill", [])
        self.assertEqual(result, [])
        
        result2 = catalog_assets.offload_skill_assets("empty-skill", None)
        self.assertEqual(result2, [])
    
    def test_multiple_skills_isolated(self):
        """不同技能的资产隔离存储。"""
        files_a = [{"path": "README.md", "content": "Skill A"}]
        files_b = [{"path": "README.md", "content": "Skill B"}]
        
        catalog_assets.offload_skill_assets("skill-a", files_a)
        catalog_assets.offload_skill_assets("skill-b", files_b)
        
        content_a = catalog_assets.load_skill_asset("skill-a", "README.md")
        content_b = catalog_assets.load_skill_asset("skill-b", "README.md")
        
        self.assertEqual(content_a.decode("utf-8"), "Skill A")
        self.assertEqual(content_b.decode("utf-8"), "Skill B")


if __name__ == "__main__":
    unittest.main()
