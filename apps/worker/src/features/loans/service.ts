import type { LoanSnapshot } from "../../sources/financial-types";

// 貸款條款與餘額來源：玉山放款由網銀貸款接口自動同步；無法同步者手動確認。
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
  balanceSource: "esun_sync" | "manual";
  baselineBalance: number | null;
  baselinePeriod: string | null;
  lastConfirmedAt: string | null;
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
              t.balance_source AS balanceSource,
              t.baseline_balance AS baselineBalance,
              t.baseline_period AS baselinePeriod,
              t.last_confirmed_at AS lastConfirmedAt,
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
 * 玉山放款餘額同步：以基準餘額（baseline）扣掉基準期別之後、玉山同步進來的
 * 「償還本金」實扣交易。玉山來源沒有放款餘額欄位，但存款帳戶明細有本金/利息
 * 拆分，以實扣本金遞減，不用攤還公式推估。手動貸款（將來銀行）不自動改，
 * 由使用者每月確認後更新快照。餘額沒變就不寫，避免燒 D1 寫入額度。
 */
export async function syncLoanBalancesFromEsun(
  db: D1Database,
  now = new Date(),
) {
  const loans = (await loadLoanTerms(db)).filter(
    (loan) =>
      loan.balanceSource === "esun_sync" &&
      loan.baselineBalance != null &&
      loan.baselinePeriod,
  );
  if (loans.length === 0) return 0;
  const { results: principalTxs } = await db
    .prepare(
      `SELECT substr(posted_date, 1, 7) AS period, ABS(amount) AS principal
       FROM bank_transactions
       WHERE connector_id = 'esun' AND description LIKE '%償還本金%'
         AND amount < 0 AND posted_date IS NOT NULL
       ORDER BY posted_date`,
    )
    .all<{ period: string; principal: number }>();
  const statements: D1PreparedStatement[] = [];
  for (const loan of loans) {
    // 本金介於月付 50%–100% 才歸屬此筆，避免大小額放款互相誤認。
    const repaid = principalTxs
      .filter(
        (tx) =>
          tx.period > loan.baselinePeriod! &&
          tx.principal <= loan.monthlyPayment &&
          tx.principal > loan.monthlyPayment / 2,
      )
      .reduce((sum, tx) => sum + tx.principal, 0);
    const balance = Math.max(0, loan.baselineBalance! - repaid);
    if (balance === loan.balance) continue;
    const timestamp = now.toISOString();
    statements.push(
      db
        .prepare(
          `UPDATE bank_balance_snapshots
           SET balance = ?1, as_of_at = ?2, updated_at = ?2
           WHERE account_id = ?3 AND balance <> ?1`,
        )
        .bind(-balance, timestamp, loan.accountId),
    );
  }
  if (statements.length > 0) await db.batch(statements);
  return statements.length;
}

export async function safelySyncLoanBalances(db: D1Database) {
  try {
    await syncLoanBalancesFromEsun(db);
  } catch {
    console.error("[loans] 無法同步玉山貸款餘額");
  }
}

/**
 * 銀行貸款自動同步（玉山 ctw03）：以貸款帳號對應既有 loan_terms 帳戶
 * （帳戶名以貸款帳號開頭，如麻布匯入的「0598… 放款」），直接以網銀
 * 餘額/利率/下期本息/扣款日更新，取代基準扣本金推算；基準同步刷新，
 * 兩次同步之間仍可由償還本金實扣遞減。無對應帳戶時建立 esun 貸款帳戶。
 * 還款明細存快照 raw_payload，不另建交易避免與存款扣款重複計入活動。
 * 沒變不寫，避免燒 D1 寫入額度。回傳實際寫入筆數。
 */
export async function applySyncedLoans(
  db: D1Database,
  loans: LoanSnapshot[],
  now = new Date(),
): Promise<number> {
  if (loans.length === 0) return 0;
  const timestamp = now.toISOString();
  let writes = 0;
  for (const loan of loans) {
    const balance = Math.round(Math.abs(loan.balance));
    const annualRate =
      loan.annualRatePct === undefined
        ? undefined
        : loan.annualRatePct > 1
          ? loan.annualRatePct / 100
          : loan.annualRatePct;
    const monthlyPayment =
      loan.nextPrincipalInterest === undefined
        ? undefined
        : Math.round(loan.nextPrincipalInterest);
    const paymentDay = loan.nextPaymentDate
      ? Number(loan.nextPaymentDate.slice(8, 10))
      : undefined;
    const lastAppliedPeriod = loan.nextPaymentDate
      ? previousPeriod(loan.nextPaymentDate.slice(0, 7))
      : undefined;
    const existing = await db
      .prepare(
        `SELECT t.account_id AS accountId, t.annual_rate AS annualRate,
                t.monthly_payment AS monthlyPayment,
                t.payment_day AS paymentDay,
                t.last_applied_period AS lastAppliedPeriod,
                COALESCE(ABS(s.balance), -1) AS balance
         FROM loan_terms t
         JOIN bank_accounts a ON a.id = t.account_id
         LEFT JOIN bank_balance_snapshots s ON s.account_id = t.account_id
         WHERE a.institution_name = ?1
           AND (a.account_name LIKE ?2 OR a.source_id LIKE ?3)
         LIMIT 1`,
      )
      .bind(
        loan.institutionName,
        `${loan.loanAccount}%`,
        `%${loan.loanAccount}%`,
      )
      .first<{
        accountId: string;
        annualRate: number;
        monthlyPayment: number;
        paymentDay: number;
        lastAppliedPeriod: string | null;
        balance: number;
      }>();
    const rawPayload = JSON.stringify({
      source: "esun-ctw03",
      productName: loan.productName,
      approvedAmount: loan.approvedAmount,
      annualRatePct: loan.annualRatePct,
      nextPaymentDate: loan.nextPaymentDate,
      nextPrincipalInterest: loan.nextPrincipalInterest,
      loanPeriod: loan.loanPeriod,
      contractPeriod: loan.contractPeriod,
      principalPaid: loan.principalPaid,
      repayments: loan.repayments ?? [],
    });
    if (!existing) {
      const accountId = `esun:loan:esun:${loan.loanAccount}`;
      await db.batch([
        db
          .prepare(
            `INSERT OR IGNORE INTO bank_accounts
               (id, connector_id, source_id, institution_name, account_name,
                account_type, currency, loan_interest_rate, loan_category,
                created_at, updated_at)
             VALUES (?1, 'esun', ?2, ?3, ?4, 'loan', 'TWD', ?5, ?6, ?7, ?7)`,
          )
          .bind(
            accountId,
            `loan:esun:${loan.loanAccount}`,
            loan.institutionName,
            `${loan.loanAccount} ${loan.productName}`,
            loan.annualRatePct ?? null,
            loan.category ?? "other",
            timestamp,
          ),
        db
          .prepare(
            `INSERT OR IGNORE INTO loan_terms
               (account_id, annual_rate, monthly_payment, payment_day,
                original_principal, last_applied_period, balance_source,
                baseline_balance, baseline_period, last_confirmed_at,
                created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'esun_sync', ?7, ?6, ?8, ?8, ?8)`,
          )
          .bind(
            accountId,
            annualRate ?? 0,
            monthlyPayment ?? 0,
            paymentDay && paymentDay >= 1 && paymentDay <= 28 ? paymentDay : 1,
            loan.approvedAmount ?? null,
            lastAppliedPeriod ?? null,
            balance,
            timestamp,
          ),
        db
          .prepare(
            `INSERT INTO bank_balance_snapshots
               (id, connector_id, account_id, source_id, balance, currency,
                as_of_at, raw_payload, created_at, updated_at)
             VALUES (?1, 'esun', ?2, ?3, ?4, 'TWD', ?5, ?6, ?5, ?5)
             ON CONFLICT (connector_id, account_id, source_id) DO UPDATE SET
               balance = excluded.balance, as_of_at = excluded.as_of_at,
               raw_payload = excluded.raw_payload,
               updated_at = excluded.updated_at`,
          )
          .bind(
            `${accountId}:snapshot`,
            accountId,
            `loan:esun:${loan.loanAccount}:snapshot`,
            -balance,
            timestamp,
            rawPayload,
          ),
      ]);
      writes += 1;
      continue;
    }
    // 淨資產污染防護：餘額跳變超過兩期月付（且非一次還清歸零）視為解析
    // 錯位，跳過不寫，保留舊餘額等下次同步/人工確認。
    const jumpLimit =
      Math.max(existing.monthlyPayment, monthlyPayment ?? 0) * 2;
    if (
      balance !== 0 &&
      existing.balance > 0 &&
      Math.abs(balance - existing.balance) > jumpLimit
    ) {
      console.log(
        JSON.stringify({
          event: "loan_balance_jump_rejected",
          institution: loan.institutionName,
          existing: existing.balance,
          incoming: balance,
        }),
      );
      continue;
    }
    if (
      loan.approvedAmount !== undefined &&
      balance > loan.approvedAmount * 1.05
    ) {
      console.log(
        JSON.stringify({
          event: "loan_balance_over_approved_rejected",
          institution: loan.institutionName,
          incoming: balance,
        }),
      );
      continue;
    }
    const changed =
      existing.balance !== balance ||
      (annualRate !== undefined &&
        Math.abs(existing.annualRate - annualRate) > 1e-9) ||
      (monthlyPayment !== undefined &&
        existing.monthlyPayment !== monthlyPayment) ||
      (paymentDay !== undefined &&
        paymentDay >= 1 &&
        paymentDay <= 28 &&
        existing.paymentDay !== paymentDay) ||
      (lastAppliedPeriod !== undefined &&
        existing.lastAppliedPeriod !== lastAppliedPeriod);
    if (!changed) continue;
    await db.batch([
      db
        .prepare(
          `UPDATE loan_terms SET
             annual_rate = COALESCE(?1, annual_rate),
             monthly_payment = COALESCE(?2, monthly_payment),
             payment_day = COALESCE(?3, payment_day),
             last_applied_period = COALESCE(?4, last_applied_period),
             balance_source = 'esun_sync',
             baseline_balance = ?5,
             baseline_period = COALESCE(?4, baseline_period),
             last_confirmed_at = ?6, updated_at = ?6
           WHERE account_id = ?7`,
        )
        .bind(
          annualRate ?? null,
          monthlyPayment ?? null,
          paymentDay && paymentDay >= 1 && paymentDay <= 28 ? paymentDay : null,
          lastAppliedPeriod ?? null,
          balance,
          timestamp,
          existing.accountId,
        ),
      db
        .prepare(
          `UPDATE bank_balance_snapshots
           SET balance = ?1, as_of_at = ?2, raw_payload = ?3, updated_at = ?2
           WHERE account_id = ?4`,
        )
        .bind(-balance, timestamp, rawPayload, existing.accountId),
    ]);
    writes += 1;
  }
  return writes;
}

function previousPeriod(period: string) {
  const [year, month] = period.split("-").map(Number);
  const prev = addMonths(year!, month!, -1);
  return periodKey(prev.year, prev.month);
}
