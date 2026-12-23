-- 自動売買（見るだけ）：auto-trade から毎晩届くまとめの JSON。
-- 種類（kind）ごとに最新の 1 件だけをまるごと保存する（上書き）。株価そのものは入っていない。
CREATE TABLE IF NOT EXISTS autotrade_reports (
  kind         TEXT PRIMARY KEY,
  body         TEXT NOT NULL,
  generated_at TEXT,
  received_at  TEXT NOT NULL
);
