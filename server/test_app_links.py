from app_links import apple_app_site_association, APP_LINK_PATHS


def test_default_app_id_and_paths(monkeypatch):
    monkeypatch.delenv("IOS_APP_IDS", raising=False)
    d = apple_app_site_association()["applinks"]["details"]
    assert d[0]["appIDs"] == ["8D9KVXVWQ5.run.wink.tokenbank.app"]
    assert [c["/"] for c in d[0]["components"]] == ["/a/*", "/agents/*"]
    assert d[1] == {"appID": "8D9KVXVWQ5.run.wink.tokenbank.app", "paths": list(APP_LINK_PATHS)}


def test_app_ids_from_env(monkeypatch):
    monkeypatch.setenv("IOS_APP_IDS", "AAA.x.y, BBB.z.w")
    d = apple_app_site_association()["applinks"]["details"]
    assert d[0]["appIDs"] == ["AAA.x.y", "BBB.z.w"]
    assert len(d) == 3
