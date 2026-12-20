-- 整理（2026-12）：持っている株を holdings 1 か所にまとめ、預金の口座と明細を持てるようにする。
-- 古いテーブル（stocks / waiting_stocks / achieved_stocks / watchlist）は消さずに残す。
-- データの移し替えは銘柄を書かず、古いテーブルからの SELECT だけで行う（リポジトリは公開のため）。

-- 1. holdings に列を追加
--    purpose      : 'onkabu'（恩株）/ 'income'（配当・優待）/ 'long'（長期）
--    onkabu_stage : purpose が onkabu のときだけ。'buying'（買い増し中）/ 'waiting'（恩株待ち）/ 'achieved'（恩株化）
--    lots         : 口座ごとの内訳 [{"current_shares":100,"avg_acquisition_price":1234,"is_nisa":1}, ...]
--                   shares / avg_price は lots の合計・加重平均（一覧や計算で使う）
ALTER TABLE holdings ADD COLUMN purpose         TEXT    NOT NULL DEFAULT 'long';
ALTER TABLE holdings ADD COLUMN onkabu_stage    TEXT;
ALTER TABLE holdings ADD COLUMN lots            TEXT;
ALTER TABLE holdings ADD COLUMN on_kabu_shares  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE holdings ADD COLUMN benefit_months  TEXT    NOT NULL DEFAULT '[]';
ALTER TABLE holdings ADD COLUMN dividend_months TEXT    NOT NULL DEFAULT '[]';
ALTER TABLE holdings ADD COLUMN dividend_yield  REAL;
ALTER TABLE holdings ADD COLUMN memo            TEXT    NOT NULL DEFAULT '';

-- 既に資産タブで手入力された行は、特定口座 1 つとして lots を作る
UPDATE holdings SET lots = json_array(json_object(
  'current_shares', shares, 'avg_acquisition_price', avg_price, 'is_nisa', 0
)) WHERE lots IS NULL;

-- 2. 恩株待ち → 資産（恩株・恩株待ち）
INSERT INTO holdings (code, shares, avg_price, purpose, onkabu_stage, lots, on_kabu_shares)
SELECT code, current_shares, avg_acquisition_price, 'onkabu', 'waiting',
       COALESCE(lots, json_array(json_object(
         'current_shares', current_shares, 'avg_acquisition_price', avg_acquisition_price, 'is_nisa', is_nisa))),
       on_kabu_shares
FROM waiting_stocks WHERE current_shares > 0
ON CONFLICT(code) DO NOTHING;

-- 3. 恩株化 → 資産（恩株・恩株化）。取得単価は記録がないので 0（元本回収済み）
INSERT INTO holdings (code, shares, avg_price, purpose, onkabu_stage, lots, on_kabu_shares)
SELECT code, current_shares, 0, 'onkabu', 'achieved',
       json_array(json_object('current_shares', current_shares, 'avg_acquisition_price', 0, 'is_nisa', is_nisa)),
       current_shares
FROM achieved_stocks WHERE current_shares > 0
ON CONFLICT(code) DO NOTHING;

-- 4. 購入検討で既に持っている株 → 資産（恩株・買い増し中）
--    口座の内訳がない古い行は、purchase_nisa の口座で 1 つの lot にする
INSERT INTO holdings (code, shares, avg_price, purpose, onkabu_stage, lots, on_kabu_shares)
SELECT code, current_shares, avg_acquisition_price, 'onkabu', 'buying',
       COALESCE(lots, json_array(json_object(
         'current_shares', current_shares, 'avg_acquisition_price', avg_acquisition_price, 'is_nisa', purchase_nisa))),
       on_kabu_shares
FROM stocks WHERE current_shares > 0
ON CONFLICT(code) DO NOTHING;

-- 5. ウォッチの保有中 → 資産（配当・優待）。口座の記録がないので特定口座とする
INSERT INTO holdings (code, company_name, shares, avg_price, purpose, lots)
SELECT code, company_name, shares, COALESCE(avg_price, 0), 'income',
       json_array(json_object('current_shares', shares, 'avg_acquisition_price', COALESCE(avg_price, 0), 'is_nisa', 0))
FROM watchlist WHERE status = 'holding' AND shares > 0
ON CONFLICT(code) DO NOTHING;

-- 6. 恩株側にもウォッチにもあった銘柄は、目的は恩株のまま、権利月・利回り・メモ・会社名をウォッチから引き継ぐ
UPDATE holdings SET
  company_name    = COALESCE(NULLIF(company_name, ''), (SELECT w.company_name FROM watchlist w WHERE w.code = holdings.code AND w.status = 'holding' ORDER BY w.id LIMIT 1), ''),
  benefit_months  = (SELECT w.benefit_months  FROM watchlist w WHERE w.code = holdings.code AND w.status = 'holding' ORDER BY w.id LIMIT 1),
  dividend_months = (SELECT w.dividend_months FROM watchlist w WHERE w.code = holdings.code AND w.status = 'holding' ORDER BY w.id LIMIT 1),
  dividend_yield  = (SELECT w.dividend_yield  FROM watchlist w WHERE w.code = holdings.code AND w.status = 'holding' ORDER BY w.id LIMIT 1),
  memo            = (SELECT w.memo            FROM watchlist w WHERE w.code = holdings.code AND w.status = 'holding' ORDER BY w.id LIMIT 1)
WHERE EXISTS (SELECT 1 FROM watchlist w WHERE w.code = holdings.code AND w.status = 'holding');

-- 7. 預金：口座と明細（残高の推移を見るため明細ごと残す）
CREATE TABLE IF NOT EXISTS deposit_accounts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  bank       TEXT    NOT NULL,                 -- 'rakuten' / 'dneobank' / 'aeon' / 'jrebank' / 'other'
  name       TEXT    NOT NULL DEFAULT '',      -- 表示名（例：楽天銀行 普通）
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- amount が NULL の行は「この日の残高を手入力した」記録
CREATE TABLE IF NOT EXISTS deposit_entries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id  INTEGER NOT NULL REFERENCES deposit_accounts(id) ON DELETE CASCADE,
  date        TEXT    NOT NULL,                -- YYYY-MM-DD
  amount      INTEGER,                         -- 入金 +、出金 -
  balance     INTEGER NOT NULL,                -- この取引のあとの残高
  description TEXT    NOT NULL DEFAULT '',
  source      TEXT    NOT NULL DEFAULT 'manual', -- 'manual' / 'csv'
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_deposit_entries_account_date ON deposit_entries(account_id, date);
-- 期間が重なる CSV を取り込み直しても二重にならないようにする（手入力の行は amount が NULL なので対象外）
CREATE UNIQUE INDEX IF NOT EXISTS idx_deposit_entries_dedupe
  ON deposit_entries(account_id, date, amount, balance, description);
