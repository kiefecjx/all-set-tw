-- 貸款餘額來源：玉山放款以玉山同步的「償還本金」實扣交易遞減基準餘額，
-- 不用攤還公式推估；將來銀行等無法同步者維持手動快照，由使用者確認後更新。
ALTER TABLE loan_terms ADD COLUMN balance_source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE loan_terms ADD COLUMN baseline_balance INTEGER;
ALTER TABLE loan_terms ADD COLUMN baseline_period TEXT;
ALTER TABLE loan_terms ADD COLUMN last_confirmed_at TEXT;

UPDATE loan_terms
SET balance_source = 'esun_sync',
    baseline_balance = (
      SELECT ABS(balance) FROM bank_balance_snapshots
      WHERE account_id = loan_terms.account_id
    ),
    baseline_period = last_applied_period
WHERE account_id IN (
  SELECT id FROM bank_accounts WHERE institution_name = '玉山銀行'
);

UPDATE loan_terms
SET last_confirmed_at = (
  SELECT as_of_at FROM bank_balance_snapshots
  WHERE account_id = loan_terms.account_id
)
WHERE balance_source = 'manual';
