#!/usr/bin/env python3
"""
演示目录负载大小优化效果：技能配套文件从内嵌改为独立存储后，
目录文档体积不再随文件数量/大小增长。
"""

import sys
import os
sys.path.insert(0, os.path.dirname(__file__))

import json
import tempfile
import shutil
from pathlib import Path

import catalog_assets


def simulate_skill_with_assets(catalog_id: str, num_files: int, file_size: int) -> dict:
    """模拟带配套文件的技能条目。"""
    files = []
    for i in range(num_files):
        # 模拟文本或二进制文件
        if i % 2 == 0:
            content = "x" * file_size
            files.append({"path": f"file_{i}.txt", "content": content})
        else:
            import base64
            binary = bytes(range(256)) * (file_size // 256)
            files.append({
                "path": f"file_{i}.bin",
                "content": base64.b64encode(binary).decode("ascii"),
                "encoding": "base64",
            })
    
    return {
        "catalog_id": catalog_id,
        "type": "skill",
        "name": catalog_id,
        "display_name": f"测试技能 {catalog_id}",
        "description": "测试用技能",
        "content": "# Skill\n\n测试内容。",
        "metadata": {
            "files": files,
            "tags": ["test"],
        },
    }


def measure_payload_size(doc: dict) -> int:
    """测量目录文档序列化后的字节数。"""
    return len(json.dumps(doc, ensure_ascii=False).encode("utf-8"))


def main():
    print("=" * 80)
    print("社区目录负载大小测试")
    print("=" * 80)
    print()
    
    # 测试用临时目录
    temp_dir = tempfile.mkdtemp()
    catalog_assets._ASSET_STORE = Path(temp_dir)
    
    try:
        # 场景 1：5 个技能，每个 10 个配套文件，每个文件 10KB
        print("场景 1：5 个技能，每个 10 个配套文件（每文件 10KB）")
        print("-" * 80)
        
        skills_inline = []
        skills_offloaded = []
        
        for i in range(5):
            skill = simulate_skill_with_assets(f"skill-{i}", num_files=10, file_size=10_000)
            skills_inline.append(skill)
            
            # 卸载资产
            manifest = catalog_assets.offload_skill_assets(skill["catalog_id"], skill["metadata"]["files"])
            skill_lean = {**skill}
            skill_lean["metadata"] = {**skill["metadata"], "files": manifest}
            skills_offloaded.append(skill_lean)
        
        doc_inline = {
            "version": 1,
            "mcp": [],
            "prompts": [],
            "skills": skills_inline,
            "assistants": [],
        }
        
        doc_offloaded = {
            "version": 1,
            "mcp": [],
            "prompts": [],
            "skills": skills_offloaded,
            "assistants": [],
        }
        
        size_inline = measure_payload_size(doc_inline)
        size_offloaded = measure_payload_size(doc_offloaded)
        reduction = (1 - size_offloaded / size_inline) * 100
        
        print(f"内嵌模式（旧）: {size_inline:,} 字节 ({size_inline / 1024 / 1024:.2f} MB)")
        print(f"卸载模式（新）: {size_offloaded:,} 字节 ({size_offloaded / 1024:.2f} KB)")
        print(f"减少: {reduction:.1f}%")
        print()
        
        # 场景 2：增加技能数量，观察线性增长
        print("场景 2：技能数量从 10 → 50 → 100，观察负载增长")
        print("-" * 80)
        
        for count in [10, 50, 100]:
            skills_inline = []
            skills_offloaded = []
            
            for i in range(count):
                skill = simulate_skill_with_assets(f"skill-s2-{i}", num_files=5, file_size=5_000)
                skills_inline.append(skill)
                
                manifest = catalog_assets.offload_skill_assets(skill["catalog_id"], skill["metadata"]["files"])
                skill_lean = {**skill}
                skill_lean["metadata"] = {**skill["metadata"], "files": manifest}
                skills_offloaded.append(skill_lean)
            
            doc_inline = {"version": 1, "skills": skills_inline}
            doc_offloaded = {"version": 1, "skills": skills_offloaded}
            
            size_inline = measure_payload_size(doc_inline)
            size_offloaded = measure_payload_size(doc_offloaded)
            
            print(f"{count:3d} 个技能:")
            print(f"  内嵌: {size_inline / 1024 / 1024:6.2f} MB  |  卸载: {size_offloaded / 1024:6.2f} KB  |  减少: {(1 - size_offloaded / size_inline) * 100:.1f}%")
        
        print()
        print("=" * 80)
        print("结论：")
        print("  • 内嵌模式：目录大小随技能文件体积线性增长")
        print("  • 卸载模式：目录大小仅随技能数量缓慢增长（元数据）")
        print("  • 实际效果：80MB+ 目录 → 几百 KB，服务端加载/传输不再是瓶颈")
        print("=" * 80)
        print()
        
    finally:
        # 清理临时目录
        if os.path.exists(temp_dir):
            shutil.rmtree(temp_dir)


if __name__ == "__main__":
    main()
