// 貸款條款與攤還計算：無法自動同步的貸款，依條款每月遞減餘額快照。
export type LoanTerms = {
  accountId: string;
  institutionName: string | null;
  accountName: string | null;
  annualRate: number;
  monthlyPayment: number;
  paymentDay: number;
  originalPrincipal: number | null;
  startDate: string | null;
  endDate: string | null;
  lastAppliedPeriod: string | null;
  balance: number; // 正數，未還本金
};

export type LoanDetail = LoanTerms & {
  remainingPeriods: number;
  payoffDate: string | null;
  paidRatio: number | null;
  nextPaymentDate: string | null;
};

/** 一期攤還：利息 = 餘額 × 年利率 / 12（四捨五入），本金 = 月付 - 利息。 */
export function amortizeOnePeriod(
  balance: number,
  annualRate: number,
  monthlyPayment: number,
) {
  const interest = Math.round((balance * annualRate) / 12);
  const principal = Math.min(balance, Math.max(0, monthlyPayment - interest));
  return { interest, principal, balance: balance - principal };
}

function addMonths(year: number, month: number, delta: number) {
  const total = year * 12 + (month - 1) + delta;
  return { year: Math.floor(total / 12), month: (total % 12) + 1 };
}

function periodKey(year: number, month: number) {
  return `${year}-${String(month).padStart(2, "0")}`;
}

function periodDate(year: number, month: number, day: number) {
  return `${periodKey(year, month)}-${String(day).padStart(2, "0")}`;
}

/** 從目前餘額模擬到還清：剩餘期數與預計還清日。 */
export function projectPayoff(
  balance: number,
  annualRate: number,
  monthlyPayment: number,
  nextPayment: { year: number; month: number; day: number },
) {
  let remaining = balance;
  let periods = 0;
  while (remaining > 0 && periods < 600) {
    const step = amortizeOnePeriod(remaining, annualRate, monthlyPayment);
    if (step.principal <= 0) break;
    remaining = step.balance;
    periods += 1;
  }
  if (remaining > 0) return { remainingPeriods: periods, payoffDate: null };
  if (periods === 0) return { remainingPeriods: 0, payoffDate: null };
  const last = addMonths(nextPayment.year, nextPayment.month, periods - 1);
  return {
    remainingPeriods: periods,
    payoffDate: periodDate(last.year, last.month, nextPayment.day),
  };
}

/** 下一個尚未套用的扣款期（依 lastAppliedPeriod 推算）。 */
export function nextPeriod(terms: Pick<LoanTerms, "lastAppliedPeriod">) {
  if (!terms.lastAppliedPeriod) return null;
  const [year, month] = terms.lastAppliedPeriod.split("-").map(Number);
  return addMonths(year!, month!, 1);
}

async function loadLoanTerms(db: D1Database): Promise<LoanTerms[]> {
  const { results } = await db
    .prepare(
      `SELECT t.account_id AS accountId, a.institution_name AS institutionName,
              a.account_name AS accountName, t.annual_rate AS annualRate,
              t.monthly_payment AS monthlyPayment, t.payment_day AS paymentDay,
              t.original_principal AS originalPrincipal,
              t.start_date AS startDate, t.end_date AS endDate,
              t.last_applied_period AS lastAppliedPeriod,
              COALESCE(ABS(s.balance), 0) AS balance
       FROM loan_terms t
       JOIN bank_accounts a ON a.id = t.account_id
       LEFT JOIN bank_balance_snapshots s ON s.account_id = t.account_id
       ORDER BY a.institution_name, a.account_name`,
    )
    .all<LoanTerms>();
  return results;
}

export async function listLoans(db: D1Database): Promise<LoanDetail[]> {
  const loans = await loadLoanTerms(db);
  return loans.map((loan) => {
    const next = nextPeriod(loan);
    const projection = next
      ? projectPayoff(loan.balance, loan.annualRate, loan.monthlyPayment, {
          ...next,
          day: loan.paymentDay,
        })
      : { remainingPeriods: 0, payoffDate: null };
    return {
      ...loan,
      ...projection,
      paidRatio:
        loan.originalPrincipal && loan.originalPrincipal > 0
          ? Math.min(1, Math.max(0, 1 - loan.balance / loan.originalPrincipal))
          : null,
      nextPaymentDate:
        next && loan.balance > 0
          ? periodDate(next.year, next.month, loan.paymentDay)
          : null,
    };
  });
}

/**
 * 套用到期扣款：已過扣款日且尚未套用的期數，逐期遞減餘額並寫回快照。
 * 沒到期或餘額沒變就不寫，避免燒 D1 寫入額度。
 */
export async function applyDueLoanPayments(db: D1Database, now = new Date()) {
  // 台北日期（UTC+8）
  const taipei = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const today = taipei.toISOString().slice(0, 10);
  const loans = await loadLoanTerms(db);
  const statements: D1PreparedStatement[] = [];
  for (const loan of loans) {
    let balance = loan.balance;
    let period = nextPeriod(loan);
    let applied: string | null = null;
    while (period && balance > 0) {
      const due = periodDate(period.year, period.month, loan.paymentDay);
      if (due > today) break;
      balance = amortizeOnePeriod(
        balance,
        loan.annualRate,
        loan.monthlyPayment,
      ).balance;
      applied = periodKey(period.year, period.month);
      period = addMonths(period.year, period.month, 1);
    }
    if (!applied || balance === loan.balance) continue;
    const timestamp = now.toISOString();
    statements.push(
      db
        .prepare(
          `UPDATE bank_balance_snapshots
           SET balance = ?1, loan_payment_amount = ?2,
               as_of_at = ?3, updated_at = ?3
           WHERE account_id = ?4 AND balance <> ?1`,
        )
        .bind(-balance, loan.monthlyPayment, timestamp, loan.accountId),
      db
        .prepare(
          `UPDATE loan_terms SET last_applied_period = ?1, updated_at = ?2
           WHERE account_id = ?3 AND last_applied_period IS NOT ?1`,
        )
        .bind(applied, timestamp, loan.accountId),
    );
  }
  if (statements.length > 0) await db.batch(statements);
  return statements.length / 2;
}

export async function safelyApplyDueLoanPayments(db: D1Database) {
  try {
    await applyDueLoanPayments(db);
  } catch {
    console.error("[loans] 無法套用貸款扣款遞減");
  }
}
