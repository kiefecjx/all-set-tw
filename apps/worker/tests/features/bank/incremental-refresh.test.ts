import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import {
  listRuleResultDays,
  listVisibleTransactions,
} from "../../../src/features/bank/repository";
import {
  WRITE_REFRESH_SETTLE_MS,
  refreshBankResults,
} from "../../../src/features/bank/service";
import { resultStartDay } from "../../../src/features/bank/result-repository";
import type { Env } from "../../../src/platform/env";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import { api } from "../../../src/index";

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

  it("增量查詢與規則反查皆命中對應索引，不退回排序全表掃描", async () => {
    const capturedSql: string[] = [];
    const explainDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            capturedSql.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    await listVisibleTransactions(explainDb, "2026-10-01");
    const visibleSql = capturedSql.find((sql) =>
      /from\s+"bank_transactions"/i.test(sql),
    );
    expect(visibleSql).toBeDefined();
    expect(visibleSql).not.toMatch(/ORDER BY/i);

    capturedSql.length = 0;
    await resultStartDay(explainDb, "2026-10-01", 6);
    const startDaySql = capturedSql[0]!;
    expect(startDaySql).toContain("INDEXED BY idx_bank_results_pending");

    capturedSql.length = 0;
    await listRuleResultDays(explainDb, ["rule-restaurant"]);
    const ruleDaysSql = capturedSql[0]!;

    const explain = async (sql: string, ...params: unknown[]) =>
      (
        await db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...params)
          .all<{ detail: string }>()
      ).results
        .map((row) => row.detail)
        .join("\n");

    const visiblePlan = await explain(visibleSql!, "2026-10-01");
    expect(visiblePlan).toContain("idx_bank_transactions_transaction_day");
    expect(visiblePlan).not.toContain(
      "idx_bank_transactions_effective_updated",
    );
    expect(visiblePlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");

    const startDayPlan = await explain(startDaySql, "2026-10-01", "-8 days");
    expect(startDayPlan).toContain("idx_bank_results_pending");

    const ruleDaysPlan = await explain(
      ruleDaysSql,
      JSON.stringify(["rule-restaurant"]),
    );
    expect(ruleDaysPlan).toContain("idx_bank_transaction_results_rule");
  });

  it("連續 API 寫入於 3 秒靜置窗口內合併為 1 次重算，不推進版號的寫入不觸發重算", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const settleCallbacks: Array<() => void> = [];
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms === WRITE_REFRESH_SETTLE_MS) {
        settleCallbacks.push(() => callback(...args));
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(callback, ms, ...args);
    }) as typeof setTimeout);

    try {
      let publishCount = 0;
      const countingDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              publishCount += 1;
              return target.batch(statements);
            };
          }
          if (prop === "prepare") {
            return (sql: string) => {
              if (
                sql.includes(
                  "UPDATE bank_result_state SET published = revision",
                )
              ) {
                publishCount += 1;
              }
              return target.prepare(sql);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as D1Database;

      const waitUntilPromises: Promise<unknown>[] = [];
      const executionCtx = {
        waitUntil(promise: Promise<unknown>) {
          waitUntilPromises.push(promise);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;
      const testEnv = { DB: countingDb, LOCAL_DEV_MODE: "true" } as Env;

      const sendApi = (method: string, path: string, body?: unknown) =>
        api.fetch(
          new Request(`http://localhost${path}`, {
            method,
            headers: body ? { "Content-Type": "application/json" } : undefined,
            body: body ? JSON.stringify(body) : undefined,
          }),
          testEnv,
          executionCtx,
        );

      // 連續 3 次推進 revision 的寫入
      expect(
        (
          await sendApi(
            "PUT",
            "/classification/overrides/bank_transaction/old-buy",
            { categoryId: "shopping" },
          )
        ).status,
      ).toBe(200);

      expect(
        (
          await sendApi(
            "PUT",
            "/classification/overrides/bank_transaction/card-posted",
            { categoryId: "shopping" },
          )
        ).status,
      ).toBe(200);

      expect(
        (
          await sendApi("PATCH", "/bank/transactions/old-buy/calculation", {
            excludedFromCalculation: true,
          })
        ).status,
      ).toBe(200);

      // 純備註寫入不推進 revision，不應排入 3 秒靜置計時器也不觸發重算
      expect(
        (
          await sendApi("PUT", "/bank/transactions/old-buy/note", {
            note: "測試備註",
          })
        ).status,
      ).toBe(200);

      // 等 waitUntil 內的目標版號查詢掛上 3 秒 setTimeout
      await vi.waitFor(() => {
        expect(settleCallbacks).toHaveLength(3);
      });

      // 靜置期間尚未發布，但讀取會自動退回即時計算最新結果
      expect(publishCount).toBe(0);
      const pendingState = await db
        .prepare(
          "SELECT revision, published FROM bank_result_state WHERE id = 1",
        )
        .first<{ revision: number; published: number }>();
      expect(pendingState!.published).toBeLessThan(pendingState!.revision);

      const liveReadRes = await sendApi(
        "GET",
        "/bank/transactions?ids=old-buy",
      );
      expect(liveReadRes.status).toBe(200);
      const liveBody = (await liveReadRes.json()) as Array<{
        id: string;
        excludedFromCalculation: boolean;
        classification: { categoryId: string };
      }>;
      expect(liveBody).toEqual([
        expect.objectContaining({
          id: "old-buy",
          excludedFromCalculation: true,
          classification: expect.objectContaining({ categoryId: "shopping" }),
        }),
      ]);

      // 前兩次寫入的 3 秒計時器到期時，因已有更新寫入接手，皆直接退出不重算
      settleCallbacks[0]!();
      settleCallbacks[1]!();
      await Promise.all([
        waitUntilPromises[0],
        waitUntilPromises[1],
        waitUntilPromises[3],
      ]);
      expect(publishCount).toBe(0);

      // 最後一次推進 revision 寫入的 3 秒計時器到期：合併執行唯一 1 次重算並發布
      settleCallbacks[2]!();
      await Promise.all(waitUntilPromises);
      expect(publishCount).toBe(1);

      const settledState = await db
        .prepare(
          "SELECT revision, published FROM bank_result_state WHERE id = 1",
        )
        .first<{ revision: number; published: number }>();
      expect(settledState!.published).toBe(settledState!.revision);

      const coalescedResults = (
        await db
          .prepare(
            "SELECT * FROM bank_transaction_results ORDER BY transaction_id",
          )
          .all()
      ).results;

      // 已發布常態下，純備註寫入完全不排入計時器也不重算
      waitUntilPromises.length = 0;
      settleCallbacks.length = 0;
      expect(
        (
          await sendApi("PUT", "/bank/transactions/old-buy/note", {
            note: "更新備註",
          })
        ).status,
      ).toBe(200);
      await Promise.all(waitUntilPromises);
      expect(settleCallbacks).toHaveLength(0);
      expect(publishCount).toBe(1);

      // 與強制全量重算比對結果完全一致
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
      ).toEqual(coalescedResults);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("混合 dirty：增量窗口未發布時改舊交易分類與規則不漏算", async () => {
    // 同步先寫入新交易，dirty_from 拉到 2026-10-10 但尚未發布重算。
    await insertTx(
      "mixed-new",
      "sinopac",
      "sav-a",
      "2026-10-10",
      -3_000,
      "範例書店",
    ).run();
    // 發布前使用者改窗口外舊交易（2026-01-06）分類，並新增命中
    // 2026-09-10 舊消費的規則：dirtyDays／dirtyRuleIds 與 dirty_from 並存。
    await db.batch([
      db.prepare(
        "UPDATE classification_overrides SET category_id = 'transport' WHERE id = 'ov-old-buy'",
      ),
      db
        .prepare(
          `INSERT INTO classification_rules
             (id, category_id, target_type, field, operator, pattern, priority,
              enabled, is_system, excluded_from_calculation, created_at, updated_at)
           VALUES ('rule-shopping', 'shopping', 'bank_transaction', 'description',
                   'contains', '範例網購', 200, 1, 0, 0, ?, ?)`,
        )
        .bind(now, now),
    ]);
    const pending = await db
      .prepare(
        "SELECT dirty_from, revision, published FROM bank_result_state WHERE id = 1",
      )
      .first<{ dirty_from: string; revision: number; published: number }>();
    expect(pending?.dirty_from).toBe("2026-10-10");
    expect(pending!.published).toBeLessThan(pending!.revision);
    expect(
      (await db.prepare("SELECT day FROM bank_result_dirty_days").all())
        .results,
    ).toContainEqual({ day: "2026-01-06" });
    expect(
      (await db.prepare("SELECT rule_id FROM bank_result_dirty_rules").all())
        .results,
    ).toContainEqual({ rule_id: "rule-shopping" });

    await refreshBankResults(db);

    const results = (
      await db
        .prepare(
          "SELECT * FROM bank_transaction_results ORDER BY transaction_id",
        )
        .all()
    ).results;
    const matches = (
      await db
        .prepare(
          "SELECT * FROM bank_transaction_matches ORDER BY transaction_id, match_type",
        )
        .all()
    ).results;
    // 窗口外舊交易與規則命中交易都已重算，窗口內新交易也有結果。
    expect(results).toContainEqual(
      expect.objectContaining({
        transaction_id: "old-buy",
        category_id: "transport",
        classification_source: "override",
      }),
    );
    expect(results).toContainEqual(
      expect.objectContaining({
        transaction_id: "refund-buy",
        category_id: "shopping",
        classification_source: "user_rule",
      }),
    );
    expect(results).toContainEqual(
      expect.objectContaining({ transaction_id: "mixed-new" }),
    );
    // dirty 表清空且已發布，不會留下未處理的 dirty。
    expect(
      (await db.prepare("SELECT day FROM bank_result_dirty_days").all())
        .results,
    ).toEqual([]);
    expect(
      (await db.prepare("SELECT rule_id FROM bank_result_dirty_rules").all())
        .results,
    ).toEqual([]);
    const settled = await db
      .prepare("SELECT revision, published FROM bank_result_state WHERE id = 1")
      .first<{ revision: number; published: number }>();
    expect(settled?.published).toBe(settled?.revision);

    // 與強制全量重算比對結果與配對完全一致。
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
    ).toEqual(results);
    expect(
      (
        await db
          .prepare(
            "SELECT * FROM bank_transaction_matches ORDER BY transaction_id, match_type",
          )
          .all()
      ).results,
    ).toEqual(matches);
  });

  it("全量重算整表讀覆寫與 AI 分類，不逐筆 json_each 反查", async () => {
    await db
      .prepare(
        "UPDATE bank_result_state SET revision = revision + 1, dirty_from = '' WHERE id = 1",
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

    const overrideSql = preparedSql.filter((sql) =>
      sql.includes("classification_overrides"),
    );
    const aiSql = preparedSql.filter((sql) =>
      sql.includes("ai_classifications"),
    );
    expect(overrideSql.length).toBeGreaterThan(0);
    expect(aiSql.length).toBeGreaterThan(0);
    for (const sql of [...overrideSql, ...aiSql])
      expect(sql).not.toContain("json_each");
  });
});
