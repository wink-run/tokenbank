import asyncio
import base64
import unittest
from datetime import datetime, timezone
from unittest.mock import patch, AsyncMock
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

import auth
import pro
import pro_relay as relay
import pro_storekit as apple


class MembershipTests(unittest.TestCase):
    def test_end_of_month(self):
        start = datetime(2028, 1, 31, tzinfo=timezone.utc)
        self.assertEqual(pro.add_months(int(start.timestamp()), 1), int(start.replace(month=2, day=29).timestamp()))

    def test_pause_and_resume(self):
        rows = [dict(starts=10, ends=40, credits=10000), dict(starts=20, ends=50, credits=0)]
        self.assertEqual(pro.coverage(rows), (70, 50))
        rows.append(dict(starts=45, ends=60, credits=0))
        self.assertEqual(pro.coverage(rows), (80, 60))
        rows.append(dict(starts=90, ends=120, credits=10000))
        self.assertEqual(pro.coverage(rows), (120, 60))

    def test_expired_and_wrong_owner(self):
        for row, status in [(None, 404), (dict(valid_until=1), 403),
                            (dict(valid_until=9999999999, user_id=9, id='a'), 503)]:
            pool = AsyncMock()
            pool.fetchrow.return_value = row
            with patch.object(relay, 'get_pool', return_value=pool), self.assertRaises(HTTPException) as error:
                asyncio.run(relay.authorize(device='a', uid=2))
            self.assertEqual(error.exception.status_code, status)

    def test_unconfigured_store_fails_closed(self):
        with patch.object(apple, 'configured', return_value=False), self.assertRaises(HTTPException) as error:
            apple.decode('fake', False)
        self.assertEqual(error.exception.status_code, 503)


class FakeConnection:
    def __init__(self):
        self.calls = []
        self.price = '10000'
        self.balance = 10000
        self.apple = 0
        self.orders = set()

    def acquire(self):
        return self

    def transaction(self):
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        pass

    async def execute(self, sql, *args):
        self.calls.append(sql)
        if 'INTO pro_orders' in sql:
            self.orders.add(args[1])

    async def fetchrow(self, sql, *args):
        return dict(apple_until=self.apple, valid_until=0)

    async def fetch(self, sql, *args):
        if 'system_config' in sql:
            return [dict(key='pro_monthly_cost', value=self.price), dict(key='pro_exchange_enabled', value='1')]
        return []

    async def fetchval(self, sql, *args):
        if 'FROM pro_orders' in sql:
            return args[0] in self.orders
        if 'UPDATE users' in sql and self.balance >= args[1]:
            self.balance -= args[1]
            return self.balance


class ExchangeTests(unittest.IsolatedAsyncioTestCase):
    async def test_double_submit(self):
        conn = FakeConnection()
        req = pro.Exchange(request_id=uuid4(), price=10000, months=1)
        with patch.object(pro, 'get_pool', return_value=conn):
            await pro.exchange(req, 42)
            await pro.exchange(req, 42)
            self.assertEqual(conn.balance, 0)
            self.assertEqual(sum('INTO transactions' in sql for sql in conn.calls), 1)

    async def test_rejections(self):
        conn = FakeConnection()
        with patch.object(pro, 'get_pool', return_value=conn):
            for price, months, apple_end, detail in [(10000, 3, 0, 'insufficient_credits'),
                    (1, 1, 0, 'price_changed'), (10000, 1, 9999999999, 'apple_active')]:
                conn.apple = apple_end
                with self.assertRaises(HTTPException) as e:
                    await pro.exchange(pro.Exchange(price=price, months=months, request_id=uuid4()), 42)
                self.assertEqual(e.exception.detail, detail)
                self.assertEqual(conn.balance, 10000)
                self.assertFalse(conn.orders)


class RelayTests(unittest.TestCase):
    def test_http_to_ws(self):
        app = FastAPI()
        app.include_router(relay.router)
        token = auth.create_token(7)
        headers = {'Authorization': 'Bearer ' + token}
        pool = AsyncMock()
        pool.fetchval.return_value = 1
        pool.fetchrow.return_value = dict(user_id=7, id='mini', valid_until=9999999999)
        from concurrent.futures import ThreadPoolExecutor
        with patch.object(relay, 'get_pool', return_value=pool), TestClient(app) as client, ThreadPoolExecutor() as executor:
            with client.websocket_connect('/ws/pro?device=mini', headers=headers) as ws:
                ws.send_json({'modes': ['agent','mobile']})
                self.assertTrue(ws.receive_json()['pong'])
                base = '/relay/mobile/mini/api/'
                self.assertEqual(client.get(base+'gateway/status').status_code, 401)
                ticket = client.post(base+'auth/url-token', headers=headers).json()['token']
                self.assertEqual(client.get(base+'gateway/status?t='+ticket).status_code, 401)
                self.assertEqual(client.get('/relay/mobile/other/api/events?t='+ticket).status_code, 401)
                endpoint = '/relay/' + 'a'*32
                self.assertEqual(client.post(endpoint+'/v1/agent/responses').status_code, 401)
                self.assertEqual(client.post(endpoint+'/api/rpc', headers=headers).status_code, 404)
                future = executor.submit(client.post, endpoint+'/v1/agent/responses',
                                         headers={'x-api-key': 'key'}, json={'stream': True})
                msg = ws.receive_json()
                self.assertEqual(msg['headers']['x-api-key'], 'key')
                self.assertEqual(msg['url'], '/v1/agent/responses')
                ws.send_json(dict(id=msg['id'], status=200, headers={'Content-Type':'text/event-stream'}))
                for value in [b'one', b'two']:
                    ws.send_json(dict(id=msg['id'], data=base64.b64encode(value).decode()))
                ws.send_json(dict(id=msg['id'], end=True))
                self.assertEqual(future.result(timeout=5).content, b'onetwo')


class StoreTests(unittest.TestCase):
    def test_notification_uses_verified_inner_transaction(self):
        from types import SimpleNamespace
        from unittest.mock import Mock
        verifier = Mock(spec=['verify_and_decode_notification', 'verify_and_decode_renewal_info',
                              'verify_and_decode_transaction'])
        verifier.verify_and_decode_notification.return_value.data = SimpleNamespace(
            signedTransactionInfo='signed_tx', signedRenewalInfo='signed_renewal')
        tx = verifier.verify_and_decode_transaction.return_value
        tx.productId = 'run.wink.tokenbank.pro.yearly'
        actual, renewal = apple.decode_verified(verifier, 'signed_outer', True)
        self.assertIs(actual, tx)
        verifier.verify_and_decode_transaction.assert_called_once_with('signed_tx')
        verifier.verify_and_decode_renewal_info.assert_called_once_with('signed_renewal')
        tx.productId = 'unrelated'
        with self.assertRaises(HTTPException):
            apple.decode_verified(verifier, 'signed_tx', False)

    def test_restore_cannot_change_account(self):
        from types import SimpleNamespace
        conn = FakeConnection()
        conn.fetchval = AsyncMock(return_value=11)
        tx = SimpleNamespace(originalTransactionId='123', appAccountToken=str(uuid4()))
        with patch.object(apple, 'get_pool', return_value=conn), self.assertRaises(HTTPException) as e:
            asyncio.run(apple.apply(tx, user=22))
        self.assertEqual(e.exception.status_code, 409)
        self.assertFalse(conn.orders)
