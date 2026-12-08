"""领证书：设备还没登记时不能 500；同一把密钥换了设备号要挪过去。"""
import asyncio
import json
from contextlib import asynccontextmanager

import mesh_cert
import mesh_router
from mesh_router import CertRequest

EP = "18ff67ed1426805c23b3995a6f330ea792f2768c565322e214da77b587f1a321"


class _Cur:
    def __init__(self, rows):
        self._rows = rows

    async def fetchone(self):
        return self._rows[0] if self._rows else None

    async def fetchall(self):
        return list(self._rows)


class _Exec:
    """既可 await，也可 async with，和 pg_compat 的 execute 一样。"""

    def __init__(self, rows):
        self._rows = rows

    def __await__(self):
        async def _done():
            return _Cur(self._rows)
        return _done().__await__()

    async def __aenter__(self):
        return _Cur(self._rows)

    async def __aexit__(self, *_):
        return False


class _Conn:
    def __init__(self):
        # 旧设备号上已经有这把密钥
        self.endpoints = [{"device_id": "dev-cc4da3997fc5558b", "user_id": 1, "endpoint_id": EP}]
        self.approvals = [{"device_id": "dev-cc4da3997fc5558b", "user_id": 1}]

    def execute(self, sql, params=()):
        sql_l = " ".join(sql.split())
        if sql_l.startswith("SELECT 1 FROM mesh_revocations"):
            return _Exec([])
        if "endpoint_id=? AND user_id=? AND device_id<>?" in sql_l:
            rows = [(r["device_id"],) for r in self.endpoints
                    if r["endpoint_id"] == params[0] and r["user_id"] == params[1] and r["device_id"] != params[2]]
            return _Exec(rows)
        if sql_l.startswith("DELETE FROM mesh_endpoints"):
            self.endpoints = [r for r in self.endpoints if not (r["device_id"] == params[0] and r["user_id"] == params[1])]
            return _Exec([])
        if sql_l.startswith("DELETE FROM mesh_approvals"):
            self.approvals = [r for r in self.approvals if not (r["device_id"] == params[0] and r["user_id"] == params[1])]
            return _Exec([])
        if sql_l.startswith("SELECT endpoint_id, user_id FROM mesh_endpoints WHERE device_id=?"):
            rows = [(r["endpoint_id"], r["user_id"]) for r in self.endpoints if r["device_id"] == params[0]]
            return _Exec(rows)
        if "WHERE endpoint_id=? AND device_id<>?" in sql_l:
            rows = [(r["device_id"],) for r in self.endpoints
                    if r["endpoint_id"] == params[0] and r["device_id"] != params[1]]
            return _Exec(rows)
        if sql_l.startswith("INSERT INTO mesh_endpoints"):
            self.endpoints.append({
                "device_id": params[0], "user_id": params[1], "endpoint_id": params[2],
            })
            return _Exec([])
        raise AssertionError(f"未预期的 SQL：{sql_l}")

    async def commit(self):
        return None


def test_reissue_moves_same_key_onto_new_device_id():
    conn = _Conn()
    upserts = []

    async def fake_upsert(*args):
        upserts.append(args)

    @asynccontextmanager
    async def fake_connect():
        yield conn

    async def owner(_device_id):
        return None, None

    async def no_rows(_uid):
        return []

    saved = {
        "upsert": mesh_router.db.upsert_device,
        "owner": mesh_router._device_owner,
        "rows": mesh_router.db.list_user_device_identities,
        "tables": mesh_router.ensure_tables,
        "connect": mesh_router.connect,
        "issuer": mesh_router.issuer,
        "relays": mesh_router._relay_urls_for,
    }

    async def run():
        mesh_router.db.upsert_device = fake_upsert
        mesh_router._device_owner = owner
        mesh_router.db.list_user_device_identities = no_rows
        mesh_router.ensure_tables = lambda: _async_none()
        mesh_router.connect = fake_connect
        mesh_router.issuer = lambda: mesh_cert.Issuer(bytes(range(32)))
        mesh_router._relay_urls_for = lambda _req: ["wss://tokenbank.wink.run/mesh/ws"]
        try:
            return await mesh_router.request_cert(
                CertRequest(device_id="dev-e3c7ab77010a3ada", endpoint_id=EP, name="macmini"),
                object(),
                1,
            )
        finally:
            mesh_router.db.upsert_device = saved["upsert"]
            mesh_router._device_owner = saved["owner"]
            mesh_router.db.list_user_device_identities = saved["rows"]
            mesh_router.ensure_tables = saved["tables"]
            mesh_router.connect = saved["connect"]
            mesh_router.issuer = saved["issuer"]
            mesh_router._relay_urls_for = saved["relays"]

    out = asyncio.run(run())
    assert upserts and upserts[0][0] == "dev-e3c7ab77010a3ada"
    claims = json.loads(mesh_cert.from_b64url(out["cert"].split(".")[1]))
    assert claims["device_id"] == "dev-e3c7ab77010a3ada"
    assert claims["endpoint_id"] == EP
    assert [r["device_id"] for r in conn.endpoints] == ["dev-e3c7ab77010a3ada"]
    assert conn.approvals == []


async def _async_none():
    return None


if __name__ == "__main__":
    test_reissue_moves_same_key_onto_new_device_id()
    print("ok")
