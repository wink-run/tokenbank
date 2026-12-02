#!/usr/bin/env python3
"""社区目录响应性能基准测试

测量优化前后的性能差异：
1. JSON 解析速度（json.loads vs yaml.safe_load）
2. 重复请求的序列化开销
3. 缓存命中时的响应时间
"""

import asyncio
import json
import time
from unittest.mock import AsyncMock, patch

import sys
import os
sys.path.insert(0, os.path.dirname(__file__))

import community_catalog as cc


def benchmark_json_parsing():
    """对比 JSON 和 YAML 解析大文档的速度"""
    # 模拟 ~10 MB JSON 文档
    large_doc = {
        "version": 1,
        "mcp": [],
        "prompts": [],
        "skills": [
            {
                "catalog_id": f"skill-{i}",
                "name": f"skill-{i}",
                "content": "# Skill\n\n" + ("Some content. " * 100),
                "metadata": {"tags": ["test"], "enabled": True},
            }
            for i in range(500)
        ],
        "assistants": [],
    }
    json_text = json.dumps(large_doc, ensure_ascii=False)
    
    print(f"文档大小: {len(json_text) / 1024 / 1024:.2f} MB")
    
    # 测试 json.loads（优化后的首选）
    start = time.perf_counter()
    for _ in range(10):
        json.loads(json_text)
    json_time = (time.perf_counter() - start) / 10
    print(f"json.loads 平均耗时: {json_time * 1000:.2f} ms")
    
    # 测试 yaml.safe_load（优化前的首选）
    import yaml
    start = time.perf_counter()
    for _ in range(10):
        yaml.safe_load(json_text)
    yaml_time = (time.perf_counter() - start) / 10
    print(f"yaml.safe_load 平均耗时: {yaml_time * 1000:.2f} ms")
    
    speedup = yaml_time / json_time
    print(f"加速比: {speedup:.2f}x\n")


async def benchmark_response_serialization():
    """对比缓存 dict 和缓存序列化字节的性能"""
    mock_doc = {
        "version": 1,
        "mcp": [],
        "prompts": [],
        "skills": [
            {
                "catalog_id": f"bench-skill-{i}",
                "name": f"skill-{i}",
                "content": "# Skill\n\n" + ("Content line. " * 50),
                "metadata": {"tags": ["benchmark"], "enabled": True},
            }
            for i in range(200)
        ],
        "assistants": [],
    }
    
    print("测试序列化缓存性能...")
    
    with patch("community_catalog.load_community_catalog_doc", new=AsyncMock(return_value=mock_doc)):
        # 预热缓存
        await cc.community_catalog_response(cards_only=False)
        
        # 测试缓存命中的响应速度
        times = []
        for _ in range(50):
            start = time.perf_counter()
            response = await cc.community_catalog_response(cards_only=False)
            elapsed = time.perf_counter() - start
            times.append(elapsed)
        
        avg_time = sum(times) / len(times)
        min_time = min(times)
        max_time = max(times)
        
        print(f"缓存命中响应时间:")
        print(f"  平均: {avg_time * 1000:.3f} ms")
        print(f"  最小: {min_time * 1000:.3f} ms")
        print(f"  最大: {max_time * 1000:.3f} ms")
        
        # 检查响应大小
        content_size = len(response.body) / 1024 / 1024
        print(f"响应大小: {content_size:.2f} MB")
        print(f"吞吐量: {content_size / avg_time:.2f} MB/s\n")


async def benchmark_concurrent_requests():
    """测试并发请求的单飞效果"""
    load_count = {"n": 0}
    mock_doc = {
        "version": 1,
        "mcp": [],
        "prompts": [],
        "skills": [{"catalog_id": "concurrent", "name": "test", "content": "# test"}] * 100,
        "assistants": [],
    }
    
    async def counting_load():
        load_count["n"] += 1
        await asyncio.sleep(0.1)  # 模拟慢速加载
        return mock_doc
    
    print("测试并发请求单飞加载...")
    
    # 清空缓存
    cc._drop_catalog_cache()
    
    with patch("community_catalog.load_community_catalog_doc", new=counting_load):
        start = time.perf_counter()
        # 并发 20 个请求
        results = await asyncio.gather(*[
            cc.community_catalog_response(cards_only=False)
            for _ in range(20)
        ])
        elapsed = time.perf_counter() - start
        
        print(f"20 个并发请求:")
        print(f"  加载次数: {load_count['n']} (应为 1)")
        print(f"  总耗时: {elapsed * 1000:.2f} ms")
        print(f"  平均每请求: {elapsed / 20 * 1000:.2f} ms")
        print(f"  单飞效果: {'✓' if load_count['n'] == 1 else '✗'}\n")


def main():
    print("=" * 60)
    print("社区目录响应性能基准测试")
    print("=" * 60)
    print()
    
    print("1. JSON 解析性能")
    print("-" * 60)
    benchmark_json_parsing()
    
    print("2. 序列化缓存性能")
    print("-" * 60)
    asyncio.run(benchmark_response_serialization())
    
    print("3. 并发请求单飞加载")
    print("-" * 60)
    asyncio.run(benchmark_concurrent_requests())
    
    print("=" * 60)
    print("基准测试完成")
    print("=" * 60)


if __name__ == "__main__":
    main()
