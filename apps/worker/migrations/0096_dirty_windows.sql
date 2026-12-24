-- 分類覆寫／AI 分類／計算偏好／分類規則變更只記錄受影響日期（或規則），
-- 不再把 dirty_from 拉到最早歷史交易日（甚至清空）觸發全表重算。
-- refresh 只重算 dirty 日期 ±8 天窗口＋既有配對對手＋潛在退款對手；
-- 同步、帳戶、帳單等其他來源維持原本 dirty_from 增量路徑。
-- 找不到交易或 target 不是單筆交易時退回全量（dirty_from = ''）。
CREATE TABLE bank_result_dirty_days (
  day TEXT NOT NULL PRIMARY KEY
);
CREATE TABLE bank_result_dirty_rules (
  rule_id TEXT NOT NULL PRIMARY KEY
);

DROP TRIGGER invalidate_results_classification_overrides_insert;
DROP TRIGGER invalidate_results_classification_overrides_delete;
DROP TRIGGER invalidate_results_classification_overrides_update;
DROP TRIGGER invalidate_results_ai_classifications_insert;
DROP TRIGGER invalidate_results_ai_classifications_delete;
DROP TRIGGER invalidate_results_ai_classifications_update;
DROP TRIGGER invalidate_results_bank_transaction_preferences_insert;
DROP TRIGGER invalidate_results_bank_transaction_preferences_delete;
DROP TRIGGER invalidate_results_bank_transaction_preferences_update;
DROP TRIGGER invalidate_results_classification_rules_insert;
DROP TRIGGER invalidate_results_classification_rules_delete;
DROP TRIGGER invalidate_results_classification_rules_update;

CREATE TRIGGER invalidate_results_classification_overrides_insert
AFTER INSERT ON classification_overrides
BEGIN
  UPDATE bank_result_state SET revision = revision + 1,
    dirty_from = CASE
      WHEN instr(NEW.target_id, '/') > 0 OR NOT EXISTS (
        SELECT 1 FROM bank_transactions WHERE id = NEW.target_id)
      THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_days (day)
  SELECT CASE WHEN length(authorized_at) > 10
      THEN COALESCE(date(authorized_at, '+8 hours'), substr(authorized_at, 1, 10))
      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10) END
  FROM bank_transactions WHERE id = NEW.target_id
    AND instr(NEW.target_id, '/') = 0;
END;
CREATE TRIGGER invalidate_results_classification_overrides_delete
AFTER DELETE ON classification_overrides
BEGIN
  UPDATE bank_result_state SET revision = revision + 1,
    dirty_from = CASE
      WHEN instr(OLD.target_id, '/') > 0 OR NOT EXISTS (
        SELECT 1 FROM bank_transactions WHERE id = OLD.target_id)
      THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_days (day)
  SELECT CASE WHEN length(authorized_at) > 10
      THEN COALESCE(date(authorized_at, '+8 hours'), substr(authorized_at, 1, 10))
      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10) END
  FROM bank_transactions WHERE id = OLD.target_id
    AND instr(OLD.target_id, '/') = 0;
END;
CREATE TRIGGER invalidate_results_classification_overrides_update
AFTER UPDATE ON classification_overrides
WHEN (OLD.target_id IS NOT NEW.target_id OR
      OLD.target_type IS NOT NEW.target_type OR
      OLD.category_id IS NOT NEW.category_id)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1,
    dirty_from = CASE
      WHEN instr(OLD.target_id, '/') > 0 OR instr(NEW.target_id, '/') > 0
        OR NOT EXISTS (SELECT 1 FROM bank_transactions WHERE id = OLD.target_id)
        OR NOT EXISTS (SELECT 1 FROM bank_transactions WHERE id = NEW.target_id)
      THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_days (day)
  SELECT CASE WHEN length(authorized_at) > 10
      THEN COALESCE(date(authorized_at, '+8 hours'), substr(authorized_at, 1, 10))
      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10) END
  FROM bank_transactions WHERE id IN (OLD.target_id, NEW.target_id)
    AND instr(OLD.target_id, '/') = 0 AND instr(NEW.target_id, '/') = 0;
END;

CREATE TRIGGER invalidate_results_ai_classifications_insert
AFTER INSERT ON ai_classifications
BEGIN
  UPDATE bank_result_state SET revision = revision + 1,
    dirty_from = CASE WHEN NOT EXISTS (
        SELECT 1 FROM bank_transactions WHERE id = NEW.transaction_id)
      THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_days (day)
  SELECT CASE WHEN length(authorized_at) > 10
      THEN COALESCE(date(authorized_at, '+8 hours'), substr(authorized_at, 1, 10))
      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10) END
  FROM bank_transactions WHERE id = NEW.transaction_id;
END;
CREATE TRIGGER invalidate_results_ai_classifications_delete
AFTER DELETE ON ai_classifications
BEGIN
  UPDATE bank_result_state SET revision = revision + 1,
    dirty_from = CASE WHEN NOT EXISTS (
        SELECT 1 FROM bank_transactions WHERE id = OLD.transaction_id)
      THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_days (day)
  SELECT CASE WHEN length(authorized_at) > 10
      THEN COALESCE(date(authorized_at, '+8 hours'), substr(authorized_at, 1, 10))
      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10) END
  FROM bank_transactions WHERE id = OLD.transaction_id;
END;
CREATE TRIGGER invalidate_results_ai_classifications_update
AFTER UPDATE ON ai_classifications
WHEN (OLD.transaction_id IS NOT NEW.transaction_id OR
      OLD.category_id IS NOT NEW.category_id OR
      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1,
    dirty_from = CASE
      WHEN NOT EXISTS (SELECT 1 FROM bank_transactions WHERE id = OLD.transaction_id)
        OR NOT EXISTS (SELECT 1 FROM bank_transactions WHERE id = NEW.transaction_id)
      THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_days (day)
  SELECT CASE WHEN length(authorized_at) > 10
      THEN COALESCE(date(authorized_at, '+8 hours'), substr(authorized_at, 1, 10))
      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10) END
  FROM bank_transactions WHERE id IN (OLD.transaction_id, NEW.transaction_id);
END;

CREATE TRIGGER invalidate_results_bank_transaction_preferences_insert
AFTER INSERT ON bank_transaction_preferences
WHEN (NEW.excluded_from_calculation IS NOT NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1,
    dirty_from = CASE WHEN NOT EXISTS (
        SELECT 1 FROM bank_transactions WHERE id = NEW.transaction_id)
      THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_days (day)
  SELECT CASE WHEN length(authorized_at) > 10
      THEN COALESCE(date(authorized_at, '+8 hours'), substr(authorized_at, 1, 10))
      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10) END
  FROM bank_transactions WHERE id = NEW.transaction_id;
END;
CREATE TRIGGER invalidate_results_bank_transaction_preferences_delete
AFTER DELETE ON bank_transaction_preferences
WHEN (OLD.excluded_from_calculation IS NOT NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1,
    dirty_from = CASE WHEN NOT EXISTS (
        SELECT 1 FROM bank_transactions WHERE id = OLD.transaction_id)
      THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_days (day)
  SELECT CASE WHEN length(authorized_at) > 10
      THEN COALESCE(date(authorized_at, '+8 hours'), substr(authorized_at, 1, 10))
      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10) END
  FROM bank_transactions WHERE id = OLD.transaction_id;
END;
CREATE TRIGGER invalidate_results_bank_transaction_preferences_update
AFTER UPDATE ON bank_transaction_preferences
WHEN (OLD.transaction_id IS NOT NEW.transaction_id OR
      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation) AND (OLD.excluded_from_calculation IS NOT NULL OR NEW.excluded_from_calculation IS NOT NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1,
    dirty_from = CASE
      WHEN NOT EXISTS (SELECT 1 FROM bank_transactions WHERE id = OLD.transaction_id)
        OR NOT EXISTS (SELECT 1 FROM bank_transactions WHERE id = NEW.transaction_id)
      THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_days (day)
  SELECT CASE WHEN length(authorized_at) > 10
      THEN COALESCE(date(authorized_at, '+8 hours'), substr(authorized_at, 1, 10))
      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10) END
  FROM bank_transactions WHERE id IN (OLD.transaction_id, NEW.transaction_id);
END;

-- 規則變更受影響交易由 refresh 以規則 pattern 輕量掃描找出；
-- 已刪除／改版的規則另以既有結果的 classification_rule_id 找回。
CREATE TRIGGER invalidate_results_classification_rules_insert
AFTER INSERT ON classification_rules
BEGIN
  UPDATE bank_result_state SET revision = revision + 1 WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_rules (rule_id) VALUES (NEW.id);
END;
CREATE TRIGGER invalidate_results_classification_rules_delete
AFTER DELETE ON classification_rules
BEGIN
  UPDATE bank_result_state SET revision = revision + 1 WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_rules (rule_id) VALUES (OLD.id);
END;
CREATE TRIGGER invalidate_results_classification_rules_update
AFTER UPDATE ON classification_rules
WHEN (OLD.id IS NOT NEW.id OR
      OLD.category_id IS NOT NEW.category_id OR
      OLD.target_type IS NOT NEW.target_type OR
      OLD.field IS NOT NEW.field OR
      OLD.operator IS NOT NEW.operator OR
      OLD.pattern IS NOT NEW.pattern OR
      OLD.priority IS NOT NEW.priority OR
      OLD.updated_at IS NOT NEW.updated_at OR
      OLD.enabled IS NOT NEW.enabled OR
      OLD.is_system IS NOT NEW.is_system OR
      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1 WHERE id = 1;
  INSERT OR IGNORE INTO bank_result_dirty_rules (rule_id) VALUES (OLD.id);
  INSERT OR IGNORE INTO bank_result_dirty_rules (rule_id) VALUES (NEW.id);
END;
