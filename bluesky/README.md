# AI HUNTER Bluesky 自動投稿

- 毎日 21:07（日本時間）に、`posts.json` の未投稿の一番上を1本、英語で投稿する
- プロフィール（名前・自己紹介・バナー）は `profile.json` と `banner.jpg` に合わせて自動で直す。アイコンは変えない
- 二重投稿しない。20時間以内に投稿済みなら、その日は投稿しない
- 一覧を全部投稿し終わったら止まる（`posts.json` に足せば再開）
- 一覧にない投稿（手動の投稿など）には触らない

## 投稿を足す・直す
`posts.json` に文を足すだけ。上から順に出る。1本300文字以内（ここでは290文字以内で検査）。

## 止めたいとき
GitHub の Actions →「Bluesky daily post」→ 右上「…」→「Disable workflow」

## 検査
`python3 bluesky/test_post.py`（投稿前に毎回自動で実行される）

## 日本語のロト6投稿（別の仕組み）
- 月・木（抽せん日）と土の 8:07（日本時間）に、`posts_ja.json` の文を日付入りで1本
- 年末年始（12/31〜1/3）は抽せんが休みなので出さない
- 日本語の印を付けるので、英語設定の人には出にくい
- ログイン情報は Secrets の BSKY_JA_HANDLE と BSKY_JA_APP_PASSWORD（英語用とは別。同じアカウントに混ぜるなら英語用と同じ値を入れる）
- 止めたいとき: Actions →「Bluesky LOTO6 post (ja)」→ Disable workflow
