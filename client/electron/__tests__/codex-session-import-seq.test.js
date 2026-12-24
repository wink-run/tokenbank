'use strict';
// Codex 会话会续写同一 rollout。增量重扫时 seq 必须继续推进，否则后续回合全撞上首条 request_id。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { importSource } = require('../session-import');

const SRC = {
  id: 'codex',
  data_source: 'session-codex',
  agent_id: 'codex',
  provider_id: 'codex-cli',
  tier: 'paid',
  billing_type: 'subscription',
  format: 'jsonl',
  glob: '**/*.jsonl',
  session_id_from: 'filename',
  skip_if_zero: true,
  request_id: 'codex:{session_id}:{seq}',
  defer_emit: true,
  record_filter: { field: ['payload.type', 'type'], equals: 'token_count' },
  accumulate: {
    input: ['payload.info.total_token_usage.input_tokens'],
    output: ['payload.info.total_token_usage.output_tokens'],
    cached: ['payload.info.total_token_usage.cached_input_tokens'],
  },
  fields: { ts: ['timestamp', 'payload.timestamp'] },
  meta: [{
    filter: { field: ['type', 'payload.type'], in: ['session_meta', 'turn_context'] },
    set: { model: ['payload.model', 'model'], session_id: ['payload.id', 'payload.session_id'] },
  }],
};

function stubStats() {
  const state = {};
  const seen = new Set();
  const rows = [];
  return {
    rows,
    getImportState: (p) => state[p] || null,
    setImportState: (p, mtime, size) => { state[p] = { mtime, size }; },
    record: (row) => {
      if (row.request_id && seen.has(row.request_id)) return false;
      if (row.request_id) seen.add(row.request_id);
      rows.push(row);
      return true;
    },
  };
}

function turnLines(ts, input, output, cached) {
  return [
    { timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached } } } },
    { timestamp: ts, type: 'event_msg', payload: { type: 'task_complete', duration_ms: 100, time_to_first_token_ms: 20 } },
  ];
}

test('Codex 续写同一会话后，增量重扫能补上后续回合用量', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-import-'));
  const sid = '01a29d59-733c-78c1-9a50-0f44a20590c3';
  const file = path.join(dir, `rollout-2026-12-22T18-43-34-${sid}.jsonl`);
  const first = [
    { timestamp: '2026-12-22T10:43:34.000Z', type: 'session_meta', payload: { id: sid, cwd: '/tmp/proj' } },
    { timestamp: '2026-12-22T10:43:40.000Z', type: 'turn_context', payload: { model: 'gpt-6.1-sol' } },
    ...turnLines('2026-12-22T10:43:47.000Z', 100, 10, 20),
  ];
  fs.writeFileSync(file, first.map(x => JSON.stringify(x)).join('\n') + '\n');

  const stats = stubStats();
  const src = { ...SRC, root: dir };
  const r1 = importSource(stats, src);
  assert.equal(r1.imported, 1);
  assert.equal(stats.rows.length, 1);
  assert.equal(stats.rows[0].request_id, `codex:${sid}:0`);

  // 同一文件追加第二回合，模拟 Codex 续聊
  const extra = turnLines('2026-12-24T06:34:42.000Z', 250, 30, 40);
  fs.appendFileSync(file, extra.map(x => JSON.stringify(x)).join('\n') + '\n');

  const r2 = importSource(stats, src);
  assert.equal(r2.imported, 1, '第二回合应写入新行，不能再撞 seq=0');
  assert.equal(stats.rows.length, 2);
  assert.equal(stats.rows[1].request_id, `codex:${sid}:1`);
  assert.equal(stats.rows[1].input_tokens, 150);
  assert.equal(stats.rows[1].output_tokens, 20);
});
