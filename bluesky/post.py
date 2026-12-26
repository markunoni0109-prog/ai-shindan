"""AI HUNTER Bluesky 自動投稿（1日1本）

動き:
  1. Blueskyにログイン（GitHubのSecretsにしまったアプリパスワードを使う）
  2. プロフィールが profile.json と違えば、名前・自己紹介・バナーを更新（アイコンはそのまま）
  3. posts.json の中で、まだ投稿していない一番上の1本を投稿
     - すでに同じ文が投稿されていれば飛ばす（二重投稿しない）
     - 20時間以内にこの一覧の投稿をしていれば、今日は投稿しない（1日1本を守る）
     - 全部投稿し終わったら何もしない

環境変数:
  BSKY_HANDLE, BSKY_APP_PASSWORD : ログイン情報（GitHub Secrets）
  DRY_RUN=1 : 何も書き込まず、やる予定のことだけ表示する
外部ライブラリは使わない（Python標準のみ）。
"""
import json, os, re, sys, urllib.request, urllib.error
from datetime import datetime, timezone, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
PDS = "https://bsky.social"
MAX_LEN = 300  # Blueskyの上限（書記素数）。ここでは文字数で近似し、余裕を持たせて判定する


def load(name):
    with open(os.path.join(HERE, name), encoding="utf-8") as f:
        return json.load(f)


def facets(text):
    """ハッシュタグとURLを押せるようにする位置情報（UTF-8のバイト位置）を作る。"""
    out = []
    b = text.encode("utf-8")
    for m in re.finditer(r"https?://[^\s]+", text):
        s = len(text[:m.start()].encode("utf-8")); e = s + len(m.group(0).encode("utf-8"))
        out.append({"index": {"byteStart": s, "byteEnd": e},
                    "features": [{"$type": "app.bsky.richtext.facet#link", "uri": m.group(0)}]})
    for m in re.finditer(r"(?:(?<=\s)|^)#(\w+)", text):
        s = len(text[:m.start()].encode("utf-8")); e = s + len(m.group(0).encode("utf-8"))
        out.append({"index": {"byteStart": s, "byteEnd": e},
                    "features": [{"$type": "app.bsky.richtext.facet#tag", "tag": m.group(1)}]})
    assert all(0 <= f["index"]["byteStart"] < f["index"]["byteEnd"] <= len(b) for f in out)
    return out


def check_posts(posts):
    """投稿一覧の検査。問題があれば例外。"""
    assert isinstance(posts, list) and posts, "posts.json が空"
    assert len(set(posts)) == len(posts), "同じ文が2回入っている"
    for i, t in enumerate(posts):
        assert isinstance(t, str) and t.strip(), f"{i}番目が空"
        assert len(t) <= MAX_LEN - 10, f"{i}番目が長すぎる（{len(t)}文字）"


def next_post(posts, recent):
    """recent: [(text, created_at datetime)] 新しい順。投稿すべき文を返す。なければNone。"""
    sent = {t for t, _ in recent}
    now = datetime.now(timezone.utc)
    for t, c in recent:
        if t in posts and now - c < timedelta(hours=20):
            return None  # 今日はもう投稿した
    for t in posts:
        if t not in sent:
            return t
    return None


JST = timezone(timedelta(hours=9))
WD = "月火水木金土日"


def ja_post(day, ja):
    """日本語ロト6投稿。day: 日本時間の日付。月・木=抽せん日、土=週末。それ以外はNone。"""
    if (day.month == 12 and day.day == 31) or (day.month == 1 and day.day <= 3):
        return None  # 年末年始は抽せんが休みのため出さない
    wd = day.weekday()  # 月=0
    if wd in (0, 3):
        pool = ja["draw_day"]
    elif wd == 5:
        pool = ja["saturday"]
    else:
        return None
    n = day.isocalendar()[1] * 2 + (1 if wd == 3 else 0)  # 週と曜日で順番に回す
    return pool[n % len(pool)].replace("{date}", f"{day.month}/{day.day}（{WD[wd]}）")


def api(method, path, token=None, body=None, raw=None, ctype="application/json"):
    url = PDS + "/xrpc/" + path
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", ctype)
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        msg = e.read().decode(errors="replace")
        raise RuntimeError(f"{path} 失敗 {e.code}: {msg[:300]}") from None


def parse_time(s):
    s = s.replace("Z", "+00:00")
    if "." in s:  # 小数秒の桁数をそろえる
        head, rest = s.split(".", 1)
        frac = re.match(r"\d+", rest).group(0)
        s = head + "." + frac[:6].ljust(6, "0") + rest[len(frac):]
    return datetime.fromisoformat(s)


def recent_posts(token, did):
    r = api("GET", f"app.bsky.feed.getAuthorFeed?actor={did}&limit=100&filter=posts_no_replies", token)
    out = []
    for it in r.get("feed", []):
        p = it.get("post", {})
        if p.get("author", {}).get("did") != did or "reason" in it:
            continue  # リポストは除く
        rec = p.get("record", {})
        out.append((rec.get("text", ""), parse_time(rec.get("createdAt", "1970-01-01T00:00:00Z"))))
    return out


def sync_profile(token, did, want, dry):
    try:
        cur = api("GET", f"com.atproto.repo.getRecord?repo={did}&collection=app.bsky.actor.profile&rkey=self", token)["value"]
    except RuntimeError:
        cur = {"$type": "app.bsky.actor.profile"}
    if cur.get("displayName") == want["displayName"] and cur.get("description") == want["description"]:
        print("プロフィール: 変更なし")
        return
    print("プロフィール: 更新する")
    if dry:
        return
    new = dict(cur)  # アイコンなど、既存の項目は残す
    new["displayName"] = want["displayName"]
    new["description"] = want["description"]
    with open(os.path.join(HERE, want["banner"]), "rb") as f:
        blob = api("POST", "com.atproto.repo.uploadBlob", token, raw=f.read(), ctype="image/jpeg")["blob"]
    new["banner"] = blob
    api("POST", "com.atproto.repo.putRecord", token,
        {"repo": did, "collection": "app.bsky.actor.profile", "rkey": "self", "record": new})


def main():
    dry = os.environ.get("DRY_RUN") == "1"
    jamode = os.environ.get("POST_SET") == "ja"
    posts = load("posts.json"); check_posts(posts)
    ja = load("posts_ja.json")
    want = load("profile.json")
    handle = os.environ.get("BSKY_HANDLE"); pw = os.environ.get("BSKY_APP_PASSWORD")
    if not handle or not pw:
        if dry:
            first = ja_post(datetime.now(JST).date(), ja) if jamode else posts[0]
            print("（ログイン情報なし・確認だけ）次に投稿する予定:\n" + str(first)); return
        sys.exit("BSKY_HANDLE と BSKY_APP_PASSWORD をGitHubのSecretsに入れてください")
    s = api("POST", "com.atproto.server.createSession", body={"identifier": handle, "password": pw})
    token, did = s["accessJwt"], s["did"]
    if jamode:
        t = ja_post(datetime.now(JST).date(), ja)
        if t is not None and t in {x for x, _ in recent_posts(token, did)}:
            t = None  # 今日の分は投稿済み
    else:
        sync_profile(token, did, want, dry)
        t = next_post(posts, recent_posts(token, did))
    if t is None:
        print("投稿: 今日は投稿しない（投稿済み、または一覧を全部投稿済み）"); return
    print(("（確認だけ）" if dry else "") + "投稿する:\n" + t)
    if dry:
        return
    rec = {"$type": "app.bsky.feed.post", "text": t, "langs": ["ja" if jamode else "en"],
           "createdAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")[:-4] + "Z"}
    fc = facets(t)
    if fc:
        rec["facets"] = fc
    r = api("POST", "com.atproto.repo.createRecord", token,
            {"repo": did, "collection": "app.bsky.feed.post", "record": rec})
    print("投稿完了:", r.get("uri"))


if __name__ == "__main__":
    main()
