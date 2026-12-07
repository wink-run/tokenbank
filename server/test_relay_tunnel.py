"""手机经官方中继连桌面版：只有本人、开了包月、电脑在线才转发；包月用积分续期"""
import asyncio
import json
import time

import pytest
from fastapi import HTTPException
from starlette.requests import Request

import database as db
import relay_tunnel as rt
from auth import create_token


def run(coro):
    return asyncio.run(coro)


class FakeWorker:
    def __init__(self, user_id, device_id):
        self.user_id = user_id
        self.device_id = device_id
        self.tunnels = {}
        self.sent = []

    async def send(self, data):
        self.sent.append(data)
        if data["type"] == "tunnel_request":
            rt.on_worker_message(self, {"type": "tunnel_response", "tid": data["tid"], "status": 200,
                                        "body": json.dumps({"echo": data["path"], "body": data["body"]})})


def make_request(path, method="GET", token=None, query=b"", body=b""):
    headers = [(b"x-tokenbank-auth", token.encode())] if token else []

    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    return Request({"type": "http", "method": method, "path": path, "query_string": query,
                    "headers": headers}, receive)


@pytest.fixture
def world(monkeypatch):
    state = {"pass": {}, "workers": [], "owners": {"dev-a": 1, "dev-b": 2}}

    async def owner(device_id):
        return state["owners"].get(device_id)

    async def expires(uid):
        return state["pass"].get(uid, 0)

    monkeypatch.setattr(db, "get_device_owner", owner)
    monkeypatch.setattr(rt, "pass_expires_at", expires)
    monkeypatch.setattr(rt.pool, "_workers", state["workers"])
    return state


def call(device_id, path, token, method="GET", query=b"", body=b""):
    req = make_request(f"/device/{device_id}/tunnel/{path}", method, token, query, body)
    return run(rt.tunnel(device_id, path, req))


def test_needs_login_ownership_and_pass(world):
    tok = create_token(1)
    assert call("dev-a", "api/gateway/status", None).status_code == 401
    assert call("dev-b", "api/gateway/status", tok).status_code == 404
    assert call("dev-a", "etc/passwd", tok).status_code == 404
    assert call("dev-a", "api/gateway/status", tok).status_code == 402
    world["pass"][1] = time.time() + 3600
    assert call("dev-a", "api/gateway/status", tok).status_code == 503


def test_forwards_to_owners_desktop_and_strips_token(world):
    tok = create_token(1)
    world["pass"][1] = time.time() + 3600
    other = FakeWorker(2, "dev-a")
    mine = FakeWorker(1, "dev-a")
    world["workers"] += [other, mine]
    res = call("dev-a", "api/local-stats", tok, query=f"days=7&tb_auth={tok}".encode())
    assert res.status_code == 200
    assert json.loads(res.body) == {"echo": "/api/local-stats?days=7", "body": None}
    assert other.sent == [] and mine.tunnels == {}


def test_worker_disconnect_fails_waiting_requests(world):
    w = FakeWorker(1, "dev-a")
    q = asyncio.Queue()
    w.tunnels["t1"] = q
    rt.on_worker_closed(w)
    assert q.get_nowait()["type"] == "tunnel_end" and w.tunnels == {}
    assert rt.on_worker_message(w, {"type": "chunk"}) is False


def test_pass_extends_from_current_expiry(monkeypatch):
    stored = {}
    spent = []

    async def deduct(uid, amount, **_):
        spent.append(amount)
        return True, 500.0

    async def expires(uid):
        return stored.get(uid, 0)

    class Conn:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_):
            return None

        async def execute(self, sql, params=()):
            stored[params[0]] = params[1]

        async def commit(self):
            return None

    monkeypatch.setattr(db, "deduct_credits", deduct)
    monkeypatch.setattr(rt, "pass_expires_at", expires)
    monkeypatch.setattr(rt, "connect", lambda: Conn())
    now = 1_000_000.0
    first = run(rt.buy_pass(1, now=now))
    assert first["expires_at"] == int(now) + rt.PASS_DAYS * 86400 and first["active"]
    second = run(rt.buy_pass(1, now=now + 10))
    assert second["expires_at"] == int(now) + 2 * rt.PASS_DAYS * 86400
    assert spent == [rt.PASS_CREDITS, rt.PASS_CREDITS]


def test_pass_refused_without_credits(monkeypatch):
    async def deduct(uid, amount, **_):
        return False, 1.0

    monkeypatch.setattr(db, "deduct_credits", deduct)
    with pytest.raises(HTTPException) as e:
        run(rt.buy_pass(1))
    assert e.value.status_code == 402
