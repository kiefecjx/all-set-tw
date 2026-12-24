import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import { refreshBankResults } from "../../../src/features/bank/service";
import { resultStartDay } from "../../../src/features/bank/result-repository";

// 增量重算必須與全量重算產出相同結果：帳單異動只從繳款窗口起算、
// 已 stale 的 pending 不拉回窗口、配對候選只補邊界外對手。
describe("增量重算（隔離 D1）", () => {
  let harness: Awaited<ReturnType<typeof createTestD1>>;
  let db: D1Database;
  const now = "2026-10-15T00:00:00Z";

  const insertTx = (
    id: string,
    connectorId: string,
    accountId: string,
    day: string,
    amount: number,
    description: string,
    status = "posted",
  ) =>
    db
      .prepare(
        `INSERT INTO bank_transactions
           (id, connector_id, account_id, source_id, posted_date, authorized_at, amount, currency, description, counterparty, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'TWD', ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        connectorId,
        accountId,
        id,
        day,
        day,
        amount,
        description,
        description,
        status,
        now,
        now,
      );

  beforeAll(async () => {
    harness = await createTestD1();
    db = harness.binding;
    await db.batch([
      ...[
        ["sav-a", "sinopac", "savings", "1111"],
        ["sav-b", "taishin", "savings", "2222"],
        ["card-a", "ctbc", "credit", "3333"],
      ].map(([id, connectorId, accountType, last4]) =>
        db
          .prepare(
            `INSERT INTO bank_accounts (id, connector_id, source_id, account_type, currency, account_last4, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'TWD', ?, ?, ?)`,
          )
          .bind(id, connectorId, id, accountType, last4, now, now),
      ),
      // 舊資料：互轉配對、一般消費、已 stale 的未入帳授權
      insertTx(
        "old-out",
        "sinopac",
        "sav-a",
        "2026-01-05",
        -12_000,
        "手機轉帳 · ****2222",
      ),
      insertTx("old-in", "taishin", "sav-b", "2026-01-05", 12_000, "跨行轉入"),
      insertTx("old-buy", "ctbc", "card-a", "2026-01-06", -1_000, "範例超商"),
      insertTx(
        "stale-pending",
        "ctbc",
        "card-a",
        "2026-01-07",
        -500,
        "範例授權",
        "pending",
      ),
      insertTx("card-posted", "ctbc", "card-a", "2026-02-01", -300, "範例餐廳"),
      // 窗口邊界案例：卡費入帳在邊界外、扣款在邊界上；退款的原始消費在邊界外
      insertTx(
        "refund-buy",
        "ctbc",
        "card-a",
        "2026-09-10",
        -800,
        "範例網購股份有限公司",
      ),
      insertTx(
        "pay-receipt",
        "ctbc",
        "card-a",
        "2026-09-11",
        2_500,
        "自動轉帳扣繳",
      ),
      insertTx("pay-out", "sinopac", "sav-a", "2026-09-12", -2_500, "網際轉"),
      ...[
        ["bill-jan", "2026-01", 1_000, "2026-01-27", "2026-01-10"],
        ["bill-sep", "2026-09", 3_000, "2026-10-07", "2026-09-20"],
      ].map(([id, period, statementAmount, dueDate, closingDate]) =>
        db
          .prepare(
            `INSERT INTO credit_card_bills
               (id, connector_id, account_id, source_id, billing_period, statement_amount, minimum_payment, paid_amount, is_paid, payment_due_date, statement_closing_date, currency, created_at, updated_at)
             VALUES (?, 'ctbc', 'card-a', ?, ?, ?, 0, 0, 0, ?, ?, 'TWD', ?, ?)`,
          )
          .bind(
            id,
            id,
            period,
            statementAmount,
            dueDate,
            closingDate,
            now,
            now,
          ),
      ),
    ]);
    await refreshBankResults(db);
  }, 60_000);

  afterAll(async () => {
    await harness?.mf.dispose();
  });

  it("帳單異動與新交易走增量，結果與全量一致", async () => {
    const stale = await db
      .prepare(
        "SELECT stale_pending FROM bank_transaction_results WHERE transaction_id = 'stale-pending'",
      )
      .first<{ stale_pending: number }>();
    expect(stale?.stale_pending).toBe(1);

    await db.batch([
      insertTx(
        "new-out",
        "sinopac",
        "sav-a",
        "2026-10-05",
        -7_000,
        "手機轉帳 · ****2222",
      ),
      insertTx("new-in", "taishin", "sav-b", "2026-10-05", 7_000, "跨行轉入"),
      insertTx(
        "refund-in",
        "ctbc",
        "card-a",
        "2026-10-06",
        800,
        "範例網購股份有限公司",
      ),
      db.prepare(
        "UPDATE credit_card_bills SET paid_amount = 2500 WHERE id = 'bill-sep'",
      ),
    ]);

    // 帳單異動只把 dirty_from 拉到繳款窗口起點（結帳日），不是全量空字串
    const state = await db
      .prepare("SELECT dirty_from FROM bank_result_state WHERE id = 1")
      .first<{ dirty_from: string }>();
    expect(state?.dirty_from).toBe("2026-09-20");
    // 已 stale 的 pending 不再把窗口拉回 1 月
    expect(await resultStartDay(db, "2026-09-20", 6)).toBe("2026-09-12");

    await refreshBankResults(db);
    const incrementalResults = (
      await db
        .prepare(
          "SELECT * FROM bank_transaction_results ORDER BY transaction_id",
        )
        .all()
    ).results;
    const incrementalMatches = (
      await db
        .prepare(
          "SELECT * FROM bank_transaction_matches ORDER BY transaction_id, match_type",
        )
        .all()
    ).results;

    // 邊界外對手仍配得上：卡費入帳（9/11）與退款原始消費（9/10）
    expect(incrementalMatches).toContainEqual(
      expect.objectContaining({
        transaction_id: "pay-out",
        match_type: "card_payment",
        peer_transaction_id: "pay-receipt",
      }),
    );
    expect(incrementalMatches).toContainEqual(
      expect.objectContaining({
        transaction_id: "refund-in",
        match_type: "refund",
        peer_transaction_id: "refund-buy",
      }),
    );
    expect(incrementalMatches).toContainEqual(
      expect.objectContaining({
        transaction_id: "new-in",
        match_type: "transfer",
        peer_transaction_id: "new-out",
      }),
    );

    // 強制全量重算，結果必須與增量完全相同
    await db
      .prepare(
        "UPDATE bank_result_state SET revision = revision + 1, dirty_from = '' WHERE id = 1",
      )
      .run();
    await refreshBankResults(db);
    expect(
      (
        await db
          .prepare(
            "SELECT * FROM bank_transaction_results ORDER BY transaction_id",
          )
          .all()
      ).results,
    ).toEqual(incrementalResults);
    expect(
      (
        await db
          .prepare(
            "SELECT * FROM bank_transaction_matches ORDER BY transaction_id, match_type",
          )
          .all()
      ).results,
    ).toEqual(incrementalMatches);
  });

  it("歷史交易改分類只記 dirty 日期，窗口重算與全量一致", async () => {
    await db
      .prepare(
        `INSERT INTO classification_overrides
           (id, target_type, target_id, category_id, created_at, updated_at)
         VALUES ('ov-old-buy', 'bank_transaction', 'old-buy', 'food', ?, ?)`,
      )
      .bind(now, now)
      .run();
    // 不把 dirty_from 拉回 2026-01-06，只記錄 dirty 日期
    const state = await db
      .prepare("SELECT dirty_from FROM bank_result_state WHERE id = 1")
      .first<{ dirty_from: string }>();
    expect(state?.dirty_from).toBe("9999-12-31");
    expect(
      (await db.prepare("SELECT day FROM bank_result_dirty_days").all())
        .results,
    ).toEqual([{ day: "2026-01-06" }]);

    await refreshBankResults(db);
    const windowResults = (
      await db
        .prepare(
          "SELECT * FROM bank_transaction_results ORDER BY transaction_id",
        )
        .all()
    ).results;
    const windowMatches = (
      await db
        .prepare(
          "SELECT * FROM bank_transaction_matches ORDER BY transaction_id, match_type",
        )
        .all()
    ).results;
    expect(windowResults).toContainEqual(
      expect.objectContaining({
        transaction_id: "old-buy",
        category_id: "food",
        classification_source: "override",
      }),
    );
    // 窗口外既有配對不可被刪
    expect(windowMatches).toContainEqual(
      expect.objectContaining({
        transaction_id: "refund-in",
        match_type: "refund",
      }),
    );
    expect(
      (await db.prepare("SELECT day FROM bank_result_dirty_days").all())
        .results,
    ).toEqual([]);

    await db
      .prepare(
        "UPDATE bank_result_state SET revision = revision + 1, dirty_from = '' WHERE id = 1",
      )
      .run();
    await refreshBankResults(db);
    expect(
      (
        await db
          .prepare(
            "SELECT * FROM bank_transaction_results ORDER BY transaction_id",
          )
          .all()
      ).results,
    ).toEqual(windowResults);
    expect(
      (
        await db
          .prepare(
            "SELECT * FROM bank_transaction_matches ORDER BY transaction_id, match_type",
          )
          .all()
      ).results,
    ).toEqual(windowMatches);
  });

  it("新增分類規則只記 dirty 規則，窗口重算與全量一致", async () => {
    await db
      .prepare(
        `INSERT INTO classification_rules
           (id, category_id, target_type, field, operator, pattern, priority,
            enabled, is_system, excluded_from_calculation, created_at, updated_at)
         VALUES ('rule-restaurant', 'food', 'bank_transaction', 'description',
                 'contains', '範例餐廳', 200, 1, 0, 0, ?, ?)`,
      )
      .bind(now, now)
      .run();
    const state = await db
      .prepare("SELECT dirty_from FROM bank_result_state WHERE id = 1")
      .first<{ dirty_from: string }>();
    expect(state?.dirty_from).toBe("9999-12-31");

    await refreshBankResults(db);
    const windowResults = (
      await db
        .prepare(
          "SELECT * FROM bank_transaction_results ORDER BY transaction_id",
        )
        .all()
    ).results;
    expect(windowResults).toContainEqual(
      expect.objectContaining({
        transaction_id: "card-posted",
        category_id: "food",
        classification_source: "user_rule",
      }),
    );

    await db
      .prepare(
        "UPDATE bank_result_state SET revision = revision + 1, dirty_from = '' WHERE id = 1",
      )
      .run();
    await refreshBankResults(db);
    expect(
      (
        await db
          .prepare(
            "SELECT * FROM bank_transaction_results ORDER BY transaction_id",
          )
          .all()
      ).results,
    ).toEqual(windowResults);
  });

  it("無 dirty 的空轉 refresh 不讀交易表，只標記 published", async () => {
    const before = (
      await db
        .prepare(
          "SELECT * FROM bank_transaction_results ORDER BY transaction_id",
        )
        .all()
    ).results;
    // 模擬 revision 被 bump 但沒有任何 dirty（dirty_from 維持哨兵值、集合為空）
    await db
      .prepare(
        "UPDATE bank_result_state SET revision = revision + 1, dirty_from = '9999-12-31' WHERE id = 1",
      )
      .run();

    const preparedSql: string[] = [];
    const countingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            preparedSql.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    await refreshBankResults(countingDb);

    // 只查 state/dirty 集合與標記 published，不碰交易與結果表
    expect(
      preparedSql.filter((sql) =>
        /bank_transactions|bank_transaction_results|bank_transaction_matches/.test(
          sql,
        ),
      ),
    ).toEqual([]);
    const state = await db
      .prepare("SELECT revision, published FROM bank_result_state WHERE id = 1")
      .first<{ revision: number; published: number }>();
    expect(state?.published).toBe(state?.revision);
    expect(
      (
        await db
          .prepare(
            "SELECT * FROM bank_transaction_results ORDER BY transaction_id",
          )
          .all()
      ).results,
    ).toEqual(before);
  });
});
