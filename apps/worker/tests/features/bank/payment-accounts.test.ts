import { describe, expect, it } from "vitest";
import {
  canPayFrom,
  resolvePaymentAccounts,
} from "../../../src/features/bank/payment-accounts";

type Accounts = Parameters<typeof resolvePaymentAccounts>[0];
type Sources = Parameters<typeof resolvePaymentAccounts>[1];

function account(partial: Record<string, unknown>) {
  return {
    id: "account",
    connectorId: "moneybook",
    sourceId: "account",
    institutionName: null,
    accountName: null,
    accountType: "savings",
    currency: "TWD",
    bankCode: null,
    balance: null,
    ...partial,
  } as Accounts[number];
}

describe("扣款帳戶機構歸屬", () => {
  it("麻布匯入貸款只認同機構同步帳戶，他行歷史帳戶不誤列同銀行", () => {
    const loan = account({
      id: "moneybook:esun-loan",
      institutionName: "玉山銀行",
      accountType: "loan",
      balance: -1_807_226,
    });
    const esunDeposit = account({
      id: "esun:deposit",
      connectorId: "esun",
      institutionName: "玉山銀行",
      bankCode: "808",
      balance: 63_404,
    });
    // 麻布匯入的他行歷史帳戶與貸款共用 connectorId，且沒有餘額。
    const ctbcHistory = account({
      id: "moneybook:ctbc-salary",
      institutionName: "中國信託",
      accountName: "仁寶薪轉戶（麻布匯入）",
    });
    const taishinHistory = account({
      id: "moneybook:taishin",
      institutionName: "台新銀行",
      accountName: "敦南Richart一般帳戶（麻布匯入）",
    });
    const sources = [
      {
        id: loan.id,
        autopayStatus: null,
        autopayBankCode: null,
        autopayAccountLast4: null,
        autopayAccountSourceId: null,
        overrideAccountId: null,
        overridePaymentAccountId: null,
      },
    ] as Sources;

    const resolved = resolvePaymentAccounts(
      [loan, ctbcHistory, taishinHistory, esunDeposit],
      sources,
    );
    expect(resolved.get(loan.id)).toMatchObject({
      paymentAccountId: esunDeposit.id,
      paymentAccountSource: "inferred",
    });
    expect(canPayFrom(ctbcHistory, loan)).toBe(false);
    expect(canPayFrom(esunDeposit, loan)).toBe(true);
  });
});
