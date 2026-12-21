import { describe, expect, it } from "vitest";
import {
  amortizeOnePeriod,
  projectPayoff,
} from "../../../src/features/loans/service";

describe("貸款攤還計算", () => {
  it("玉山大額：利息 = 期初餘額 × 2.5% / 12", () => {
    // 2026/11/23 實扣：期初 1,838,625，利息 3,830、本金 15,683
    const step = amortizeOnePeriod(1_838_625, 0.025, 19_513);
    expect(step.interest).toBe(3_830);
    expect(step.principal).toBe(15_683);
    expect(step.balance).toBe(1_822_942);
  });

  it("將來貸款：47 期後還清", () => {
    const projection = projectPayoff(294_181, 0.0372, 6_736, {
      year: 2027,
      month: 1,
      day: 20,
    });
    expect(projection.remainingPeriods).toBe(47);
    expect(projection.payoffDate).toBe("2030-11-20");
  });

  it("小額貸款最後一期歸零不超扣", () => {
    const step = amortizeOnePeriod(3_540, 0.022, 3_546);
    expect(step.balance).toBe(0);
    expect(step.principal).toBe(3_540);
  });
});
