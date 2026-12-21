export interface NetWorthHistoryRow {
  date: string;
  netWorth: number;
  assetType: string;
  source: string;
}

export interface ExchangeRateRow {
  currency: string;
  rateTwd: number;
  updatedAt: string;
}

export interface ManualAssetRow {
  id: string;
  name: string;
  category: string;
  note: string | null;
  currency: string;
  createdAt: string;
  value?: number;
  date?: string;
}

export interface ManualAssetHistoryEntry {
  date: string;
  value: number;
}

export interface LoanDetailRow {
  accountId: string;
  institutionName: string | null;
  accountName: string | null;
  annualRate: number;
  monthlyPayment: number;
  paymentDay: number;
  originalPrincipal: number | null;
  startDate: string | null;
  endDate: string | null;
  balance: number;
  remainingPeriods: number;
  payoffDate: string | null;
  paidRatio: number | null;
  nextPaymentDate: string | null;
  balanceSource: "esun_sync" | "manual";
  lastConfirmedAt: string | null;
}
