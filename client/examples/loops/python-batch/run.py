"""Token Bank Loop: python3 run.py [--dry-run]. Python 3 standard library only."""
import argparse
import json
import sys

parser = argparse.ArgumentParser()
parser.add_argument("--dry-run", action="store_true")
args = parser.parse_args()
event = json.load(sys.stdin)
payload = event.get("payload")
items = payload.get("items", ["你好", "Loop"]) if isinstance(payload, dict) else [str(payload)]
if not isinstance(items, list) or not all(isinstance(item, str) for item in items):
    sys.exit("payload.items 必须是字符串数组")
mode = "试跑" if args.dry_run else "正式运行"
summary = f"{mode} · {len(items)} 条文本 · {sum(map(len, items))} 个字符"
print(json.dumps({"summary": summary, "tokens": 0}, ensure_ascii=False))
