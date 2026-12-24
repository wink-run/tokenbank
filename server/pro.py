"""Account-wide Pro. All entitlement writes serialize on the account row."""
import calendar
import secrets
import time
from datetime import datetime, timezone, timedelta
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from auth import get_current_user_id
from db_pool import get_pool

router = APIRouter(prefix="/user/pro")


async def init_pro():
    await get_pool().execute("""
        CREATE TABLE IF NOT EXISTS pro_accounts (
            uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            account_token UUID UNIQUE NOT NULL DEFAULT gen_random_uuid(),
            valid_until BIGINT NOT NULL DEFAULT 0,
            apple_until BIGINT NOT NULL DEFAULT 0,
            renew BOOLEAN, renew_at BIGINT NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS pro_orders (
            uid INTEGER REFERENCES pro_accounts(uid) ON DELETE CASCADE,
            order_id TEXT PRIMARY KEY, product TEXT NOT NULL,
            starts BIGINT NOT NULL, ends BIGINT NOT NULL, credits INTEGER NOT NULL DEFAULT 0,
            signed_at BIGINT NOT NULL DEFAULT 0, revoked BOOLEAN NOT NULL DEFAULT FALSE);
        CREATE INDEX IF NOT EXISTS pro_orders_uid ON pro_orders(uid);
        CREATE TABLE IF NOT EXISTS pro_subscriptions (
            original_id TEXT PRIMARY KEY, uid INTEGER NOT NULL REFERENCES pro_accounts(uid) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS pro_usage (
            uid INTEGER PRIMARY KEY REFERENCES pro_accounts(uid) ON DELETE CASCADE,
            calls BIGINT NOT NULL DEFAULT 0, bytes BIGINT NOT NULL DEFAULT 0);
        ALTER TABLE devices ADD COLUMN IF NOT EXISTS pro_endpoint TEXT;
        CREATE UNIQUE INDEX IF NOT EXISTS pro_endpoint_unique ON devices(pro_endpoint);
        INSERT INTO system_config(key,value) VALUES ('pro_monthly_cost','10000'),
            ('pro_exchange_enabled','1'),('pro_relay_enabled','1') ON CONFLICT DO NOTHING;
    """)


def add_months(stamp, months):
    dt = datetime.fromtimestamp(stamp, timezone(timedelta(hours=8)))
    years, month = divmod(dt.month - 1 + months, 12)
    year = dt.year + years
    day = min(dt.day, calendar.monthrange(year, month + 1)[1])
    return int(dt.replace(year=year, month=month + 1, day=day).timestamp())


def coverage(orders):
    # Replay in chronological order. Apple periods overlap on upgrades and renewals.
    # Credit orders contribute their full duration even when Apple takes precedence.
    end = apple = 0
    for order in orders:
        start, stop = order['starts'], order['ends']
        if order['credits']:
            end = max(end, start) + stop - start
        elif stop > max(apple, start):
            end = max(end, start) + stop - max(apple, start)
            apple = stop
    return end, apple


async def recalculate(conn, uid):
    rows = await conn.fetch("SELECT starts,ends,credits FROM pro_orders WHERE uid=$1 ORDER BY starts", uid)
    end, apple = coverage(rows)
    await conn.execute("UPDATE pro_accounts SET valid_until=$2,apple_until=$3 WHERE uid=$1", uid, end, apple)


async def account(conn, uid, lock=False):
    await conn.execute("INSERT INTO pro_accounts(uid) VALUES($1) ON CONFLICT DO NOTHING", uid)
    return await conn.fetchrow("SELECT * FROM pro_accounts WHERE uid=$1" + (" FOR UPDATE" if lock else ""), uid)


async def settings(conn, lock=False):
    rows = await conn.fetch("SELECT key,value FROM system_config WHERE key LIKE 'pro_%'" +
                            (" FOR SHARE" if lock else ""))
    return {r['key']: r['value'] for r in rows}


@router.get("")
async def status(uid: int = Depends(get_current_user_id)):
    from pro_relay import live
    from pro_storekit import configured
    async with get_pool().acquire() as conn:
        a = await account(conn, uid)
        cfg = await settings(conn)
        devices = await conn.fetch("SELECT id,pro_endpoint FROM devices WHERE user_id=$1", uid)
        now = int(time.time())
        return dict(active=a['valid_until'] > now, until=a['valid_until'], apple_until=a['apple_until'],
                    renew=a['renew'], account_token=str(a['account_token']), store_ready=configured(),
                    price=int(cfg['pro_monthly_cost']), exchange=cfg['pro_exchange_enabled']=='1',
                    relay=cfg['pro_relay_enabled']=='1',
                    devices=[dict(id=d['id'], endpoint=d['pro_endpoint'], **live(uid, d['id'])) for d in devices])


class Exchange(BaseModel):
    price: int = Field(strict=True, gt=0, le=10000000)
    months: int = Field(strict=True)
    request_id: UUID


@router.post("/exchange")
async def exchange(req: Exchange, uid: int = Depends(get_current_user_id)):
    if req.months not in (1, 3, 12):
        raise HTTPException(400, "invalid_months")
    oid = f"credits:{uid}:{req.request_id}"
    async with get_pool().acquire() as conn, conn.transaction():
        a = await account(conn, uid, True)
        if await conn.fetchval("SELECT 1 FROM pro_orders WHERE order_id=$1", oid):
            return {"ok": True}
        cfg = await settings(conn, True)
        if cfg['pro_exchange_enabled'] != '1':
            raise HTTPException(403, "exchange_disabled")
        if req.price != int(cfg['pro_monthly_cost']):
            raise HTTPException(409, "price_changed")
        now = int(time.time())
        if a['apple_until'] > now:
            raise HTTPException(409, "apple_active")
        cost = req.months * req.price
        balance = await conn.fetchval("""UPDATE users SET credits_balance=credits_balance-$2::real,
            credits_spent=credits_spent+$2::real WHERE id=$1 AND credits_balance >= $2::real
            RETURNING credits_balance""", uid, cost)
        if balance is None:
            raise HTTPException(409, "insufficient_credits")
        base = max(now, a['valid_until'])
        seconds = add_months(base, req.months) - base
        await conn.execute("""INSERT INTO pro_orders(uid,order_id,product,starts,ends,credits)
            VALUES($1,$2,'credits',$3,$4,$5)""", uid, oid, now, now+seconds, cost)
        await conn.execute("""INSERT INTO transactions(user_id,type,delta,balance,note)
            VALUES($1,'pro',$2,$3,$4)""", uid, -cost, balance, f"Pro 会员 {req.months} 个月")
        await recalculate(conn, uid)
    return {"ok": True}


class Publish(BaseModel):
    device: str
    enable: bool


@router.post("/endpoint")
async def publish(req: Publish, uid: int = Depends(get_current_user_id)):
    async with get_pool().acquire() as conn, conn.transaction():
        if req.enable:
            a = await account(conn, uid, True)
            if a['valid_until'] <= time.time() or (await settings(conn))['pro_relay_enabled'] != '1':
                raise HTTPException(403, "pro_required")
        endpoint = secrets.token_urlsafe(24) if req.enable else None
        if not await conn.fetchval("""UPDATE devices SET pro_endpoint=$3 WHERE id=$1 AND user_id=$2
                                      RETURNING id""", req.device, uid, endpoint):
            raise HTTPException(404, "device_missing")
    return {"endpoint": endpoint}
