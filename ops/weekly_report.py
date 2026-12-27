"""月曜の週報。GitHubの「Issues」に1件の報告として出し、創業者を@で呼んで通知メールを届ける。
中身: サイトの状態 / Blueskyの数字（先週との差） / 自動投稿の残り本数 / 次にやること
外部ライブラリは使わない。"""
import json, os, re, sys, urllib.request, urllib.error, urllib.parse
from datetime import datetime, timezone, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import monitor  # noqa: E402

JST = timezone(timedelta(hours=9))
BSKY = "https://public.api.bsky.app/xrpc/"
LABEL = "weekly-report"
WD = "月火水木金土日"


# ---------- 通信 ----------
def http(method, url, token=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"User-Agent": monitor.UA, "Accept": "application/json"})
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"null")
        except Exception:
            return e.code, None


def bsky_get(path, params, get=http):
    code, d = get("GET", BSKY + path + "?" + urllib.parse.urlencode(params))
    if code != 200:
        raise RuntimeError(f"Bluesky {path} 失敗 {code}")
    return d


# ---------- 集計 ----------
def parse_time(s):
    s = s.replace("Z", "+00:00")
    if "." in s:
        head, rest = s.split(".", 1)
        frac = re.match(r"\d+", rest).group(0)
        s = head + "." + frac[:6].ljust(6, "0") + rest[len(frac):]
    return datetime.fromisoformat(s)


def bluesky_stats(handle, now, get=http):
    prof = bsky_get("app.bsky.actor.getProfile", {"actor": handle}, get)
    feed = bsky_get("app.bsky.feed.getAuthorFeed",
                    {"actor": handle, "limit": 100, "filter": "posts_no_replies"}, get)
    did = prof.get("did")
    posts = []
    for it in feed.get("feed", []):
        p = it.get("post", {})
        if "reason" in it or p.get("author", {}).get("did") != did:
            continue  # リポストは除く
        rec = p.get("record", {})
        posts.append({"text": rec.get("text", ""), "at": parse_time(rec.get("createdAt", "1970-01-01T00:00:00Z")),
                      "likes": p.get("likeCount", 0), "replies": p.get("replyCount", 0),
                      "reposts": p.get("repostCount", 0)})
    week = [x for x in posts if now - x["at"] <= timedelta(days=7)]
    top = max(week, key=lambda x: (x["likes"], x["replies"]), default=None)
    return {"followers": prof.get("followersCount", 0), "follows": prof.get("followsCount", 0),
            "week_posts": len(week), "week_likes": sum(x["likes"] for x in week),
            "week_replies": sum(x["replies"] for x in week), "week_reposts": sum(x["reposts"] for x in week),
            "top": (top["text"].split("\n")[0][:70], top["likes"]) if top else None,
            "texts": [x["text"] for x in posts]}


def queue_left(queue_path, posted_texts):
    with open(os.path.join(ROOT, queue_path), encoding="utf-8") as f:
        q = json.load(f)
    sent = set(posted_texts)
    return sum(1 for t in q if t not in sent)


def diff(now_v, prev_v):
    if prev_v is None:
        return ""
    d = now_v - prev_v
    return f"（先週から {'+' if d >= 0 else ''}{d}）"


# ---------- 報告文 ----------
def build(now, site, accounts, prev, owner):
    day = now.astimezone(JST)
    title = f"週報 {day:%Y-%m-%d}（{WD[day.weekday()]}）"
    L = [f"@{owner} 今週の週報です。", ""]
    todo = []
    L += ["## 1. サイトの状態", "", monitor.to_markdown(site), ""]
    bad = [r[0] for r in site if not r[2]]
    if bad:
        todo.append("開けないページがあります（" + "、".join(bad) + "）。総合チャットに伝えてください。")
    L += ["## 2. Bluesky", ""]
    data = {}
    for a in accounts:
        s = a["stats"]
        pv = (prev or {}).get(a["handle"], {})
        data[a["handle"]] = {"followers": s["followers"], "week_likes": s["week_likes"]}
        L += [f"### {a['label']}", "",
              f"- フォロワー：**{s['followers']}人**{diff(s['followers'], pv.get('followers'))}",
              f"- この1週間の投稿：{s['week_posts']}本",
              f"- この1週間のいいね：{s['week_likes']}{diff(s['week_likes'], pv.get('week_likes'))}"
              f" ／ 返信：{s['week_replies']} ／ リポスト：{s['week_reposts']}"]
        if s["top"]:
            L.append(f"- 一番反応があった投稿：「{s['top'][0]}」（いいね {s['top'][1]}）")
        if a.get("left") is not None:
            L.append(f"- 自動投稿の残り：**{a['left']}本**（約{a['left']}日分）")
            if a["left"] <= 7:
                todo.append(f"{a['label']}の自動投稿が残り{a['left']}本です。総合チャットに「投稿足して」と言ってください。")
        L.append("")
    if any(a["stats"]["week_replies"] for a in accounts):
        todo.append("返信が来ています。Blueskyの通知を見て、返事が必要なものは総合チャットに見せてください。")
    L += ["## 3. 次にやること", ""]
    L += [f"- {t}" for t in todo] if todo else ["- 特になし。このまま様子見でOK。"]
    L += ["", "---", "この報告は自動で作られています（GitHub: .github/workflows/weekly_report.yml）。",
          "", "<!-- data: " + json.dumps(data, ensure_ascii=False) + " -->"]
    return title, "\n".join(L)


def prev_data(issues):
    for it in issues:
        m = re.search(r"<!-- data: (\{.*\}) -->", it.get("body") or "")
        if m:
            try:
                return json.loads(m.group(1)), it.get("number")
            except Exception:
                pass
    return None, None


# ---------- 実行 ----------
def main():
    dry = os.environ.get("DRY_RUN") == "1"
    repo = os.environ.get("GITHUB_REPOSITORY", "markunoni0109-prog/ai-shindan")
    owner = os.environ.get("OWNER_MENTION", repo.split("/")[0])
    token = os.environ.get("GITHUB_TOKEN")
    now = datetime.now(timezone.utc)
    pages = json.load(open(os.path.join(HERE, "urls.json"), encoding="utf-8"))["pages"]
    site = monitor.check_all(pages)
    accounts = []
    for a in json.load(open(os.path.join(HERE, "accounts.json"), encoding="utf-8"))["bluesky"]:
        s = bluesky_stats(a["handle"], now)
        left = queue_left(a["queue"], s["texts"]) if a.get("queue") else None
        accounts.append({**a, "stats": s, "left": left})
    api = "https://api.github.com/repos/" + repo
    issues = []
    if token:
        code, issues = http("GET", api + f"/issues?labels={LABEL}&state=all&per_page=10&sort=created&direction=desc", token)
        issues = issues if code == 200 and isinstance(issues, list) else []
    prev, prev_no = prev_data(issues)
    title, body = build(now, site, accounts, prev, owner)
    print(title + "\n\n" + body)
    if dry or not token:
        print("\n（確認だけ：Issueは作っていません）")
        return
    http("POST", api + "/labels", token, {"name": LABEL, "color": "1d76db", "description": "月曜の自動週報"})
    code, r = http("POST", api + "/issues", token, {"title": title, "body": body, "labels": [LABEL]})
    if code not in (200, 201):
        sys.exit(f"Issueの作成に失敗 {code}: {r}")
    print("作成:", r.get("html_url"))
    if prev_no:
        http("PATCH", api + f"/issues/{prev_no}", token, {"state": "closed"})


if __name__ == "__main__":
    main()
