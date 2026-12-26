import { bankTransactionDaySql } from "./repository";
import type { ClassificationResult } from "../classification/service";

export type BankResult = {
  classification: ClassificationResult;
  excludedFromCalculation: boolean;
  stalePending?: boolean;
};

export type BankMatch = {
  id: string;
  type:
    "transfer" | "credit_offset" | "refund" | "refund_offset" | "card_payment";
  peer?: string;
  bill?: string;
};

export async function currentRevision(db: D1Database) {
  return (
    (await db
      .prepare("SELECT revision FROM bank_result_state WHERE id=1")
      .first<number>("revision")) ?? null
  );
}

export async function pendingRevisionNumber(db: D1Database) {
  return (
    (await db
      .prepare(
        "SELECT revision FROM bank_result_state WHERE id=1 AND revision <> published",
      )
      .first<number>("revision")) ?? null
  );
}

export async function pendingRevision(db: D1Database) {
  const state = await db
    .prepare(
      "SELECT revision,dirty_from AS start,last_published_at AS lastPublishedAt FROM bank_result_state WHERE id=1 AND revision <> published",
    )
    .first<{
      revision: number;
      start: string;
      lastPublishedAt: string | null;
    }>();
  if (!state) return null;
  const [days, rules] = await Promise.all([
    db
      .prepare("SELECT day FROM bank_result_dirty_days ORDER BY day")
      .all<{ day: string }>(),
    db
      .prepare("SELECT rule_id AS ruleId FROM bank_result_dirty_rules")
      .all<{ ruleId: string }>(),
  ]);
  return {
    ...state,
    dirtyDays: days.results.map((row) => row.day).filter(Boolean),
    dirtyRuleIds: rules.results.map((row) => row.ruleId),
  };
}

// 跨日卡費與舊授權可能早於異動日，退款則只往後影響。
// 既有配對查詢仍負責載入範圍外的消費、競爭扣款與入帳。
// 未入帳授權只拉回尚未標記 stale 的信用卡 pending：已 stale 的結果
// 不會再變，每次重算都拉回最早一筆會讓窗口無限往前長。
export async function resultStartDay(
  db: D1Database,
  start: string,
  span: number,
) {
  if (!start) return "";
  // 來源日期可能帶時區，保留兩天以涵蓋 UTC 與台北交易日的差異。
  const row = await db
    .prepare(
      `WITH bounds AS (
   SELECT date(?1, ?2) AS day
 ), windows AS (
   SELECT date(substr(statement_closing_date,1,10)) AS closing, date(substr(payment_due_date,1,10)) AS due
   FROM credit_card_bills
 )
 SELECT min(day) AS day FROM (
   SELECT day FROM bounds UNION ALL
   SELECT min(CASE WHEN due IS NULL OR closing<=due THEN closing ELSE date(due,'-25 days') END)
     FROM windows WHERE coalesce(date(due,'+7 days'),date(closing,'+35 days')) >= (SELECT day FROM bounds)
   UNION ALL
   SELECT min(${bankTransactionDaySql}) FROM bank_transactions txn INDEXED BY idx_bank_results_pending
     JOIN bank_accounts acct ON acct.id = txn.account_id
     LEFT JOIN bank_transaction_results res ON res.transaction_id = txn.id
     WHERE txn.status='pending' AND txn.matched_transaction_id IS NULL
       AND acct.account_type='credit' AND coalesce(res.stale_pending, 0) = 0
 )`,
    )
    .bind(start, `-${span + 2} days`)
    .first<string>("day");
  return row ?? "";
}

// 每個 statement 都檢查同一版號。讀取期間若另一個同步或設定寫入，整批不發布。
export async function publishBankResults(
  db: D1Database,
  revision: number,
  start: string,
  rows: (BankResult & { id: string })[],
  matches: BankMatch[],
  // Dirty 窗口重算只發布窗口內交易：配對刪除也只限窗口，避免刪掉窗口外既有配對。
  scopeIds?: string[],
  // 混合 dirty（增量窗口＋窗口外 dirty 日期）：配對刪除範圍為窗口 ∪ 這些 ID。
  extraScopeIds?: string[],
) {
  const current =
    "EXISTS (SELECT 1 FROM bank_result_state WHERE id=1 AND revision=?1 AND published<>revision)";
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += 250) {
    const data = rows
      .slice(i, i + 250)
      .map(
        ({ id, classification: c, excludedFromCalculation, stalePending }) => [
          id,
          c.categoryId,
          c.source,
          c.ruleId,
          c.excludedFromCalculation,
          !!c.refund,
          excludedFromCalculation,
          !!stalePending,
        ],
      );
    statements.push(
      db
        .prepare(
          `INSERT INTO bank_transaction_results
      (transaction_id,category_id,classification_source,classification_rule_id,classification_excluded,is_refund,excluded_from_calculation,stale_pending)
      SELECT value->>0,value->>1,value->>2,value->>3,value->>4,value->>5,value->>6,value->>7 FROM json_each(?2) WHERE ${current}
      ON CONFLICT(transaction_id) DO UPDATE SET
        category_id=excluded.category_id, classification_source=excluded.classification_source,
        classification_rule_id=excluded.classification_rule_id, classification_excluded=excluded.classification_excluded,
        is_refund=excluded.is_refund, excluded_from_calculation=excluded.excluded_from_calculation, stale_pending=excluded.stale_pending
      WHERE (category_id,classification_source,classification_rule_id,classification_excluded,is_refund,excluded_from_calculation,stale_pending)
        IS NOT (excluded.category_id,excluded.classification_source,excluded.classification_rule_id,excluded.classification_excluded,excluded.is_refund,excluded.excluded_from_calculation,excluded.stale_pending)`,
        )
        .bind(revision, JSON.stringify(data)),
    );
  }
  const links = JSON.stringify(matches);
  statements.push(
    // 清理 canonical 帳戶與已配對 pending 的殘留結果。拆成兩句走索引
    // （account_id 索引、matched_transaction_id partial index），
    // 原本 JOIN + OR 會全掃 bank_transactions，每次 publish 都付約兩倍交易列數。
    db
      .prepare(
        `DELETE FROM bank_transaction_results WHERE ${current} AND transaction_id IN
      (SELECT t.id FROM bank_transactions t
       WHERE t.account_id IN (SELECT id FROM bank_accounts WHERE canonical_account_id IS NOT NULL))`,
      )
      .bind(revision),
    db
      .prepare(
        `DELETE FROM bank_transaction_results WHERE ${current} AND transaction_id IN
      (SELECT id FROM bank_transactions
       WHERE status='pending' AND matched_transaction_id IS NOT NULL)`,
      )
      .bind(revision),
    scopeIds
      ? db
          .prepare(
            `DELETE FROM bank_transaction_matches WHERE ${current}
      AND transaction_id IN (SELECT value FROM json_each(?3))
      AND (transaction_id, match_type) NOT IN
      (SELECT value->>'id',value->>'type' FROM json_each(?2))`,
          )
          .bind(revision, links, JSON.stringify(scopeIds))
      : db
          .prepare(
            `DELETE FROM bank_transaction_matches WHERE ${current}
      AND (?3='' OR transaction_id IN (SELECT txn.id FROM bank_transactions txn WHERE (${bankTransactionDaySql}) >= ?3)
        OR transaction_id IN (SELECT value FROM json_each(?4)))
      AND (transaction_id, match_type) NOT IN
      (SELECT value->>'id',value->>'type' FROM json_each(?2))`,
          )
          .bind(revision, links, start, JSON.stringify(extraScopeIds ?? [])),
    db
      .prepare(
        `INSERT INTO bank_transaction_matches (transaction_id,match_type,peer_transaction_id,bill_id)
      SELECT value->>'id',value->>'type',value->>'peer',value->>'bill' FROM json_each(?2) WHERE ${current}
      ON CONFLICT(transaction_id,match_type) DO UPDATE SET peer_transaction_id=excluded.peer_transaction_id, bill_id=excluded.bill_id
      WHERE peer_transaction_id IS NOT excluded.peer_transaction_id OR bill_id IS NOT excluded.bill_id`,
      )
      .bind(revision, links),
    db
      .prepare(
        `DELETE FROM bank_result_dirty_days WHERE EXISTS
      (SELECT 1 FROM bank_result_state WHERE id=1 AND revision=?1 AND published<>revision)`,
      )
      .bind(revision),
    db
      .prepare(
        `DELETE FROM bank_result_dirty_rules WHERE EXISTS
      (SELECT 1 FROM bank_result_state WHERE id=1 AND revision=?1 AND published<>revision)`,
      )
      .bind(revision),
    db
      .prepare(
        "UPDATE bank_result_state SET published=revision, dirty_from='9999-12-31', last_published_at=datetime('now') WHERE id=1 AND revision=? AND published<>revision",
      )
      .bind(revision),
  );
  await db.batch(statements);
}
