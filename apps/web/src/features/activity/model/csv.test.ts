import { describe, expect, it } from "vitest";
import { buildActivityCsv } from "./csv";
import type { ActivityItem } from "./types";

function item(overrides: Partial<ActivityItem>): ActivityItem {
  return {
    id: "1",
    source: "card",
    date: "2026-07-01",
    title: "範例超商",
    subtitle: "",
    amount: -120,
    currency: "TWD",
    category: "餐飲",
    status: "posted",
    ...overrides,
  };
}

describe("activity csv export", () => {
  it("includes a UTF-8 BOM, headers and filtered rows", () => {
    const csv = buildActivityCsv([item({ merchant: "範例超商" })]);
    expect(csv.startsWith("\uFEFF日期,商家／標題,分類,金額")).toBe(true);
    expect(csv).toContain("2026-07-01,範例超商,餐飲,-120,TWD,信用卡");
  });

  it("escapes quotes, commas and spreadsheet formulas", () => {
    const csv = buildActivityCsv([
      item({ title: '=HYPERLINK("x"),y', note: '含"引號"' }),
    ]);
    expect(csv).toContain(`"'=HYPERLINK(""x""),y"`);
    expect(csv).toContain(`"含""引號"""`);
  });
});
