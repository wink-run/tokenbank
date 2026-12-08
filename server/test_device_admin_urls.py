"""自建后端报的管理口地址：只留 http(s)、去重、限量。"""

from database import clean_admin_urls


def test_keeps_http_urls_and_strips_slash():
    assert clean_admin_urls(["http://1.2.3.4:11431/", "https://tb.example.com"]) == [
        "http://1.2.3.4:11431", "https://tb.example.com"]


def test_drops_bad_and_duplicate():
    urls = ["ftp://x", "javascript:alert(1)", "", None, "http://a:1", "http://a:1/", "http://" + "x" * 300]
    assert clean_admin_urls(urls) == ["http://a:1"]


def test_caps_count_and_non_list():
    assert len(clean_admin_urls([f"http://h{i}:1" for i in range(20)])) == 8
    assert clean_admin_urls("http://a:1") == []
