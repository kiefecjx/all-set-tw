-- 重算 debounce：記錄上次發布時間，排程/佇列觸發的 refresh 10 分鐘內不重跑，
-- 避免匯入或批次寫入期間每 10 分鐘全量重算燒 D1 讀取額度。
ALTER TABLE bank_result_state ADD COLUMN last_published_at TEXT;

-- bounds 查詢找最早未配對 pending 交易，partial index 避免全表掃描。
CREATE INDEX IF NOT EXISTS idx_bank_transactions_pending_unmatched
  ON bank_transactions (posted_date)
  WHERE status = 'pending' AND matched_transaction_id IS NULL;
