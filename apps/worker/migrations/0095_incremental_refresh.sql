-- 增量重算：信用卡帳單異動只影響其繳款窗口內的卡費配對，
-- 不再把 dirty_from 清空觸發全量重算。窗口起點與 card-payment-matching
-- 的 listCreditCardBillsForMatching 相同；resultStartDay 會再往前涵蓋
-- 窗口重疊的相鄰帳期與跨日扣款。帳單日期缺失時退回全量（空字串）。
DROP TRIGGER invalidate_results_credit_card_bills_insert;
DROP TRIGGER invalidate_results_credit_card_bills_delete;
DROP TRIGGER invalidate_results_credit_card_bills_update;

CREATE TRIGGER invalidate_results_credit_card_bills_insert
AFTER INSERT ON credit_card_bills
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce(CASE
      WHEN date(substr(NEW.payment_due_date, 1, 10)) IS NULL
        OR date(substr(NEW.statement_closing_date, 1, 10)) <= date(substr(NEW.payment_due_date, 1, 10))
      THEN date(substr(NEW.statement_closing_date, 1, 10))
      ELSE date(substr(NEW.payment_due_date, 1, 10), '-25 days')
    END, ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_credit_card_bills_delete
AFTER DELETE ON credit_card_bills
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce(CASE
      WHEN date(substr(OLD.payment_due_date, 1, 10)) IS NULL
        OR date(substr(OLD.statement_closing_date, 1, 10)) <= date(substr(OLD.payment_due_date, 1, 10))
      THEN date(substr(OLD.statement_closing_date, 1, 10))
      ELSE date(substr(OLD.payment_due_date, 1, 10), '-25 days')
    END, ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_credit_card_bills_update
AFTER UPDATE ON credit_card_bills
WHEN (OLD.id IS NOT NEW.id OR
      OLD.account_id IS NOT NEW.account_id OR
      OLD.statement_amount IS NOT NEW.statement_amount OR
      OLD.paid_amount IS NOT NEW.paid_amount OR
      OLD.currency IS NOT NEW.currency OR
      OLD.payment_due_date IS NOT NEW.payment_due_date OR
      OLD.statement_closing_date IS NOT NEW.statement_closing_date)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce(CASE
      WHEN date(substr(OLD.payment_due_date, 1, 10)) IS NULL
        OR date(substr(OLD.statement_closing_date, 1, 10)) <= date(substr(OLD.payment_due_date, 1, 10))
      THEN date(substr(OLD.statement_closing_date, 1, 10))
      ELSE date(substr(OLD.payment_due_date, 1, 10), '-25 days')
    END, ''),
    coalesce(CASE
      WHEN date(substr(NEW.payment_due_date, 1, 10)) IS NULL
        OR date(substr(NEW.statement_closing_date, 1, 10)) <= date(substr(NEW.payment_due_date, 1, 10))
      THEN date(substr(NEW.statement_closing_date, 1, 10))
      ELSE date(substr(NEW.payment_due_date, 1, 10), '-25 days')
    END, ''))
  WHERE id = 1;
END;
