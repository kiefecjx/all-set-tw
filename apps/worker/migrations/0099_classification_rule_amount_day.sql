-- 分類規則可加金額與每月日期條件（皆可空，空表示不限制）。
-- 例：每月 15 日 -6000 行動網轉帳自動分孝親費，不誤傷其他轉帳。
ALTER TABLE classification_rules ADD COLUMN amount_equals INTEGER;
ALTER TABLE classification_rules ADD COLUMN day_of_month INTEGER
  CHECK (day_of_month IS NULL OR day_of_month BETWEEN 1 AND 31);
