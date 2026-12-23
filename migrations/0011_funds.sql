-- 投資信託の保有。証券会社とはつながず、手入力か、自分で書き出した保有一覧 CSV を画面で読んだ結果を入れる。
-- 基準価額・取得単価は 1 万口あたりの円。評価額 = 口数 × 基準価額 / 10000
CREATE TABLE IF NOT EXISTS funds (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  broker     TEXT,                              -- 'sbi' | 'rakuten' | NULL（手入力）
  name       TEXT    NOT NULL,                  -- ファンド名
  account    TEXT    NOT NULL DEFAULT 'tokutei', -- tsumitate / growth / old_tsumitate / old_nisa / tokutei / ippan
  units      INTEGER NOT NULL,                  -- 口数
  avg_cost   REAL    NOT NULL DEFAULT 0,        -- 平均取得単価（円 / 1 万口）
  nav        REAL,                              -- 基準価額（円 / 1 万口）
  nav_date   TEXT,                              -- 基準価額の時点（YYYY-MM-DD）
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- 総資産の記録に投資信託の分を足す
ALTER TABLE asset_snapshots ADD COLUMN fund_value INTEGER NOT NULL DEFAULT 0;
ALTER TABLE asset_snapshots ADD COLUMN fund_cost  INTEGER NOT NULL DEFAULT 0;
