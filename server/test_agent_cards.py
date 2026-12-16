"""normalize_agent_cards / agent_card_visible / shared_agent_display_name 轻量单测"""

from worker_pool import (
    normalize_agent_cards,
    agent_card_visible,
    shared_agent_display_name,
    WorkerConnection,
)


class _FakeWs:
    pass


def test_shared_agent_display_name_prefixes_owner():
    assert shared_agent_display_name("写诗专家", "adam") == "adam的写诗专家"
    # 已带同前缀不重复
    assert shared_agent_display_name("adam的写诗专家", "adam") == "adam的写诗专家"
    assert shared_agent_display_name("写诗专家", "") == "写诗专家"
    assert shared_agent_display_name("", "adam") == "adam的智能体"


def test_owner_label_from_user():
    from worker_pool import owner_label_from_user
    assert owner_label_from_user({"nickname": "adam", "email": "x@y.com"}) == "adam"
    assert owner_label_from_user({"nickname": "", "email": "bob@example.com"}) == "bob"
    assert owner_label_from_user(None) == ""


def test_normalize_strips_body_fields():
    cards = normalize_agent_cards([
        {
            "id": "a1",
            "name": "poet",
            "display_name": "写诗",
            "description": "短简介",
            "visibility": "public",
            "runtime": "codex",
            "soul": "SECRET",
            "content": "LEAK",
            "prompts": [{"body": "x"}],
        },
        {"id": "a1"},  # 去重
        "bad",
        {"id": "a2", "visibility": "circle"},
    ], owner_nickname="adam")
    assert len(cards) == 2
    assert cards[0]["id"] == "a1"
    assert "soul" not in cards[0]
    assert "content" not in cards[0]
    assert cards[0]["display_name"] == "adam的写诗"
    assert cards[1]["visibility"] == "circle"
    assert cards[1]["display_name"].startswith("adam的")


def test_agent_card_visible_public_and_circle():
    w = WorkerConnection(
        ws=_FakeWs(), models=[], worker_id="w1", name="n",
        circle_ids=[7],
    )
    pub = {"id": "x", "visibility": "public"}
    cir = {"id": "y", "visibility": "circle"}
    assert agent_card_visible(pub, w, set()) is True
    assert agent_card_visible(cir, w, set()) is False
    assert agent_card_visible(cir, w, {7}) is True
    assert agent_card_visible(cir, w, {9}) is False


def test_get_agent_for_user_picks_lowest_load():
    from worker_pool import pool

    class _W:
        def __init__(self, wid, agents, load=0, circles=None):
            self.worker_id = wid
            self.agents = agents
            self.active_requests = load
            self.circle_ids = list(circles or [])
            self.circle_id = self.circle_ids[0] if len(self.circle_ids) == 1 else None
            self.name = wid
            self.owner_nickname = "adam"

    prev = list(pool._workers)
    try:
        pool._workers = [
            _W("w-busy", [{"id": "poet", "visibility": "public", "display_name": "写诗"}], load=5),
            _W("w-idle", [{"id": "poet", "visibility": "public", "display_name": "写诗"}], load=1),
            _W("w-circle", [{"id": "secret", "visibility": "circle", "display_name": "密"}], load=0, circles=[7]),
        ]
        pub = pool.get_agent_for_user("poet", public_only=True)
        assert pub and pub["worker_id"] == "w-idle"
        assert pool.get_agent_for_user("secret", public_only=True) is None
        assert pool.get_agent_for_user("secret", user_circle_ids=set()) is None
        cir = pool.get_agent_for_user("secret", user_circle_ids={7})
        assert cir and cir["id"] == "secret" and cir["worker_id"] == "w-circle"
    finally:
        pool._workers = prev


def test_pick_agent_workers_falls_back_when_pinned_offline():
    from worker_pool import pool

    class _W:
        def __init__(self, wid, agents, load=0):
            self.worker_id = wid
            self.agents = agents
            self.active_requests = load
            self.circle_ids = []
            self.circle_id = None

    # 暂存并替换真实 workers
    old = list(pool._workers)
    try:
        pool._workers = [
            _W("old-pin", [{"id": "a1", "visibility": "public"}], load=2),
            _W("fresh", [{"id": "a1", "visibility": "public"}], load=0),
        ]
        # 点名的设备不在线：不改派
        hit = pool.pick_agent_workers("a1", worker_id="gone")
        assert hit == []
        # 点名仍在线 → 只用这一台
        pin = pool.pick_agent_workers("a1", worker_id="old-pin")
        assert len(pin) == 1 and pin[0].worker_id == "old-pin"
        # 没点名：按负载，空闲的在前
        auto = pool.pick_agent_workers("a1")
        assert [w.worker_id for w in auto] == ["fresh", "old-pin"]
    finally:
        pool._workers = old


def test_pick_agent_workers_by_owner_and_device():
    """@用户名在他的在线设备里按负载选；再写 /设备名就只留这一台。"""
    from worker_pool import pool

    class _W:
        def __init__(self, wid, owner, load):
            self.worker_id = wid
            self.owner_nickname = owner
            self.agents = [{"id": "a1", "visibility": "public"}]
            self.active_requests = load
            self.circle_ids = []
            self.circle_id = None

    old = list(pool._workers)
    try:
        pool._workers = [
            _W("dev-busy", "adam", load=3),
            _W("dev-idle", "adam", load=0),
            _W("other", "bob", load=0),
        ]
        # 只写用户名：他的设备里按负载，别人的不进
        hit = pool.pick_agent_workers("a1", owner="Adam")
        assert [w.worker_id for w in hit] == ["dev-idle", "dev-busy"]
        # 点了别人的设备：对不上，失败
        assert pool.pick_agent_workers("a1", owner="Adam", worker_id="other") == []
        # 点了他自己的一台：只留这一台
        pin = pool.pick_agent_workers("a1", owner="Adam", worker_id="dev-busy")
        assert [w.worker_id for w in pin] == ["dev-busy"]
        assert pool.pick_agent_workers("a1", owner="nobody") == []
    finally:
        pool._workers = old


def test_pick_skips_caller_device_and_rehydrates_blank_worker():
    """本机不接自己的雇佣；只有一台在线且名片是空的，从库里的上架挂回去。"""
    from worker_pool import pool

    class _W:
        def __init__(self, wid, device, agents, uid=1):
            self.worker_id = wid
            self.device_id = device
            self.user_id = uid
            self.agents = agents
            self.active_requests = 0
            self.circle_ids = []
            self.circle_id = None
            self.owner_nickname = "adam"
            self.name = "adam"

    old = list(pool._workers)
    saved = dict(pool._agent_cards)
    try:
        pool._workers = [
            _W("self", "dev-aaa", [{"id": "a1", "visibility": "public"}]),
            _W("other", "dev-bbb", [{"id": "a1", "visibility": "public"}], uid=2),
        ]
        hit = pool.pick_agent_workers("a1", exclude_device_id="dev-aaa")
        assert [w.worker_id for w in hit] == ["other"]
        # 空名片的单设备，挂回该账号的上架
        pool._workers = [_W("self", "dev-aaa", [])]
        pool.rehydrate_blank_agent_cards({
            1: [{"id": "app:cursor", "name": "cursor", "visibility": "public"}],
        })
        assert pool._workers[0].agents[0]["id"] == "app:cursor"
        rows = pool.list_agents_for_user(public_only=True)
        assert rows[0]["device_id"] == "dev-aaa"
        # 两台都在线时不猜
        pool._workers = [_W("a", "dev-a", [], uid=1), _W("b", "dev-b", [], uid=1)]
        pool.rehydrate_blank_agent_cards({1: [{"id": "x", "visibility": "public"}]})
        assert pool._workers[0].agents == []
        assert pool._workers[1].agents == []
    finally:
        pool._workers = old
        pool._agent_cards = saved


def test_list_agents_exposes_only_shared_circle_ids():
    from worker_pool import pool

    class _W:
        def __init__(self, wid, agents, circles=None):
            self.worker_id = wid
            self.agents = agents
            self.active_requests = 0
            self.circle_ids = list(circles or [])
            self.circle_id = self.circle_ids[0] if len(self.circle_ids) == 1 else None
            self.name = wid
            self.owner_nickname = "adam"

    prev = list(pool._workers)
    try:
        pool._workers = [
            _W("w-pub", [{"id": "pub", "visibility": "public"}], circles=[7]),
            _W("w-cir", [{"id": "sec", "visibility": "circle"}], circles=[7, 8, 9]),
        ]
        rows = {r["id"]: r for r in pool.list_agents_for_user(user_circle_ids={7, 9, 42})}
        assert rows["pub"]["circle_ids"] == []
        # 只返回与请求者的交集（8 不属于请求者）
        assert rows["sec"]["circle_ids"] == [7, 9]
        pub_rows = pool.list_agents_for_user(public_only=True)
        assert [r["id"] for r in pub_rows] == ["pub"]
        assert pub_rows[0]["circle_ids"] == []
    finally:
        pool._workers = prev


def test_call_stats_on_cards():
    """市场名片：调用次数和成功率来自扣分记录，按出租方分开；样本太少不给成功率"""
    from worker_pool import WorkerPool

    p = WorkerPool()
    p.set_agent_call_stats([
        {"assistant_id": "app:claude-code", "owner_user": 1, "calls": 12, "completed": 9, "refunded": 1},
        {"assistant_id": "app:claude-code", "owner_user": 2, "calls": 3, "completed": 2, "refunded": 1},
        {"assistant_id": "ppt", "owner_user": None, "calls": 7, "completed": 6, "refunded": 1},
    ])
    a = p.agent_call_fields("app:claude-code", 1)
    assert a == {"call_count": 12, "success_rate": 0.9}
    b = p.agent_call_fields("app:claude-code", 2)
    assert b["call_count"] == 3 and b["success_rate"] is None
    # 老记录没有出租方：同名的算在一起
    assert p.agent_call_fields("ppt", 5)["call_count"] == 7
    assert p.agent_call_fields("nobody", 1) == {"call_count": 0, "success_rate": None}
