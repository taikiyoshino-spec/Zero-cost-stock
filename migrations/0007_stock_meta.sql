-- 銘柄ごとの、あまり変わらない情報（会社名・配当予想）。
-- 毎回取得するのは株価だけにして、取得元（Yahoo!ファイナンス）へのアクセスを減らす。
-- 会社名は一度取れたら取り直さない。配当予想は 1 週間たったら取り直す（取れなければ前の値を使う）。
CREATE TABLE IF NOT EXISTS stock_meta (
  code               TEXT PRIMARY KEY,
  company_name       TEXT,
  name_at            TEXT,
  dividend_per_share REAL,
  dividend_at        TEXT
);
