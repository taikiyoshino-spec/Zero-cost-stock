-- ダッシュボード：総資産の推移を見るため、1 日 1 行で合計を残す。
-- 株価の過去の値は持っていないので、アプリを開いた日にその日の値を書く（同じ日は上書き）。
CREATE TABLE IF NOT EXISTS asset_snapshots (
  date          TEXT    PRIMARY KEY,           -- YYYY-MM-DD（日本時間）
  stock_value   INTEGER NOT NULL,              -- 株の評価額
  stock_cost    INTEGER NOT NULL DEFAULT 0,    -- 株の取得額
  deposit_value INTEGER NOT NULL,              -- 預金残高の合計
  detail        TEXT    NOT NULL DEFAULT '{}', -- 内訳（目的別・口座別）の JSON
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- 預金の CSV で、どの列が日付・金額・残高かを口座ごとに覚えておく（JSON）
ALTER TABLE deposit_accounts ADD COLUMN csv_mapping TEXT;
