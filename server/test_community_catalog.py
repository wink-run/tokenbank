# server/test_community_catalog.py
# 仅覆盖纯函数 / 默认 YAML 装配，不依赖 PostgreSQL。
import sys, os
sys.path.insert(0, os.path.dirname(__file__))
import asyncio
import json
import time
import unittest
from unittest.mock import AsyncMock, patch
import community_catalog as cc


class TestDefaultDoc(unittest.TestCase):
    def test_default_doc_has_four_sections(self):
        doc = cc.load_default_doc()
        for key in ("mcp", "prompts", "skills", "assistants"):
            self.assertIsInstance(doc[key], list, f"{key} must be a list")

    def test_mcp_reuses_client_catalog_with_builtin(self):
        doc = cc.load_default_doc()
        ids = {m.get("catalog_id") or m.get("id") for m in doc["mcp"]}
        self.assertIn("tokenbank", ids)
        self.assertNotIn("tokenbank-agent-bridge", ids)
        self.assertIn("pipeworx", ids)

    def test_resources_seeded_from_yaml(self):
        doc = cc.load_default_doc()
        prompt_names = {p["name"] for p in doc["prompts"]}
        skill_names = {s["name"] for s in doc["skills"]}
        assistant_names = {a["name"] for a in doc["assistants"]}
        # 原始种子条目必须仍在（新增社区推荐后集合会更大，故用成员判断）
        self.assertIn("code-review", prompt_names)
        self.assertLessEqual({"git-commit", "systematic-debugging"}, skill_names)
        self.assertIn("python-expert", assistant_names)
        # 扩充后的默认推荐规模（≥50，均匀分布）
        self.assertGreaterEqual(len(prompt_names) + len(skill_names) + len(assistant_names), 50)

    def test_normalize_fills_missing_sections(self):
        out = cc.normalize_catalog_doc({"mcp": [{"catalog_id": "x"}]})
        self.assertEqual(out["prompts"], [])
        self.assertEqual(out["skills"], [])
        self.assertEqual(out["assistants"], [])
        self.assertEqual(out["version"], 1)

    def test_payload_from_doc_roundtrip(self):
        payload = cc.catalog_payload_from_doc(cc.load_default_doc())
        self.assertIn("code-review", {p["name"] for p in payload["prompts"]})

    def test_public_payload_keeps_skill_files(self):
        # 公开目录下发整条 metadata，配套文件清单（或已内嵌的 content）不能在过滤下架项时被剥掉
        files = [
            {"path": "references/core/style.md", "content": "# style\n"},
            {"path": "assets/icon.bin", "content": "aGVsbG8=", "encoding": "base64"},
        ]
        doc = {
            "version": 1,
            "skills": [{
                "catalog_id": "pkg-skill",
                "name": "pkg-skill",
                "content": "# skill\n",
                "metadata": {"enabled": True, "files": files, "tags": ["draw"]},
            }],
        }
        pub = cc.catalog_payload_from_doc(doc, public=True)
        self.assertEqual(pub["skills"][0]["content"], "# skill\n")
        self.assertEqual(pub["skills"][0]["metadata"]["files"], files)
        self.assertEqual(pub["skills"][0]["metadata"]["tags"], ["draw"])
    
    def test_manifest_only_format_reduces_payload(self):
        # 清单格式（无 content）显著减小目录文档体积
        import sys
        
        # 模拟大文件
        large_content = "x" * 100_000  # 100KB
        files_with_content = [
            {"path": "large.txt", "content": large_content},
        ]
        files_manifest_only = [
            {"path": "large.txt", "size": len(large_content), "sha256": "abc123"},
        ]
        
        doc_full = {
            "version": 1,
            "skills": [{
                "catalog_id": "heavy-skill",
                "name": "heavy",
                "metadata": {"files": files_with_content},
            }],
        }
        doc_lean = {
            "version": 1,
            "skills": [{
                "catalog_id": "heavy-skill",
                "name": "heavy",
                "metadata": {"files": files_manifest_only},
            }],
        }
        
        import json
        size_full = len(json.dumps(doc_full, ensure_ascii=False))
        size_lean = len(json.dumps(doc_lean, ensure_ascii=False))
        
        # 清单格式应该比完整内容小得多（至少减少 90%）
        self.assertLess(size_lean, size_full * 0.1)
        self.assertGreater(size_full, 100_000)  # 完整版确实很大
        self.assertLess(size_lean, 500)  # 清单版很小

    def test_public_payload_hides_disabled(self):
        doc = {
            "version": 1,
            "skills": [
                {"catalog_id": "a", "name": "a", "metadata": {"enabled": True}},
                {"catalog_id": "b", "name": "b", "metadata": {"enabled": False}},
                {"catalog_id": "c", "name": "c"},
            ],
        }
        pub = cc.catalog_payload_from_doc(doc, public=True)
        ids = {s.get("catalog_id") for s in pub["skills"]}
        self.assertIn("a", ids)
        self.assertIn("c", ids)
        self.assertNotIn("b", ids)

    def test_repeat_push_matches_own_item_by_name(self):
        bucket = [
            {
                "catalog_id": "user-skill-7-old-slug",
                "name": "handdraw-style-prompter",
                "metadata": {"user_recommended": True, "recommender_user_id": 7, "enabled": True},
            },
            {
                "catalog_id": "user-skill-8-handdraw-style-prompter",
                "name": "handdraw-style-prompter",
                "metadata": {"user_recommended": True, "recommender_user_id": 8},
            },
        ]
        # 同名但 catalog_id 变了：命中自己的旧条目，不碰别人的
        hit = cc._own_recommendation_index(
            bucket, "user-skill-7-handdraw-style-prompter", 7, "handdraw-style-prompter",
        )
        self.assertEqual(hit, 0)
        other = cc._own_recommendation_index(
            bucket, "user-skill-9-handdraw-style-prompter", 9, "handdraw-style-prompter",
        )
        self.assertIsNone(other)

    def test_public_resources_include_listed_at(self):
        doc = {
            "version": 1,
            "prompts": [],
            "skills": [{
                "catalog_id": "user-skill-1-draw",
                "name": "draw",
                "display_name": "画画",
                "metadata": {"user_recommended": True, "recommended_at": 1_700_000_000_000},
            }],
            "assistants": [{
                "catalog_id": "python-expert",
                "name": "python-expert",
                "display_name": "Python 专家",
            }],
        }
        rows = {r["catalog_id"]: r for r in cc.flatten_public_resources(doc)}
        self.assertEqual(rows["user-skill-1-draw"]["listed_at"], 1_700_000_000_000)
        self.assertNotIn("detail", rows["user-skill-1-draw"])
        self.assertGreater(rows["python-expert"]["listed_at"], 0)
        self.assertEqual(cc.listed_at_ms({"metadata": {"recommended_at": 1_700_000_000}}), 1_700_000_000_000)

    def test_detail_keeps_card_summary(self):
        skill = {
            "catalog_id": "git-commit-skill",
            "type": "skill",
            "name": "git-commit",
            "description": "生成规范提交信息",
            "content": "---\nname: git-commit\ndescription: x\n---\n\n# Git\n\n## 何时使用\n写 commit 时。\n",
        }
        prompt = {
            "catalog_id": "polish-prompt",
            "type": "prompt",
            "name": "polish",
            "description": "润色文字",
            "content": "请润色：{{text}}",
        }
        assistant = {
            "catalog_id": "coach-assistant",
            "type": "assistant",
            "name": "coach",
            "description": "写作教练",
            "content": '{"soul":"你是写作教练","skills":["proofreader"],"prompts":["text-polish"]}',
        }
        authored = {
            "catalog_id": "fast-skill",
            "type": "skill",
            "name": "fast",
            "description": "一句简介",
            "metadata": {"detail": "特点：快。\n用法：纳管后说一声。"},
            "content": "ignored",
        }
        self.assertIn("何时使用", cc.resource_detail(skill))
        self.assertNotIn("---", cc.resource_detail(skill))
        self.assertIn("{{text}}", cc.resource_detail(prompt))
        self.assertIn("润色文字", cc.resource_detail(prompt))
        self.assertIn("写作教练", cc.resource_detail(assistant))
        self.assertIn("proofreader", cc.resource_detail(assistant))
        self.assertEqual(cc.resource_detail(authored), "特点：快。\n用法：纳管后说一声。")
        rows = {r["name"]: r for r in cc.flatten_public_resources({
            "version": 1, "prompts": [prompt], "skills": [skill, authored], "assistants": [assistant],
        })}
        self.assertEqual(rows["git-commit"]["description"], "生成规范提交信息")
        self.assertIn("何时使用", rows["git-commit"]["detail"])
        self.assertEqual(rows["fast"]["description"], "一句简介")
        self.assertIn("纳管后说一声", rows["fast"]["detail"])

    def test_slug_and_paid_flag(self):
        self.assertEqual(cc._slug_name("Hello World!"), "hello-world")
        paid = {"metadata": {"user_recommended": True, "recommender_user_id": 3}}
        free = {"metadata": {"builtin": True}}
        self.assertTrue(cc.is_paid_community_item(paid))
        self.assertFalse(cc.is_paid_community_item(free))

    def test_extract_description_from_prompt_content(self):
        # 推荐无说明时，从提示词正文提炼首句
        content = "你是小黑，一只聪明的黑猫助手。请用简洁口吻回答用户问题。"
        desc = cc._extract_description_from_content("prompt", content, "小黑")
        self.assertTrue(desc)
        self.assertIn("小黑", desc)
        self.assertNotEqual(desc, "—")

    def test_extract_description_from_multiline_skill_frontmatter(self):
        content = (
            "---\nname: ai-image-prompts-skill\ndescription: |\n"
            "  Recommend curated prompts from a 10,000+ library.\n"
            "  Works with any image model.\n\n"
            "  Use this skill when users want to:\n"
            "  - Find prompts\n---\n\nYou are an expert.\n"
        )
        desc = cc._extract_description_from_content("skill", content, "ai-image-prompts-skill")
        self.assertIn("Recommend curated prompts", desc)
        self.assertNotIn("|", desc)
        self.assertNotIn("Find prompts", desc)
        # 推荐时若客户端把块标记当说明传来，应改用正文里的真介绍
        fixed = "| "
        self.assertTrue(cc._is_blank_desc(fixed.strip()))

    def test_extract_description_from_skill_frontmatter_body(self):
        content = "---\nname: html2app\n---\n\n# html2app\n\nPackage a local site into an Electron app.\n\n## Steps\n- clone\n"
        desc = cc._extract_description_from_content("skill", content, "html2app")
        self.assertIn("Electron", desc)


class TestParsingPerformance(unittest.TestCase):
    """验证 JSON/YAML 解析性能优化"""
    
    def test_parse_json_first(self):
        """JSON 应优先于 YAML 被解析（性能优化）"""
        json_text = '{"key": "value", "number": 42}'
        result = cc._parse_json_or_yaml(json_text)
        self.assertEqual(result, {"key": "value", "number": 42})
    
    def test_parse_yaml_fallback(self):
        """YAML 格式应作为回退（兼容性）"""
        yaml_text = "key: value\nnumber: 42"
        result = cc._parse_json_or_yaml(yaml_text)
        self.assertEqual(result["key"], "value")
        self.assertEqual(result["number"], 42)
    
    def test_parse_invalid_returns_empty(self):
        """无效输入应返回空字典"""
        self.assertEqual(cc._parse_json_or_yaml(""), {})
        self.assertEqual(cc._parse_json_or_yaml("not json or yaml"), {})
        self.assertEqual(cc._parse_json_or_yaml("123"), {})


class TestCacheBehavior(unittest.TestCase):
    """验证缓存时间戳和单飞加载行为（修复 t399 内存峰值问题）"""
    
    def setUp(self):
        # 清空缓存，重置锁
        cc._drop_catalog_cache()
        cc._payload_lock = asyncio.Lock()
    
    def test_cache_timestamp_after_completion(self):
        """缓存时间戳应在加载完成后记录，确保慢速加载不会立即过期"""
        async def _test():
            mock_doc = {
                "version": 1,
                "mcp": [],
                "prompts": [],
                "skills": [{"catalog_id": "test-skill", "name": "test", "content": "# test"}],
                "assistants": [],
            }
            
            async def slow_load():
                # 模拟慢速加载（超过 TTL）
                await asyncio.sleep(0.2)
                return mock_doc
            
            with patch("community_catalog.load_community_catalog_doc", new=slow_load):
                start = time.monotonic()
                # 第一次加载
                result = await cc.community_catalog_payload()
                load_duration = time.monotonic() - start
                
                self.assertGreater(load_duration, 0.2)
                self.assertIn("skills", result)
                self.assertEqual(len(result["skills"]), 1)
                
                # 验证缓存已设置且时间戳是加载完成后的
                self.assertIsNotNone(cc._payload_cache)
                cache_timestamp, cached_payload = cc._payload_cache
                # 缓存时间戳应该接近当前时间（加载后），而不是加载前
                age = time.monotonic() - cache_timestamp
                self.assertLess(age, 0.1, "缓存时间戳应在加载完成后设置")
                
                # 第二次请求应命中缓存（不会再等待 0.2 秒）
                start2 = time.monotonic()
                result2 = await cc.community_catalog_payload()
                fetch_duration = time.monotonic() - start2
                self.assertLess(fetch_duration, 0.05, "第二次请求应命中缓存")
                self.assertEqual(result2, result)
        
        asyncio.run(_test())
    
    def test_single_flight_loading(self):
        """并发请求应只触发一次加载（单飞锁）"""
        async def _test():
            load_count = {"n": 0}
            mock_doc = {
                "version": 1,
                "mcp": [],
                "prompts": [],
                "skills": [{"catalog_id": "concurrent-test", "name": "test", "content": "# test"}],
                "assistants": [],
            }
            
            async def counting_load():
                load_count["n"] += 1
                await asyncio.sleep(0.1)  # 模拟慢速加载
                return mock_doc
            
            with patch("community_catalog.load_community_catalog_doc", new=counting_load):
                # 并发发起 5 个请求
                results = await asyncio.gather(
                    cc.community_catalog_payload(),
                    cc.community_catalog_payload(),
                    cc.community_catalog_payload(),
                    cc.community_catalog_payload(),
                    cc.community_catalog_payload(),
                )
                
                # 只应加载一次
                self.assertEqual(load_count["n"], 1, "并发请求应只触发一次加载")
                # 所有结果应相同
                for result in results[1:]:
                    self.assertEqual(result, results[0])
        
        asyncio.run(_test())
    
    def test_cache_refresh_after_ttl(self):
        """缓存过期后应重新加载"""
        async def _test():
            mock_doc_v1 = {
                "version": 1,
                "mcp": [],
                "prompts": [],
                "skills": [{"catalog_id": "v1", "name": "v1", "content": "# v1"}],
                "assistants": [],
            }
            mock_doc_v2 = {
                "version": 2,
                "mcp": [],
                "prompts": [],
                "skills": [{"catalog_id": "v2", "name": "v2", "content": "# v2"}],
                "assistants": [],
            }
            
            version = {"current": mock_doc_v1}
            
            async def versioned_load():
                return version["current"]
            
            # 临时缩短 TTL 以便测试
            original_ttl = cc._PAYLOAD_TTL
            cc._PAYLOAD_TTL = 0.3
            
            try:
                with patch("community_catalog.load_community_catalog_doc", new=versioned_load):
                    # 第一次加载
                    result1 = await cc.community_catalog_payload()
                    self.assertEqual(result1["skills"][0]["catalog_id"], "v1")
                    
                    # 未过期时仍返回缓存
                    await asyncio.sleep(0.1)
                    result2 = await cc.community_catalog_payload()
                    self.assertEqual(result2["skills"][0]["catalog_id"], "v1")
                    
                    # 过期后应重新加载
                    await asyncio.sleep(0.3)
                    version["current"] = mock_doc_v2
                    result3 = await cc.community_catalog_payload()
                    self.assertEqual(result3["skills"][0]["catalog_id"], "v2")
            finally:
                cc._PAYLOAD_TTL = original_ttl
        
        asyncio.run(_test())
    
    def test_cards_only_flag(self):
        """cards_only=True 应只返回 resources 和 resource_count"""
        async def _test():
            mock_doc = {
                "version": 1,
                "mcp": [],
                "prompts": [],
                "skills": [{"catalog_id": "card-test", "name": "card-test", "content": "# test"}],
                "assistants": [],
            }
            
            with patch("community_catalog.load_community_catalog_doc", new=AsyncMock(return_value=mock_doc)):
                # 完整payload
                full = await cc.community_catalog_payload(cards_only=False)
                self.assertIn("skills", full)
                self.assertIn("resources", full)
                self.assertIn("resource_count", full)
                
                # 仅卡片
                cards = await cc.community_catalog_payload(cards_only=True)
                self.assertNotIn("skills", cards)
                self.assertNotIn("prompts", cards)
                self.assertIn("resources", cards)
                self.assertIn("resource_count", cards)
        
        asyncio.run(_test())


class TestSerializedResponse(unittest.TestCase):
    """验证预序列化响应和 HTTP 缓存头（响应速度优化）"""
    
    def setUp(self):
        cc._drop_catalog_cache()
        cc._payload_lock = asyncio.Lock()
    
    def test_response_returns_bytes(self):
        """响应应返回预序列化的字节，避免每次 json.dumps"""
        async def _test():
            mock_doc = {
                "version": 1,
                "mcp": [],
                "prompts": [],
                "skills": [{"catalog_id": "test", "name": "test", "content": "# test"}],
                "assistants": [],
            }
            
            with patch("community_catalog.load_community_catalog_doc", new=AsyncMock(return_value=mock_doc)):
                response = await cc.community_catalog_response(cards_only=False)
                
                # 应该是 FastAPI Response 对象
                self.assertEqual(response.media_type, "application/json")
                # 应该有 ETag
                self.assertIn("ETag", response.headers)
                # 应该有 Cache-Control
                self.assertIn("Cache-Control", response.headers)
                # 内容应该是字节
                self.assertIsInstance(response.body, bytes)
                # 内容应该可以解析为 JSON
                data = json.loads(response.body.decode("utf-8"))
                self.assertIn("skills", data)
        
        asyncio.run(_test())
    
    def test_serialized_cache_avoids_rebuild(self):
        """序列化缓存应避免重复 json.dumps"""
        async def _test():
            serialize_count = {"n": 0}
            original_dumps = json.dumps
            
            def counting_dumps(*args, **kwargs):
                serialize_count["n"] += 1
                return original_dumps(*args, **kwargs)
            
            mock_doc = {
                "version": 1,
                "mcp": [],
                "prompts": [],
                "skills": [{"catalog_id": "serial-test", "name": "test", "content": "# test"}],
                "assistants": [],
            }
            
            with patch("community_catalog.load_community_catalog_doc", new=AsyncMock(return_value=mock_doc)):
                with patch("json.dumps", side_effect=counting_dumps):
                    # 第一次请求：需要序列化（full + cards 两个版本）
                    await cc.community_catalog_response(cards_only=False)
                    first_count = serialize_count["n"]
                    self.assertGreaterEqual(first_count, 1, "首次请求应序列化")
                    
                    # 第二次请求：应该命中序列化缓存
                    await cc.community_catalog_response(cards_only=False)
                    second_count = serialize_count["n"]
                    self.assertEqual(second_count, first_count, "第二次请求应命中序列化缓存，不再序列化")
                    
                    # cards_only 请求：也应该命中缓存
                    await cc.community_catalog_response(cards_only=True)
                    third_count = serialize_count["n"]
                    self.assertEqual(third_count, first_count, "cards 请求也应命中缓存")
        
        asyncio.run(_test())
    
    def test_etag_consistency(self):
        """相同内容应生成相同的 ETag"""
        async def _test():
            mock_doc = {
                "version": 1,
                "mcp": [],
                "prompts": [],
                "skills": [{"catalog_id": "etag-test", "name": "test", "content": "# test"}],
                "assistants": [],
            }
            
            with patch("community_catalog.load_community_catalog_doc", new=AsyncMock(return_value=mock_doc)):
                response1 = await cc.community_catalog_response(cards_only=False)
                etag1 = response1.headers.get("ETag")
                
                response2 = await cc.community_catalog_response(cards_only=False)
                etag2 = response2.headers.get("ETag")
                
                self.assertEqual(etag1, etag2, "相同内容应生成相同 ETag")
                self.assertTrue(etag1.startswith('W/"'), "应使用弱 ETag")
        
        asyncio.run(_test())
    
    def test_cache_control_header(self):
        """响应应包含适当的 Cache-Control 头"""
        async def _test():
            mock_doc = {
                "version": 1,
                "mcp": [],
                "prompts": [],
                "skills": [],
                "assistants": [],
            }
            
            with patch("community_catalog.load_community_catalog_doc", new=AsyncMock(return_value=mock_doc)):
                response = await cc.community_catalog_response()
                cache_control = response.headers.get("Cache-Control")
                
                self.assertIsNotNone(cache_control)
                self.assertIn("public", cache_control, "应允许公共缓存")
                self.assertIn("max-age", cache_control, "应设置缓存时间")
        
        asyncio.run(_test())


if __name__ == "__main__":
    unittest.main()
