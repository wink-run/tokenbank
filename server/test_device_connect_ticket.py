"""手机 App 连自建后端的连接票：只对一台设备、同一账号有效，当不了登录令牌"""
import asyncio

import pytest
from fastapi import HTTPException

import auth
import database as db
import device_router as dr


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def owners(monkeypatch):
    table = {"dev-a": 1, "dev-b": 2}

    async def owner(device_id):
        return table.get(device_id)

    monkeypatch.setattr(db, "get_device_owner", owner)
    return table


def test_ticket_works_only_for_its_device_and_owner(owners):
    ticket = run(dr.connect_ticket("dev-a", uid=1))["ticket"]
    assert run(dr.verify_connect_ticket(dr.TicketVerifyRequest(ticket=ticket, device_id="dev-a"), uid=1)) == {"ok": True}
    for device_id, uid in (("dev-b", 1), ("dev-a", 2)):
        with pytest.raises(HTTPException):
            run(dr.verify_connect_ticket(dr.TicketVerifyRequest(ticket=ticket, device_id=device_id), uid=uid))


def test_no_ticket_for_someone_elses_device(owners):
    with pytest.raises(HTTPException):
        run(dr.connect_ticket("dev-b", uid=1))


def test_ticket_is_not_a_login_token(owners):
    ticket = run(dr.connect_ticket("dev-a", uid=1))["ticket"]
    assert auth.decode_token(ticket) is None


def test_admin_urls_are_cleaned():
    got = db.clean_admin_urls(["http://192.168.1.5:11431/", "ftp://x", "https://tb.example.com", "http://192.168.1.5:11431", 3])
    assert got == ["http://192.168.1.5:11431", "https://tb.example.com"]
