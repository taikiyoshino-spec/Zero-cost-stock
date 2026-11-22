-- 優待の有効期限を銘柄ごとに覚えておき、次回登録時に期限を予想して自動入力する。
-- 優待を削除（使用済み）しても履歴が残るよう、benefit_templates 側に持たせる。
ALTER TABLE benefit_templates ADD COLUMN last_expires_at TEXT;
ALTER TABLE benefit_templates ADD COLUMN prev_expires_at TEXT;

-- 既存の登録データから履歴を作る（テンプレートがまだない銘柄は、最新の登録の内容で作る）
INSERT INTO benefit_templates (code, memo, tag)
SELECT b.code, b.memo, b.tag
FROM benefit_expirations b
WHERE b.id = (SELECT b2.id FROM benefit_expirations b2 WHERE b2.code = b.code ORDER BY b2.expires_at DESC, b2.id DESC LIMIT 1)
ON CONFLICT(code) DO NOTHING;

UPDATE benefit_templates SET last_expires_at = (
  SELECT MAX(expires_at) FROM benefit_expirations b WHERE b.code = benefit_templates.code
);

UPDATE benefit_templates SET prev_expires_at = (
  SELECT MAX(expires_at) FROM benefit_expirations b
  WHERE b.code = benefit_templates.code AND b.expires_at < benefit_templates.last_expires_at
);
