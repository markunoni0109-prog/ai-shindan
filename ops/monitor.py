"""サイトの見張り。urls.json のページが開けるか確認する。
1つでも開けなければ終了コード1（GitHubから失敗メールが届く）。一時的な不調を避けるため、失敗したページは30秒後にもう1回試す。
外部ライブラリは使わない。"""
import json, os, sys, time, urllib.request, urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
UA = "AI-HUNTER-monitor/1.0 (+https://ai-hunter.jp)"


def fetch(url, timeout=20):
    """(状態コード, 本文の先頭) を返す。つながらなければ (0, 理由)。"""
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read(200000)
    except urllib.error.HTTPError as e:
        return e.code, b""
    except Exception as e:  # つながらない・時間切れなど
        return 0, str(e).encode()


def check_one(page, get=fetch):
    code, body = get(page["url"])
    ok = 200 <= code < 400
    why = f"HTTP {code}" if code else "つながらない: " + body.decode(errors="replace")[:80]
    if ok and page.get("json"):
        try:
            json.loads(body)
        except Exception:
            ok, why = False, "JSONとして読めない"
    return ok, ("OK" if ok else why)


def check_all(pages, get=fetch, wait=30, sleep=time.sleep):
    res = []
    for p in pages:
        ok, msg = check_one(p, get)
        res.append([p, ok, msg])
    if not all(r[1] for r in res):
        sleep(wait)
        for r in res:
            if not r[1]:
                r[1], r[2] = check_one(r[0], get)
    return [(p["name"], p["url"], ok, msg) for p, ok, msg in res]


def to_markdown(results):
    lines = ["| ページ | 状態 |", "|---|---|"]
    for name, url, ok, msg in results:
        lines.append(f"| [{name}]({url}) | {'✓ OK' if ok else '✕ ' + msg} |")
    return "\n".join(lines)


def main():
    pages = json.load(open(os.path.join(HERE, "urls.json"), encoding="utf-8"))["pages"]
    results = check_all(pages)
    md = "## サイトの見張り\n\n" + to_markdown(results)
    print(md)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as f:
            f.write(md + "\n")
    bad = [r for r in results if not r[2]]
    if bad:
        print("\n開けないページ: " + ", ".join(r[0] for r in bad))
        sys.exit(1)


if __name__ == "__main__":
    main()
