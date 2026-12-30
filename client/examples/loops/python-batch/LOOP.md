---
name: 批量文本统计
target: run.py
trigger: manual
webhook: true
---

## Goal
统计输入文本的条数和字符数，不调用模型或智能体。

## 过程说明
执行入口  run.py

从标准输入读取 JSON，使用 payload.items 作为字符串列表。未提供时使用本地样例。
Webhook 请求示例：{"event_id":"example-01","payload":{"items":["你好","Loop"]}}

## Eval
默认样例为 2 条、6 个字符。试跑须标注试跑，不访问网络或写入文件。
