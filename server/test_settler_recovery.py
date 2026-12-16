"""故障注入：持久化前失败、并发新增统计、事务中断和批次重放。"""
import copy
import json
import sqlite3
import time
import unittest
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import database
import settler


class Execute:
    def __init__(self, conn, sql, params):
        self.conn, self.sql, self.params = conn, sql, params
        self.cursor = None

    async def run(self):
        if self.cursor is None:
            self.cursor = self.conn.execute(self.sql.replace(" FOR UPDATE", ""), self.params)
        return self

    def __await__(self):
        return self.run().__await__()

    async def __aenter__(self):
        return await self.run()

    async def __aexit__(self, *_):
        pass

    async def fetchone(self):
        return self.cursor.fetchone()

    async def fetchall(self):
        return self.cursor.fetchall()


class SettlementRecovery(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.conn = sqlite3.connect(":memory:")
        self.conn.executescript("""
          CREATE TABLE contribution_batches(id INTEGER PRIMARY KEY, batch_key TEXT UNIQUE, payload TEXT, settled INTEGER DEFAULT 0);
          CREATE TABLE users(id INTEGER PRIMARY KEY, credits_balance REAL, credits_earned REAL);
          INSERT INTO users VALUES(1,10,0);
          CREATE TABLE transactions(id INTEGER PRIMARY KEY,user_id,type,model_name,tokens,base_credits,multiplier,delta,balance,note);
          CREATE TABLE settlement_logs(id INTEGER PRIMARY KEY,worker_id,user_id,period_start,period_end,online_mins,output_tokens,avg_latency_ms,success_rate,multiplier,credits_awarded,resources);
        """)
        conn = self.conn

        @asynccontextmanager
        async def connect():
            class Adapter:
                def execute(self, sql, params=()):
                    return Execute(conn, sql, params)

                async def commit(self):
                    conn.commit()
            try:
                yield Adapter()
            finally:
                if conn.in_transaction:
                    conn.rollback()
        self.patch = patch.object(database, "connect", connect)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.addCleanup(conn.close)
        self.batch = dict(batch_key="b", worker_id="w", user_id=1, stats={}, period_start="s", period_end="e", online_mins=5, output_tokens=1000, avg_latency=1, success_rate=1, multiplier=1)
        self.awards = [dict(model="a", tokens=500, base=1, credits=1), dict(model="b", tokens=500, base=2, credits=2)]

    async def test_atomic_rollback_then_retry_and_replay(self):
        await database.enqueue_contribution_batch("b", self.batch)
        self.conn.execute("CREATE TRIGGER fail_second BEFORE INSERT ON transactions WHEN NEW.model_name='b' BEGIN SELECT RAISE(ABORT,'injected failure'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            await database.settle_contribution_batch(self.batch, self.awards)
        self.assertEqual(self.conn.execute("SELECT credits_balance FROM users").fetchone()[0], 10)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0], 0)
        self.assertEqual(len(await database.pending_contribution_batches()), 1)
        self.conn.execute("DROP TRIGGER fail_second")
        self.assertTrue(await database.settle_contribution_batch(self.batch, self.awards))
        self.assertFalse(await database.settle_contribution_batch(self.batch, self.awards))
        self.assertEqual(self.conn.execute("SELECT credits_balance FROM users").fetchone()[0], 13)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0], 2)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM settlement_logs").fetchone()[0], 1)

    async def test_disconnected_replay_after_lost_commit_response(self):
        worker = SimpleNamespace(worker_id="w", user_id=1, period_start=time.time()-60,
            period_stats={"m": dict(requests=1, success=1, output_tokens=1000)}, period_online_mins=lambda: 1)
        enqueue = database.enqueue_contribution_batch
        async def interrupted(key, payload):
            await enqueue(key, payload)
            raise RuntimeError("lost response")
        with patch.object(database, "enqueue_contribution_batch", interrupted), self.assertLogs("settler", level="ERROR"):
            await settler.flush_disconnected(worker)
        worker.period_stats["m"].update(requests=2, success=2, output_tokens=1500)
        with patch.object(settler.pool, "all_workers", return_value=[]), patch.object(database, "get_contribute_rate", AsyncMock(return_value=1)):
            await settler.settle_once()
            await settler.flush_disconnected(worker)
            await settler.settle_once()
        self.assertEqual(self.conn.execute("SELECT SUM(tokens) FROM transactions").fetchone()[0], 1500)
        self.assertNotIn(id(worker), settler._disconnected)

    async def test_enqueue_same_key_is_idempotent(self):
        await database.enqueue_contribution_batch("b", self.batch)
        await database.enqueue_contribution_batch("b", self.batch)
        self.assertEqual(len(await database.pending_contribution_batches()), 1)

    async def test_persist_failure_retains_stats_and_retry_key(self):
        stats = {"m": dict(requests=1, success=1, output_tokens=1000)}
        worker = SimpleNamespace(worker_id="w", user_id=1, period_start=time.time()-60, period_stats=copy.deepcopy(stats), period_online_mins=lambda: 1)
        with patch.object(settler.pool, "all_workers", return_value=[worker]), patch.object(database, "enqueue_contribution_batch", AsyncMock(side_effect=RuntimeError("offline"))), patch.object(database, "pending_contribution_batches", AsyncMock(return_value=[])):
            with self.assertLogs("settler", level="ERROR"):
                await settler.settle_once()
            key = worker._settlement_pending["batch_key"]
            with self.assertLogs("settler", level="ERROR"):
                await settler.settle_once()
        self.assertEqual(worker.period_stats, stats)
        self.assertEqual(worker._settlement_pending["batch_key"], key)

    async def test_new_requests_arriving_during_persist_are_not_erased(self):
        worker = SimpleNamespace(worker_id="w", user_id=1, period_start=time.time()-60, period_stats={"m": dict(requests=1, success=1, output_tokens=1000)}, period_online_mins=lambda: 1)
        async def persist(_key, payload):
            self.assertEqual(payload["stats"]["m"]["requests"], 1)
            worker.period_stats["m"]["requests"] += 1
            worker.period_stats["m"]["success"] += 1
            worker.period_stats["m"]["output_tokens"] += 200
        with patch.object(settler.pool, "all_workers", return_value=[worker]), patch.object(database, "enqueue_contribution_batch", persist), patch.object(database, "pending_contribution_batches", AsyncMock(return_value=[])):
            await settler.settle_once()
        self.assertEqual(worker.period_stats["m"], dict(requests=1, success=1, output_tokens=200))
        self.assertIsNone(worker._settlement_pending)


class ConnectionCleanup(unittest.IsolatedAsyncioTestCase):
    async def test_uncommitted_pg_transaction_is_rolled_back_on_exit(self):
        import pg_compat
        transaction = SimpleNamespace(start=AsyncMock(), rollback=AsyncMock(), commit=AsyncMock())
        raw = SimpleNamespace(transaction=lambda: transaction)
        @asynccontextmanager
        async def acquire():
            yield raw
        with patch.object(pg_compat, "get_pool", return_value=SimpleNamespace(acquire=acquire)):
            with self.assertRaises(RuntimeError):
                async with pg_compat.connect() as conn:
                    await conn.execute("BEGIN IMMEDIATE")
                    raise RuntimeError("injected")
        transaction.rollback.assert_awaited_once()
        transaction.commit.assert_not_awaited()

    async def test_committed_pg_transaction_is_not_rolled_back(self):
        import pg_compat
        transaction = SimpleNamespace(start=AsyncMock(), rollback=AsyncMock(), commit=AsyncMock())
        raw = SimpleNamespace(transaction=lambda: transaction)
        @asynccontextmanager
        async def acquire():
            yield raw
        with patch.object(pg_compat, "get_pool", return_value=SimpleNamespace(acquire=acquire)):
            async with pg_compat.connect() as conn:
                await conn.execute("BEGIN IMMEDIATE")
                await conn.commit()
        transaction.commit.assert_awaited_once()
        transaction.rollback.assert_not_awaited()
