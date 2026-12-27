"""見張りと週報の検査。python3 ops/test_ops.py で実行。失敗があれば終了コード1。
通信はすべて偽物に差し替えて確かめる。"""
import json, os, sys
from datetime import datetime, timezone, timedelta
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import monitor, weekly_report as wr

NG = []
def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name)
    if not cond: NG.append(name)

# ----- 見張り -----
pages = json.load(open(os.path.join(monitor.HERE, "urls.json"), encoding="utf-8"))["pages"]
check("見張り対象がある", len(pages) >= 1 and all(p["url"].startswith("https://") for p in pages))
ok_get = lambda u: (200, b'{"a":1}')
check("全部開ければOK", all(r[2] for r in monitor.check_all(pages, ok_get, sleep=lambda s: None)))
calls = {"n": 0}
def flaky(u):
    calls["n"] += 1
    return (503, b"") if calls["n"] == 1 else (200, b"{}")
r = monitor.check_all([pages[0]], flaky, sleep=lambda s: None)
check("一時的な失敗は再試行で回復", r[0][2] is True)
r = monitor.check_all([pages[0]], lambda u: (404, b""), sleep=lambda s: None)
check("404は失敗として残る", r[0][2] is False and "404" in r[0][3])
r = monitor.check_all([pages[0]], lambda u: (0, b"timed out"), sleep=lambda s: None)
check("つながらないのは失敗", r[0][2] is False and "つながらない" in r[0][3])
r = monitor.check_all([{"name": "api", "url": "https://x", "json": True}], lambda u: (200, b"<html>"), sleep=lambda s: None)
check("JSONのはずがHTMLなら失敗", r[0][2] is False)
check("表が作れる", "✓ OK" in monitor.to_markdown([("a", "https://a", True, "OK")]))

# ----- 週報 -----
now = datetime(2026, 12, 28, 0, 0, tzinfo=timezone.utc)
def iso(dt): return dt.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
q = json.load(open(os.path.join(wr.ROOT, "bluesky/posts.json"), encoding="utf-8"))
feed = {"feed": [
    {"post": {"author": {"did": "did:me"}, "record": {"text": q[0], "createdAt": iso(now - timedelta(days=1))},
              "likeCount": 4, "replyCount": 4, "repostCount": 0}},
    {"post": {"author": {"did": "did:me"}, "record": {"text": q[1], "createdAt": iso(now - timedelta(hours=3))},
              "likeCount": 2, "replyCount": 0, "repostCount": 1}},
    {"post": {"author": {"did": "did:me"}, "record": {"text": "古い投稿", "createdAt": iso(now - timedelta(days=10))},
              "likeCount": 50, "replyCount": 0, "repostCount": 0}},
    {"reason": {"$type": "repost"}, "post": {"author": {"did": "did:other"}, "record": {"text": "他人", "createdAt": iso(now)},
              "likeCount": 99, "replyCount": 0, "repostCount": 0}},
]}
def fake(method, url, token=None, body=None):
    if "getProfile" in url: return 200, {"did": "did:me", "followersCount": 65, "followsCount": 85}
    if "getAuthorFeed" in url: return 200, feed
    return 404, None
s = wr.bluesky_stats("x.bsky.social", now, fake)
check("フォロワー数を読む", s["followers"] == 65)
check("1週間の投稿だけ数える(古い投稿・リポストは除く)", s["week_posts"] == 2)
check("いいねの合計", s["week_likes"] == 6)
check("返信の合計", s["week_replies"] == 4)
check("一番反応があった投稿", s["top"][1] == 4)
left = wr.queue_left("bluesky/posts.json", s["texts"])
check("自動投稿の残り本数", left == len(q) - 2)
acc = [{"label": "Bluesky 英語", "handle": "x.bsky.social", "stats": s, "left": left}]
site = [("トップ", "https://ai-hunter.jp/", True, "OK")]
prev = {"x.bsky.social": {"followers": 61, "week_likes": 1}}
title, body = wr.build(now, site, acc, prev, "markunoni0109-prog")
check("題名に日付と曜日", title == "週報 2026-12-28（月）")
check("創業者を@で呼ぶ(通知メールのため)", body.startswith("@markunoni0109-prog"))
check("先週との差", "（先週から +4）" in body)
check("返信があれば次にやることに出る", "返信が来ています" in body)
d, _ = wr.prev_data([{"number": 3, "body": body}])
check("次の週のための数字を埋め込む", d["x.bsky.social"]["followers"] == 65)
acc[0]["left"] = 3
_, body2 = wr.build(now, [("トップ", "u", False, "HTTP 500")], acc, None, "o")
check("残りが少なければ補充を促す", "投稿足して" in body2)
check("サイトが止まっていれば知らせる", "開けないページ" in body2)
check("初回は差を出さない", "先週から" not in body2)

print(f"\n{len(NG)}件失敗" if NG else "\n全部合格")
sys.exit(1 if NG else 0)
