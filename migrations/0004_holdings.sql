-- 保有株（資産タブ）。証券口座の内容を手入力する。
-- 恩株のテーブルとは連動しない（恩株の計算に使う株数・単価が知らないうちに変わらないようにするため）。
CREATE TABLE IF NOT EXISTS holdings (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  code         TEXT    NOT NULL UNIQUE,
  company_name TEXT    NOT NULL DEFAULT '',
  shares       INTEGER NOT NULL DEFAULT 0,
  avg_price    REAL    NOT NULL DEFAULT 0,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);
