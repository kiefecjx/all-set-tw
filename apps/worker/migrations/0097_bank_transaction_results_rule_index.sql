-- 加速規則異動時依 classification_rule_id 反查受影響交易日期，避免全表掃描 bank_transaction_results。
CREATE INDEX IF NOT EXISTS idx_bank_transaction_results_rule
  ON bank_transaction_results (classification_rule_id)
  WHERE classification_rule_id IS NOT NULL;
