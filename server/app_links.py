"""iOS 通用链接：分享出去的智能体链接，装了 App 的直接用 App 打开。

苹果从 https://<域名>/.well-known/apple-app-site-association 读这份声明，
App 的 Associated Domains 里写 applinks:<域名>。没装 App 的照旧打开网页。
"""
import os

# Team ID + Bundle ID；自建另一个 App 时用 IOS_APP_IDS 覆盖（逗号分隔）
DEFAULT_IOS_APP_IDS = ("8D9KVXVWQ5.run.wink.tokenbank.app",)
# 交给 App 打开的路径：智能体对话页（含 ?share= 的续聊）和智能体介绍页
APP_LINK_PATHS = ("/a/*", "/agents/*")


def ios_app_ids() -> list[str]:
    raw = os.getenv("IOS_APP_IDS", "")
    ids = [x.strip() for x in raw.split(",") if x.strip()]
    return ids or list(DEFAULT_IOS_APP_IDS)


def apple_app_site_association() -> dict:
    ids = ios_app_ids()
    return {
        "applinks": {
            # iOS 13 起的写法
            "details": [{"appIDs": ids, "components": [{"/": p} for p in APP_LINK_PATHS]}]
            # iOS 12 及更早的写法
            + [{"appID": i, "paths": list(APP_LINK_PATHS)} for i in ids],
        },
    }
