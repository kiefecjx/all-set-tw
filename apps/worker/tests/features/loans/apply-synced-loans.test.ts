import { describe, expect, it } from "vitest";
import { applySyncedLoans } from "../../../src/features/loans/service";

function fakeDb(existing: Record<string, unknown> | null) {
  const batches: Array<Array<{ sql: string; binds: unknown[] }>> = [];
  const db = {
    prepare(sql: string) {
      const stmt = {
        sql,
        binds: [] as unknown[],
        bind(...args: unknown[]) {
          stmt.binds = args;
          return stmt;
        },
        async first() {
          return existing;
        },
      };
      return stmt;
    },
    async batch(stmts: Array<{ sql: string; binds: unknown[] }>) {
      batches.push(stmts);
      return [];
    },
  };
  return { db: db as unknown as D1Database, batches };
}

const loan = {
  loanAccount: "0598160212534",
  institutionName: "玉山銀行",
  productName: "信貸甲",
  category: "personal" as const,
  approvedAmount: 2070000,
  annualRatePct: 2.5,
  balance: 1807242,
  nextPaymentDate: "2027-01-23",
  nextPrincipalInterest: 19513,
  repayments: [{ txnDate: "2026-12-23", principalAmount: 15700 }],
};

describe("applySyncedLoans", () => {
  it("updates the matched existing loan account with bank balance", async () => {
    const { db, batches } = fakeDb({
      accountId: "moneybook:5cee",
      annualRate: 0.025,
      monthlyPayment: 19513,
      paymentDay: 23,
      lastAppliedPeriod: "2026-11",
      balance: 1822942,
    });
    const writes = await applySyncedLoans(
      db,
      [loan],
      new Date("2026-12-26T00:00:00Z"),
    );
    expect(writes).toBe(1);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.[0]?.binds).toContain(1807242);
    expect(batches[0]?.[0]?.binds).toContain("2026-12");
    expect(batches[0]?.[1]?.binds).toContain(-1807242);
  });

  it("writes nothing when nothing changed", async () => {
    const { db, batches } = fakeDb({
      accountId: "moneybook:5cee",
      annualRate: 0.025,
      monthlyPayment: 19513,
      paymentDay: 23,
      lastAppliedPeriod: "2026-12",
      balance: 1807242,
    });
    expect(await applySyncedLoans(db, [loan])).toBe(0);
    expect(batches).toHaveLength(0);
  });

  it("creates account, terms and snapshot when no match", async () => {
    const { db, batches } = fakeDb(null);
    expect(await applySyncedLoans(db, [loan])).toBe(1);
    expect(batches[0]).toHaveLength(3);
  });
});

describe("applySyncedLoans blindspot guards", () => {
  it("rejects implausible balance jump, keeps old balance", async () => {
    const { db, batches } = fakeDb({
      accountId: "moneybook:5cee",
      annualRate: 0.025,
      monthlyPayment: 19513,
      paymentDay: 23,
      lastAppliedPeriod: "2026-12",
      balance: 1807242,
    });
    const writes = await applySyncedLoans(db, [{ ...loan, balance: 207000 }]);
    expect(writes).toBe(0);
    expect(batches).toHaveLength(0);
  });
});
