-- 片付け（2026-12）：持っている株は holdings 1 か所にまとめ終わったので、古い入れ物を消す。
-- 消す前の本番 DB はリポジトリの外に書き出して保存してある。

-- 1. 古い恩株待ち・恩株化のテーブル（中身は 0005 で holdings に移し済み）
DROP TABLE IF EXISTS waiting_stocks;
DROP TABLE IF EXISTS achieved_stocks;

-- 2. 購入検討に残っていた、今持っている株数・単価・口座（今は資産から読む）
ALTER TABLE stocks DROP COLUMN current_shares;
ALTER TABLE stocks DROP COLUMN avg_acquisition_price;
ALTER TABLE stocks DROP COLUMN lots;

-- 3. ウォッチリストの「保有中」の行のうち、資産に移し済みのもの（権利月・メモは資産にある）
DELETE FROM watchlist WHERE status = 'holding' AND code IN (SELECT code FROM holdings);
