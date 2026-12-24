"""PostgreSQL 数据库操作层（全部异步）"""

import hashlib
import json
import logging
import random
import secrets
import time
from datetime import datetime, timedelta, timezone
from typing import Optional


from avatar_utils import pick_random_avatar_url
from db_pool import init_pool, close_pool
from device_identity import (
    device_identity_key,
    is_placeholder_device_name,
    reuse_cli_device_id,
)
from pg_compat import connect
logger = logging.getLogger(__name__)


# ── 初始化 & 迁移 ─────────────────────────────────────────────────────────────

async def init_db() -> None:
    await init_pool()
    async with connect() as db:
        await db.execute("""CREATE TABLE IF NOT EXISTS contribution_batches (
            id SERIAL PRIMARY KEY, batch_key TEXT UNIQUE NOT NULL,
            payload TEXT NOT NULL, settled INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ DEFAULT NOW())""")
        # users（须先于引用它的表创建）
        await db.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id                SERIAL PRIMARY KEY,
                email             TEXT UNIQUE NOT NULL,
                nickname          TEXT DEFAULT '',
                password_hash     TEXT NOT NULL,
                credits_balance   REAL DEFAULT 0,
                credits_earned    REAL DEFAULT 0,
                credits_spent     REAL DEFAULT 0,
                referral_code     TEXT UNIQUE NOT NULL,
                referred_by       INTEGER REFERENCES users(id),
                show_on_wall      INTEGER DEFAULT 1,
                wall_display      TEXT DEFAULT 'masked',
                can_create_apikey INTEGER DEFAULT 1,
                worker_key        TEXT UNIQUE,
                created_at        TIMESTAMPTZ DEFAULT NOW()
            )
        """)

        # api_keys
        await db.execute("""
            CREATE TABLE IF NOT EXISTS api_keys (
                id         SERIAL PRIMARY KEY,
                key        TEXT    UNIQUE NOT NULL,
                note       TEXT    DEFAULT '',
                is_active  INTEGER DEFAULT 1,
                user_id    INTEGER REFERENCES users(id),
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        """)

        # model_configs
        await db.execute("""
            CREATE TABLE IF NOT EXISTS model_configs (
                id              SERIAL PRIMARY KEY,
                name            TEXT UNIQUE NOT NULL,
                display_name    TEXT DEFAULT '',
                tier            TEXT NOT NULL DEFAULT 'open',
                contribute_rate REAL NOT NULL DEFAULT 8,
                consume_rate    REAL NOT NULL DEFAULT 5,
                enabled         INTEGER DEFAULT 1,
                created_at      TIMESTAMPTZ DEFAULT NOW()
            )
        """)

        # transactions
        await db.execute("""
            CREATE TABLE IF NOT EXISTS transactions (
                id           SERIAL PRIMARY KEY,
                user_id      INTEGER NOT NULL REFERENCES users(id),
                type         TEXT NOT NULL,
                model_name   TEXT DEFAULT '',
                tokens       INTEGER DEFAULT 0,
                base_credits REAL DEFAULT 0,
                multiplier   REAL DEFAULT 1.0,
                delta        REAL NOT NULL,
                balance      REAL NOT NULL,
                note         TEXT DEFAULT '',
                created_at   TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        # safe migration: add tier column if missing (idempotent)
        try:
            await db.execute("ALTER TABLE transactions ADD COLUMN tier TEXT NOT NULL DEFAULT ''")
            await db.commit()
        except Exception:
            pass  # column already exists

        # settlement_logs
        await db.execute("""
            CREATE TABLE IF NOT EXISTS settlement_logs (
                id              SERIAL PRIMARY KEY,
                worker_id       TEXT NOT NULL,
                user_id         INTEGER REFERENCES users(id),
                period_start    TEXT NOT NULL,
                period_end      TEXT NOT NULL,
                online_mins     REAL DEFAULT 0,
                output_tokens   INTEGER DEFAULT 0,
                avg_latency_ms  REAL DEFAULT 0,
                success_rate    REAL DEFAULT 0,
                multiplier      REAL DEFAULT 1.0,
                credits_awarded REAL DEFAULT 0,
                resources       TEXT DEFAULT '[]',
                created_at      TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        try:
            await db.execute(
                "ALTER TABLE settlement_logs ADD COLUMN resources TEXT DEFAULT '[]'"
            )
            await db.commit()
        except Exception:
            pass

        # purchase_orders
        await db.execute("""
            CREATE TABLE IF NOT EXISTS purchase_orders (
                id             SERIAL PRIMARY KEY,
                user_id        INTEGER NOT NULL REFERENCES users(id),
                amount_credits REAL NOT NULL,
                note           TEXT DEFAULT '',
                status         TEXT DEFAULT 'pending',
                admin_note     TEXT DEFAULT '',
                created_at     TIMESTAMPTZ DEFAULT NOW()
            )
        """)

        # system_config
        await db.execute("""
            CREATE TABLE IF NOT EXISTS system_config (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL DEFAULT ''
            )
        """)

        # checkins
        await db.execute("""
            CREATE TABLE IF NOT EXISTS checkins (
                id         SERIAL PRIMARY KEY,
                user_id    INTEGER NOT NULL REFERENCES users(id),
                date       TEXT NOT NULL,
                credits    REAL NOT NULL DEFAULT 0,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(user_id, date)
            )
        """)

        # tools - 工具基本信息
        await db.execute("""
            CREATE TABLE IF NOT EXISTS tools (
                id                 SERIAL PRIMARY KEY,
                name               TEXT UNIQUE NOT NULL,
                display_name       TEXT NOT NULL,
                description        TEXT DEFAULT '',
                detail_desc        TEXT DEFAULT '',
                icon               TEXT DEFAULT '',
                scene              TEXT DEFAULT '',
                scene_display_name TEXT DEFAULT '',
                featured           INTEGER DEFAULT 0,
                trust_level        TEXT DEFAULT 'community',
                enabled            INTEGER DEFAULT 1,
                publisher_id       INTEGER REFERENCES users(id),
                created_at         TIMESTAMPTZ DEFAULT NOW(),
                updated_at         TIMESTAMPTZ DEFAULT NOW()
            )
        """)

        # tool_versions - 工具版本配置
        await db.execute("""
            CREATE TABLE IF NOT EXISTS tool_versions (
                id              SERIAL PRIMARY KEY,
                tool_id         INTEGER NOT NULL REFERENCES tools(id),
                version         TEXT NOT NULL DEFAULT '1.0.0',
                pricing_type    TEXT NOT NULL DEFAULT 'ad_or_paid',
                pricing_amount  REAL DEFAULT 0,
                dispatch_type   TEXT NOT NULL DEFAULT 'rented_agent',
                dispatch_url    TEXT DEFAULT '',
                timeout_seconds INTEGER DEFAULT 300,
                manifest        TEXT DEFAULT '{}',
                is_active       INTEGER DEFAULT 1,
                created_at      TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(tool_id, version)
            )
        """)

        # tool_tickets - 任务票据（通行门）
        await db.execute("""
            CREATE TABLE IF NOT EXISTS tool_tickets (
                id              SERIAL PRIMARY KEY,
                ticket_id       TEXT UNIQUE NOT NULL,
                tool_id         INTEGER NOT NULL REFERENCES tools(id),
                user_id         INTEGER REFERENCES users(id),
                settlement_type TEXT NOT NULL,
                credits_cost    REAL DEFAULT 0,
                status          TEXT DEFAULT 'pending',
                created_at      TIMESTAMPTZ DEFAULT NOW(),
                used_at         TIMESTAMPTZ
            )
        """)

        # tool_tasks - 任务执行记录
        await db.execute("""
            CREATE TABLE IF NOT EXISTS tool_tasks (
                id            SERIAL PRIMARY KEY,
                task_id       TEXT UNIQUE NOT NULL,
                ticket_id     TEXT NOT NULL REFERENCES tool_tickets(ticket_id),
                tool_id       INTEGER NOT NULL REFERENCES tools(id),
                user_id       INTEGER REFERENCES users(id),
                input_data    TEXT DEFAULT '{}',
                status        TEXT DEFAULT 'created',
                progress      REAL DEFAULT 0,
                result_data   TEXT DEFAULT '',
                error_message TEXT DEFAULT '',
                created_at    TIMESTAMPTZ DEFAULT NOW(),
                dispatched_at TIMESTAMPTZ,
                completed_at  TIMESTAMPTZ
            )
        """)

        # spin_logs
        await db.execute("""
            CREATE TABLE IF NOT EXISTS spin_logs (
                id         SERIAL PRIMARY KEY,
                user_id    INTEGER NOT NULL REFERENCES users(id),
                date       TEXT NOT NULL,
                credits    REAL NOT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        """)

        # circles
        await db.execute("""
            CREATE TABLE IF NOT EXISTS circles (
                id          SERIAL PRIMARY KEY,
                name        TEXT NOT NULL,
                description TEXT DEFAULT '',
                code        TEXT UNIQUE NOT NULL,
                owner_id    INTEGER NOT NULL REFERENCES users(id),
                max_members INTEGER DEFAULT 100,
                created_at  TIMESTAMPTZ DEFAULT NOW()
            )
        """)

        # circle_members — owner is also inserted here on circle creation
        await db.execute("""
            CREATE TABLE IF NOT EXISTS circle_members (
                circle_id   INTEGER NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
                user_id     INTEGER NOT NULL REFERENCES users(id),
                joined_at   TIMESTAMPTZ DEFAULT NOW(),
                PRIMARY KEY (circle_id, user_id)
            )
        """)

        await db.execute("""
            CREATE TABLE IF NOT EXISTS circle_announcements (
                id          SERIAL PRIMARY KEY,
                circle_id   INTEGER NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
                author_id   INTEGER NOT NULL REFERENCES users(id),
                content     TEXT NOT NULL,
                created_at  TIMESTAMPTZ DEFAULT NOW(),
                updated_at  TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS circle_announcement_likes (
                announcement_id INTEGER NOT NULL REFERENCES circle_announcements(id) ON DELETE CASCADE,
                user_id         INTEGER NOT NULL REFERENCES users(id),
                created_at      TIMESTAMPTZ DEFAULT NOW(),
                PRIMARY KEY (announcement_id, user_id)
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS circle_post_replies (
                id          SERIAL PRIMARY KEY,
                post_id     INTEGER NOT NULL REFERENCES circle_announcements(id) ON DELETE CASCADE,
                author_id   INTEGER NOT NULL REFERENCES users(id),
                content     TEXT NOT NULL,
                created_at  TIMESTAMPTZ DEFAULT NOW()
            )
        """)

        # scene_routes
        await db.execute("""
            CREATE TABLE IF NOT EXISTS scene_routes (
                id          SERIAL PRIMARY KEY,
                user_id     INTEGER NOT NULL REFERENCES users(id),
                scene_name  TEXT NOT NULL,
                icon        TEXT DEFAULT '🔀',
                steps       TEXT NOT NULL DEFAULT '[]',
                created_at  TIMESTAMPTZ DEFAULT NOW()
            )
        """)

        # devices
        await db.execute("""
            CREATE TABLE IF NOT EXISTS devices (
                id           TEXT PRIMARY KEY,
                user_id      INTEGER REFERENCES users(id),
                type         TEXT NOT NULL DEFAULT 'desktop',
                name         TEXT NOT NULL DEFAULT '',
                platform     TEXT DEFAULT '',
                version      TEXT DEFAULT '',
                gateway_port INTEGER DEFAULT 11430,
                online       INTEGER DEFAULT 0,
                last_seen    TEXT,
                created_at   TIMESTAMPTZ DEFAULT NOW()
            )
        """)

        # device_stats_snapshots
        await db.execute("""
            CREATE TABLE IF NOT EXISTS device_stats_snapshots (
                id        SERIAL PRIMARY KEY,
                device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
                user_id   INTEGER,
                ts        TIMESTAMPTZ DEFAULT NOW(),
                calls     INTEGER DEFAULT 0,
                errors    INTEGER DEFAULT 0,
                providers INTEGER DEFAULT 0
            )
        """)

        # 忘记密码验证码（短时有效，code_hash 存 SHA-256）
        await db.execute("""
            CREATE TABLE IF NOT EXISTS password_reset_codes (
                id         SERIAL PRIMARY KEY,
                email      TEXT NOT NULL,
                code_hash  TEXT NOT NULL,
                expires_at TIMESTAMPTZ NOT NULL,
                attempts   INTEGER DEFAULT 0,
                used       INTEGER DEFAULT 0,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_pwd_reset_email ON password_reset_codes(email)"
        )

        # 默认配置项
        for k, v in [
            ("referral_reward", "100"),
            ("newcomer_reward", "50"),
            ("contact_info", ""),
            ("checkin_reward", "5"),
            ("spin_daily_limit", "3"),
            ("spin_max_credits", "50"),
            ("circle_invite_reward", "50"),
            # 社区 skill：纳管扣减 / 推荐人奖励（后台可改）
            ("community_skill_install_cost", "8"),
            ("community_skill_recommend_reward", "5"),
        ]:
            await db.execute(
                "INSERT OR IGNORE INTO system_config(key,value) VALUES(?,?)", (k, v)
            )

        await db.commit()

    await _migrate()
    await _migrate_apikey_default_open()
    await _migrate_checkins()
    await _migrate_spin_logs()
    await _migrate_virtual_agents()
    await _migrate_image_support()
    await _migrate_scene_routes()
    await _migrate_devices()
    await _migrate_device_inventory()
    await _migrate_user_billing()
    await _migrate_circles()
    await _migrate_user_avatars()
    await _migrate_user_persona()
    await _migrate_password_reset_codes()
    await _migrate_community_catalog_installs()
    await _migrate_studio()
    await _migrate_agent_chat_shares()
    await _migrate_public_agent_cards()
    await _migrate_agent_task_charges()


async def _migrate_agent_task_charges() -> None:
    """扣过积分的任务。进程重启时，还停在 running 的退回一次。"""
    async with connect() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS agent_task_charges (
                task_id      TEXT PRIMARY KEY,
                user_id      INTEGER NOT NULL,
                assistant_id TEXT NOT NULL DEFAULT '',
                credits      REAL NOT NULL,
                status       TEXT NOT NULL DEFAULT 'running',
                created_at   TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        # 出租方：调用次数、成功率按「谁的哪个智能体」统计（不同人的同名应用分开算）
        await db.execute("ALTER TABLE agent_task_charges ADD COLUMN IF NOT EXISTS owner_user INTEGER")
        await db.commit()


async def record_agent_task_charge(task_id: str, user_id: int, assistant_id: str, credits: float,
                                   owner_user: int | None = None) -> None:
    async with connect() as db:
        await db.execute(
            """INSERT INTO agent_task_charges(task_id, user_id, assistant_id, credits, status, owner_user)
               VALUES(?,?,?,?, 'running', ?)
               ON CONFLICT(task_id) DO NOTHING""",
            (task_id, int(user_id), assistant_id or "", float(credits),
             int(owner_user) if owner_user is not None else None),
        )
        await db.commit()


async def agent_call_stats(days: int = 90) -> list:
    """市场名片上的调用次数和成功率：近 days 天按次扣过积分的调用。
    completed 算成功，refunded（失败、超时、取消）算没成，还在跑的只算次数。"""
    days = max(1, min(int(days), 3650))
    async with connect() as db:
        async with db.execute(
            f"""SELECT assistant_id, owner_user, COUNT(*),
                      SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END),
                      SUM(CASE WHEN status='refunded' THEN 1 ELSE 0 END)
               FROM agent_task_charges
               WHERE created_at >= NOW() - INTERVAL '{days} days'
               GROUP BY assistant_id, owner_user""",
        ) as cur:
            rows = await cur.fetchall()
    return [
        {"assistant_id": r[0], "owner_user": r[1], "calls": int(r[2] or 0),
         "completed": int(r[3] or 0), "refunded": int(r[4] or 0)}
        for r in rows
    ]


async def claim_agent_task_refund(task_id: str) -> str:
    """running 改成 refunded。没有记录算 missing，已经结过算 settled。"""
    async with connect() as db:
        async with db.execute(
            "SELECT status FROM agent_task_charges WHERE task_id=?",
            (task_id,),
        ) as cur:
            row = await cur.fetchone()
        if not row:
            return "missing"
        if row[0] != "running":
            return "settled"
        await db.execute(
            "UPDATE agent_task_charges SET status='refunded' WHERE task_id=? AND status='running'",
            (task_id,),
        )
        await db.commit()
    return "claimed"


async def finish_agent_task_charge(task_id: str, status: str) -> bool:
    """只从 running 改走。返回是否真的改到了，避免结两次。"""
    async with connect() as db:
        async with db.execute(
            "SELECT status FROM agent_task_charges WHERE task_id=?",
            (task_id,),
        ) as cur:
            row = await cur.fetchone()
        if not row or row[0] != "running":
            return False
        await db.execute(
            "UPDATE agent_task_charges SET status=? WHERE task_id=? AND status='running'",
            (status, task_id),
        )
        await db.commit()
    return True


async def list_running_agent_task_charges() -> list:
    async with connect() as db:
        async with db.execute(
            "SELECT task_id, user_id, assistant_id, credits FROM agent_task_charges WHERE status='running'"
        ) as cur:
            rows = await cur.fetchall()
            return [
                {"task_id": r[0], "user_id": r[1], "assistant_id": r[2], "credits": r[3]}
                for r in rows
            ]


async def _migrate_agent_chat_shares() -> None:
    """一场网页对话的分享。链接知道的人都能打开并接着聊，不要求登录。"""
    async with connect() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS agent_chat_shares (
                id            TEXT PRIMARY KEY,
                assistant_id  TEXT NOT NULL,
                user_id       INTEGER,
                messages      TEXT NOT NULL,
                created_at    TIMESTAMPTZ DEFAULT NOW(),
                turn_token    TEXT,
                turn_author   TEXT,
                turn_text     TEXT,
                turn_at       BIGINT,
                turn_task_id  TEXT,
                turn_started_at TIMESTAMPTZ
            )
        """)
        await db.commit()
        for col, decl in (
            ("turn_token", "TEXT"),
            ("turn_author", "TEXT"),
            ("turn_text", "TEXT"),
            ("turn_at", "BIGINT"),
            ("turn_task_id", "TEXT"),
            ("turn_started_at", "TIMESTAMPTZ"),
            ("updated_at", "TIMESTAMPTZ"),
            ("cli_session_id", "TEXT"),
            ("turn_user_id", "INTEGER"),
        ):
            try:
                await db.execute(f"ALTER TABLE agent_chat_shares ADD COLUMN {col} {decl}")
                await db.commit()
            except Exception:
                pass
        try:
            await db.execute(
                "UPDATE agent_chat_shares SET updated_at=created_at WHERE updated_at IS NULL"
            )
            await db.commit()
        except Exception:
            pass
        # 谁发起、谁接过话。发起人和参与人之后都能打开这条完整记录
        await db.execute("""
            CREATE TABLE IF NOT EXISTS agent_chat_share_members (
                share_id   TEXT NOT NULL,
                user_id    INTEGER NOT NULL,
                role       TEXT NOT NULL DEFAULT 'member',
                joined_at  TIMESTAMPTZ DEFAULT NOW(),
                PRIMARY KEY (share_id, user_id)
            )
        """)
        await db.execute("""
            INSERT INTO agent_chat_share_members(share_id, user_id, role)
            SELECT id, user_id, 'owner' FROM agent_chat_shares
            WHERE user_id IS NOT NULL
            ON CONFLICT(share_id, user_id) DO NOTHING
        """)
        await db.commit()
        # 列表只读这一列，避免每次把整段对话正文从库里拖出来
        try:
            await db.execute("ALTER TABLE agent_chat_shares ADD COLUMN preview TEXT NOT NULL DEFAULT ''")
            await db.commit()
        except Exception:
            pass
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_agent_chat_assistant_updated ON agent_chat_shares(assistant_id, updated_at DESC)"
        )
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_agent_chat_members_user ON agent_chat_share_members(user_id, share_id)"
        )
        # 未登录打开分享的人。同一个浏览器一直是同一个编号和头像
        await db.execute("""
            CREATE TABLE IF NOT EXISTS agent_chat_share_guests (
                share_id   TEXT NOT NULL,
                guest_key  TEXT NOT NULL,
                name       TEXT NOT NULL,
                avatar     TEXT NOT NULL DEFAULT '',
                created_at TIMESTAMPTZ DEFAULT NOW(),
                PRIMARY KEY (share_id, guest_key)
            )
        """)
        await db.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_share_guest_name ON agent_chat_share_guests(share_id, name)"
        )
        await db.commit()
        await _backfill_chat_previews(db)


def _preview_from_messages_json(raw: str) -> str:
    """从已存的对话 JSON 取出列表标题。写库时算好，列表查询不再解析正文。"""
    from agent_chat_share import share_preview

    try:
        data = json.loads(raw or "[]")
    except Exception:
        return ""
    if not isinstance(data, list):
        return ""
    return share_preview(data)


async def _backfill_chat_previews(db) -> None:
    """旧记录补上标题。已经有标题的跳过，避免每次启动重读正文。"""
    async with db.execute(
        """SELECT id, messages FROM agent_chat_shares
           WHERE COALESCE(preview, '') = ''
             AND COALESCE(messages, '') NOT IN ('', '[]')
           LIMIT 200"""
    ) as cur:
        rows = await cur.fetchall()
    if not rows:
        return
    for row in rows:
        item = dict(row)
        preview = _preview_from_messages_json(item.get("messages") or "")
        if not preview:
            preview = " "
        await db.execute(
            "UPDATE agent_chat_shares SET preview=? WHERE id=? AND COALESCE(preview, '') = ''",
            (preview[:42], item.get("id")),
        )
    await db.commit()


# 上架名片保留窗口：最近一次在线（updated_at）起 7 天
_PUBLIC_AGENT_KEEP = "7 days"
# 清理要改三张表，列表接口很频繁，一分钟做一次就够
_last_prune_at = 0.0


async def _migrate_public_agent_cards() -> None:
    """上架智能体名片。离线后仍保留，只留最近 7 天活跃过的。"""
    async with connect() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS public_agent_cards (
                assistant_id   TEXT PRIMARY KEY,
                name           TEXT NOT NULL DEFAULT '',
                display_name   TEXT NOT NULL DEFAULT '',
                description    TEXT NOT NULL DEFAULT '',
                runtime        TEXT NOT NULL DEFAULT '',
                owner_nickname TEXT NOT NULL DEFAULT '',
                owner_user_id  INTEGER,
                updated_at     TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        await db.commit()


def _stored_agent_card(row) -> dict:
    item = dict(row)
    aid = item.get("assistant_id") or ""
    return {
        "id": aid,
        "name": item.get("name") or aid,
        "display_name": item.get("display_name") or item.get("name") or aid,
        "description": item.get("description") or "",
        "visibility": "public",
        "runtime": item.get("runtime") or "",
        "owner_nickname": item.get("owner_nickname") or "",
        "online": False,
    }


async def prune_public_agent_cards() -> None:
    """超过 7 天没再上线的上架智能体，名片和它的对话一起删掉。"""
    global _last_prune_at
    now = time.monotonic()
    if now - _last_prune_at < 60:
        return
    _last_prune_at = now
    cutoff = f"NOW() - INTERVAL '{_PUBLIC_AGENT_KEEP}'"
    expired = f"""SELECT assistant_id FROM public_agent_cards WHERE updated_at < {cutoff}"""
    async with connect() as db:
        # 先清参与人，再清对话，最后清名片。智能体还在 7 天窗口内的记录不动。
        await db.execute(
            f"""DELETE FROM agent_chat_share_members
                WHERE share_id IN (
                  SELECT id FROM agent_chat_shares
                  WHERE assistant_id IN ({expired})
                )"""
        )
        await db.execute(
            f"DELETE FROM agent_chat_shares WHERE assistant_id IN ({expired})"
        )
        await db.execute(
            f"DELETE FROM public_agent_cards WHERE updated_at < {cutoff}"
        )
        await db.commit()


async def replace_owner_public_agents(owner_user_id: int, cards: list) -> None:
    """补上这一端正在出租的公开智能体，并刷新活跃时间。

    同一用户可以同时从多台终端出租。这里只合并写入，不删掉其他终端已经上架的名片。
    空列表多半是还没探测完，也不清除上次的名片。超过 7 天没再出现的才由清理逻辑删掉。
    """
    if not owner_user_id:
        return
    keep = []
    seen = set()
    for card in cards or []:
        if not isinstance(card, dict):
            continue
        if (card.get("visibility") or "public") != "public":
            continue
        aid = str(card.get("id") or "").strip()
        if not aid or aid in seen:
            continue
        seen.add(aid)
        keep.append(card)
    if not keep:
        return
    async with connect() as db:
        for card in keep:
            aid = str(card.get("id") or "").strip()
            await db.execute(
                """INSERT INTO public_agent_cards
                   (assistant_id, name, display_name, description, runtime, owner_nickname, owner_user_id, updated_at)
                   VALUES (?,?,?,?,?,?,?,NOW())
                   ON CONFLICT(assistant_id) DO UPDATE SET
                     name=excluded.name,
                     display_name=excluded.display_name,
                     description=excluded.description,
                     runtime=excluded.runtime,
                     owner_nickname=excluded.owner_nickname,
                     owner_user_id=excluded.owner_user_id,
                     updated_at=NOW()""",
                (
                    aid,
                    (card.get("name") or aid)[:200],
                    (card.get("display_name") or card.get("name") or aid)[:200],
                    (card.get("description") or "")[:2000],
                    (card.get("runtime") or "")[:80],
                    (card.get("owner_nickname") or "")[:80],
                    owner_user_id,
                ),
            )
        await db.commit()
    await prune_public_agent_cards()


async def stored_public_agent_cards_by_owner() -> dict[int, list[dict]]:
    """按出租账号分组的上架名片。给在线但内存名片被清掉的那一台挂回去，不进公开响应。"""
    await prune_public_agent_cards()
    async with connect() as db:
        async with db.execute(
            f"""SELECT assistant_id, name, display_name, description, runtime, owner_user_id
               FROM public_agent_cards
               WHERE owner_user_id IS NOT NULL
                 AND updated_at >= NOW() - INTERVAL '{_PUBLIC_AGENT_KEEP}'
               ORDER BY updated_at DESC"""
        ) as cur:
            rows = await cur.fetchall()
    grouped: dict[int, list[dict]] = {}
    for row in rows:
        item = dict(row)
        try:
            uid = int(item.get("owner_user_id"))
        except (TypeError, ValueError):
            continue
        aid = str(item.get("assistant_id") or "").strip()
        if not aid:
            continue
        grouped.setdefault(uid, []).append({
            "id": aid,
            "name": item.get("name") or aid,
            "display_name": item.get("display_name") or item.get("name") or aid,
            "description": item.get("description") or "",
            "visibility": "public",
            "runtime": item.get("runtime") or "",
        })
    return grouped


async def list_stored_public_agents() -> list[dict]:
    """最近 7 天内上线过的上架智能体。"""
    await prune_public_agent_cards()
    async with connect() as db:
        async with db.execute(
            f"""SELECT assistant_id, name, display_name, description, runtime, owner_nickname
               FROM public_agent_cards
               WHERE updated_at >= NOW() - INTERVAL '{_PUBLIC_AGENT_KEEP}'
               ORDER BY updated_at DESC"""
        ) as cur:
            rows = await cur.fetchall()
    return [_stored_agent_card(r) for r in rows]


async def get_stored_public_agent(assistant_id: str) -> Optional[dict]:
    aid = (assistant_id or "").strip()
    if not aid:
        return None
    async with connect() as db:
        async with db.execute(
            f"""SELECT assistant_id, name, display_name, description, runtime, owner_nickname
               FROM public_agent_cards
               WHERE assistant_id=?
                 AND updated_at >= NOW() - INTERVAL '{_PUBLIC_AGENT_KEEP}'""",
            (aid,),
        ) as cur:
            row = await cur.fetchone()
    if not row:
        return None
    return _stored_agent_card(row)


async def create_agent_chat_share(assistant_id: str, messages_json: str, user_id: Optional[int] = None) -> str:
    share_id = secrets.token_urlsafe(9)
    preview = _preview_from_messages_json(messages_json)
    async with connect() as db:
        await db.execute(
            """INSERT INTO agent_chat_shares(id, assistant_id, user_id, messages, updated_at, preview)
               VALUES(?,?,?,?,NOW(),?)""",
            (share_id, assistant_id, user_id, messages_json, preview),
        )
        if user_id:
            await db.execute(
                """INSERT INTO agent_chat_share_members(share_id, user_id, role)
                   VALUES(?,?,'owner')
                   ON CONFLICT(share_id, user_id) DO NOTHING""",
                (share_id, user_id),
            )
        await db.commit()
    return share_id


async def set_share_cli_session(share_id: str, cli_session_id: str) -> None:
    """记下这条分享正在用的 CLI 会话，下一次接话才能续上。"""
    sid = str(cli_session_id or "").strip()[:80]
    safe = str(share_id or "").strip()
    if not safe or not sid:
        return
    async with connect() as db:
        await db.execute(
            "UPDATE agent_chat_shares SET cli_session_id=? WHERE id=?",
            (sid, safe),
        )
        await db.commit()


async def get_agent_chat_share(share_id: str) -> Optional[dict]:
    # 智能体已过存活期时，分享链接也一并失效
    await prune_public_agent_cards()
    async with connect() as db:
        async with db.execute(
            """SELECT s.id, s.assistant_id, s.user_id, s.messages, s.created_at, s.cli_session_id,
                      s.turn_token, s.turn_author, s.turn_text, s.turn_at, s.turn_task_id, s.turn_started_at, s.turn_user_id,
                      u.nickname AS author_nickname, u.email AS author_email
               FROM agent_chat_shares s
               LEFT JOIN users u ON u.id = s.user_id
               WHERE s.id=?""",
            (share_id,),
        ) as cur:
            row = await cur.fetchone()
    if not row:
        return None
    return dict(row)


async def list_agent_chat_shares(assistant_id: str, viewer_id: int, include_all: bool = False) -> list[dict]:
    """当前用户自己分享的对话。智能体主人能看到这个智能体下所有人的分享。"""
    await prune_public_agent_cards()
    sql = """SELECT s.id, s.user_id, s.messages, s.created_at,
                    u.nickname AS author_nickname, u.email AS author_email
             FROM agent_chat_shares s
             LEFT JOIN users u ON u.id = s.user_id
             WHERE s.assistant_id=?"""
    args: list = [assistant_id]
    if not include_all:
        sql += " AND s.user_id=?"
        args.append(viewer_id)
    sql += " ORDER BY s.created_at ASC LIMIT 40"
    async with connect() as db:
        async with db.execute(sql, tuple(args)) as cur:
            rows = await cur.fetchall()
    return [dict(row) for row in rows]


async def ensure_share_member(share_id: str, user_id: int, role: str = "member") -> None:
    """记下参与人。已经是发起人的不再降成参与人。"""
    safe_role = "owner" if role == "owner" else "member"
    async with connect() as db:
        await db.execute(
            """INSERT INTO agent_chat_share_members(share_id, user_id, role)
               VALUES(?,?,?)
               ON CONFLICT(share_id, user_id) DO UPDATE SET
                 role=CASE
                   WHEN agent_chat_share_members.role='owner' OR EXCLUDED.role='owner' THEN 'owner'
                   ELSE agent_chat_share_members.role
                 END""",
            (share_id, int(user_id), safe_role),
        )
        await db.commit()


async def list_share_participants(share_id: str) -> list[dict]:
    """参与这条对话的人。发起人在前，只给出显示名和头像。"""
    safe = str(share_id or "").strip()
    if not safe:
        return []
    async with connect() as db:
        async with db.execute(
            """SELECT u.nickname, u.email, u.avatar_url, m.role
               FROM agent_chat_share_members m
               JOIN users u ON u.id = m.user_id
               WHERE m.share_id=?
               ORDER BY CASE WHEN m.role='owner' THEN 0 ELSE 1 END, m.user_id""",
            (safe,),
        ) as cur:
            rows = await cur.fetchall()
        async with db.execute(
            """SELECT name, avatar FROM agent_chat_share_guests
               WHERE share_id=? ORDER BY created_at, name""",
            (safe,),
        ) as cur:
            guests = await cur.fetchall()
    from agent_chat_share import share_author_label
    out = []
    seen = set()
    for row in rows:
        item = dict(row)
        name = share_author_label(item.get("nickname"), item.get("email"))
        if not name or name in seen:
            continue
        seen.add(name)
        avatar = str(item.get("avatar_url") or "").strip()
        if not avatar.startswith("/avatar/"):
            avatar = ""
        out.append({"name": name, "avatar": avatar})
    for row in guests:
        item = dict(row)
        name = str(item.get("name") or "").strip()[:40]
        if not name or name in seen:
            continue
        seen.add(name)
        avatar = str(item.get("avatar") or "").strip()
        if not avatar.startswith("/avatar/"):
            avatar = ""
        out.append({"name": name, "avatar": avatar})
    return out


async def ensure_share_guest(share_id: str, guest_key: str) -> Optional[dict]:
    """给未登录的人分配「访客N」和一张随机头像。同一把钥匙重复打开还是同一个人。"""
    import re

    from agent_chat_share import next_guest_label

    safe = str(share_id or "").strip()
    key = str(guest_key or "").strip()[:40]
    if not safe or not re.fullmatch(r"[A-Za-z0-9_-]{8,40}", key):
        return None
    async with connect() as db:
        for _ in range(3):
            async with db.execute(
                "SELECT name, avatar FROM agent_chat_share_guests WHERE share_id=? AND guest_key=?",
                (safe, key),
            ) as cur:
                row = await cur.fetchone()
            if row:
                item = dict(row)
                return {"name": str(item.get("name") or "")[:40], "avatar": str(item.get("avatar") or "")}
            async with db.execute(
                "SELECT name FROM agent_chat_share_guests WHERE share_id=?",
                (safe,),
            ) as cur:
                taken = await cur.fetchall()
            label = next_guest_label([dict(item).get("name") for item in taken])
            avatar = pick_random_avatar_url()
            try:
                await db.execute(
                    """INSERT INTO agent_chat_share_guests(share_id, guest_key, name, avatar)
                       VALUES(?,?,?,?)""",
                    (safe, key, label, avatar),
                )
                await db.commit()
            except Exception:
                # 两个人同时领号时，后到的换下一个号
                continue
            return {"name": label, "avatar": avatar}
    return None


async def list_agent_chat_history(assistant_id: str, viewer_id: int, limit: int = 5) -> list[dict]:
    """最近几条对话的标题。不读正文，点开某一条再单独取。"""
    await prune_public_agent_cards()
    lim = 5 if not isinstance(limit, int) else max(1, min(limit, 8))
    sql = """SELECT s.id, s.user_id, s.preview, s.created_at,
                    COALESCE(s.updated_at, s.created_at) AS updated_at,
                    u.nickname AS author_nickname, u.email AS author_email
             FROM agent_chat_shares s
             LEFT JOIN users u ON u.id = s.user_id
             WHERE s.assistant_id=?
               AND (
                 s.user_id=?
                 OR EXISTS (
                   SELECT 1 FROM agent_chat_share_members m
                   WHERE m.share_id=s.id AND m.user_id=?
                 )
               )
             ORDER BY COALESCE(s.updated_at, s.created_at) DESC
             LIMIT ?"""
    async with connect() as db:
        async with db.execute(sql, (assistant_id, viewer_id, viewer_id, lim)) as cur:
            rows = await cur.fetchall()
    return [dict(row) for row in rows]


async def delete_owned_agent_chat(share_id: str, user_id: int) -> bool:
    """只删自己发起的对话。参与者删不掉，别人的记录也不暴露。"""
    safe = str(share_id or "").strip()
    if not safe or not user_id:
        return False
    async with connect() as db:
        async with db.execute(
            "SELECT user_id FROM agent_chat_shares WHERE id=?",
            (safe,),
        ) as cur:
            row = await cur.fetchone()
        if not row or int(dict(row).get("user_id") or 0) != int(user_id):
            return False
        await db.execute("DELETE FROM agent_chat_share_members WHERE share_id=?", (safe,))
        await db.execute(
            "DELETE FROM agent_chat_shares WHERE id=? AND user_id=?",
            (safe, int(user_id)),
        )
        await db.commit()
    return True


async def replace_agent_chat_share_messages(share_id: str, messages_json: str) -> None:
    preview = _preview_from_messages_json(messages_json)
    async with connect() as db:
        await db.execute(
            "UPDATE agent_chat_shares SET messages=?, preview=?, updated_at=NOW() WHERE id=?",
            (messages_json, preview, share_id),
        )
        await db.commit()


def _clear_turn_sql() -> str:
    return "turn_token=NULL, turn_author='', turn_text='', turn_at=NULL, turn_task_id=NULL, turn_started_at=NULL, turn_user_id=NULL"


async def clear_expired_share_turn(share_id: str) -> None:
    """没开任务的占位很快放开，跑太久的一轮也放开，避免别人一直等。"""
    async with connect() as db:
        await db.execute(
            f"""UPDATE agent_chat_shares SET {_clear_turn_sql()}
                WHERE id=? AND turn_token IS NOT NULL AND (
                    turn_started_at IS NULL
                    OR turn_started_at < NOW() - INTERVAL '20 minutes'
                    OR (COALESCE(turn_task_id, '') = '' AND turn_started_at < NOW() - INTERVAL '30 seconds')
                )""",
            (share_id,),
        )
        await db.commit()


async def claim_share_turn(
    share_id: str,
    token: str,
    author: str,
    text: str,
    spoken_at: int,
    user_id: Optional[int] = None,
    same_author: str = "",
) -> bool:
    """谁先抢到谁说。同一账号换个页面可以接上自己这一轮，不把任务号清掉。

    发言时间用云端时钟。spoken_at 不再采用，避免各端时钟不一致。
    """
    import time

    uid = int(user_id) if user_id else 0
    label = str(same_author or "").strip()[:40]
    cloud_at = int(time.time() * 1000)
    # 同一令牌、同一账号，或还没记下账号但署名就是本人：都算自己的这一轮
    keep = "turn_token=? OR (? > 0 AND turn_user_id=?) OR (? <> '' AND COALESCE(turn_user_id, 0)=0 AND turn_author=?)"
    async with connect() as db:
        cur = await db.execute(
            f"""UPDATE agent_chat_shares
               SET turn_token=?,
                   turn_author=?,
                   turn_text=?,
                   turn_at=CASE WHEN {keep} AND COALESCE(turn_at, 0) > 0 THEN turn_at ELSE ? END,
                   turn_user_id=CASE WHEN ? > 0 THEN ? ELSE turn_user_id END,
                   updated_at=NOW(),
                   turn_task_id=CASE WHEN {keep} THEN turn_task_id ELSE NULL END,
                   turn_started_at=CASE WHEN {keep} THEN COALESCE(turn_started_at, NOW()) ELSE NOW() END
               WHERE id=? AND (turn_token IS NULL OR turn_token='' OR {keep})""",
            (
                token, author, text,
                token, uid, uid, label, label, cloud_at,
                uid, uid,
                token, uid, uid, label, label,
                token, uid, uid, label, label,
                share_id,
                token, uid, uid, label, label,
            ),
        )
        await db.commit()
    return cur.rowcount > 0


async def release_share_turn_for_task(task_id: str, output: str = "") -> None:
    """智能体这轮已经结束就放开输入，并把这句回复写入分享。

    不再干等发起方的页面来交还发言权。
    """
    import json as _json

    from agent_chat_share import append_share_turns

    task_id = str(task_id or "").strip()
    if not task_id:
        return
    async with connect() as db:
        async with db.execute(
            """SELECT id, messages, turn_text, turn_author, turn_at
               FROM agent_chat_shares WHERE turn_task_id=?""",
            (task_id,),
        ) as cur:
            row = await cur.fetchone()
        if not row:
            return
        row = dict(row)
        try:
            existing = _json.loads(row.get("messages") or "[]")
        except Exception:
            existing = []
        if not isinstance(existing, list):
            existing = []
        tail = []
        spoken = str(row.get("turn_text") or "").strip()
        if spoken:
            user = {"role": "user", "content": spoken[:80_000]}
            author = str(row.get("turn_author") or "").strip()[:40]
            if author:
                user["author"] = author
            if isinstance(row.get("turn_at"), (int, float)) and row["turn_at"] > 0:
                user["at"] = int(row["turn_at"])
            tail.append(user)
        answer = str(output or "").strip()
        if answer:
            tail.append({"role": "assistant", "content": answer[:80_000]})
        import time as _time
        now_ms = int(_time.time() * 1000)
        user_at = int(tail[0]["at"]) if tail and isinstance(tail[0].get("at"), (int, float)) else None
        merged = append_share_turns(existing, tail, now_ms=now_ms, user_at=user_at) if tail else existing
        blob = _json.dumps(merged, ensure_ascii=False)
        preview = _preview_from_messages_json(blob)
        await db.execute(
            f"""UPDATE agent_chat_shares
                SET messages=?, preview=?, updated_at=NOW(), {_clear_turn_sql()}
                WHERE id=? AND turn_task_id=?""",
            (blob, preview, row["id"], task_id),
        )
        await db.commit()


async def set_share_turn_task(share_id: str, token: str, task_id: str) -> bool:
    async with connect() as db:
        cur = await db.execute(
            "UPDATE agent_chat_shares SET turn_task_id=? WHERE id=? AND turn_token=?",
            (task_id, share_id, token),
        )
        await db.commit()
    return cur.rowcount > 0


async def finish_share_turn(share_id: str, token: str, messages_json: Optional[str]) -> bool:
    """这一轮说完才交出发言权。正文和锁在同一次更新里落盘。"""
    async with connect() as db:
        if messages_json is not None:
            preview = _preview_from_messages_json(messages_json)
            cur = await db.execute(
                f"UPDATE agent_chat_shares SET messages=?, preview=?, updated_at=NOW(), {_clear_turn_sql()} WHERE id=? AND turn_token=?",
                (messages_json, preview, share_id, token),
            )
        else:
            cur = await db.execute(
                f"UPDATE agent_chat_shares SET updated_at=NOW(), {_clear_turn_sql()} WHERE id=? AND turn_token=?",
                (share_id, token),
            )
        await db.commit()
    return cur.rowcount > 0


async def _migrate_password_reset_codes() -> None:
    """早期库补齐忘记密码验证码表。"""
    async with connect() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS password_reset_codes (
                id         SERIAL PRIMARY KEY,
                email      TEXT NOT NULL,
                code_hash  TEXT NOT NULL,
                expires_at TIMESTAMPTZ NOT NULL,
                attempts   INTEGER DEFAULT 0,
                used       INTEGER DEFAULT 0,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_pwd_reset_email ON password_reset_codes(email)"
        )
        await db.commit()


async def _migrate_community_catalog_installs() -> None:
    """社区 skill 纳管结算记录：同用户同 catalog_id 只扣一次。"""
    async with connect() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS community_catalog_installs (
                id               SERIAL PRIMARY KEY,
                user_id          INTEGER NOT NULL,
                catalog_id       TEXT NOT NULL,
                recommender_id   INTEGER,
                credits_charged  REAL NOT NULL DEFAULT 0,
                credits_awarded  REAL NOT NULL DEFAULT 0,
                created_at       TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(user_id, catalog_id)
            )
        """)
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_cci_catalog ON community_catalog_installs(catalog_id)"
        )
        # 存量库补齐积分配置键
        for k, v in [
            ("community_skill_install_cost", "8"),
            ("community_skill_recommend_reward", "5"),
        ]:
            await db.execute(
                "INSERT OR IGNORE INTO system_config(key,value) VALUES(?,?)", (k, v)
            )
        await db.commit()


async def _migrate_studio() -> None:
    """社区圈内容：场景(scene) + 插件(mod/设定)，从 coterie 原生搬入。
    owner_id NULL = 官方/预定义（仅管理员改）；插件 content 仅作者/管理员可见（内容保护）。"""
    async with connect() as db:
        # 场景：开箱即用的对话玩法
        await db.execute("""
            CREATE TABLE IF NOT EXISTS studio_scenes (
                id            SERIAL PRIMARY KEY,
                owner_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
                circle_id     INTEGER REFERENCES circles(id) ON DELETE SET NULL,
                is_public     INTEGER NOT NULL DEFAULT 0,
                name          TEXT NOT NULL,
                icon          TEXT DEFAULT '',
                intro         TEXT DEFAULT '',
                category      TEXT DEFAULT '',
                default_model TEXT DEFAULT '',
                persona       TEXT DEFAULT '',
                greeting      TEXT DEFAULT '',
                created_at    TIMESTAMPTZ DEFAULT NOW(),
                updated_at    TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_studio_scene_circle ON studio_scenes(circle_id)")
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_studio_scene_owner ON studio_scenes(owner_id)")

        # 插件：世界书式设定（type 固定 setting）。intro 公开、content 作者/管理员可见。
        await db.execute("""
            CREATE TABLE IF NOT EXISTS studio_mods (
                id               SERIAL PRIMARY KEY,
                owner_id         INTEGER REFERENCES users(id) ON DELETE CASCADE,
                name             TEXT NOT NULL,
                type             TEXT NOT NULL DEFAULT 'setting',
                intro            TEXT DEFAULT '',
                content          TEXT DEFAULT '{}',
                price            INTEGER NOT NULL DEFAULT 0,
                trigger          TEXT NOT NULL DEFAULT 'always',
                trigger_keywords TEXT DEFAULT '',
                created_at       TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_studio_mod_owner ON studio_mods(owner_id)")

        # 插件分享进圈（多对多；price 可覆盖 mod.price）
        await db.execute("""
            CREATE TABLE IF NOT EXISTS studio_circle_mods (
                circle_id  INTEGER NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
                mod_id     INTEGER NOT NULL REFERENCES studio_mods(id) ON DELETE CASCADE,
                shared_by  INTEGER REFERENCES users(id),
                price      INTEGER NOT NULL DEFAULT 0,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                PRIMARY KEY (circle_id, mod_id)
            )
        """)

        # 购买记录：买家可用不可见
        await db.execute("""
            CREATE TABLE IF NOT EXISTS studio_mod_purchases (
                id         SERIAL PRIMARY KEY,
                user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                mod_id     INTEGER NOT NULL REFERENCES studio_mods(id) ON DELETE CASCADE,
                price      INTEGER NOT NULL DEFAULT 0,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(user_id, mod_id)
            )
        """)
        await db.commit()


# ── 社区圈 · 场景 CRUD ────────────────────────────────────────────────────────
# 约定：DB 层返回完整行（含 content/persona/greeting）；由路由层决定是否投影掉私有字段。

def _scene_public(row: dict) -> dict:
    """场景公开视图：去掉 persona/greeting（运行时服务端注入，不下发）。"""
    d = dict(row)
    d.pop("persona", None)
    d.pop("greeting", None)
    return d


async def create_studio_scene(owner_id, data: dict) -> dict:
    async with connect() as db:
        async with db.execute(
            """INSERT INTO studio_scenes
               (owner_id, circle_id, is_public, name, icon, intro, category, default_model, persona, greeting)
               VALUES(?,?,?,?,?,?,?,?,?,?)""",
            (owner_id, data.get("circle_id"), 1 if data.get("is_public") else 0,
             data.get("name", ""), data.get("icon", ""), data.get("intro", ""),
             data.get("category", ""), data.get("default_model", ""),
             data.get("persona", ""), data.get("greeting", "")),
        ) as cur:
            sid = cur.lastrowid
        await db.commit()
        async with db.execute("SELECT * FROM studio_scenes WHERE id=?", (sid,)) as cur:
            return dict(await cur.fetchone())


async def update_studio_scene(scene_id: int, data: dict) -> Optional[dict]:
    fields, params = [], []
    for k in ("circle_id", "name", "icon", "intro", "category", "default_model", "persona", "greeting"):
        if k in data:
            fields.append(f"{k}=?"); params.append(data[k])
    if "is_public" in data:
        fields.append("is_public=?"); params.append(1 if data["is_public"] else 0)
    if not fields:
        return await get_studio_scene(scene_id)
    fields.append("updated_at=NOW()")
    params.append(scene_id)
    async with connect() as db:
        await db.execute(f"UPDATE studio_scenes SET {', '.join(fields)} WHERE id=?", tuple(params))
        await db.commit()
    return await get_studio_scene(scene_id)


async def delete_studio_scene(scene_id: int) -> None:
    async with connect() as db:
        await db.execute("DELETE FROM studio_scenes WHERE id=?", (scene_id,))
        await db.commit()


async def get_studio_scene(scene_id: int) -> Optional[dict]:
    async with connect() as db:
        async with db.execute("SELECT * FROM studio_scenes WHERE id=?", (scene_id,)) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None


async def list_official_scenes() -> list:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM studio_scenes WHERE owner_id IS NULL ORDER BY id DESC") as cur:
            return [dict(r) async for r in cur]


async def list_scenes_owned(owner_id: int) -> list:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM studio_scenes WHERE owner_id=? ORDER BY id DESC", (owner_id,)) as cur:
            return [dict(r) async for r in cur]


async def list_circle_scenes(circle_id: int) -> list:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM studio_scenes WHERE circle_id=? ORDER BY id DESC", (circle_id,)) as cur:
            return [dict(r) async for r in cur]


# ── 社区圈 · 插件 CRUD ────────────────────────────────────────────────────────

def _mod_public(row: dict) -> dict:
    """插件公开视图：去掉 content 原文（作者/管理员之外不可见）。"""
    d = dict(row)
    d.pop("content", None)
    return d


async def create_studio_mod(owner_id, data: dict) -> dict:
    kws = data.get("trigger_keywords") or ""
    if isinstance(kws, (list, tuple)):
        kws = ",".join(str(x) for x in kws)
    content = data.get("content")
    if not isinstance(content, str):
        content = json.dumps(content or {}, ensure_ascii=False)
    async with connect() as db:
        async with db.execute(
            """INSERT INTO studio_mods
               (owner_id, name, type, intro, content, price, trigger, trigger_keywords)
               VALUES(?,?,?,?,?,?,?,?)""",
            (owner_id, data.get("name", ""), data.get("type", "setting"),
             data.get("intro", ""), content, int(data.get("price") or 0),
             data.get("trigger", "always"), kws),
        ) as cur:
            mid = cur.lastrowid
        await db.commit()
        async with db.execute("SELECT * FROM studio_mods WHERE id=?", (mid,)) as cur:
            return dict(await cur.fetchone())


async def update_studio_mod(mod_id: int, data: dict) -> Optional[dict]:
    fields, params = [], []
    for k in ("name", "type", "intro", "trigger"):
        if k in data:
            fields.append(f"{k}=?"); params.append(data[k])
    if "content" in data:
        c = data["content"]
        if not isinstance(c, str):
            c = json.dumps(c or {}, ensure_ascii=False)
        fields.append("content=?"); params.append(c)
    if "price" in data:
        fields.append("price=?"); params.append(int(data["price"] or 0))
    if "trigger_keywords" in data:
        kws = data["trigger_keywords"] or ""
        if isinstance(kws, (list, tuple)):
            kws = ",".join(str(x) for x in kws)
        fields.append("trigger_keywords=?"); params.append(kws)
    if not fields:
        return await get_studio_mod(mod_id)
    params.append(mod_id)
    async with connect() as db:
        await db.execute(f"UPDATE studio_mods SET {', '.join(fields)} WHERE id=?", tuple(params))
        await db.commit()
    return await get_studio_mod(mod_id)


async def delete_studio_mod(mod_id: int) -> None:
    async with connect() as db:
        await db.execute("DELETE FROM studio_mods WHERE id=?", (mod_id,))
        await db.commit()


async def get_studio_mod(mod_id: int) -> Optional[dict]:
    async with connect() as db:
        async with db.execute("SELECT * FROM studio_mods WHERE id=?", (mod_id,)) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None


async def list_official_mods() -> list:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM studio_mods WHERE owner_id IS NULL ORDER BY id DESC") as cur:
            return [dict(r) async for r in cur]


async def list_mods_owned(owner_id: int) -> list:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM studio_mods WHERE owner_id=? ORDER BY id DESC", (owner_id,)) as cur:
            return [dict(r) async for r in cur]


async def share_mod_to_circle(circle_id: int, mod_id: int, shared_by: int, price: int) -> None:
    async with connect() as db:
        await db.execute(
            """INSERT INTO studio_circle_mods(circle_id, mod_id, shared_by, price)
               VALUES(?,?,?,?)
               ON CONFLICT(circle_id, mod_id) DO UPDATE SET price=EXCLUDED.price""",
            (circle_id, mod_id, shared_by, int(price or 0)),
        )
        await db.commit()


async def unshare_mod_from_circle(circle_id: int, mod_id: int) -> None:
    async with connect() as db:
        await db.execute(
            "DELETE FROM studio_circle_mods WHERE circle_id=? AND mod_id=?", (circle_id, mod_id))
        await db.commit()


async def list_circle_mods(circle_id: int) -> list:
    """圈内插件：join studio_mods 带出元数据（不含 content），price 取圈内定价。"""
    async with connect() as db:
        async with db.execute(
            """SELECT m.id, m.owner_id, m.name, m.type, m.intro, m.trigger, m.trigger_keywords,
                      cm.price, cm.shared_by, u.nickname AS author
               FROM studio_circle_mods cm
               JOIN studio_mods m ON m.id=cm.mod_id
               LEFT JOIN users u ON u.id=m.owner_id
               WHERE cm.circle_id=?
               ORDER BY cm.created_at DESC""",
            (circle_id,),
        ) as cur:
            return [dict(r) async for r in cur]


async def user_has_purchased_mod(user_id: int, mod_id: int) -> bool:
    async with connect() as db:
        async with db.execute(
            "SELECT 1 FROM studio_mod_purchases WHERE user_id=? AND mod_id=?", (user_id, mod_id)) as cur:
            return (await cur.fetchone()) is not None


async def list_purchased_mod_ids(user_id: int) -> list[int]:
    async with connect() as db:
        async with db.execute(
            "SELECT mod_id FROM studio_mod_purchases WHERE user_id=?", (user_id,)) as cur:
            return [row[0] async for row in cur]


async def record_mod_purchase(user_id: int, mod_id: int, price: int) -> None:
    async with connect() as db:
        await db.execute(
            "INSERT OR IGNORE INTO studio_mod_purchases(user_id, mod_id, price) VALUES(?,?,?)",
            (user_id, mod_id, int(price or 0)),
        )
        await db.commit()


async def get_community_catalog_install(user_id: int, catalog_id: str) -> dict | None:
    async with connect() as db:
        async with db.execute(
            """SELECT user_id, catalog_id, recommender_id, credits_charged, credits_awarded, created_at
               FROM community_catalog_installs WHERE user_id=? AND catalog_id=?""",
            (user_id, catalog_id),
        ) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None


async def record_community_catalog_install(
    *,
    user_id: int,
    catalog_id: str,
    recommender_id: int | None,
    credits_charged: float,
    credits_awarded: float,
) -> None:
    async with connect() as db:
        await db.execute(
            """INSERT INTO community_catalog_installs
               (user_id, catalog_id, recommender_id, credits_charged, credits_awarded)
               VALUES(?,?,?,?,?)
               ON CONFLICT(user_id, catalog_id) DO NOTHING""",
            (user_id, catalog_id, recommender_id, credits_charged, credits_awarded),
        )
        await db.commit()


async def _migrate() -> None:
    """补齐早期 SQLite 库缺失列（仅 api_keys.user_id）"""
    async with connect() as db:
        async with db.execute("PRAGMA table_info(api_keys)") as cur:
            cols = {r[1] for r in await cur.fetchall()}
        if "user_id" not in cols:
            await db.execute("ALTER TABLE api_keys ADD COLUMN user_id INTEGER REFERENCES users(id)")
        await db.commit()


async def _migrate_checkins() -> None:
    """补齐 checkins 表和 checkin_reward 配置（早期数据库无此表）"""
    async with connect() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS checkins (
                id         SERIAL PRIMARY KEY,
                user_id    INTEGER NOT NULL REFERENCES users(id),
                date       TEXT NOT NULL,
                credits    REAL NOT NULL DEFAULT 0,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(user_id, date)
            )
        """)
        await db.execute(
            "INSERT OR IGNORE INTO system_config(key,value) VALUES('checkin_reward','5')"
        )
        await db.commit()


async def _migrate_spin_logs() -> None:
    """Add spin_logs table and config keys for databases created before this feature."""
    async with connect() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS spin_logs (
                id         SERIAL PRIMARY KEY,
                user_id    INTEGER NOT NULL REFERENCES users(id),
                date       TEXT NOT NULL,
                credits    REAL NOT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        await db.execute("INSERT OR IGNORE INTO system_config(key,value) VALUES('spin_daily_limit','3')")
        await db.execute("INSERT OR IGNORE INTO system_config(key,value) VALUES('spin_max_credits','50')")
        await db.commit()


async def _migrate_virtual_agents() -> None:
    """补齐 virtual_agents 表和 users.is_virtual 列（早期数据库无此结构）"""
    async with connect() as db:
        async with db.execute("PRAGMA table_info(users)") as cur:
            cols = {r[1] for r in await cur.fetchall()}
        if "is_virtual" not in cols:
            await db.execute("ALTER TABLE users ADD COLUMN is_virtual INTEGER DEFAULT 0")
        await db.execute("""
            CREATE TABLE IF NOT EXISTS virtual_agents (
                id          SERIAL PRIMARY KEY,
                name        TEXT NOT NULL,
                base_url    TEXT NOT NULL,
                api_key     TEXT NOT NULL,
                api_style   TEXT NOT NULL DEFAULT 'openai',
                models      TEXT NOT NULL DEFAULT '[]',
                enabled     INTEGER DEFAULT 1,
                user_id     INTEGER REFERENCES users(id),
                credentials TEXT DEFAULT '',
                owner_user_id INTEGER REFERENCES users(id),
                created_at  TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        # 为旧库补列：credentials（OAuth 凭证 JSON）、owner_user_id（个人供给源归属，NULL=全局）
        async with db.execute("PRAGMA table_info(virtual_agents)") as cur:
            vcols = {r[1] for r in await cur.fetchall()}
        if "credentials" not in vcols:
            await db.execute("ALTER TABLE virtual_agents ADD COLUMN credentials TEXT DEFAULT ''")
        if "owner_user_id" not in vcols:
            await db.execute("ALTER TABLE virtual_agents ADD COLUMN owner_user_id INTEGER")
        await db.commit()


async def _migrate_image_support() -> None:
    """Add model_type column to model_configs and image_tokens_weight system config."""
    async with connect() as db:
        async with db.execute("PRAGMA table_info(model_configs)") as cur:
            cols = {r[1] for r in await cur.fetchall()}
        if "model_type" not in cols:
            await db.execute(
                "ALTER TABLE model_configs ADD COLUMN model_type TEXT NOT NULL DEFAULT 'chat'"
            )
        await db.execute(
            "INSERT OR IGNORE INTO system_config(key,value) VALUES('image_tokens_weight','2000')"
        )
        await db.commit()


async def _migrate_apikey_default_open() -> None:
    """一次性迁移：全体用户默认可自助创建 API Key（无需管理员预先开通）"""
    async with connect() as db:
        async with db.execute(
            "SELECT 1 FROM system_config WHERE key='migrate_selfserve_apikey_v1'"
        ) as cur:
            if await cur.fetchone():
                return
        await db.execute("UPDATE users SET can_create_apikey=1")
        await db.execute(
            "INSERT INTO system_config(key,value) VALUES('migrate_selfserve_apikey_v1','1')"
        )
        await db.commit()


# ── api_keys ──────────────────────────────────────────────────────────────────

async def create_key(note: str, user_id: Optional[int] = None) -> dict:
    key = "sk-" + secrets.token_urlsafe(32)
    async with connect() as db:
        cur = await db.execute(
            "INSERT INTO api_keys (key, note, user_id) VALUES (?,?,?)",
            (key, note, user_id),
        )
        await db.commit()
        return {
            "id": cur.lastrowid,
            "key": key,
            "note": note,
            "is_active": 1,
            "user_id": user_id,
            "created_at": datetime.now().isoformat(timespec="seconds"),
        }


async def list_keys(user_id: Optional[int] = None) -> list[dict]:
    async with connect() as db:
        if user_id is None:
            sql = "SELECT * FROM api_keys ORDER BY created_at DESC"
            args = ()
        else:
            sql = "SELECT * FROM api_keys WHERE user_id=? ORDER BY created_at DESC"
            args = (user_id,)
        async with db.execute(sql, args) as cur:
            return [dict(r) for r in await cur.fetchall()]


async def set_key_active(key_id: int, is_active: bool, user_id: Optional[int] = None) -> None:
    async with connect() as db:
        if user_id is None:
            await db.execute("UPDATE api_keys SET is_active=? WHERE id=?", (int(is_active), key_id))
        else:
            await db.execute(
                "UPDATE api_keys SET is_active=? WHERE id=? AND user_id=?",
                (int(is_active), key_id, user_id),
            )
        await db.commit()


async def delete_key(key_id: int, user_id: Optional[int] = None) -> None:
    async with connect() as db:
        if user_id is None:
            await db.execute("DELETE FROM api_keys WHERE id=?", (key_id,))
        else:
            await db.execute("DELETE FROM api_keys WHERE id=? AND user_id=?", (key_id, user_id))
        await db.commit()


async def verify_key(key: str) -> Optional[dict]:
    """返回 key 记录（含 user_id），无效/禁用返回 None"""
    async with connect() as db:
        async with db.execute(
            "SELECT id, user_id, is_active FROM api_keys WHERE key=?", (key,)
        ) as cur:
            row = await cur.fetchone()
            if row and row["is_active"]:
                return dict(row)
            return None


# ── users ─────────────────────────────────────────────────────────────────────

async def create_user(email: str, nickname: str, password_hash: str, referred_by: Optional[int]) -> dict:
    ref_code = "REF-" + secrets.token_urlsafe(6).upper()
    worker_key = "wk-" + secrets.token_urlsafe(32)
    avatar_url = pick_random_avatar_url()
    async with connect() as db:
        cur = await db.execute(
            """INSERT INTO users
               (email, nickname, password_hash, referral_code, referred_by, worker_key,
                can_create_apikey, avatar_url)
               VALUES (?,?,?,?,?,?,1,?)""",
            (email, nickname, password_hash, ref_code, referred_by, worker_key, avatar_url),
        )
        await db.commit()
        return {"id": cur.lastrowid, "email": email, "nickname": nickname,
                "referral_code": ref_code, "worker_key": worker_key}


async def get_user_by_email(email: str) -> Optional[dict]:
    # 大小写不敏感，便于找回密码时输入
    email_n = (email or "").strip()
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM users WHERE LOWER(email)=LOWER(?)",
            (email_n,),
        ) as cur:
            r = await cur.fetchone()
            return dict(r) if r else None


async def get_user_by_id(user_id: int) -> Optional[dict]:
    async with connect() as db:
        async with db.execute("SELECT * FROM users WHERE id=?", (user_id,)) as cur:
            r = await cur.fetchone()
            return dict(r) if r else None


async def get_user_by_worker_key(worker_key: str) -> Optional[dict]:
    async with connect() as db:
        async with db.execute("SELECT * FROM users WHERE worker_key=?", (worker_key,)) as cur:
            r = await cur.fetchone()
            return dict(r) if r else None


async def get_user_by_referral_code(code: str) -> Optional[dict]:
    async with connect() as db:
        async with db.execute("SELECT * FROM users WHERE referral_code=?", (code,)) as cur:
            r = await cur.fetchone()
            return dict(r) if r else None


async def list_users() -> list[dict]:
    async with connect() as db:
        async with db.execute(
            "SELECT id,email,nickname,credits_balance,credits_earned,credits_spent,"
            "can_create_apikey,referral_code,created_at FROM users ORDER BY created_at DESC"
        ) as cur:
            return [dict(r) for r in await cur.fetchall()]


async def set_user_apikey_permission(user_id: int, can: bool) -> None:
    async with connect() as db:
        await db.execute("UPDATE users SET can_create_apikey=? WHERE id=?", (int(can), user_id))
        await db.commit()


async def set_user_nickname(user_id: int, nickname: str) -> None:
    """管理员修改用户昵称"""
    async with connect() as db:
        await db.execute("UPDATE users SET nickname=? WHERE id=?", (nickname, user_id))
        await db.commit()


async def set_user_password(user_id: int, password_hash: str) -> None:
    """更新用户密码哈希（找回密码 / 管理员重置）"""
    async with connect() as db:
        await db.execute(
            "UPDATE users SET password_hash=? WHERE id=?",
            (password_hash, user_id),
        )
        await db.commit()


# 这些表是后来迁进去的，老库或还没跑过迁移时可能不存在。不存在就跳过，避免删账号事务被中断。
_DELETE_ACCOUNT_OPTIONAL = (
    "circle_join_requests",
    "agent_chat_shares",
    "agent_chat_share_members",
    "agent_chat_share_guests",
    "public_agent_cards",
    "agent_task_charges",
    "community_catalog_installs",
    "studio_circle_mods",
    "mesh_endpoints",
    "mesh_revocations",
    "mesh_approvals",
    "mesh_address_book",
    "mesh_hires",
)


async def _table_exists(db, name: str) -> bool:
    async with db.execute("SELECT to_regclass(?)", (name,)) as cur:
        row = await cur.fetchone()
    return bool(row and row[0])


async def delete_user_account(user_id: int) -> list[int] | None:
    """立刻删掉账号和挂在这个人身上的记录，不能恢复。

    他创建的圈子一并解散；别人圈子里他写的帖子、回复、点赞也去掉。
    成功时返回被解散的圈子 id（可能是空列表），方便调用方把内存里的圈子下线。
    用户不存在返回 None。
    """
    uid = int(user_id)
    async with connect() as db:
        await db.execute("BEGIN IMMEDIATE")
        async with db.execute("SELECT email FROM users WHERE id=?", (uid,)) as cur:
            row = await cur.fetchone()
        if not row:
            await db.execute("ROLLBACK")
            return None
        email = str(row["email"] or "")

        present = set()
        for name in _DELETE_ACCOUNT_OPTIONAL:
            if await _table_exists(db, name):
                present.add(name)

        async def go(sql: str, args: tuple = (), table: str | None = None) -> None:
            if table and table not in present:
                return
            await db.execute(sql, args)

        # 推荐关系只指向别人，不把别人的账号一起删掉
        await go("UPDATE users SET referred_by=NULL WHERE referred_by=?", (uid,))

        # 圈子：先清他写过的内容，再退出，最后解散他当圈主的圈子
        await go("DELETE FROM circle_post_replies WHERE author_id=?", (uid,))
        await go("DELETE FROM circle_announcement_likes WHERE user_id=?", (uid,))
        await go("DELETE FROM circle_announcements WHERE author_id=?", (uid,))
        await go("DELETE FROM circle_join_requests WHERE user_id=?", (uid,), "circle_join_requests")
        await go("DELETE FROM circle_members WHERE user_id=?", (uid,))
        # 供给源上的 circle_id 没有级联，先解开再删圈子
        await go(
            "UPDATE virtual_agents SET circle_id=NULL WHERE circle_id IN (SELECT id FROM circles WHERE owner_id=?)",
            (uid,),
        )
        async with db.execute("SELECT id FROM circles WHERE owner_id=?", (uid,)) as cur:
            circle_ids = [int(r["id"]) for r in await cur.fetchall()]
        await go("DELETE FROM circles WHERE owner_id=?", (uid,))

        # 账号凭证和用量
        await go("DELETE FROM api_keys WHERE user_id=?", (uid,))
        await go("DELETE FROM transactions WHERE user_id=?", (uid,))
        await go("DELETE FROM settlement_logs WHERE user_id=?", (uid,))
        await go("DELETE FROM purchase_orders WHERE user_id=?", (uid,))
        await go("DELETE FROM checkins WHERE user_id=?", (uid,))
        await go("DELETE FROM spin_logs WHERE user_id=?", (uid,))
        await go("DELETE FROM scene_routes WHERE user_id=?", (uid,))
        await go("DELETE FROM password_reset_codes WHERE lower(email)=lower(?)", (email,))

        # 他发布的工具连同版本、票据、任务一起去掉；用过别人工具的记录也去掉
        await go(
            """DELETE FROM tool_tasks
               WHERE user_id=?
                  OR tool_id IN (SELECT id FROM tools WHERE publisher_id=?)
                  OR ticket_id IN (SELECT ticket_id FROM tool_tickets WHERE user_id=?)""",
            (uid, uid, uid),
        )
        await go(
            """DELETE FROM tool_tickets
               WHERE user_id=? OR tool_id IN (SELECT id FROM tools WHERE publisher_id=?)""",
            (uid, uid),
        )
        await go(
            "DELETE FROM tool_versions WHERE tool_id IN (SELECT id FROM tools WHERE publisher_id=?)",
            (uid,),
        )
        await go("DELETE FROM tools WHERE publisher_id=?", (uid,))

        # 设备和供给源（含本机保存的密钥）
        await go(
            """DELETE FROM device_stats_snapshots
               WHERE user_id=? OR device_id IN (SELECT id FROM devices WHERE user_id=?)""",
            (uid, uid),
        )
        await go("DELETE FROM devices WHERE user_id=?", (uid,))
        await go("DELETE FROM virtual_agents WHERE user_id=? OR owner_user_id=?", (uid, uid))

        # 对话分享：他发起的整段删掉；他只是参与的，退出即可
        await go(
            """DELETE FROM agent_chat_share_guests
               WHERE share_id IN (SELECT id FROM agent_chat_shares WHERE user_id=?)""",
            (uid,),
            "agent_chat_share_guests",
        )
        await go(
            """DELETE FROM agent_chat_share_members
               WHERE user_id=? OR share_id IN (SELECT id FROM agent_chat_shares WHERE user_id=?)""",
            (uid, uid),
            "agent_chat_share_members",
        )
        await go("DELETE FROM agent_chat_shares WHERE user_id=?", (uid,), "agent_chat_shares")
        await go(
            "UPDATE agent_chat_shares SET turn_user_id=NULL WHERE turn_user_id=?",
            (uid,),
            "agent_chat_shares",
        )
        await go("DELETE FROM public_agent_cards WHERE owner_user_id=?", (uid,), "public_agent_cards")
        await go(
            "DELETE FROM agent_task_charges WHERE user_id=? OR owner_user=?",
            (uid, uid),
            "agent_task_charges",
        )
        await go(
            "DELETE FROM community_catalog_installs WHERE user_id=?",
            (uid,),
            "community_catalog_installs",
        )
        await go(
            "UPDATE community_catalog_installs SET recommender_id=NULL WHERE recommender_id=?",
            (uid,),
            "community_catalog_installs",
        )
        # 分享进别人圈子的插件：只去掉「谁分享的」，插件本身还是作者的
        await go(
            "UPDATE studio_circle_mods SET shared_by=NULL WHERE shared_by=?",
            (uid,),
            "studio_circle_mods",
        )

        await go(
            "DELETE FROM mesh_endpoints WHERE user_id=?",
            (uid,),
            "mesh_endpoints",
        )
        await go(
            "DELETE FROM mesh_revocations WHERE user_id=?",
            (uid,),
            "mesh_revocations",
        )
        await go(
            "DELETE FROM mesh_approvals WHERE user_id=?",
            (uid,),
            "mesh_approvals",
        )
        await go(
            "DELETE FROM mesh_address_book WHERE user_id=?",
            (uid,),
            "mesh_address_book",
        )
        await go(
            "DELETE FROM mesh_hires WHERE hirer_user=? OR worker_user=?",
            (uid, uid),
            "mesh_hires",
        )

        # 场景、插件、购买记录靠 users 上的 ON DELETE CASCADE 一起去掉
        await go("DELETE FROM users WHERE id=?", (uid,))
        await db.commit()
    return circle_ids


# ── 忘记密码验证码 ────────────────────────────────────────────────────────────

def _hash_reset_code(code: str) -> str:
    return hashlib.sha256(code.strip().encode()).hexdigest()


async def create_password_reset_code(email: str, ttl_minutes: int = 15) -> str:
    """作废该邮箱旧码，生成 6 位数字验证码并入库，返回明文 code。"""
    email_n = email.strip().lower()
    code = f"{secrets.randbelow(1_000_000):06d}"
    code_hash = _hash_reset_code(code)
    # asyncpg 要求 TIMESTAMPTZ 传 datetime，不能传 ISO 字符串
    expires = datetime.now(timezone.utc) + timedelta(minutes=ttl_minutes)
    async with connect() as db:
        # 旧码一律作废，避免多码并存
        await db.execute(
            "UPDATE password_reset_codes SET used=1 WHERE email=? AND used=0",
            (email_n,),
        )
        await db.execute(
            "INSERT INTO password_reset_codes(email, code_hash, expires_at) VALUES(?,?,?)",
            (email_n, code_hash, expires),
        )
        await db.commit()
    return code


async def recent_password_reset_count(email: str, within_seconds: int = 60) -> int:
    """统计近期发码次数（用于限流）。"""
    email_n = email.strip().lower()
    since = datetime.now(timezone.utc) - timedelta(seconds=within_seconds)
    async with connect() as db:
        async with db.execute(
            "SELECT COUNT(*) FROM password_reset_codes WHERE email=? AND created_at>=?",
            (email_n, since),
        ) as cur:
            row = await cur.fetchone()
            return int(row[0]) if row else 0


async def consume_password_reset_code(email: str, code: str, max_attempts: int = 5) -> bool:
    """校验验证码；成功则标记已用。过期 / 用尽 / 错误均返回 False。"""
    email_n = email.strip().lower()
    code_hash = _hash_reset_code(code)
    now = datetime.now(timezone.utc)
    async with connect() as db:
        async with db.execute(
            "SELECT id, code_hash, expires_at, attempts, used FROM password_reset_codes "
            "WHERE email=? AND used=0 ORDER BY id DESC LIMIT 1",
            (email_n,),
        ) as cur:
            row = await cur.fetchone()
        if not row:
            return False
        rid = row["id"] if hasattr(row, "keys") else row[0]
        stored = row["code_hash"] if hasattr(row, "keys") else row[1]
        expires_raw = row["expires_at"] if hasattr(row, "keys") else row[2]
        attempts = int(row["attempts"] if hasattr(row, "keys") else row[3])
        used = int(row["used"] if hasattr(row, "keys") else row[4])
        if used:
            return False
        # 兼容字符串 / datetime
        if isinstance(expires_raw, str):
            exp = datetime.fromisoformat(expires_raw.replace("Z", "+00:00"))
        else:
            exp = expires_raw
            if exp.tzinfo is None:
                exp = exp.replace(tzinfo=timezone.utc)
        if exp < now or attempts >= max_attempts:
            await db.execute("UPDATE password_reset_codes SET used=1 WHERE id=?", (rid,))
            await db.commit()
            return False
        if stored != code_hash:
            await db.execute(
                "UPDATE password_reset_codes SET attempts=attempts+1 WHERE id=?",
                (rid,),
            )
            await db.commit()
            return False
        await db.execute(
            "UPDATE password_reset_codes SET used=1 WHERE id=?",
            (rid,),
        )
        await db.commit()
        return True


async def adjust_user_credits(user_id: int, delta: float, note: str = "") -> float:
    """管理员手动调整积分，返回新余额"""
    async with connect() as db:
        async with db.execute("SELECT credits_balance FROM users WHERE id=?", (user_id,)) as cur:
            row = await cur.fetchone()
            if not row:
                raise ValueError("User not found")
            new_balance = row[0] + delta
        # credits_earned 只在充值（delta>=0）时增长，max(delta,0) 已守卫；
        # 不能把 ?>=0 放进 WHERE，否则扣分时整条 UPDATE 被跳过 → 余额没扣但流水照记，账实不符。
        await db.execute(
            "UPDATE users SET credits_balance=?, credits_earned=credits_earned+? WHERE id=?",
            (new_balance, max(delta, 0), user_id),
        )
        if delta < 0:
            await db.execute(
                "UPDATE users SET credits_spent=credits_spent+? WHERE id=?",
                (-delta, user_id),
            )
        await db.execute(
            "INSERT INTO transactions(user_id,type,delta,balance,note) VALUES(?,?,?,?,?)",
            (user_id, "adjust", delta, new_balance, note),
        )
        await db.commit()
        return new_balance


# ── 积分操作 ──────────────────────────────────────────────────────────────────

async def award_credits(user_id: int, delta: float, type_: str,
                        model_name: str = "", tokens: int = 0,
                        base_credits: float = 0, multiplier: float = 1.0,
                        note: str = "") -> float:
    """给用户增加积分，返回新余额"""
    async with connect() as db:
        async with db.execute("SELECT credits_balance FROM users WHERE id=?", (user_id,)) as cur:
            row = await cur.fetchone()
            if not row:
                return 0.0
            new_balance = row[0] + delta
        await db.execute(
            "UPDATE users SET credits_balance=?, credits_earned=credits_earned+? WHERE id=?",
            (new_balance, delta, user_id),
        )
        await db.execute(
            """INSERT INTO transactions
               (user_id,type,model_name,tokens,base_credits,multiplier,delta,balance,note)
               VALUES(?,?,?,?,?,?,?,?,?)""",
            (user_id, type_, model_name, tokens, base_credits, multiplier, delta, new_balance, note),
        )
        await db.commit()
        return new_balance


async def deduct_credits(user_id: int, delta: float, model_name: str = "", tokens: int = 0, tier: str = "p2p") -> tuple[bool, float]:
    """消费积分，余额不足返回 (False, balance)，成功返回 (True, new_balance)"""
    async with connect() as db:
        async with db.execute("SELECT credits_balance FROM users WHERE id=?", (user_id,)) as cur:
            row = await cur.fetchone()
            if not row or row[0] < delta:
                return False, (row[0] if row else 0.0)
            new_balance = row[0] - delta
        await db.execute(
            "UPDATE users SET credits_balance=?, credits_spent=credits_spent+? WHERE id=?",
            (new_balance, delta, user_id),
        )
        await db.execute(
            "INSERT INTO transactions(user_id,type,model_name,tokens,delta,balance,tier) VALUES(?,?,?,?,?,?,?)",
            (user_id, "consume", model_name, tokens, -delta, new_balance, tier),
        )
        await db.commit()
        return True, new_balance


async def record_gateway_usage(user_id: int, model_name: str, tokens: int, tier: str, provider_id: str = "") -> None:
    """Record a zero-cost gateway call (free/paid-direct tier) so it appears in stats."""
    async with connect() as db:
        async with db.execute("SELECT credits_balance FROM users WHERE id=?", (user_id,)) as cur:
            row = await cur.fetchone()
            if not row:
                return
            balance = row[0]
        await db.execute(
            "INSERT INTO transactions(user_id,type,model_name,tokens,delta,balance,tier) VALUES(?,?,?,?,?,?,?)",
            (user_id, "consume", model_name, tokens, 0.0, balance, tier),
        )
        await db.commit()


async def consume_credits_for_usage(
    user_id: int | None, model: str, usage: dict | None
) -> None:
    """按 OpenAI/兼容 usage 与模型消费率扣积分；无 user_id、无 tokens 或费率为 0 时跳过。"""
    if not user_id or not usage:
        return
    u = usage
    total_tokens = int(
        (u.get("prompt_tokens") or u.get("input_tokens") or 0)
        + (u.get("completion_tokens") or u.get("output_tokens") or 0)
    )
    if total_tokens <= 0 and u.get("total_tokens"):
        total_tokens = int(u["total_tokens"])
    if total_tokens <= 0:
        return
    rate = await get_consume_rate(model)
    if rate:
        cost = total_tokens / 1000 * rate
        await deduct_credits(user_id, cost, model_name=model, tokens=total_tokens)


async def get_transactions(user_id: int, limit: int = 50) -> list[dict]:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM transactions WHERE user_id=? ORDER BY created_at DESC LIMIT ?",
            (user_id, limit),
        ) as cur:
            return [dict(r) for r in await cur.fetchall()]


# ── model_configs ─────────────────────────────────────────────────────────────

async def list_model_configs(enabled_only: bool = False) -> list[dict]:
    async with connect() as db:
        sql = "SELECT * FROM model_configs"
        if enabled_only:
            sql += " WHERE enabled=1"
        sql += " ORDER BY tier, name"
        async with db.execute(sql) as cur:
            return [dict(r) for r in await cur.fetchall()]


# Worker 首次上报、后台尚未配置的模型：自动按 open 层默认倍率入库（不覆盖管理员已有配置）
_OPEN_DEFAULT_CONTRIBUTE = 8.0
_OPEN_DEFAULT_CONSUME = 5.0


async def ensure_default_open_models(
    names: list[str], model_types: dict[str, str] | None = None
) -> list[str]:
    """Insert missing model names with open defaults; update model_type if it changed.
    model_types maps name → type ('chat' | 'vision' | 'image' | 'embedding')."""
    if not names:
        return []
    model_types = model_types or {}
    created: list[str] = []
    async with connect() as db:
        for name in names:
            mtype = model_types.get(name, "chat")
            async with db.execute(
                "SELECT model_type FROM model_configs WHERE name=?", (name,)
            ) as cur:
                row = await cur.fetchone()
            if row is None:
                await db.execute(
                    """INSERT INTO model_configs
                       (name,display_name,tier,contribute_rate,consume_rate,enabled,model_type)
                       VALUES(?,?,?,?,?,?,?)""",
                    (name, name, "open", _OPEN_DEFAULT_CONTRIBUTE, _OPEN_DEFAULT_CONSUME, 1, mtype),
                )
                created.append(name)
            elif row[0] != mtype:
                # Worker re-registered with a different type — sync the column
                await db.execute(
                    "UPDATE model_configs SET model_type=? WHERE name=?", (mtype, name)
                )
        await db.commit()
    return created


async def upsert_model_config(
    name: str, display_name: str, tier: str,
    contribute_rate: float, consume_rate: float,
    enabled: bool, model_type: str = "chat"
) -> dict:
    async with connect() as db:
        await db.execute(
            """INSERT INTO model_configs
               (name,display_name,tier,contribute_rate,consume_rate,enabled,model_type)
               VALUES(?,?,?,?,?,?,?)
               ON CONFLICT(name) DO UPDATE SET
                 display_name=excluded.display_name,
                 tier=excluded.tier,
                 contribute_rate=excluded.contribute_rate,
                 consume_rate=excluded.consume_rate,
                 enabled=excluded.enabled,
                 model_type=excluded.model_type""",
            (name, display_name, tier, contribute_rate, consume_rate, int(enabled), model_type),
        )
        await db.commit()
    return {"name": name, "tier": tier, "contribute_rate": contribute_rate,
            "consume_rate": consume_rate, "enabled": enabled, "model_type": model_type}


async def delete_model_config(name: str) -> None:
    async with connect() as db:
        await db.execute("DELETE FROM model_configs WHERE name=?", (name,))
        await db.commit()


async def get_contribute_rate(model_name: str) -> Optional[float]:
    async with connect() as db:
        async with db.execute(
            "SELECT contribute_rate FROM model_configs WHERE name=? AND enabled=1", (model_name,)
        ) as cur:
            row = await cur.fetchone()
            return row[0] if row else None


async def get_consume_rate(model_name: str) -> Optional[float]:
    async with connect() as db:
        async with db.execute(
            "SELECT consume_rate FROM model_configs WHERE name=? AND enabled=1", (model_name,)
        ) as cur:
            row = await cur.fetchone()
            return row[0] if row else None


async def get_or_ensure_consume_rate(
    model_name: str, model_type: str = "chat"
) -> Optional[float]:
    """查询消费率；模型尚未入库时自动写入 open 层默认倍率（不覆盖管理员已有配置）。"""
    rate = await get_consume_rate(model_name)
    if rate is not None:
        return rate
    async with connect() as db:
        async with db.execute(
            "SELECT 1 FROM model_configs WHERE name=?", (model_name,)
        ) as cur:
            if await cur.fetchone():
                return None  # 已存在但被禁用等，尊重管理员配置
    created = await ensure_default_open_models([model_name], {model_name: model_type})
    if created:
        logger.info(
            "auto-created model_configs (open defaults): %s",
            model_name,
        )
    return await get_consume_rate(model_name)


async def get_image_tokens_weight() -> int:
    val = await get_config("image_tokens_weight", "2000")
    try:
        return int(val)
    except ValueError:
        return 2000


# ── settlement_logs ───────────────────────────────────────────────────────────

def _parse_settlement_resources(raw) -> list[str]:
    import json
    if isinstance(raw, list):
        return [str(x).strip() for x in raw if str(x).strip()]
    if not raw:
        return []
    try:
        data = json.loads(raw) if isinstance(raw, str) else raw
        if isinstance(data, list):
            return [str(x).strip() for x in data if str(x).strip()]
    except Exception:
        pass
    return []


async def log_settlement(worker_id: str, user_id: int, period_start: str, period_end: str,
                         online_mins: float, output_tokens: int, avg_latency: float,
                         success_rate: float, multiplier: float, credits_awarded: float,
                         resources: Optional[list] = None) -> None:
    """avg_latency 写入 avg_latency_ms 列：语义为首 Token 平均延迟（ms）。
    resources：本周期贡献的模型名或 agent:{id} 列表。"""
    import json
    res_json = json.dumps(
        [str(x).strip() for x in (resources or []) if str(x).strip()],
        ensure_ascii=False,
    )
    async with connect() as db:
        await db.execute(
            """INSERT INTO settlement_logs
               (worker_id,user_id,period_start,period_end,online_mins,output_tokens,
                avg_latency_ms,success_rate,multiplier,credits_awarded,resources)
               VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
            (worker_id, user_id, period_start, period_end, online_mins, output_tokens,
             avg_latency, success_rate, multiplier, credits_awarded, res_json),
        )
        await db.commit()


async def enqueue_contribution_batch(batch_key: str, payload: dict) -> None:
    """先持久化，再确认内存统计；同一快照重试不会重复入账。"""
    async with connect() as conn:
        await conn.execute(
            "INSERT INTO contribution_batches(batch_key,payload) VALUES(?,?) ON CONFLICT(batch_key) DO NOTHING",
            (batch_key, json.dumps(payload)),
        )
        await conn.commit()


async def pending_contribution_batches() -> list[dict]:
    async with connect() as conn:
        async with conn.execute("SELECT batch_key,payload FROM contribution_batches WHERE settled=0 ORDER BY id LIMIT 100") as cur:
            return [{"batch_key": r[0], **json.loads(r[1])} for r in await cur.fetchall()]


async def settle_contribution_batch(batch: dict, awards: list[dict]) -> bool:
    """余额、流水、结算记录和批次确认在同一事务中提交。"""
    async with connect() as conn:
        await conn.execute("BEGIN IMMEDIATE")
        async with conn.execute("SELECT settled FROM contribution_batches WHERE batch_key=? FOR UPDATE", (batch["batch_key"],)) as cur:
            row = await cur.fetchone()
        if not row or row[0]:
            return False
        async with conn.execute("SELECT credits_balance FROM users WHERE id=? FOR UPDATE", (batch["user_id"],)) as cur:
            user = await cur.fetchone()
        if not user:
            raise ValueError("contribution user not found")
        balance = user[0]
        total = 0.0
        for award in awards:
            balance += award["credits"]
            total += award["credits"]
            await conn.execute("""INSERT INTO transactions
                (user_id,type,model_name,tokens,base_credits,multiplier,delta,balance,note)
                VALUES(?,?,?,?,?,?,?,?,?)""", (
                batch["user_id"], "contribute", award["model"], award["tokens"],
                award["base"], batch["multiplier"], award["credits"], balance,
                f'worker={batch["worker_id"]} batch={batch["batch_key"]}',
            ))
        if total:
            await conn.execute("UPDATE users SET credits_balance=?, credits_earned=credits_earned+? WHERE id=?", (balance, total, batch["user_id"]))
            await conn.execute("""INSERT INTO settlement_logs
                (worker_id,user_id,period_start,period_end,online_mins,output_tokens,
                avg_latency_ms,success_rate,multiplier,credits_awarded,resources)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
                batch["worker_id"], batch["user_id"], batch["period_start"], batch["period_end"],
                batch["online_mins"], batch["output_tokens"], batch["avg_latency"],
                batch["success_rate"], batch["multiplier"], total,
                json.dumps([a["model"] for a in awards], ensure_ascii=False),
            ))
        await conn.execute("UPDATE contribution_batches SET settled=1 WHERE batch_key=?", (batch["batch_key"],))
        await conn.commit()
        return True


async def get_settlements(user_id: int, limit: int = 30) -> list[dict]:
    """返回最近结算；resources 仅读库内已存值（写入时由 settler / agent_task 填充）。
    不在读路径做历史回填，避免拖垮 /user/settlements。"""
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM settlement_logs WHERE user_id=? ORDER BY created_at DESC LIMIT ?",
            (user_id, limit),
        ) as cur:
            rows = [dict(r) for r in await cur.fetchall()]
    for r in rows:
        r["resources"] = _parse_settlement_resources(r.get("resources"))
    return rows


async def get_contribute_summary(user_id: int) -> dict:
    """交易页汇总：累计贡献 token、赚取积分及 P2P 使用节省金额。"""
    from credit_pricing import credits_to_cny, cny_per_million_tokens

    async with connect() as db:
        async with db.execute(
            """SELECT COALESCE(SUM(tokens), 0) AS tokens,
                      COALESCE(SUM(delta), 0) AS credits
               FROM transactions WHERE user_id=? AND type='contribute'""",
            (user_id,),
        ) as cur:
            row = await cur.fetchone()
        contrib_tokens = int(row["tokens"] or 0)
        contrib_credits = float(row["credits"] or 0)

        async with db.execute(
            """SELECT model_name,
                      COALESCE(SUM(tokens), 0) AS tokens,
                      COALESCE(SUM(ABS(delta)), 0) AS credits_spent
               FROM transactions
               WHERE user_id=? AND type='consume' AND tier='p2p' AND tokens > 0
               GROUP BY model_name""",
            (user_id,),
        ) as cur:
            p2p_rows = [dict(r) for r in await cur.fetchall()]

    rate_map = {m["name"]: m["consume_rate"] for m in await list_model_configs()}

    p2p_tokens = 0
    p2p_credits_spent = 0.0
    saved_cny = 0.0
    for r in p2p_rows:
        tokens = int(r["tokens"] or 0)
        credits = float(r["credits_spent"] or 0)
        model = r["model_name"] or ""
        cpm = cny_per_million_tokens(rate_map.get(model))
        p2p_tokens += tokens
        p2p_credits_spent += credits
        saved_cny += tokens / 1_000_000 * cpm

    return {
        "contrib_tokens": contrib_tokens,
        "contrib_credits": round(contrib_credits, 2),
        "contrib_cny": round(credits_to_cny(contrib_credits), 4),
        "p2p_tokens": p2p_tokens,
        "p2p_credits_spent": round(p2p_credits_spent, 2),
        "saved_cny": round(saved_cny, 4),
    }


# ── purchase_orders ───────────────────────────────────────────────────────────

async def create_purchase_order(user_id: int, amount_credits: float, note: str) -> dict:
    async with connect() as db:
        cur = await db.execute(
            "INSERT INTO purchase_orders(user_id,amount_credits,note) VALUES(?,?,?)",
            (user_id, amount_credits, note),
        )
        await db.commit()
        return {"id": cur.lastrowid, "user_id": user_id,
                "amount_credits": amount_credits, "note": note, "status": "pending"}


async def list_purchase_orders(status: Optional[str] = None) -> list[dict]:
    async with connect() as db:
        if status:
            sql, args = "SELECT po.*,u.email,u.nickname FROM purchase_orders po JOIN users u ON po.user_id=u.id WHERE po.status=? ORDER BY po.created_at DESC", (status,)
        else:
            sql, args = "SELECT po.*,u.email,u.nickname FROM purchase_orders po JOIN users u ON po.user_id=u.id ORDER BY po.created_at DESC", ()
        async with db.execute(sql, args) as cur:
            return [dict(r) for r in await cur.fetchall()]


async def approve_purchase_order(order_id: int, admin_note: str) -> None:
    async with connect() as db:
        async with db.execute("SELECT * FROM purchase_orders WHERE id=?", (order_id,)) as cur:
            row = await cur.fetchone()
        if row is None:
            raise ValueError("Order not found")
        order = dict(row)
        # 幂等：仅 pending → approved 这一次转换才发积分，防止重复批准重复发分（并发/重复点击）
        cur = await db.execute(
            "UPDATE purchase_orders SET status='approved', admin_note=? WHERE id=? AND status='pending'",
            (admin_note, order_id),
        )
        await db.commit()
        if cur.rowcount == 0:
            return  # 已被批准/拒绝，跳过发分
    await award_credits(
        order["user_id"], order["amount_credits"],
        type_="purchase", note=f"order_id={order_id} {admin_note}",
    )


async def reject_purchase_order(order_id: int, admin_note: str) -> None:
    async with connect() as db:
        await db.execute(
            "UPDATE purchase_orders SET status='rejected', admin_note=? WHERE id=?",
            (admin_note, order_id),
        )
        await db.commit()


async def get_user_purchase_orders(user_id: int) -> list[dict]:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM purchase_orders WHERE user_id=? ORDER BY created_at DESC",
            (user_id,),
        ) as cur:
            return [dict(r) for r in await cur.fetchall()]


# ── system_config ─────────────────────────────────────────────────────────────

async def get_config(key: str, default: str = "") -> str:
    async with connect() as db:
        async with db.execute("SELECT value FROM system_config WHERE key=?", (key,)) as cur:
            row = await cur.fetchone()
            return row[0] if row else default


async def set_config(key: str, value: str) -> None:
    async with connect() as db:
        await db.execute(
            "INSERT INTO system_config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, value),
        )
        await db.commit()


async def get_all_configs() -> dict:
    async with connect() as db:
        async with db.execute("SELECT key,value FROM system_config") as cur:
            return {r[0]: r[1] for r in await cur.fetchall()}


# ── 鸣谢墙 ────────────────────────────────────────────────────────────────────

# ── 每日签到 ──────────────────────────────────────────────────────────────────

async def do_checkin(user_id: int) -> dict:
    """执行签到：已签到返回 already=True；否则发放积分并记录。"""
    today = datetime.utcnow().strftime("%Y-%m-%d")
    async with connect() as db:
        async with db.execute(
            "SELECT credits FROM checkins WHERE user_id=? AND date=?", (user_id, today)
        ) as cur:
            row = await cur.fetchone()
        if row:
            return {"already": True, "credits": row[0], "date": today}
        reward = float(await get_config("checkin_reward", "5"))
        try:
            await db.execute(
                "INSERT INTO checkins(user_id, date, credits) VALUES(?,?,?)",
                (user_id, today, reward),
            )
            await db.commit()
        except Exception:
            # race condition: another request just inserted — treat as already done
            return {"already": True, "credits": reward, "date": today}
    new_balance = await award_credits(user_id, reward, type_="checkin", note=f"每日签到 {today}")
    return {"already": False, "credits": reward, "new_balance": new_balance, "date": today}


async def get_checkin_status(user_id: int) -> dict:
    today = datetime.utcnow().strftime("%Y-%m-%d")
    reward = float(await get_config("checkin_reward", "5"))
    async with connect() as db:
        async with db.execute(
            "SELECT credits FROM checkins WHERE user_id=? AND date=?", (user_id, today)
        ) as cur:
            row = await cur.fetchone()
        async with db.execute(
            "SELECT COUNT(*) FROM checkins WHERE user_id=?", (user_id,)
        ) as cur:
            total = (await cur.fetchone())[0]
    return {
        "checked_in_today": row is not None,
        "credits_today": row[0] if row else 0,
        "total_checkins": total,
        "reward": reward,
    }


# ── 转盘抽奖 ──────────────────────────────────────────────────────────────

_SPIN_PRIZES  = [1,    3,    5,    15,   25,   50  ]
_SPIN_WEIGHTS = [0.25, 0.25, 0.20, 0.15, 0.10, 0.05]

def _weighted_spin_credits(max_credits: int = 50) -> int:
    """Return a fixed prize value sampled by probability, capped to max_credits."""
    valid = [(v, w) for v, w in zip(_SPIN_PRIZES, _SPIN_WEIGHTS) if v <= max_credits]
    if not valid:
        return 0
    values, weights = zip(*valid)
    total = sum(weights)
    return random.choices(values, weights=[w / total for w in weights], k=1)[0]


async def do_spin(user_id: int) -> dict:
    """Execute one spin. Returns already=True if daily limit reached."""
    today = datetime.utcnow().strftime("%Y-%m-%d")
    daily_limit = int(await get_config("spin_daily_limit", "3"))
    max_credits = int(await get_config("spin_max_credits", "50"))
    async with connect() as db:
        await db.execute("BEGIN IMMEDIATE")
        async with db.execute(
            "SELECT COUNT(*) FROM spin_logs WHERE user_id=? AND date=?", (user_id, today)
        ) as cur:
            spins_used = (await cur.fetchone())[0]
        if spins_used >= daily_limit:
            await db.execute("ROLLBACK")
            return {"already": True, "spins_used": spins_used, "spins_left": 0, "daily_limit": daily_limit}
        credits = _weighted_spin_credits(max_credits)
        await db.execute(
            "INSERT INTO spin_logs(user_id, date, credits) VALUES(?,?,?)",
            (user_id, today, credits),
        )
        await db.commit()
    spins_used += 1
    new_balance = await award_credits(user_id, credits, type_="spin", note=f"转盘抽奖 {today}")
    return {
        "already": False,
        "credits": credits,
        "spins_used": spins_used,
        "spins_left": max(0, daily_limit - spins_used),
        "new_balance": new_balance,
    }


async def get_spin_status(user_id: int) -> dict:
    today = datetime.utcnow().strftime("%Y-%m-%d")
    daily_limit = int(await get_config("spin_daily_limit", "3"))
    async with connect() as db:
        async with db.execute(
            "SELECT COUNT(*) FROM spin_logs WHERE user_id=? AND date=?", (user_id, today)
        ) as cur:
            spins_used = (await cur.fetchone())[0]
    return {
        "spins_used": spins_used,
        "spins_left": max(0, daily_limit - spins_used),
        "daily_limit": daily_limit,
    }


# ── virtual_agents ────────────────────────────────────────────────────────────

def _parse_agent_credentials(row: dict) -> dict:
    """把行里的 credentials 字段还原为 dict（解析失败回退空）。

    单一读入口：将来若启用对称加密（CREDENTIALS_KEY），只需在此解密后再 json.loads。
    """
    import json as _json
    raw = row.get("credentials")
    if not raw:
        return {}
    try:
        val = _json.loads(raw)
        return val if isinstance(val, dict) else {}
    except (ValueError, TypeError):
        return {}


def _dump_agent_credentials(credentials: Optional[dict]) -> str:
    """单一写入口：将 credentials dict 序列化落库。

    将来若启用对称加密（CREDENTIALS_KEY），只需在此 json.dumps 后再加密。
    """
    import json as _json
    return _json.dumps(credentials or {})


async def create_virtual_agent(name: str, base_url: str, api_key: str,
                                api_style: str, models_list: list,
                                enabled: bool = True,
                                credentials: Optional[dict] = None,
                                owner_user_id: Optional[int] = None) -> dict:
    """创建虚拟 Agent，同时创建关联虚拟账户，返回新记录。

    credentials：OAuth 账号凭证（claude_oauth 用），普通 api_key 账号传 None。
    owner_user_id：归属真实用户（个人供给源）；None=全局/管理员。
    """
    import json as _json
    ref_code = "VREF-" + secrets.token_urlsafe(6).upper()
    worker_key = "vwk-" + secrets.token_urlsafe(32)
    virtual_email = f"virtual-{secrets.token_urlsafe(8)}@virtual.local"
    creds_json = _dump_agent_credentials(credentials)
    avatar_url = pick_random_avatar_url()
    async with connect() as db:
        cur = await db.execute(
            """INSERT INTO users
               (email, nickname, password_hash, referral_code, worker_key, is_virtual,
                can_create_apikey, avatar_url)
               VALUES (?,?,?,?,?,1,0,?)""",
            (virtual_email, name, "", ref_code, worker_key, avatar_url),
        )
        virtual_user_id = cur.lastrowid
        models_json = _json.dumps(models_list)
        cur2 = await db.execute(
            """INSERT INTO virtual_agents
               (name, base_url, api_key, api_style, models, enabled, user_id, credentials, owner_user_id)
               VALUES (?,?,?,?,?,?,?,?,?)""",
            (name, base_url, api_key, api_style, models_json, int(enabled),
             virtual_user_id, creds_json, owner_user_id),
        )
        await db.commit()
        return {
            "id": cur2.lastrowid, "name": name, "base_url": base_url,
            "api_style": api_style, "models": models_list,
            "enabled": int(enabled), "user_id": virtual_user_id,
            "credentials": credentials or {}, "owner_user_id": owner_user_id,
        }


async def list_virtual_agents(enabled_only: bool = False,
                              owner_user_id: Optional[int] = None,
                              owner_is_null: bool = False) -> list:
    """列出虚拟 Agent。

    owner_user_id 非 None：仅该用户的个人源；owner_is_null=True：仅全局源（管理后台用）。
    """
    import json as _json
    where, args = [], []
    if enabled_only:
        where.append("enabled=1")
    if owner_user_id is not None:
        where.append("owner_user_id=?")
        args.append(owner_user_id)
    elif owner_is_null:
        where.append("owner_user_id IS NULL")
    sql = "SELECT * FROM virtual_agents"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY created_at DESC"
    async with connect() as db:
        async with db.execute(sql, args) as cur:
            rows = [dict(r) for r in await cur.fetchall()]
    for r in rows:
        r["models"] = _json.loads(r["models"] or "[]")
        r["credentials"] = _parse_agent_credentials(r)
    return rows


async def list_virtual_agents_by_owner(owner_user_id: int) -> list:
    """某用户的全部个人供给源（含禁用）。"""
    return await list_virtual_agents(owner_user_id=owner_user_id)


async def get_virtual_agent(agent_id: int) -> Optional[dict]:
    import json as _json
    async with connect() as db:
        async with db.execute("SELECT * FROM virtual_agents WHERE id=?", (agent_id,)) as cur:
            r = await cur.fetchone()
            if not r:
                return None
            row = dict(r)
    row["models"] = _json.loads(row["models"] or "[]")
    row["credentials"] = _parse_agent_credentials(row)
    return row


async def get_virtual_agent_owned(agent_id: int, owner_user_id: int) -> Optional[dict]:
    """按归属取个人供给源；非本人拥有则返回 None（防越权）。"""
    agent = await get_virtual_agent(agent_id)
    if not agent or agent.get("owner_user_id") != owner_user_id:
        return None
    return agent


async def update_virtual_agent(agent_id: int, name: str, base_url: str,
                                api_key: str, api_style: str,
                                models_list: list, enabled: bool,
                                credentials: Optional[dict] = None) -> None:
    """api_key 为空串时不更新密钥字段；credentials 为 None 时不更新凭证字段。"""
    import json as _json
    models_json = _json.dumps(models_list)
    async with connect() as db:
        if api_key:
            await db.execute(
                """UPDATE virtual_agents
                   SET name=?,base_url=?,api_key=?,api_style=?,models=?,enabled=?
                   WHERE id=?""",
                (name, base_url, api_key, api_style, models_json, int(enabled), agent_id),
            )
        else:
            await db.execute(
                """UPDATE virtual_agents
                   SET name=?,base_url=?,api_style=?,models=?,enabled=?
                   WHERE id=?""",
                (name, base_url, api_style, models_json, int(enabled), agent_id),
            )
        if credentials is not None:
            await db.execute(
                "UPDATE virtual_agents SET credentials=? WHERE id=?",
                (_dump_agent_credentials(credentials), agent_id),
            )
        await db.execute(
            "UPDATE users SET nickname=? WHERE id=(SELECT user_id FROM virtual_agents WHERE id=?)",
            (name, agent_id),
        )
        await db.commit()


async def update_virtual_agent_credentials(agent_id: int, credentials: dict) -> None:
    """仅更新 OAuth 凭证（token 刷新后回写，避免触动其它字段）。"""
    async with connect() as db:
        await db.execute(
            "UPDATE virtual_agents SET credentials=? WHERE id=?",
            (_dump_agent_credentials(credentials), agent_id),
        )
        await db.commit()


async def delete_virtual_agent(agent_id: int) -> None:
    """删除虚拟 Agent 记录（保留虚拟用户账户以保留积分历史）。"""
    async with connect() as db:
        await db.execute("DELETE FROM virtual_agents WHERE id=?", (agent_id,))
        await db.commit()


async def _migrate_scene_routes() -> None:
    """Add scene_route_id + app_name to api_keys, and model_key to scene_routes if missing."""
    import uuid as _uuid
    async with connect() as db:
        # api_keys columns
        async with db.execute("PRAGMA table_info(api_keys)") as cur:
            cols = {r[1] for r in await cur.fetchall()}
        if "scene_route_id" not in cols:
            await db.execute(
                "ALTER TABLE api_keys ADD COLUMN scene_route_id INTEGER REFERENCES scene_routes(id)"
            )
        if "app_name" not in cols:
            await db.execute(
                "ALTER TABLE api_keys ADD COLUMN app_name TEXT DEFAULT ''"
            )
        # scene_routes.model_key
        async with db.execute("PRAGMA table_info(scene_routes)") as cur:
            sr_cols = {r[1] for r in await cur.fetchall()}
        if "model_key" not in sr_cols:
            await db.execute(
                "ALTER TABLE scene_routes ADD COLUMN model_key TEXT"
            )
            # backfill existing routes
            async with db.execute("SELECT id FROM scene_routes WHERE model_key IS NULL") as cur:
                rows = await cur.fetchall()
            for (rid,) in rows:
                mkey = "llm-router-" + _uuid.uuid4().hex[:12]
                await db.execute(
                    "UPDATE scene_routes SET model_key=? WHERE id=?", (mkey, rid)
                )
        # scene_routes.caveman_level
        if "caveman_level" not in sr_cols:
            await db.execute(
                "ALTER TABLE scene_routes ADD COLUMN caveman_level TEXT"
            )
        # scene_routes.rules / classifier / flow（存全客户端配置，不丢；JSON 文本）
        for _col in ("rules", "classifier", "flow"):
            if _col not in sr_cols:
                await db.execute(f"ALTER TABLE scene_routes ADD COLUMN {_col} TEXT")
        await db.commit()


# ── Scene Routes ──────────────────────────────────────────────────────────────

async def list_scene_routes(user_id: int) -> list[dict]:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM scene_routes WHERE user_id=? ORDER BY id", (user_id,)
        ) as cur:
            rows = await cur.fetchall()
    return [dict(r) for r in rows]


def _dump_json_or_none(v):
    import json as _json
    return _json.dumps(v, ensure_ascii=False) if v else None


async def create_scene_route(user_id: int, scene_name: str, icon: str, steps: list,
                              caveman_level: str | None = None,
                              rules: list | None = None, classifier: dict | None = None,
                              flow: str | None = None) -> dict:
    import json as _json
    import uuid as _uuid
    steps_json = _json.dumps(steps, ensure_ascii=False)
    model_key  = "llm-router-" + _uuid.uuid4().hex[:12]
    async with connect() as db:
        cur = await db.execute(
            "INSERT INTO scene_routes(user_id, scene_name, icon, steps, model_key, caveman_level, rules, classifier, flow) "
            "VALUES(?,?,?,?,?,?,?,?,?)",
            (user_id, scene_name, icon, steps_json, model_key, caveman_level or None,
             _dump_json_or_none(rules), _dump_json_or_none(classifier), flow or None),
        )
        row_id = cur.lastrowid
        await db.commit()
        async with db.execute("SELECT * FROM scene_routes WHERE id=?", (row_id,)) as c:
            row = await c.fetchone()
    return dict(row)


async def update_scene_route(route_id: int, user_id: int, scene_name: str, icon: str, steps: list,
                              caveman_level: str | None = None,
                              rules: list | None = None, classifier: dict | None = None,
                              flow: str | None = None) -> bool:
    import json as _json
    steps_json = _json.dumps(steps, ensure_ascii=False)
    async with connect() as db:
        cur = await db.execute(
            "UPDATE scene_routes SET scene_name=?, icon=?, steps=?, caveman_level=?, rules=?, classifier=?, flow=? "
            "WHERE id=? AND user_id=?",
            (scene_name, icon, steps_json, caveman_level or None,
             _dump_json_or_none(rules), _dump_json_or_none(classifier), flow or None, route_id, user_id),
        )
        await db.commit()
    return cur.rowcount > 0


async def delete_scene_route(route_id: int, user_id: int) -> bool:
    async with connect() as db:
        await db.execute(
            "UPDATE api_keys SET scene_route_id=NULL WHERE scene_route_id=? AND user_id=?",
            (route_id, user_id),
        )
        cur = await db.execute(
            "DELETE FROM scene_routes WHERE id=? AND user_id=?", (route_id, user_id)
        )
        await db.commit()
    return cur.rowcount > 0


async def get_scene_route_by_key(key_id: int) -> Optional[dict]:
    async with connect() as db:
        async with db.execute(
            """SELECT sr.* FROM scene_routes sr
               JOIN api_keys ak ON ak.scene_route_id = sr.id
               WHERE ak.id=?""",
            (key_id,),
        ) as cur:
            row = await cur.fetchone()
    return dict(row) if row else None


async def bind_key_to_scene_route(key_id: int, user_id: int, scene_route_id: Optional[int], app_name: str) -> bool:
    async with connect() as db:
        cur = await db.execute(
            "UPDATE api_keys SET scene_route_id=?, app_name=? WHERE id=? AND user_id=?",
            (scene_route_id, app_name, key_id, user_id),
        )
        await db.commit()
    return cur.rowcount > 0


async def list_keys_with_scene(user_id: int) -> list[dict]:
    async with connect() as db:
        async with db.execute(
            """SELECT ak.id, ak.key, ak.note, ak.app_name, ak.is_active,
                      ak.scene_route_id, sr.scene_name, sr.icon, sr.steps, sr.model_key,
                      ak.created_at
               FROM api_keys ak
               LEFT JOIN scene_routes sr ON sr.id = ak.scene_route_id
               WHERE ak.user_id=?
               ORDER BY ak.id""",
            (user_id,),
        ) as cur:
            rows = await cur.fetchall()
    return [dict(r) for r in rows]


async def get_dashboard_stats(user_id: int, days: int = 30) -> list[dict]:
    async with connect() as db:
        async with db.execute(
            """SELECT
                 ak.id        AS key_id,
                 ak.key       AS api_key,
                 ak.app_name,
                 ak.note,
                 sr.scene_name,
                 sr.icon,
                 COALESCE(SUM(t.tokens), 0)       AS total_tokens,
                 COALESCE(SUM(ABS(t.delta)), 0)   AS total_credits,
                 COUNT(t.id)                       AS request_count,
                 COALESCE(SUM(CASE WHEN t.tier='free' THEN 1 ELSE 0 END), 0) AS free_count,
                 COALESCE(SUM(CASE WHEN t.tier='p2p'  THEN 1 ELSE 0 END), 0) AS p2p_count,
                 COALESCE(SUM(CASE WHEN t.tier='paid' THEN 1 ELSE 0 END), 0) AS paid_count
               FROM api_keys ak
               LEFT JOIN scene_routes sr ON sr.id = ak.scene_route_id
               LEFT JOIN transactions t
                 ON t.user_id = ak.user_id
                 AND t.type = 'consume'
                 AND t.created_at >= NOW() - ($1::int * INTERVAL '1 day')
               WHERE ak.user_id = $2
               GROUP BY ak.id
               ORDER BY total_tokens DESC""",
            (days, user_id),
        ) as cur:
            rows = await cur.fetchall()
    return [dict(r) for r in rows]


async def get_model_stats(user_id: int, days: int = 30) -> list[dict]:
    """Top models by request count from transactions."""
    async with connect() as db:
        async with db.execute(
            """SELECT model_name,
                      COUNT(*) AS request_count,
                      COALESCE(SUM(tokens), 0) AS total_tokens,
                      COALESCE(SUM(ABS(delta)), 0) AS total_credits
               FROM transactions
               WHERE user_id=$1 AND type='consume'
                 AND model_name != ''
                 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')
               GROUP BY model_name
               ORDER BY request_count DESC
               LIMIT 10""",
            (user_id, days),
        ) as cur:
            rows = await cur.fetchall()
    return [dict(r) for r in rows]


async def get_hourly_stats(user_id: int) -> list[int]:
    """Request counts per hour for today (list of 24 ints)."""
    async with connect() as db:
        async with db.execute(
            """SELECT EXTRACT(HOUR FROM created_at AT TIME ZONE current_setting('TIMEZONE'))::int AS hour,
                      COUNT(*) AS cnt
               FROM transactions
               WHERE user_id=$1 AND type='consume'
                 AND (created_at AT TIME ZONE current_setting('TIMEZONE'))::date = CURRENT_DATE
               GROUP BY hour""",
            (user_id,),
        ) as cur:
            rows = await cur.fetchall()
    hourly = [0] * 24
    for r in rows:
        hourly[r["hour"]] = r["cnt"]
    return hourly


async def _migrate_devices() -> None:
    """Add devices and device_stats_snapshots tables for databases created before this feature."""
    async with connect() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS devices (
                id           TEXT PRIMARY KEY,
                user_id      INTEGER REFERENCES users(id),
                type         TEXT NOT NULL DEFAULT 'desktop',
                name         TEXT NOT NULL DEFAULT '',
                platform     TEXT DEFAULT '',
                version      TEXT DEFAULT '',
                gateway_port INTEGER DEFAULT 11430,
                online       INTEGER DEFAULT 0,
                last_seen    TEXT,
                created_at   TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS device_stats_snapshots (
                id        SERIAL PRIMARY KEY,
                device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
                user_id   INTEGER,
                ts        TIMESTAMPTZ DEFAULT NOW(),
                calls     INTEGER DEFAULT 0,
                errors    INTEGER DEFAULT 0,
                providers INTEGER DEFAULT 0
            )
        """)
        # 列表按设备取最近 24 小时一条快照；没有这个索引会扫全表，把接口拖到上游超时
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_device_snapshots_device_ts "
            "ON device_stats_snapshots(device_id, ts DESC)"
        )
        await db.commit()


# ── devices ───────────────────────────────────────────────────────────────────

async def list_user_device_identities(user_id: int) -> list[dict]:
    """这个账号下的设备号、名字和系统，按创建时间从早到晚。用来判断要不要再新建。"""
    async with connect() as db:
        async with db.execute(
            "SELECT id, name, platform, type FROM devices WHERE user_id=? ORDER BY created_at ASC",
            (user_id,),
        ) as cur:
            rows = await cur.fetchall()
    return [{"id": r["id"], "name": r["name"], "platform": r["platform"], "type": r["type"]} for r in rows]


async def find_device_by_identity(user_id: int, name: str, platform: str, type_: str | None = None) -> str | None:
    """同一用户下，机器名和系统相同的最早一条设备。type_ 给定时只认该类型。"""
    key = device_identity_key(name, platform)
    if not key:
        return None
    async with connect() as db:
        async with db.execute(
            "SELECT id, name, platform, type FROM devices WHERE user_id=? ORDER BY created_at ASC",
            (user_id,),
        ) as cur:
            rows = await cur.fetchall()
    for row in rows:
        if type_ and (row["type"] or "") != type_:
            continue
        if device_identity_key(row["name"], row["platform"]) == key:
            return row["id"]
    return None


async def delete_cli_device_duplicates(user_id: int, keep_id: str, name: str, platform: str) -> None:
    """删掉同一台 CLI 上多余的 device id，只留 keep_id。"""
    key = device_identity_key(name, platform)
    if not key or not keep_id or is_placeholder_device_name(name):
        return
    async with connect() as db:
        async with db.execute(
            "SELECT id, name, platform, type FROM devices WHERE user_id=?",
            (user_id,),
        ) as cur:
            rows = await cur.fetchall()
        for row in rows:
            if row["id"] == keep_id or (row["type"] or "") != "cli":
                continue
            if device_identity_key(row["name"], row["platform"]) != key:
                continue
            await db.execute(
                "DELETE FROM devices WHERE id=? AND user_id=?",
                (row["id"], user_id),
            )
        await db.commit()


async def upsert_device(device_id: str, user_id: int, type_: str, name: str,
                        platform: str, version: str, gateway_port: int) -> dict:
    async with connect() as db:
        await db.execute(
            """INSERT INTO devices (id, user_id, type, name, platform, version, gateway_port, online, last_seen)
               VALUES (?,?,?,?,?,?,?,1,datetime('now'))
               ON CONFLICT(id) DO UPDATE SET
                 pro_endpoint=CASE WHEN devices.user_id=excluded.user_id THEN devices.pro_endpoint END,
                 user_id=excluded.user_id,
                 type=excluded.type,
                 name=excluded.name,
                 platform=excluded.platform,
                 version=excluded.version,
                 gateway_port=excluded.gateway_port,
                 online=1,
                 last_seen=datetime('now')""",
            (device_id, user_id, type_, name, platform, version, gateway_port),
        )
        await db.commit()
        async with db.execute("SELECT * FROM devices WHERE id=?", (device_id,)) as cur:
            row = await cur.fetchone()
            return dict(row) if row else {}


async def _migrate_device_inventory() -> None:
    """devices.inventory_json：各端上报的盘点快照（按 1/7/30 天）。"""
    async with connect() as db:
        async with db.execute("PRAGMA table_info(devices)") as cur:
            cols = {r[1] for r in await cur.fetchall()}
        if "inventory_json" not in cols:
            await db.execute(
                "ALTER TABLE devices ADD COLUMN inventory_json TEXT NOT NULL DEFAULT '{}'"
            )
        # 自建后端（Docker / 命令行版）报的管理口地址，手机 App 据此列出能直接连的设备
        if "admin_urls" not in cols:
            await db.execute(
                "ALTER TABLE devices ADD COLUMN admin_urls TEXT NOT NULL DEFAULT '[]'"
            )
        await db.commit()


def _empty_inventory() -> dict:
    return {
        "total_calls": 0, "total_tokens": 0, "total_cost": 0,
        "tiers": {"free": 0, "p2p": 0, "paid": 0},
        "hourly": [0] * 24,
        "models": [], "providers": [], "agent_sources": [], "devices": [],
        "compression": {"count": 0, "before": 0, "after": 0, "saved": 0, "ratio": 0, "saved_usd": 0},
    }


def _empty_period_snap() -> dict:
    """单设备、单时间窗口的空盘点（用于尚未上报该窗口数据的设备）。"""
    return {
        "total_calls": 0, "total_tokens": 0, "total_cost": 0,
        "tiers": {"free": 0, "p2p": 0, "paid": 0},
        "hourly": [0] * 24,
        "models": [], "providers": [], "agent_sources": [], "app_usage": [],
        "compression": {"count": 0, "before": 0, "after": 0, "saved": 0, "ratio": 0, "saved_usd": 0},
    }


def _hourly_calls(v, index: int = 0) -> int:
    """hourly 槽位：旧格式为 int，新格式为 {hour, calls, tokens, ...}。"""
    if isinstance(v, dict):
        return int(v.get("calls") or 0)
    if isinstance(v, (int, float)):
        return int(v)
    return 0


def _merge_hourly_into(target: list, hourly: list) -> None:
    """合并单设备 hourly 到 24 位 calls 数组。"""
    if not isinstance(hourly, list):
        return
    for i, v in enumerate(hourly[:24]):
        if isinstance(v, dict):
            idx = int(v.get("hour", i))
            if 0 <= idx < 24:
                target[idx] += _hourly_calls(v, idx)
        elif isinstance(v, (int, float)):
            target[i] += int(v)


def _merge_inventory_list(rows_list: list, key_field: str) -> list:
    """合并多设备同名维度（provider/model/source）。"""
    acc: dict = {}
    for rows in rows_list:
        for r in rows or []:
            k = r.get(key_field)
            if not k:
                continue
            if k not in acc:
                acc[k] = dict(r)
            else:
                acc[k]["calls"] = acc[k].get("calls", 0) + (r.get("calls") or 0)
                acc[k]["tokens"] = acc[k].get("tokens", 0) + (r.get("tokens") or 0)
                if "cost_usd" in r or "cost_usd" in acc[k]:
                    acc[k]["cost_usd"] = (acc[k].get("cost_usd") or 0) + (r.get("cost_usd") or 0)
    return sorted(acc.values(), key=lambda x: x.get("calls", 0), reverse=True)


def _merge_provider_map(a, b) -> dict:
    """智能体用过的供给源 {id: {calls, tokens}}，跨设备累加。"""
    out: dict = {}
    for src in (a or {}, b or {}):
        if not isinstance(src, dict):
            continue
        for pid, v in src.items():
            if not pid:
                continue
            v = v or {}
            slot = out.setdefault(pid, {"calls": 0, "tokens": 0})
            slot["calls"] += int(v.get("calls") or 0)
            slot["tokens"] += int(v.get("tokens") or 0)
    return out


def _merge_routes(a, b) -> list:
    """同一智能体下，按模型 + 供给源合并 Token。"""
    acc: dict = {}
    for src in (a or [], b or []):
        if not isinstance(src, list):
            continue
        for r in src:
            model = r.get("model")
            if not model:
                continue
            pid = r.get("provider_id") or ""
            slot = acc.setdefault(f"{model}\0{pid}", {
                "model": model,
                "provider_id": pid or None,
                "calls": 0,
                "tokens": 0,
            })
            slot["calls"] += int(r.get("calls") or 0)
            slot["tokens"] += int(r.get("tokens") or 0)
    return sorted(acc.values(), key=lambda x: x.get("tokens") or 0, reverse=True)[:40]


def _merge_app_usage(rows_list: list) -> list:
    """合并多设备按应用聚合的用量（app_usage）。"""
    acc: dict = {}
    for rows in rows_list:
        for r in rows or []:
            k = r.get("id") or r.get("name")
            if not k:
                continue
            if k not in acc:
                acc[k] = dict(r)
                acc[k]["providers"] = _merge_provider_map(r.get("providers"), None)
                acc[k]["routes"] = _merge_routes(r.get("routes"), None)
            else:
                for field in ("calls", "tokens", "proxyCalls", "sessionCalls", "cost"):
                    acc[k][field] = acc[k].get(field, 0) + (r.get(field) or 0)
                acc[k]["providers"] = _merge_provider_map(acc[k].get("providers"), r.get("providers"))
                acc[k]["routes"] = _merge_routes(acc[k].get("routes"), r.get("routes"))
    return sorted(acc.values(), key=lambda x: x.get("calls", 0), reverse=True)


def merge_device_inventories(device_rows: list, days: int) -> dict:
    """将各设备上报的盘点 JSON 按时间范围合并为用户总览。"""
    import json as _json

    key = str(days)
    merged = _empty_inventory()
    provider_rows, model_rows, agent_rows, app_usage_rows = [], [], [], []

    for dev in device_rows:
        raw = dev.get("inventory_json") or "{}"
        try:
            inv_all = _json.loads(raw) if isinstance(raw, str) else (raw or {})
        except (ValueError, TypeError):
            inv_all = {}
        # 无该窗口快照仍展示设备（用量为 0），避免多设备只显示有数据的一台
        snap = inv_all.get(key) or inv_all.get(str(days)) or _empty_period_snap()

        merged["total_calls"] += int(snap.get("total_calls") or 0)
        merged["total_tokens"] += int(snap.get("total_tokens") or 0)
        merged["total_cost"] += float(snap.get("total_cost") or 0)

        tiers = snap.get("tiers") or {}
        for t in ("free", "p2p", "paid"):
            merged["tiers"][t] += int(tiers.get(t) or 0)

        if days == 1:
            _merge_hourly_into(merged["hourly"], snap.get("hourly") or [])

        comp = snap.get("compression") or {}
        merged["compression"]["count"] += int(comp.get("count") or 0)
        merged["compression"]["before"] += int(comp.get("before") or 0)
        merged["compression"]["after"] += int(comp.get("after") or 0)
        merged["compression"]["saved_usd"] += float(comp.get("saved_usd") or 0)

        provider_rows.append(snap.get("providers") or [])
        model_rows.append(snap.get("models") or [])
        agent_rows.append(snap.get("agent_sources") or [])
        app_usage_rows.append(snap.get("app_usage") or [])

        dev_tiers = {t: int((tiers or {}).get(t) or 0) for t in ("free", "p2p", "paid")}
        dev_models = sorted(snap.get("models") or [], key=lambda x: x.get("calls", 0), reverse=True)
        dev_sources = sorted(snap.get("agent_sources") or [], key=lambda x: x.get("calls", 0), reverse=True)
        dev_providers = sorted(snap.get("providers") or [], key=lambda x: x.get("calls", 0), reverse=True)
        dev_app_usage = sorted(snap.get("app_usage") or [], key=lambda x: x.get("calls", 0), reverse=True)

        merged["devices"].append({
            "device_id": dev.get("id"),
            "name": dev.get("name") or dev.get("id"),
            "type": dev.get("type"),
            "platform": dev.get("platform"),
            "version": dev.get("version") or "",
            "online": bool(dev.get("online")),
            # 供客户端过滤陈旧离线设备，避免用残留 accounts_config 同步出幽灵账户
            "last_seen": dev.get("last_seen") or "",
            "calls": int(snap.get("total_calls") or 0),
            "tokens": int(snap.get("total_tokens") or 0),
            "cost": float(snap.get("total_cost") or 0),
            "tiers": dev_tiers,
            "providers_count": len(snap.get("providers") or []),
            "top_models": dev_models[:3],
            "top_sources": dev_sources[:3],
            "top_providers": dev_providers[:3],
            # 完整列表供分布图按端筛选
            "agent_sources": snap.get("agent_sources") or [],
            "app_usage": dev_app_usage,
            "providers": dev_providers,
            "models": dev_models,
            # 各端登记的订阅/供给源摘要（无凭证）
            "accounts_summary": snap.get("accounts_summary") or {},
            # 各端账户配置快照（无 Key），供其他终端「点击同步」合并
            "accounts_config": snap.get("accounts_config") if isinstance(snap.get("accounts_config"), dict) else {},
        })

    merged["devices"].sort(key=lambda d: d.get("calls", 0), reverse=True)
    total_calls = merged["total_calls"] or 0
    for d in merged["devices"]:
        d["share_pct"] = round(d["calls"] / total_calls * 100) if total_calls > 0 else 0
    merged["providers"] = _merge_inventory_list(provider_rows, "id")
    merged["models"] = _merge_inventory_list(model_rows, "model")
    merged["agent_sources"] = _merge_inventory_list(agent_rows, "source")
    merged["app_usage"] = _merge_app_usage(app_usage_rows)
    _c = merged["compression"]
    _c["saved"] = _c["before"] - _c["after"]
    _c["ratio"] = round((_c["before"] - _c["after"]) / _c["before"], 4) if _c["before"] > 0 else 0
    return merged


async def update_device_inventory(device_id: str, user_id: int, inventory: dict) -> None:
    """合并写入设备盘点快照（键：1 / 7 / 30）。
    
    优化：JSON 解析和序列化在线程池中执行，避免阻塞事件循环。
    跳过无变化的更新（通过内容哈希检测）。
    """
    import asyncio
    import hashlib
    import json as _json

    if not inventory:
        return
    
    # Fetch existing inventory
    async with connect() as db:
        async with db.execute(
            "SELECT inventory_json FROM devices WHERE id=? AND user_id=?",
            (device_id, user_id),
        ) as cur:
            row = await cur.fetchone()
    
    existing_json = row[0] if row else None
    
    # Parse and merge off the event loop to avoid blocking
    def merge_inventory(existing_json_str: str | None, new_inventory: dict) -> tuple[str, str]:
        """Returns (merged_json, content_hash)"""
        existing: dict = {}
        if existing_json_str:
            try:
                # Handle both str and bytes
                json_str = existing_json_str if isinstance(existing_json_str, str) else existing_json_str.decode()
                existing = _json.loads(json_str)
            except (ValueError, TypeError, AttributeError):
                existing = {}
        
        for k, v in new_inventory.items():
            if v is not None:
                # 部分心跳只上报用量、不含账户字段，保留已有摘要/配置避免被空覆盖。
                # accounts_config 仅在字段缺失时保留（旧客户端）；显式带上则用新值。
                if isinstance(v, dict):
                    prev = existing.get(str(k))
                    if isinstance(prev, dict) and prev.get("accounts_summary") and not v.get("accounts_summary"):
                        v = {**v, "accounts_summary": prev["accounts_summary"]}
                    if isinstance(prev, dict) and prev.get("accounts_config") and "accounts_config" not in v:
                        v = {**v, "accounts_config": prev["accounts_config"]}
                existing[str(k)] = v
        
        merged_json = _json.dumps(existing, ensure_ascii=False)
        # Use hash to detect changes (avoid redundant DB writes)
        content_hash = hashlib.md5(merged_json.encode()).hexdigest()
        return merged_json, content_hash
    
    merged_json, new_hash = await asyncio.to_thread(merge_inventory, existing_json, inventory)
    
    # Skip update if content hasn't changed (avoid redundant DB writes)
    if existing_json:
        # Compute hash of existing JSON for comparison
        try:
            existing_bytes = existing_json if isinstance(existing_json, bytes) else str(existing_json).encode()
            old_hash = hashlib.md5(existing_bytes).hexdigest()
            if old_hash == new_hash:
                return  # No changes, skip DB write
        except (AttributeError, TypeError):
            # If hash comparison fails, proceed with write (safe fallback)
            pass
    
    # Write merged inventory
    async with connect() as db:
        await db.execute(
            "UPDATE devices SET inventory_json=? WHERE id=? AND user_id=?",
            (merged_json, device_id, user_id),
        )
        await db.commit()


async def get_user_inventory_stats(user_id: int, days: int = 1) -> dict:
    """汇总用户所有设备上报的盘点数据。"""
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM devices WHERE user_id=? ORDER BY created_at DESC",
            (user_id,),
        ) as cur:
            rows = [dict(r) for r in await cur.fetchall()]
    out = merge_device_inventories(rows, days)
    out["days"] = days
    # 已注册设备总数（含尚未上报盘点快照的设备）
    out["device_count"] = len(rows)
    return out


async def record_device_heartbeat(device_id: str, user_id: int, online: bool,
                                   calls: int, errors: int, providers: int,
                                   inventory: dict | None = None,
                                   version: str = "", name: str = "",
                                   platform: str = "", type_: str = "",
                                   admin_urls: list[str] | None = None) -> None:
    async with connect() as db:
        updates = ["online=?", "last_seen=datetime('now')"]
        params: list = [1 if online else 0]
        if admin_urls is not None:
            updates.append("admin_urls=?")
            params.append(json.dumps(clean_admin_urls(admin_urls)))
        if version:
            updates.append("version=?")
            params.append(version)
        if name:
            updates.append("name=?")
            params.append(name)
        if platform:
            updates.append("platform=?")
            params.append(platform)
        if type_ in ("desktop", "cli"):
            updates.append("type=?")
            params.append(type_)
        params.append(device_id)
        await db.execute(
            f"UPDATE devices SET {', '.join(updates)} WHERE id=?",
            params,
        )
        await db.execute(
            """INSERT INTO device_stats_snapshots (device_id, user_id, calls, errors, providers)
               VALUES (?,?,?,?,?)""",
            (device_id, user_id, calls, errors, providers),
        )
        await db.commit()
    if inventory:
        await update_device_inventory(device_id, user_id, inventory)


async def get_user_devices(user_id: int) -> list[dict]:
    """设备列表。不读 inventory_json（盘点走单独接口）。

    每次心跳的 calls 是今日累计，不是增量，所以每台设备只取最近一条快照，不能 SUM。
    """
    async with connect() as db:
        async with db.execute(
            """SELECT d.id, d.user_id, d.type, d.name, d.platform, d.version,
                      d.gateway_port, d.online, d.last_seen, d.created_at, d.admin_urls,
                      s.calls AS today_calls, s.errors AS today_errors,
                      s.providers AS today_providers
               FROM devices d
               LEFT JOIN (
                 SELECT DISTINCT ON (device_id)
                        device_id, calls, errors, providers
                 FROM device_stats_snapshots
                 WHERE user_id=? AND ts >= datetime('now', '-24 hours')
                 ORDER BY device_id, ts DESC
               ) s ON s.device_id = d.id
               WHERE d.user_id=?
               ORDER BY d.created_at DESC""",
            (user_id, user_id),
        ) as cur:
            devices = [dict(r) for r in await cur.fetchall()]
    for dev in devices:
        for key in ("today_calls", "today_errors", "today_providers"):
            if dev.get(key) is None:
                dev[key] = 0
        try:
            dev["admin_urls"] = clean_admin_urls(json.loads(dev.get("admin_urls") or "[]"))
        except (TypeError, ValueError):
            dev["admin_urls"] = []
    return devices


def clean_admin_urls(urls) -> list[str]:
    """只留 http(s) 地址，去重，最多 8 个，每个不超过 200 字"""
    out: list[str] = []
    for u in urls if isinstance(urls, list) else []:
        s = str(u or "").strip().rstrip("/")
        if not s or len(s) > 200 or not (s.startswith("http://") or s.startswith("https://")):
            continue
        if s not in out:
            out.append(s)
        if len(out) >= 8:
            break
    return out


async def get_user_devices_inventory(user_id: int) -> list[dict]:
    """设备基本信息 + inventory_json（多设备资产对比用）。"""
    async with connect() as db:
        async with db.execute(
            """SELECT id, name, type, platform, online, last_seen, inventory_json
               FROM devices WHERE user_id=? ORDER BY created_at DESC""",
            (user_id,),
        ) as cur:
            return [dict(r) for r in await cur.fetchall()]


async def get_device_owner(device_id: str) -> Optional[int]:
    """Return the user_id that owns device_id, or None if not found."""
    async with connect() as db:
        async with db.execute(
            "SELECT user_id FROM devices WHERE id=?", (device_id,)
        ) as cur:
            row = await cur.fetchone()
            return row[0] if row else None


async def reassign_device_owner(device_id: str, old_user_id: int, new_user_id: int) -> None:
    """设备改登另一个账号：记录跟过去，旧账号的列表里不再出现。"""
    async with connect() as db:
        await db.execute(
            "UPDATE devices SET user_id=? WHERE id=? AND user_id=?",
            (new_user_id, device_id, old_user_id),
        )
        await db.commit()


async def list_device_admin_rows() -> list[tuple]:
    async with connect() as db:
        async with db.execute("SELECT id, user_id, admin_urls FROM devices") as cur:
            return [(r[0], r[1], r[2]) for r in await cur.fetchall()]


async def delete_device(device_id: str, user_id: int) -> None:
    async with connect() as db:
        await db.execute(
            "DELETE FROM devices WHERE id=? AND user_id=?", (device_id, user_id)
        )
        await db.commit()


async def sweep_offline_devices() -> int:
    async with connect() as db:
        cur = await db.execute(
            # last_seen 为 TEXT，比较前需显式转为 TIMESTAMPTZ
            "UPDATE devices SET online=0 WHERE online=1 AND last_seen::TIMESTAMPTZ < datetime('now', '-2 minutes')"
        )
        await db.commit()
        return cur.rowcount


# ── 个人页账户配置（跨终端同步）────────────────────────────────────────────────

USER_BILLING_KEYS = (
    "user_subscriptions",
    "user_payg_providers",
    "provider_pricing_overrides",
    "subscription_plans",
)


def _empty_user_billing() -> dict:
    return {
        "user_subscriptions": [],
        "user_payg_providers": [],
        "provider_pricing_overrides": {},
        "subscription_plans": {},
    }


def _normalize_user_billing(raw: dict | None) -> dict:
    """归一化用户计费配置 JSON。"""
    import json as _json
    base = _empty_user_billing()
    if not raw:
        return base
    if isinstance(raw, str):
        try:
            raw = _json.loads(raw)
        except (ValueError, TypeError):
            return base
    if not isinstance(raw, dict):
        return base
    if isinstance(raw.get("user_subscriptions"), list):
        base["user_subscriptions"] = raw["user_subscriptions"]
    if isinstance(raw.get("user_payg_providers"), list):
        base["user_payg_providers"] = raw["user_payg_providers"]
    if isinstance(raw.get("provider_pricing_overrides"), dict):
        base["provider_pricing_overrides"] = raw["provider_pricing_overrides"]
    if isinstance(raw.get("subscription_plans"), dict):
        base["subscription_plans"] = raw["subscription_plans"]
    return base


async def _migrate_user_billing() -> None:
    """users.billing_json：个人页订阅 / 按量 provider / 刊例价覆盖。"""
    async with connect() as db:
        async with db.execute("PRAGMA table_info(users)") as cur:
            cols = {r[1] for r in await cur.fetchall()}
        if "billing_json" not in cols:
            await db.execute(
                "ALTER TABLE users ADD COLUMN billing_json TEXT NOT NULL DEFAULT '{}'"
            )
        await db.commit()


async def _migrate_user_avatars() -> None:
    """users.avatar_url：注册时随机分配 server/avatar 目录中的头像。"""
    async with connect() as db:
        async with db.execute("PRAGMA table_info(users)") as cur:
            cols = {r[1] for r in await cur.fetchall()}
        if "avatar_url" not in cols:
            await db.execute(
                "ALTER TABLE users ADD COLUMN avatar_url TEXT NOT NULL DEFAULT ''"
            )
        await db.commit()

    # 为历史用户补随机头像
    async with connect() as db:
        async with db.execute(
            "SELECT id FROM users WHERE avatar_url IS NULL OR avatar_url=''"
        ) as cur:
            rows = await cur.fetchall()
        for row in rows:
            url = pick_random_avatar_url()
            if url:
                await db.execute(
                    "UPDATE users SET avatar_url=? WHERE id=?",
                    (url, row["id"]),
                )
        await db.commit()


async def _migrate_user_persona() -> None:
    """users.persona：一句话画像，公开贡献者主页展示。"""
    async with connect() as db:
        async with db.execute("PRAGMA table_info(users)") as cur:
            cols = {r[1] for r in await cur.fetchall()}
        if "persona" not in cols:
            await db.execute(
                "ALTER TABLE users ADD COLUMN persona TEXT NOT NULL DEFAULT ''"
            )
        await db.commit()


async def set_user_persona(user_id: int, persona: str) -> None:
    """更新一句话画像；空串表示清除。最长 300 字。"""
    text = (persona or "").strip()
    if len(text) > 300:
        text = text[:300]
    async with connect() as db:
        await db.execute("UPDATE users SET persona=? WHERE id=?", (text, user_id))
        await db.commit()


async def get_user_billing(user_id: int) -> dict:
    import json as _json
    async with connect() as db:
        async with db.execute(
            "SELECT billing_json FROM users WHERE id=?", (user_id,)
        ) as cur:
            row = await cur.fetchone()
    if not row:
        return _empty_user_billing()
    return _normalize_user_billing(row[0])


async def set_user_billing(user_id: int, patch: dict) -> dict:
    """合并更新用户计费配置并返回完整快照。"""
    import json as _json
    current = await get_user_billing(user_id)
    for key in USER_BILLING_KEYS:
        if key in patch and patch[key] is not None:
            current[key] = patch[key]
    payload = _json.dumps(current, ensure_ascii=False)
    async with connect() as db:
        await db.execute(
            "UPDATE users SET billing_json=? WHERE id=?", (payload, user_id)
        )
        await db.commit()
    return current


async def get_wall_users(limit: int = 50) -> list[dict]:
    async with connect() as db:
        async with db.execute(
            """SELECT u.id, u.nickname, u.wall_display, u.credits_earned,
                      (SELECT COUNT(*) FROM users r WHERE r.referred_by=u.id) AS referral_count,
                      (CURRENT_DATE - u.created_at::date) AS days_online
               FROM users u
               WHERE u.show_on_wall=1 AND u.wall_display != 'hidden'
               ORDER BY (u.credits_earned*0.5 + (SELECT COUNT(*) FROM users r WHERE r.referred_by=u.id)*0.3 + (CURRENT_DATE - u.created_at::date)*0.2) DESC
               LIMIT $1""",
            (limit,),
        ) as cur:
            return [dict(r) for r in await cur.fetchall()]


async def _migrate_circles() -> None:
    """Add circle_id to virtual_agents; create circles/circle_members if not present (for old DBs)."""
    async with connect() as db:
        # Enable FK support for cascade to work at migration time
        await db.execute("PRAGMA foreign_keys = ON")
        await db.execute("""
            CREATE TABLE IF NOT EXISTS circles (
                id          SERIAL PRIMARY KEY,
                name        TEXT NOT NULL,
                description TEXT DEFAULT '',
                code        TEXT UNIQUE NOT NULL,
                owner_id    INTEGER NOT NULL REFERENCES users(id),
                max_members INTEGER DEFAULT 100,
                created_at  TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS circle_members (
                circle_id   INTEGER NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
                user_id     INTEGER NOT NULL REFERENCES users(id),
                joined_at   TIMESTAMPTZ DEFAULT NOW(),
                PRIMARY KEY (circle_id, user_id)
            )
        """)
        async with db.execute("PRAGMA table_info(virtual_agents)") as cur:
            cols = {row[1] async for row in cur}
        if "circle_id" not in cols:
            await db.execute("ALTER TABLE virtual_agents ADD COLUMN circle_id INTEGER REFERENCES circles(id)")
        await db.execute(
            "INSERT OR IGNORE INTO system_config(key,value) VALUES('circle_invite_reward','50')"
        )
        await db.execute("""
            CREATE TABLE IF NOT EXISTS circle_announcements (
                id          SERIAL PRIMARY KEY,
                circle_id   INTEGER NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
                author_id   INTEGER NOT NULL REFERENCES users(id),
                content     TEXT NOT NULL,
                created_at  TIMESTAMPTZ DEFAULT NOW(),
                updated_at  TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS circle_announcement_likes (
                announcement_id INTEGER NOT NULL REFERENCES circle_announcements(id) ON DELETE CASCADE,
                user_id         INTEGER NOT NULL REFERENCES users(id),
                created_at      TIMESTAMPTZ DEFAULT NOW(),
                PRIMARY KEY (announcement_id, user_id)
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS circle_post_replies (
                id          SERIAL PRIMARY KEY,
                post_id     INTEGER NOT NULL REFERENCES circle_announcements(id) ON DELETE CASCADE,
                author_id   INTEGER NOT NULL REFERENCES users(id),
                content     TEXT NOT NULL,
                created_at  TIMESTAMPTZ DEFAULT NOW()
            )
        """)
        # 公开浏览 + 入圈申请
        async with db.execute("PRAGMA table_info(circles)") as cur:
            circle_cols = {row[1] async for row in cur}
        if "is_public" not in circle_cols:
            await db.execute("ALTER TABLE circles ADD COLUMN is_public INTEGER DEFAULT 1")
        await db.execute("""
            CREATE TABLE IF NOT EXISTS circle_join_requests (
                id          SERIAL PRIMARY KEY,
                circle_id   INTEGER NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
                user_id     INTEGER NOT NULL REFERENCES users(id),
                message     TEXT DEFAULT '',
                status      TEXT NOT NULL DEFAULT 'pending',
                created_at  TIMESTAMPTZ DEFAULT NOW(),
                updated_at  TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(circle_id, user_id)
            )
        """)
        await db.commit()


# ── circles ───────────────────────────────────────────────────────────────────

def _gen_circle_code() -> str:
    import string
    alphabet = string.ascii_letters + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(8))


async def create_circle(owner_id: int, name: str, description: str = "") -> dict:
    code = _gen_circle_code()
    async with connect() as db:
        await db.execute("PRAGMA foreign_keys = ON")
        # Retry on code collision (astronomically unlikely)
        for _ in range(5):
            try:
                async with db.execute(
                    "INSERT INTO circles(name,description,code,owner_id,is_public) VALUES(?,?,?,?,1)",
                    (name, description, code, owner_id),
                ) as cur:
                    circle_id = cur.lastrowid
                break
            except Exception:
                code = _gen_circle_code()
        else:
            raise RuntimeError("Failed to generate unique circle code")
        # Owner is also a member
        await db.execute(
            "INSERT OR IGNORE INTO circle_members(circle_id,user_id) VALUES(?,?)",
            (circle_id, owner_id),
        )
        await db.commit()
        async with db.execute("SELECT * FROM circles WHERE id=?", (circle_id,)) as cur:
            row = await cur.fetchone()
            return dict(row)


async def get_circle_by_code(code: str) -> Optional[dict]:
    async with connect() as db:
        async with db.execute("SELECT * FROM circles WHERE code=?", (code,)) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None


async def get_circle_by_id(circle_id: int) -> Optional[dict]:
    async with connect() as db:
        async with db.execute("SELECT * FROM circles WHERE id=?", (circle_id,)) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None


async def list_circles_owned(owner_id: int) -> list:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM circles WHERE owner_id=? ORDER BY created_at DESC", (owner_id,)
        ) as cur:
            return [dict(r) async for r in cur]


async def list_circles_joined(user_id: int) -> list:
    """All circles the user belongs to (including owned)."""
    async with connect() as db:
        async with db.execute(
            """SELECT c.* FROM circles c
               JOIN circle_members m ON m.circle_id=c.id
               WHERE m.user_id=?
               ORDER BY m.joined_at DESC""",
            (user_id,),
        ) as cur:
            return [dict(r) async for r in cur]


async def get_user_circle_ids(user_id: int) -> list[int]:
    """Return list of circle IDs the user belongs to (for dispatch visibility)."""
    async with connect() as db:
        async with db.execute(
            "SELECT circle_id FROM circle_members WHERE user_id=?", (user_id,)
        ) as cur:
            return [row[0] async for row in cur]


async def circle_member_count(circle_id: int) -> int:
    async with connect() as db:
        async with db.execute(
            "SELECT COUNT(*) FROM circle_members WHERE circle_id=?", (circle_id,)
        ) as cur:
            row = await cur.fetchone()
            return row[0] if row else 0


async def is_circle_member(circle_id: int, user_id: int) -> bool:
    async with connect() as db:
        async with db.execute(
            "SELECT 1 FROM circle_members WHERE circle_id=? AND user_id=?", (circle_id, user_id)
        ) as cur:
            return (await cur.fetchone()) is not None


async def add_circle_member(circle_id: int, user_id: int) -> None:
    async with connect() as db:
        await db.execute(
            "INSERT OR IGNORE INTO circle_members(circle_id,user_id) VALUES(?,?)",
            (circle_id, user_id),
        )
        await db.commit()


async def remove_circle_member(circle_id: int, user_id: int) -> None:
    async with connect() as db:
        await db.execute(
            "DELETE FROM circle_members WHERE circle_id=? AND user_id=?", (circle_id, user_id)
        )
        await db.commit()


async def delete_circle(circle_id: int) -> None:
    async with connect() as db:
        await db.execute("PRAGMA foreign_keys = ON")
        # Detach virtual_agents from this circle first
        await db.execute(
            "UPDATE virtual_agents SET circle_id=NULL WHERE circle_id=?", (circle_id,)
        )
        # Delete cascade handles circle_members via FK
        await db.execute("DELETE FROM circles WHERE id=?", (circle_id,))
        await db.commit()


async def list_all_circles_admin() -> list:
    """管理员：全部圈子 + 圈主信息 + 成员数。"""
    async with connect() as db:
        async with db.execute(
            """SELECT c.id, c.name, c.description, c.code, c.owner_id, c.max_members,
                      c.is_public, c.created_at,
                      u.email AS owner_email, u.nickname AS owner_nickname,
                      (SELECT COUNT(*) FROM circle_members m WHERE m.circle_id=c.id) AS member_count
               FROM circles c
               LEFT JOIN users u ON u.id = c.owner_id
               ORDER BY c.created_at DESC"""
        ) as cur:
            rows = [dict(r) async for r in cur]
            for r in rows:
                r["member_count"] = int(r.get("member_count") or 0)
                r["is_public"] = int(r.get("is_public") if r.get("is_public") is not None else 1)
                r["max_members"] = int(r.get("max_members") or 100)
            return rows


async def update_circle_admin(
    circle_id: int,
    *,
    name: str | None = None,
    description: str | None = None,
    max_members: int | None = None,
    is_public: bool | None = None,
) -> Optional[dict]:
    """管理员更新圈子基础信息。"""
    updates, params = [], []
    if name is not None:
        updates.append("name=?")
        params.append(name.strip())
    if description is not None:
        updates.append("description=?")
        params.append(description.strip())
    if max_members is not None:
        updates.append("max_members=?")
        params.append(int(max_members))
    if is_public is not None:
        updates.append("is_public=?")
        params.append(1 if is_public else 0)
    if not updates:
        return await get_circle_by_id(circle_id)
    params.append(circle_id)
    async with connect() as db:
        await db.execute(
            f"UPDATE circles SET {','.join(updates)} WHERE id=?",
            tuple(params),
        )
        await db.commit()
    return await get_circle_by_id(circle_id)


async def count_circles_owned(owner_id: int) -> int:
    async with connect() as db:
        async with db.execute(
            "SELECT COUNT(*) FROM circles WHERE owner_id=?", (owner_id,)
        ) as cur:
            row = await cur.fetchone()
            return row[0] if row else 0


async def count_circles_joined_only(user_id: int) -> int:
    """Circles user is a member of but does NOT own."""
    async with connect() as db:
        async with db.execute(
            """SELECT COUNT(*) FROM circle_members m
               JOIN circles c ON c.id=m.circle_id
               WHERE m.user_id=? AND c.owner_id!=?""",
            (user_id, user_id),
        ) as cur:
            row = await cur.fetchone()
            return row[0] if row else 0


async def list_circle_members(circle_id: int) -> list:
    """Return basic info of all circle members (id, nickname, email, joined_at)."""
    async with connect() as db:
        async with db.execute(
            """SELECT u.id, u.nickname, u.email, u.avatar_url, m.joined_at
               FROM circle_members m
               JOIN users u ON u.id = m.user_id
               WHERE m.circle_id = ?
               ORDER BY m.joined_at ASC""",
            (circle_id,),
        ) as cur:
            return [dict(r) async for r in cur]


async def list_circle_announcements(circle_id: int, viewer_id: int) -> list:
    """圈子公告列表（含作者、点赞数、当前用户是否已赞）。"""
    async with connect() as db:
        async with db.execute(
            """SELECT a.id, a.circle_id, a.author_id, a.content, a.created_at, a.updated_at,
                      u.nickname, u.email, u.avatar_url,
                      (SELECT COUNT(*) FROM circle_announcement_likes l
                       WHERE l.announcement_id = a.id) AS like_count,
                      EXISTS(SELECT 1 FROM circle_announcement_likes l
                             WHERE l.announcement_id = a.id AND l.user_id = ?) AS liked_by_me
               FROM circle_announcements a
               JOIN users u ON u.id = a.author_id
               WHERE a.circle_id = ?
               ORDER BY a.updated_at DESC""",
            (viewer_id, circle_id),
        ) as cur:
            rows = [dict(r) async for r in cur]
            for r in rows:
                r["liked_by_me"] = bool(r.get("liked_by_me"))
                r["like_count"] = int(r.get("like_count") or 0)
            return rows


async def get_circle_announcement(announcement_id: int) -> Optional[dict]:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM circle_announcements WHERE id=?", (announcement_id,)
        ) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None


async def create_circle_announcement(circle_id: int, author_id: int, content: str) -> dict:
    text = (content or "").strip()
    if not text:
        raise ValueError("empty content")
    async with connect() as db:
        async with db.execute(
            "INSERT INTO circle_announcements(circle_id, author_id, content) VALUES(?,?,?)",
            (circle_id, author_id, text),
        ) as cur:
            aid = cur.lastrowid
        await db.commit()
        async with db.execute(
            """SELECT a.*, u.nickname, u.email, u.avatar_url FROM circle_announcements a
               JOIN users u ON u.id = a.author_id WHERE a.id=?""",
            (aid,),
        ) as cur:
            row = await cur.fetchone()
            d = dict(row)
            d["like_count"] = 0
            d["liked_by_me"] = False
            return d


async def set_circle_announcement_content(announcement_id: int, content: str) -> bool:
    """更新公告正文（调用方已校验成员权限）。"""
    text = (content or "").strip()
    if not text:
        raise ValueError("empty content")
    async with connect() as db:
        async with db.execute(
            "UPDATE circle_announcements SET content=?, updated_at=datetime('now') WHERE id=?",
            (text, announcement_id),
        ) as cur:
            return cur.rowcount > 0


async def update_circle_announcement(announcement_id: int, author_id: int, content: str) -> Optional[dict]:
    text = (content or "").strip()
    if not text:
        raise ValueError("empty content")
    async with connect() as db:
        async with db.execute(
            "SELECT author_id, circle_id FROM circle_announcements WHERE id=?",
            (announcement_id,),
        ) as cur:
            row = await cur.fetchone()
            if not row:
                return None
            if row["author_id"] != author_id:
                return None
        await db.execute(
            "UPDATE circle_announcements SET content=?, updated_at=datetime('now') WHERE id=?",
            (text, announcement_id),
        )
        await db.commit()
        return await get_circle_announcement(announcement_id)


async def toggle_announcement_like(announcement_id: int, user_id: int) -> dict:
    """切换点赞；返回 {liked, like_count}。"""
    async with connect() as db:
        async with db.execute(
            "SELECT 1 FROM circle_announcement_likes WHERE announcement_id=? AND user_id=?",
            (announcement_id, user_id),
        ) as cur:
            exists = await cur.fetchone()
        if exists:
            await db.execute(
                "DELETE FROM circle_announcement_likes WHERE announcement_id=? AND user_id=?",
                (announcement_id, user_id),
            )
            liked = False
        else:
            await db.execute(
                "INSERT INTO circle_announcement_likes(announcement_id, user_id) VALUES(?,?)",
                (announcement_id, user_id),
            )
            liked = True
        await db.commit()
        async with db.execute(
            "SELECT COUNT(*) FROM circle_announcement_likes WHERE announcement_id=?",
            (announcement_id,),
        ) as cur:
            row = await cur.fetchone()
            count = int(row[0]) if row else 0
        return {"liked": liked, "like_count": count}


async def delete_circle_announcement(announcement_id: int, author_id: int) -> bool:
    async with connect() as db:
        async with db.execute(
            "DELETE FROM circle_announcements WHERE id=? AND author_id=?",
            (announcement_id, author_id),
        ) as cur:
            ok = cur.rowcount > 0
        await db.commit()
        return ok


async def get_circle_post_reply(reply_id: int) -> Optional[dict]:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM circle_post_replies WHERE id=?", (reply_id,)
        ) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None


async def update_circle_post_reply(reply_id: int, author_id: int, content: str) -> Optional[dict]:
    text = (content or "").strip()
    if not text:
        raise ValueError("empty content")
    async with connect() as db:
        reply = await get_circle_post_reply(reply_id)
        if not reply or reply["author_id"] != author_id:
            return None
        await db.execute(
            "UPDATE circle_post_replies SET content=? WHERE id=? AND author_id=?",
            (text, reply_id, author_id),
        )
        await db.commit()
        async with db.execute(
            """SELECT r.id, r.post_id, r.author_id, r.content, r.created_at,
                      u.nickname, u.email, u.avatar_url
               FROM circle_post_replies r
               JOIN users u ON u.id = r.author_id
               WHERE r.id=?""",
            (reply_id,),
        ) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None


async def delete_circle_post_reply(reply_id: int, author_id: int) -> bool:
    async with connect() as db:
        async with db.execute(
            "DELETE FROM circle_post_replies WHERE id=? AND author_id=?",
            (reply_id, author_id),
        ) as cur:
            ok = cur.rowcount > 0
        await db.commit()
        return ok


async def list_circle_post_replies(post_ids: list) -> dict:
    """批量获取帖子回复，按 post_id 分组。"""
    if not post_ids:
        return {}
    async with connect() as db:
        async with db.execute(
            """SELECT r.id, r.post_id, r.author_id, r.content, r.created_at,
                       u.nickname, u.email, u.avatar_url
                FROM circle_post_replies r
                JOIN users u ON u.id = r.author_id
                WHERE r.post_id = ANY($1)
                ORDER BY r.created_at ASC""",
            (post_ids,),
        ) as cur:
            rows = [dict(r) async for r in cur]
    grouped: dict = {}
    for row in rows:
        grouped.setdefault(row["post_id"], []).append(row)
    return grouped


async def list_circle_posts(circle_id: int, viewer_id: int) -> list:
    """圈子帖子列表（含点赞、回复）。"""
    posts = await list_circle_announcements(circle_id, viewer_id)
    if not posts:
        return posts
    replies_map = await list_circle_post_replies([p["id"] for p in posts])
    for p in posts:
        p["replies"] = replies_map.get(p["id"], [])
    return posts


async def create_circle_post_reply(post_id: int, author_id: int, content: str) -> dict:
    text = (content or "").strip()
    if not text:
        raise ValueError("empty content")
    async with connect() as db:
        async with db.execute(
            "INSERT INTO circle_post_replies(post_id, author_id, content) VALUES(?,?,?)",
            (post_id, author_id, text),
        ) as cur:
            rid = cur.lastrowid
        await db.commit()
        async with db.execute(
            """SELECT r.id, r.post_id, r.author_id, r.content, r.created_at,
                      u.nickname, u.email, u.avatar_url
               FROM circle_post_replies r
               JOIN users u ON u.id = r.author_id
               WHERE r.id=?""",
            (rid,),
        ) as cur:
            row = await cur.fetchone()
            return dict(row)


# ── 圈子浏览 / 入圈申请 ───────────────────────────────────────────────────────

async def list_browsable_circles(user_id: int, query: str = "") -> list:
    """公开圈子列表，附带当前用户的入圈状态。"""
    async with connect() as db:
        sql = """
            SELECT c.id, c.name, c.description, c.max_members, c.code, c.created_at, c.owner_id,
                   (SELECT COUNT(*) FROM circle_members m WHERE m.circle_id=c.id) AS member_count,
                   CASE
                     WHEN EXISTS(SELECT 1 FROM circle_members m WHERE m.circle_id=c.id AND m.user_id=?)
                       THEN 'member'
                     WHEN EXISTS(SELECT 1 FROM circle_join_requests r
                                  WHERE r.circle_id=c.id AND r.user_id=? AND r.status='pending')
                       THEN 'pending'
                     ELSE 'none'
                   END AS join_status
            FROM circles c
            WHERE c.is_public=1
        """
        params: list = [user_id, user_id]
        q = (query or "").strip()
        if q:
            sql += " AND (c.name LIKE ? OR c.description LIKE ?)"
            like = f"%{q}%"
            params.extend([like, like])
        sql += " ORDER BY member_count DESC, c.created_at DESC LIMIT 100"
        async with db.execute(sql, params) as cur:
            rows = [dict(r) async for r in cur]
            for r in rows:
                r["member_count"] = int(r.get("member_count") or 0)
                r["full"] = r["member_count"] >= int(r.get("max_members") or 0)
            return rows


async def count_public_circles() -> int:
    """公开圈子总数。"""
    async with connect() as db:
        async with db.execute("SELECT COUNT(*) FROM circles WHERE is_public=1") as cur:
            row = await cur.fetchone()
            return int(row[0] if row else 0)


async def list_public_circles(limit: int = 50) -> list:
    """公开圈子列表（无需登录）；含成员数与邀请码，不含个人入圈状态。"""
    lim = max(1, min(int(limit or 50), 100))
    async with connect() as db:
        async with db.execute(
            """
            SELECT c.id, c.name, c.description, c.max_members, c.code, c.created_at,
                   (SELECT COUNT(*) FROM circle_members m WHERE m.circle_id=c.id) AS member_count
            FROM circles c
            WHERE c.is_public=1
            ORDER BY member_count DESC, c.created_at DESC
            LIMIT ?
            """,
            (lim,),
        ) as cur:
            rows = [dict(r) async for r in cur]
            for r in rows:
                r["member_count"] = int(r.get("member_count") or 0)
                r["full"] = r["member_count"] >= int(r.get("max_members") or 0)
            return rows


async def get_circle_join_request(circle_id: int, user_id: int) -> Optional[dict]:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM circle_join_requests WHERE circle_id=? AND user_id=?",
            (circle_id, user_id),
        ) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None


async def get_circle_join_request_by_id(request_id: int) -> Optional[dict]:
    async with connect() as db:
        async with db.execute(
            "SELECT * FROM circle_join_requests WHERE id=?", (request_id,)
        ) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None


async def upsert_circle_join_request(circle_id: int, user_id: int, message: str = "") -> dict:
    """创建或重新提交入圈申请（被拒绝后可再次申请）。"""
    text = (message or "").strip()[:200]
    async with connect() as db:
        async with db.execute(
            "SELECT status FROM circle_join_requests WHERE circle_id=? AND user_id=?",
            (circle_id, user_id),
        ) as cur:
            row = await cur.fetchone()
        if row and row[0] == "pending":
            return await get_circle_join_request(circle_id, user_id)  # type: ignore[return-value]
        if row:
            await db.execute(
                """UPDATE circle_join_requests
                   SET status='pending', message=?, updated_at=datetime('now')
                   WHERE circle_id=? AND user_id=?""",
                (text, circle_id, user_id),
            )
        else:
            await db.execute(
                "INSERT INTO circle_join_requests(circle_id, user_id, message) VALUES(?,?,?)",
                (circle_id, user_id, text),
            )
        await db.commit()
    req = await get_circle_join_request(circle_id, user_id)
    if not req:
        raise RuntimeError("failed to create join request")
    return req


async def list_circle_join_requests(circle_id: int, status: str = "pending") -> list:
    async with connect() as db:
        async with db.execute(
            """SELECT r.id, r.circle_id, r.user_id, r.message, r.status, r.created_at, r.updated_at,
                      u.nickname, u.email, u.avatar_url
               FROM circle_join_requests r
               JOIN users u ON u.id = r.user_id
               WHERE r.circle_id=? AND r.status=?
               ORDER BY r.created_at ASC""",
            (circle_id, status),
        ) as cur:
            return [dict(r) async for r in cur]


async def set_circle_join_request_status(request_id: int, status: str) -> Optional[dict]:
    async with connect() as db:
        await db.execute(
            "UPDATE circle_join_requests SET status=?, updated_at=datetime('now') WHERE id=?",
            (status, request_id),
        )
        await db.commit()
    return await get_circle_join_request_by_id(request_id)

