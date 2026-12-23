-- 配当・優待目的の株が取得単価を上回ったときの LINE 通知用：銘柄ごとの前回チェック結果
-- ready が 0 → 1 に変わったときだけ通知し、同じ銘柄の通知は 1 日 1 回までにする（onkabu_notify_state と同じ考え方）
CREATE TABLE IF NOT EXISTS income_notify_state (
  code        TEXT    NOT NULL PRIMARY KEY,
  ready       INTEGER NOT NULL DEFAULT 0,      -- 前回チェック時に株価 >= 平均取得単価だったか
  last_price  REAL,                            -- 前回チェック時の株価
  last_diff   REAL,                            -- 前回チェック時の（株価 − 平均取得単価）
  notified_at TEXT,                            -- 最後に通知した日時（ISO 8601）
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
