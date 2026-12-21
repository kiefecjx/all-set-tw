-- 貸款條款：無法自動同步餘額的貸款（玉山放款、將來銀行等）以攤還公式
-- 每月遞減餘額快照。條款由使用者資料建立，不含帳密。
CREATE TABLE IF NOT EXISTS loan_terms (
  account_id TEXT PRIMARY KEY REFERENCES bank_accounts (id) ON DELETE CASCADE,
  annual_rate REAL NOT NULL,
  monthly_payment INTEGER NOT NULL,
  payment_day INTEGER NOT NULL CHECK (payment_day BETWEEN 1 AND 28),
  original_principal INTEGER,
  start_date TEXT,
  end_date TEXT,
  last_applied_period TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
