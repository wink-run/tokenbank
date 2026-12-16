"""5 分钟积分结算后台任务"""

import asyncio
import logging
import time
import copy
import uuid
from datetime import datetime

import database as db
from worker_pool import pool

logger = logging.getLogger("settler")
INTERVAL = 5 * 60  # 300 秒


def _quality_multiplier(online_mins: float, period_mins: float,
                        avg_ttft_ms: float, success_rate: float) -> float:
    # 在线因子：周期内在线比例，0.5 ~ 1.3
    ratio = min(online_mins / max(period_mins, 1), 1.0)
    online_f = 0.5 + 0.8 * ratio

    # 首 Token 延迟因子：500ms 为基准 1.0，越快越高，0.6 ~ 1.5（无样本时中性 1.0）
    if avg_ttft_ms <= 0:
        latency_f = 1.0
    else:
        latency_f = max(0.6, min(1.5, 500 / avg_ttft_ms))

    # 稳定性因子：成功率，0.5 ~ 1.2
    stability_f = 0.5 + 0.7 * max(0.0, min(1.0, success_rate))

    m = 0.4 * online_f + 0.4 * latency_f + 0.2 * stability_f
    return round(max(0.5, min(1.5, m)), 4)


_settle_lock = asyncio.Lock()


_disconnected = {}


async def _persist(worker):
    if not worker.user_id:
        return True
    pending = getattr(worker, "_settlement_pending", None)
    if pending is None:
        stats = copy.deepcopy(worker.period_stats)
        requests = sum(s["requests"] for s in stats.values())
        if not requests:
            return True
        end = time.time()
        mins = worker.period_online_mins()
        successes = sum(s["success"] for s in stats.values())
        ttft_count = sum(s.get("ttft_count", 0) for s in stats.values())
        avg = sum(s.get("ttft_sum", 0) for s in stats.values()) / ttft_count if ttft_count else 0
        pending = {
            "batch_key": uuid.uuid4().hex, "worker_id": worker.worker_id,
            "user_id": worker.user_id, "stats": stats, "end_epoch": end,
            "period_start": datetime.fromtimestamp(worker.period_start).isoformat(timespec="seconds"),
            "period_end": datetime.fromtimestamp(end).isoformat(timespec="seconds"),
            "online_mins": mins, "output_tokens": sum(s["output_tokens"] for s in stats.values()),
            "avg_latency": avg, "success_rate": successes / requests,
            "multiplier": _quality_multiplier(mins, INTERVAL / 60, avg, successes / requests),
        }
        worker._settlement_pending = pending
    try:
        await db.enqueue_contribution_batch(pending["batch_key"], pending)
    except Exception:
        logger.exception("[settle] persist failed; retaining worker statistics")
        return False
    # 数据库写入期间可能又来了新请求，只扣掉快照中的累计量。
    for model, values in pending["stats"].items():
        current = worker.period_stats.get(model, {})
        for key, value in values.items():
            if key != "last_ttft_ms" and isinstance(value, (int, float)):
                current[key] = max(0, current.get(key, 0) - value)
        if not current.get("requests", 0):
            worker.period_stats.pop(model, None)
    worker.period_start = pending["end_epoch"]
    worker._settlement_pending = None

    return True


async def flush_disconnected(worker):
    # 连接替换和旧 websocket 的 finally 都可能调用，按同一对象串行扣减快照。
    if not worker.user_id or not worker.period_stats:
        return
    _disconnected[id(worker)] = worker
    async with _settle_lock:
        await _drain_worker(worker)


async def _drain_worker(worker):
    # 上次写入结果未知时必须先重放旧键，再保存写入期间新增的贡献。
    for _ in range(2):
        if not await _persist(worker):
            return
        if not any(v.get("requests") for v in worker.period_stats.values()):
            _disconnected.pop(id(worker), None)
            return


async def settle_once() -> None:
    async with _settle_lock:
        for worker in list(_disconnected.values()):
            await _drain_worker(worker)
        for worker in pool.all_workers():
            await _persist(worker)

        # 脱离在线 worker 的持久化批次也继续处理，服务重启后同样能恢复。
        for batch in await db.pending_contribution_batches():
            try:
                awards = []
                for model, stats in batch["stats"].items():
                    quantity = stats.get("image_count", 0) or stats.get("output_tokens", 0) / 1000
                    if quantity <= 0:
                        continue
                    rate = await db.get_contribute_rate(model)
                    if rate is None:
                        continue
                    base = quantity * rate
                    awards.append({"model": model, "tokens": 0 if stats.get("image_count", 0) else stats["output_tokens"], "base": base, "credits": base * batch["multiplier"]})
                await db.settle_contribution_batch(batch, awards)
            except Exception:
                logger.exception("[settle] batch failed; will retry %s", batch["batch_key"])


_SWEEP_INTERVAL = 60  # 秒


async def run_settler() -> None:
    """在 lifespan 中作为后台 Task 启动"""
    _ticks = 0
    while True:
        await asyncio.sleep(_SWEEP_INTERVAL)
        _ticks += 1
        try:
            offline = await db.sweep_offline_devices()
            if offline:
                logger.info(f"[sweep] marked {offline} device(s) offline")
        except Exception as e:
            logger.error(f"[sweep] error: {e}")
        if _ticks >= INTERVAL // _SWEEP_INTERVAL:
            _ticks = 0
            try:
                await settle_once()
            except Exception as e:
                logger.error(f"[settle] error: {e}")
