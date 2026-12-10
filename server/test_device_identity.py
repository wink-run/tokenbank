"""CLI / Docker 注册时复用已有设备，避免一台容器堆出很多 device id。"""

from device_identity import is_placeholder_device_name, reuse_cli_device_id


def test_docker_new_id_reuses_existing_cli():
    assert reuse_cli_device_id(False, "dev-old", "cli", "172.18.0.3 · CLI :11430") == "dev-old"


def test_known_cli_id_is_kept():
    assert reuse_cli_device_id(True, "dev-old", "cli", "172.18.0.3 · CLI :11430") is None


def test_desktop_is_not_reused_by_name():
    assert reuse_cli_device_id(False, "dev-old", "desktop", "桌面设备") is None


def test_placeholder_cli_name_is_not_reused():
    assert is_placeholder_device_name("CLI 设备 · CLI :11430")
    assert reuse_cli_device_id(False, "dev-old", "cli", "CLI 设备 · CLI :11430") is None


def test_browser_port_label_is_not_a_device():
    """网页没有电脑名时写成 CLI :11430。命令行会再套一层「CLI · CLI :端口」。真机器名带端口后缀的仍是那一台。"""
    from device_identity import is_nameless_cli_device
    assert is_nameless_cli_device("CLI :11430")
    assert is_nameless_cli_device("cli:11431")
    assert is_nameless_cli_device("CLI")
    assert is_nameless_cli_device("CLI · CLI :11430")
    assert is_nameless_cli_device("cli.local · CLI :11430")
    assert not is_nameless_cli_device("macbookair · CLI :11430")
    assert not is_nameless_cli_device("CLI 设备 · CLI :11430")
    assert not is_nameless_cli_device("macbookair")


def test_existing_computer_is_reused_instead_of_a_new_id():
    """开发时本机又生成了一个号：同名同系统已经有记录，就沿用，不再新建。"""
    from device_identity import pick_existing_device_id
    rows = [
        {"id": "dev-9af85dfe8437e5e7", "name": "macbookair", "platform": "macOS"},
        {"id": "dev-other", "name": "macmini", "platform": "macOS"},
    ]
    assert pick_existing_device_id(rows, "macbookair", "macOS") == "dev-9af85dfe8437e5e7"
    # 占位名不能并，两台都叫「桌面设备」的 Mac 要分开
    assert pick_existing_device_id(
        [{"id": "dev-old", "name": "桌面设备", "platform": "macOS"}], "桌面设备", "macOS",
    ) is None
    # 领证书只有电脑名：同名只有一台才认
    assert pick_existing_device_id(rows, "macbookair", "") == "dev-9af85dfe8437e5e7"
    assert pick_existing_device_id(
        rows + [{"id": "dev-2", "name": "macbookair", "platform": "Linux"}], "macbookair", "",
    ) is None
    # 系统不同仍是两台
    assert pick_existing_device_id(rows, "macbookair", "Linux") is None
    # 换了 IP 之后设备网络用 darwin 再登记，仍是原来那台 Mac
    assert pick_existing_device_id(rows, "macbookair", "darwin") == "dev-9af85dfe8437e5e7"
    assert pick_existing_device_id(rows, "macbookair", "macOS 15.5 · Apple Silicon") == "dev-9af85dfe8437e5e7"


def test_linux_kernel_upgrade_is_same_device():
    """宿主机升级内核后平台说明里的版本号变了，仍是同一台。架构不同才是两台。"""
    from device_identity import device_identity_key
    a = device_identity_key("tokenbank-gateway · CLI :11430", "Linux 6.8.0-45-generic · x64")
    b = device_identity_key("tokenbank-gateway · CLI :11430", "Linux 6.8.0-51-generic · x64")
    assert a == b
    assert a[1] == "linux:x64"
    assert device_identity_key("box", "Linux 6.8.0 · arm64") != device_identity_key("box", "Linux 6.8.0 · x64")
    assert device_identity_key("mac", "macOS 15.5 · Apple Silicon")[1] == "macos"
    assert device_identity_key("mac", "darwin") == device_identity_key("mac", "macOS 15")


def test_same_name_same_family_is_one_device_even_without_platform():
    """领证书只有电脑名。同名的几条如果都是 Mac，沿用最早的号。"""
    from device_identity import duplicate_ids, pick_existing_device_id
    rows = [
        {"id": "dev-e3c7", "name": "macmini", "platform": "darwin"},
        {"id": "dev-cc4da", "name": "macmini", "platform": "macOS"},
        {"id": "dev-98e9", "name": "49gateway", "platform": "Linux 6.8.0-49-generic · x64"},
    ]
    assert pick_existing_device_id(rows, "macmini", "") == "dev-e3c7"
    assert duplicate_ids(rows) == {"dev-e3c7": ["dev-cc4da"]}
    # 领证书补上的记录没有系统，和后来报了 macOS 的是同一台
    assert duplicate_ids([
        {"id": "dev-cc4da", "name": "macmini", "platform": "macOS"},
        {"id": "dev-e3c7", "name": "macmini", "platform": ""},
        {"id": "dev-98e9", "name": "49gateway", "platform": "Linux 6.8.0-49-generic · x64"},
    ]) == {"dev-cc4da": ["dev-e3c7"]}
    # 同名但一台 Mac、一台 Linux，空系统的那条不并到任何一边
    assert duplicate_ids([
        {"id": "dev-a", "name": "box", "platform": "macOS"},
        {"id": "dev-b", "name": "box", "platform": ""},
        {"id": "dev-c", "name": "box", "platform": "Linux · x64"},
    ]) == {}


def test_same_admin_url_on_another_account_is_a_leftover():
    """后端改登别的账号后，旧账号上同一个管理口地址不该再留着。"""
    from device_identity import other_account_device_ids
    rows = [
        ("dev-new", 2, '["http://192.168.37.106:11431"]'),
        ("dev-old", 1, '["http://192.168.37.106:11431/"]'),
        ("dev-other", 1, '["http://10.0.0.8:11431"]'),
        ("dev-same", 2, '["http://192.168.37.106:11431"]'),
    ]
    assert other_account_device_ids(
        rows, keep_id="dev-new", keep_user=2, urls=["http://192.168.37.106:11431"],
    ) == [("dev-old", 1)]


def test_address_book_hides_nameless_cli():
    """云端地址簿里，CLI :端口 不是一台设备。有电脑名的仍在，并带上 mesh 里的直连地址。"""
    from device_identity import address_book_entries
    devices = [
        {"id": "dev-ghost", "name": "CLI :11430", "platform": "macOS", "online": 1, "last_seen": "2026-12-10 00:00:00"},
        {"id": "dev-wrapped", "name": "CLI · CLI :11430", "platform": "macOS", "online": 1, "last_seen": "2026-12-10 00:00:00"},
        {"id": "dev-mini", "name": "macmini", "platform": "macOS", "online": 1, "last_seen": "2026-12-10 00:00:00"},
    ]
    mesh = [
        ("dev-mini", "macmini", "macOS", "ep", None, '["192.168.1.9:11430"]', 2),
    ]
    out = address_book_entries(devices, mesh)
    assert [d["device_id"] for d in out] == ["dev-mini"]
    assert out[0]["direct_addrs"] == ["192.168.1.9:11430"]


def test_address_book_lists_registered_devices_seen_within_seven_days():
    """地址簿以这个账号的设备为准，请求方自己的那台也在里面。

    在线的，和 7 天内离线的，都列。更久的不列。mesh 里别的账号的设备（例如 49gateway）不在这个用户的设备表里，就不列。
    """
    from datetime import datetime, timedelta, timezone
    from device_identity import address_book_entries
    now = datetime(2026, 12, 10, tzinfo=timezone.utc)
    devices = [
        {"id": "dev-air", "name": "macbookair", "platform": "macOS", "online": 1, "last_seen": now.isoformat()},
        {"id": "dev-mini", "name": "macmini", "platform": "macOS", "online": 0,
         "last_seen": (now - timedelta(days=2)).strftime("%Y-%m-%d %H:%M:%S")},
        {"id": "dev-old", "name": "ullymacos", "platform": "macOS", "online": 0,
         "last_seen": (now - timedelta(days=126)).strftime("%Y-%m-%d %H:%M:%S")},
        {"id": "dev-cli", "name": "CLI · CLI :11430", "platform": "macOS", "online": 1,
         "last_seen": now.isoformat()},
    ]
    mesh = [
        ("dev-mini", "macmini", "macOS", "ep-mini", None, '["10.0.0.8:11430"]', 1),
        ("dev-other-user", "49gateway", "Linux", "ep-x", None, "[]", 1),
    ]
    out = address_book_entries(devices, mesh, now=now)
    assert [d["device_id"] for d in out] == ["dev-air", "dev-mini"]
    assert out[1]["direct_addrs"] == ["10.0.0.8:11430"]
    assert out[1]["endpoint_id"] == "ep-mini"
