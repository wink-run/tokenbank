"""StoreKit 2 client transactions and App Store Server Notifications V2."""
import asyncio
import os
from functools import lru_cache
from pathlib import Path
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from auth import get_current_user_id
from db_pool import get_pool
from pro import account, recalculate

router = APIRouter()
PRODUCTS = {'run.wink.tokenbank.pro.monthly', 'run.wink.tokenbank.pro.yearly'}


@lru_cache
def verifier():
    from appstoreserverlibrary.models.Environment import Environment
    from appstoreserverlibrary.signed_data_verifier import SignedDataVerifier
    roots = [Path(p).read_bytes() for p in os.environ['APPLE_ROOT_CERTS'].split(',') if p]
    if not roots:
        raise ValueError("missing Apple roots")
    sandbox = os.getenv('APPLE_ENVIRONMENT') == 'Sandbox'
    return SignedDataVerifier(roots, True, Environment.SANDBOX if sandbox else Environment.PRODUCTION,
                              'run.wink.tokenbank.app', None if sandbox else int(os.environ['APPLE_APP_ID']))


def configured():
    try:
        verifier()
        return True
    except (ImportError, KeyError, ValueError, OSError):
        return False


def decode(raw, notification):
    if not configured():
        raise HTTPException(503, 'store_unavailable')
    from appstoreserverlibrary.signed_data_verifier import VerificationException
    try:
        return decode_verified(verifier(), raw, notification)
    except (VerificationException, ValueError, TypeError):
        raise HTTPException(400, 'invalid_signature')


def decode_verified(verify, raw, notification):
    renewal = None
    if notification:
        data = verify.verify_and_decode_notification(raw).data
        if not data or not data.signedTransactionInfo:
            return None, None
        raw = data.signedTransactionInfo
        if data.signedRenewalInfo:
            renewal = verify.verify_and_decode_renewal_info(data.signedRenewalInfo)
    tx = verify.verify_and_decode_transaction(raw)
    if tx.productId not in PRODUCTS or not all((tx.transactionId, tx.originalTransactionId,
                                               tx.purchaseDate, tx.expiresDate, tx.signedDate)):
        raise HTTPException(400, 'invalid_product')
    return tx, renewal


async def apply(tx, renewal=None, user=None):
    if tx is None:
        return
    async with get_pool().acquire() as conn, conn.transaction():
        if user is not None:
            await account(conn, user)
        original = str(tx.originalTransactionId)
        if tx.appAccountToken:
            uid = await conn.fetchval('SELECT uid FROM pro_accounts WHERE account_token=$1', UUID(str(tx.appAccountToken)))
        else:
            uid = await conn.fetchval('SELECT uid FROM pro_subscriptions WHERE original_id=$1', original)
        if not uid or (user is not None and uid != user):
            raise HTTPException(409, 'account_mismatch')
        await account(conn, uid, True)
        await conn.execute('INSERT INTO pro_subscriptions VALUES($1,$2) ON CONFLICT DO NOTHING', original, uid)
        if await conn.fetchval('SELECT uid FROM pro_subscriptions WHERE original_id=$1', original) != uid:
            raise HTTPException(409, 'account_mismatch')

        expires = tx.expiresDate
        signed = tx.signedDate
        if renewal:
            signed = max(signed, renewal.signedDate or 0)
            expires = max(expires, renewal.gracePeriodExpiresDate or 0)
            if renewal.autoRenewStatus is not None:
                await conn.execute("""UPDATE pro_accounts SET renew=$2,renew_at=$3
                    WHERE uid=$1 AND renew_at<$3""", uid, renewal.autoRenewStatus.value == 1, signed)
        if tx.revocationDate:
            expires = min(expires, tx.revocationDate)
        # Newer signed notifications supersede stale restores. Keep historical
        # coverage up to revocation so paused credits are not lost.
        await conn.execute("""INSERT INTO pro_orders(uid,order_id,product,starts,ends,signed_at,revoked)
            VALUES($1,$2,$3,$4,$5,$6,$7)
            ON CONFLICT(order_id) DO UPDATE SET ends=excluded.ends,signed_at=excluded.signed_at,
                revoked=excluded.revoked WHERE pro_orders.uid=excluded.uid AND pro_orders.signed_at<excluded.signed_at""",
            uid, 'apple:' + str(tx.transactionId), tx.productId, tx.purchaseDate//1000,
            expires//1000, signed, bool(tx.revocationDate))
        await recalculate(conn, uid)


class Signed(BaseModel):
    signedPayload: str = Field(max_length=100000)


@router.post('/user/pro/apple')
async def sync(req: Signed, uid: int = Depends(get_current_user_id)):
    tx, renewal = await asyncio.to_thread(decode, req.signedPayload, False)
    await apply(tx, renewal, uid)
    return {'ok': True}


@router.post('/apple/pro/notifications')
async def notify(req: Signed):
    tx, renewal = await asyncio.to_thread(decode, req.signedPayload, True)
    await apply(tx, renewal)
    return {'ok': True}
