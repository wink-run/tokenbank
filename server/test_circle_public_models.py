"""一台节点：一部分模型给圈子，一部分对所有人公开。"""
from worker_pool import WorkerConnection, WorkerPool


def _pool():
    pool = WorkerPool()
    w = WorkerConnection(ws=None, models=["pub-m", "circle-m"], worker_id="w1", name="n1",
                         user_id=1, circle_ids=[7], public_models=["pub-m"])
    pool.add(w)
    return pool


def test_public_model_visible_to_everyone():
    pool = _pool()
    assert set(pool.models_for_user(None, set())) == {"pub-m"}
    assert [w.worker_id for w in pool.candidates("pub-m", user_circle_ids=set())] == ["w1"]
    assert pool.candidates("circle-m", user_circle_ids=set()) == []


def test_circle_member_sees_both():
    pool = _pool()
    assert set(pool.models_for_user(None, {7})) == {"pub-m", "circle-m"}
    assert pool.circle_model_ids_for_user(None, {7}) == {"circle-m": 7}
    assert [m["id"] for m in pool.models_for_circle(7)] == ["circle-m"]


def test_old_client_without_public_models_stays_circle_only():
    pool = WorkerPool()
    pool.add(WorkerConnection(ws=None, models=["a"], worker_id="w2", name="n2", user_id=2, circle_ids=[7]))
    assert pool.models_for_user(None, set()) == {}
    assert set(pool.models_for_user(None, {7})) == {"a"}


def test_worker_without_circle_is_all_public():
    pool = WorkerPool()
    pool.add(WorkerConnection(ws=None, models=["a", "b"], worker_id="w3", name="n3", user_id=3))
    assert set(pool.models_for_user(None, set())) == {"a", "b"}


def test_each_model_its_own_circles():
    pool = WorkerPool()
    pool.add(WorkerConnection(ws=None, models=["pub", "front", "family"], worker_id="w4", name="n4", user_id=4,
                              circle_ids=[7, 8], model_circles={"front": [7], "family": [8]}))
    assert set(pool.models_for_user(None, set())) == {"pub"}
    assert set(pool.models_for_user(None, {7})) == {"pub", "front"}
    assert set(pool.models_for_user(None, {8})) == {"pub", "family"}
    assert [m["id"] for m in pool.models_for_circle(8)] == ["family"]
    assert pool.candidates("family", user_circle_ids={7}) == []


def test_each_agent_card_its_own_circles():
    from worker_pool import normalize_agent_cards
    cards = normalize_agent_cards([
        {"id": "a1", "name": "a1", "circle_ids": [7]},
        {"id": "a2", "name": "a2", "circle_ids": []},
        {"id": "a3", "name": "a3", "circle_ids": [8]},
    ])
    assert [c["visibility"] for c in cards] == ["circle", "public", "circle"]
    pool = WorkerPool()
    pool.add(WorkerConnection(ws=None, models=[], worker_id="w5", name="n5", user_id=5, circle_ids=[7, 8], agents=cards))
    assert {r["id"] for r in pool.list_agents_for_user(set())} == {"a2"}
    seen7 = {r["id"]: r["circle_ids"] for r in pool.list_agents_for_user({7})}
    assert seen7 == {"a1": [7], "a2": []}


def test_leave_circle_takes_circle_only_listings_offline():
    """退出后：只上架到这个圈子的模型和智能体下线，公开的还在。"""
    from worker_pool import normalize_agent_cards
    pool = WorkerPool()
    cards = normalize_agent_cards([
        {"id": "secret", "name": "secret", "circle_ids": [7]},
        {"id": "open", "name": "open", "circle_ids": []},
        {"id": "other", "name": "other", "circle_ids": [7, 8]},
    ])
    pool.add(WorkerConnection(
        ws=None, models=["pub-m", "only-7", "both"], worker_id="w1", name="n1", user_id=1,
        circle_ids=[7, 8], public_models=["pub-m"],
        model_circles={"only-7": [7], "both": [7, 8]}, agents=cards,
    ))
    # 别人的上架不受影响
    pool.add(WorkerConnection(
        ws=None, models=["theirs"], worker_id="w2", name="n2", user_id=2, circle_ids=[7],
    ))
    pool.drop_circle(7, user_id=1)

    assert set(pool.models_for_user(None, set())) == {"pub-m"}
    assert "only-7" not in pool.models_for_user(None, {7})
    assert set(pool.models_for_user(None, {8})) == {"pub-m", "both"}
    assert [m["id"] for m in pool.models_for_circle(7)] == ["theirs"]
    assert [m["id"] for m in pool.models_for_circle(8)] == ["both"]
    ids = {r["id"] for r in pool.list_agents_for_user(set())}
    assert "secret" not in ids and "open" in ids
    assert pool.agents_for_circle(7) == []
    assert [a["id"] for a in pool.agents_for_circle(8)] == ["other"]
    assert set(pool.models_for_user(None, {7})) == {"pub-m", "theirs"}


def test_leave_last_circle_legacy_worker_does_not_go_public():
    pool = WorkerPool()
    pool.add(WorkerConnection(ws=None, models=["a"], worker_id="w3", name="n3", user_id=3, circle_ids=[7]))
    pool.drop_circle(7, user_id=3)
    assert pool.models_for_user(None, set()) == {}
    assert pool.models_for_circle(7) == []


def test_register_does_not_publish_rejected_circle_models():
    from worker_pool import models_kept_after_circle_check
    kept = models_kept_after_circle_check(
        ["pub", "only-7", "family"],
        raw_model_circles={"only-7": [7], "family": [8]},
        parsed_model_circles={"family": [8]},
        public_models=["pub"],
        sent_circle_ids=True,
        allowed_circle_ids=[8],
    )
    assert kept == ["pub", "family"]
    legacy = models_kept_after_circle_check(
        ["pub", "secret"],
        raw_model_circles=None,
        parsed_model_circles=None,
        public_models=["pub"],
        sent_circle_ids=True,
        allowed_circle_ids=[],
    )
    assert legacy == ["pub"]
