"""post.py の検査。python3 bluesky/test_post.py で実行。失敗があれば終了コード1。"""
import sys, os
from datetime import datetime, timezone, timedelta
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import post

NG = []
def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name)
    if not cond: NG.append(name)

# 投稿一覧そのもの
posts = post.load("posts.json")
try:
    post.check_posts(posts); check("posts.json の検査", True)
except AssertionError as e:
    check(f"posts.json の検査 ({e})", False)
prof = post.load("profile.json")
check("自己紹介が256文字以内", len(prof["description"]) <= 256)
check("名前が64文字以内", len(prof["displayName"]) <= 64)
check("バナー画像がある", os.path.exists(os.path.join(post.HERE, prof["banner"])))

# ハッシュタグの位置（日本語・絵文字の後ろでもバイト位置が正しいか）
t = "止 = STOP 🚻\n#JapanTravel #Tokyo"
f = post.facets(t)
b = t.encode("utf-8")
tags = [b[x["index"]["byteStart"]:x["index"]["byteEnd"]].decode() for x in f]
check("ハッシュタグの位置が正しい", tags == ["#JapanTravel", "#Tokyo"])
check("文の途中の#は拾わない", post.facets("C#7 rocks") == [])
u = "see https://ai-hunter.jp/x ok"
fu = post.facets(u)
check("URLの位置が正しい", u.encode()[fu[0]["index"]["byteStart"]:fu[0]["index"]["byteEnd"]].decode() == "https://ai-hunter.jp/x")
check("全投稿でfacetsが作れる", all(isinstance(post.facets(p), list) for p in posts))

# 次に投稿する文の選び方
now = datetime.now(timezone.utc)
P = ["a", "b", "c"]
check("何も投稿していなければ1本目", post.next_post(P, []) == "a")
check("1本目が投稿済み(2日前)なら2本目", post.next_post(P, [("a", now - timedelta(days=2))]) == "b")
check("20時間以内に投稿済みなら今日はなし", post.next_post(P, [("a", now - timedelta(hours=3))]) is None)
check("一覧にない投稿(日本語のロト6投稿など)は邪魔しない", post.next_post(P, [("ロト6", now - timedelta(hours=1))]) == "a")
check("全部投稿済みならなし", post.next_post(P, [(x, now - timedelta(days=5)) for x in P]) is None)
check("順番が飛んでいても未投稿の一番上", post.next_post(P, [("b", now - timedelta(days=3))]) == "a")

# 日時の読み取り
check("日時(小数秒3桁)", post.parse_time("2026-12-26T05:00:00.123Z").year == 2026)
check("日時(小数秒なし)", post.parse_time("2026-12-26T05:00:00Z").hour == 5)
check("日時(小数秒9桁)", post.parse_time("2026-12-26T05:00:00.123456789Z").minute == 0)

print(f"\n{len(NG)}件失敗" if NG else "\n全部合格")
sys.exit(1 if NG else 0)
