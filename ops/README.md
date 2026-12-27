# AI HUNTER 運用の自動化

## サイトの見張り（毎朝 6:17）
- `urls.json` のページが開けるか確認する。失敗したページは30秒後にもう1回試す
- 開けないページがあれば実行が失敗し、GitHubから失敗メールが届く
- 見張るページを増やすときは `urls.json` に1行足す

## 月曜の週報（毎週月曜 7:23）
- GitHubの「Issues」に報告を1件出す。創業者を@で呼ぶので通知メールが届く
- 中身：サイトの状態、Blueskyのフォロワー・いいね・返信（先週との差）、一番反応があった投稿、自動投稿の残り本数、次にやること
- 前の週の報告は自動で閉じる
- Blueskyアカウントを増やすときは `accounts.json` に足す

## 止めたいとき
GitHub → Actions →「Site monitor」または「Weekly report」→「…」→「Disable workflow」

## 検査
`python3 ops/test_ops.py`（実行の前に毎回自動で走る）
