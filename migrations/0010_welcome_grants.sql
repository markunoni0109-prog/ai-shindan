-- 初回5予測の無料提供（一人一回）の記録。CREATE TABLEのみ（既存テーブル・既存データには触れない）。
-- anon_id(ブラウザごとのID)をPRIMARY KEYにして、同じanon_idへの二重付与をDB自身が拒否する。
CREATE TABLE IF NOT EXISTS welcome_grants (
  anon_id     TEXT PRIMARY KEY,
  granted_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
