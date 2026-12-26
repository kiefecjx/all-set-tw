import {
  currentRevision,
  resultStartDay,
  pendingRevision,
  pendingRevisionNumber,
  publishBankResults,
  type BankMatch,
  type BankResult,
} from "./result-repository";
import {
  listVisibleTransactions,
  listVisibleTransactionsOnDays,
  listMatchPeerIds,
  listPotentialRefundIds,
  listRuleScanTransactions,
  listRuleResultDays,
  deletePaymentAccountOverride,
  listBankAccounts,
  listBankTransactions,
  listBankTransactionsByIds,
  listBankTransactionsForRefundMatching,
  listBankTransactionsForTransferMatching,
  listBankTransactionsInRange,
  listCreditCardBills,
  listCreditCardBillsForMatching,
  listCreditCardBillsInRange,
  listLatestPostedDaysByAccountIds,
  listPaymentAccountSources,
  savePaymentAccountOverride,
  type BankTransactionPageRow,
  type CreditCardBillPageCursor,
} from "./repository";
import {
  assertPaymentAccount,
  resolvePaymentAccounts,
} from "./payment-accounts";
import type { TransactionPageCursor } from "../investments/repository";
import type { MonthDateRange } from "../../platform/month-range";
import {
  normalizeBankAccountDisplay,
  normalizeBankTransactionDisplay,
} from "./display";
import { resolveCalculationExclusion } from "./calculation-service";
import {
  classificationOverrideLookupIds,
  classifyTransactions,
  isAiClassifiable,
  matchesClassificationRule,
  type ClassificationResult,
} from "../classification/service";
import {
  listClassificationOverrides,
  listEnabledClassificationRules,
} from "../classification/repository";
import { listAiClassifications } from "../classification/ai-repository";
import {
  findAutomaticCreditOffsetPairs,
  findAutomaticTransferPairs,
  findOwnAccountMaskedTransferIds,
  getAutomaticTransferDay,
} from "./transfer-matching";
import {
  CARD_PAYMENT_EARLY_RECEIPT_DAYS,
  CARD_PAYMENT_POST_LAG_DAYS,
  findAutomaticCardPaymentTransactionIds,
  isCardPaymentReceivedText,
  isDepositAccountType,
  shiftDay,
  type CardPaymentBill,
} from "./card-payment-matching";
import {
  findSameDayRefundOffsetTransactionIds,
  isRefundCandidate,
  matchRefundsToPurchases,
  refundOriginalDayRange,
} from "./refund-matching";
import {
  findStaleCardAuthorizationIds,
  isCardAuthorizationPending,
  resolveSyncedDayByAccountId,
} from "./stale-authorization";

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

// Started early and awaited later; settling keeps a rejection from going unhandled.
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

function loadClassificationRules(db: D1Database) {
  return settle(listEnabledClassificationRules(db));
}

type PaymentAccountSourceRows = Awaited<
  ReturnType<typeof listPaymentAccountSources>
>;

function loadPaymentAccountSources(db: D1Database) {
  return settle(listPaymentAccountSources(db));
}

export async function getBankAccounts(db: D1Database) {
  return presentBankAccounts(db, await listBankAccounts(db));
}

type BankAccountRows = Awaited<ReturnType<typeof listBankAccounts>>;

/** 帳戶顯示名稱正規化，並附上信用卡／貸款的扣款帳戶。 */
async function presentBankAccounts(
  db: D1Database,
  rows: BankAccountRows,
  paymentSources?: Promise<Settled<PaymentAccountSourceRows>>,
) {
  let sources: PaymentAccountSourceRows;
  if (paymentSources) {
    const resolved = await paymentSources;
    if (!resolved.ok) throw resolved.error;
    sources = resolved.value;
  } else {
    sources = await listPaymentAccountSources(db);
  }
  const payment = resolvePaymentAccounts(rows, sources);
  return rows.map((row) => ({
    ...normalizeBankAccountDisplay(row),
    ...payment.get(row.id),
  }));
}

/** 手動指定扣款帳戶；paymentAccountId 為 null 表示明確不指定。 */
export async function setPaymentAccount(
  db: D1Database,
  accountId: string,
  paymentAccountId: string | null,
) {
  assertPaymentAccount(await listBankAccounts(db), accountId, paymentAccountId);
  await savePaymentAccountOverride(
    db,
    accountId,
    paymentAccountId,
    new Date().toISOString(),
  );
}

/** 移除手動設定，改回使用銀行提供的自動扣繳帳戶。 */
export async function clearPaymentAccount(db: D1Database, accountId: string) {
  assertPaymentAccount(await listBankAccounts(db), accountId, null);
  await deletePaymentAccountOverride(db, accountId);
}

/** 由新到舊分頁；帶 range 時只在該月份區間內分頁。 */
export async function getBankPage(
  db: D1Database,
  limit: number,
  cursor?: TransactionPageCursor,
  range?: MonthDateRange,
) {
  const paymentSources = loadPaymentAccountSources(db);
  const [accounts, transactions] = await Promise.all([
    listBankAccounts(db),
    listBankTransactions(db, limit + 1, cursor, range),
  ]);
  const hasMore = transactions.length > limit;
  const page = transactions.slice(0, limit);
  const [presentedAccounts, presentedTransactions] = await Promise.all([
    presentBankAccounts(db, accounts, paymentSources),
    presentBankTransactions(db, page, accounts, paymentSources),
  ]);
  return {
    hasMore,
    last: page.at(-1),
    accounts: presentedAccounts,
    transactions: presentedTransactions,
  };
}

export async function getBankRange(
  db: D1Database,
  range: MonthDateRange,
  days?: string[],
  accountRows?: Awaited<ReturnType<typeof listBankAccounts>>,
) {
  const paymentSources = loadPaymentAccountSources(db);
  const [accounts, transactions] = await Promise.all([
    accountRows ? Promise.resolve(accountRows) : listBankAccounts(db),
    listBankTransactionsInRange(db, range, days),
  ]);
  const [presentedAccounts, presentedTransactions] = await Promise.all([
    presentBankAccounts(db, accounts, paymentSources),
    presentBankTransactions(db, transactions, accounts, paymentSources),
  ]);
  return {
    accounts: presentedAccounts,
    transactions: presentedTransactions,
  };
}

/** 依 ID 讀取可見交易，呈現與分類方式與區間讀取相同。 */
export async function getBankTransactionsByIds(db: D1Database, ids: string[]) {
  if (ids.length === 0) return [];
  const transactions = await listBankTransactionsByIds(db, ids);
  const stored = readPublishedResults(transactions);
  if (stored) return stored;
  return presentBankTransactions(
    db,
    transactions,
    await listBankAccounts(db),
    loadPaymentAccountSources(db),
  );
}

function loadClassificationOverrides(
  db: D1Database,
  transactions: BankTransactionPageRow[],
) {
  return settle(
    transactions.length > 0
      ? listClassificationOverrides(
          db,
          classificationOverrideLookupIds(transactions),
        )
      : Promise.resolve([]),
  );
}

/** 只發布完整計算，讀取時的容錯結果不可寫回。 */
const REFRESH_DEBOUNCE_MS = 10 * 60 * 1000;

export async function refreshBankResults(
  db: D1Database,
  options: { debounce?: boolean } = {},
) {
  const state = await pendingRevision(db);
  if (!state) return;
  // 排程/佇列觸發先 debounce：匯入或批次寫入期間不每 10 分鐘全量重算。
  // 使用者操作不帶 debounce，立即重算。
  if (
    options.debounce &&
    state.lastPublishedAt &&
    Date.now() - Date.parse(`${state.lastPublishedAt}Z`) < REFRESH_DEBOUNCE_MS
  ) {
    return;
  }
  const { revision } = state;
  // 空轉防護：revision 被 bump 但 dirty_from 是未來哨兵值、dirty 集合也空，
  // 代表沒有任何交易需要重算（例如分類變更的目標交易已不存在）。
  // 直接標記 published 返回，不掃交易表；否則會落入下方增量路徑，
  // resultStartDay 可能被 pending/帳單窗口拉回過去而近乎全量重算，
  // 且 published 不追上 revision 會讓每次讀取都即時計算。
  if (
    state.start >= "9999-12-31" &&
    state.dirtyDays.length === 0 &&
    state.dirtyRuleIds.length === 0
  ) {
    await db
      .prepare(
        "UPDATE bank_result_state SET published = revision, last_published_at = datetime('now') WHERE id = 1 AND revision = ? AND published <> revision",
      )
      .bind(revision)
      .run();
    return;
  }
  // 分類類變更（覆寫／AI／偏好／規則）只記錄 dirty 日期，不動 dirty_from：
  // 只重算受影響窗口，不從最早歷史交易掃到今天。其他來源維持原增量路徑，
  // 且原路徑發布時一併清掉 dirty 集合。
  if (
    state.start >= "9999-12-31" &&
    (state.dirtyDays.length > 0 || state.dirtyRuleIds.length > 0)
  ) {
    await refreshDirtyWindows(
      db,
      revision,
      state.dirtyDays,
      state.dirtyRuleIds,
    );
    return;
  }
  const start = await resultStartDay(
    db,
    state.start,
    CARD_PAYMENT_POST_LAG_DAYS + CARD_PAYMENT_EARLY_RECEIPT_DAYS,
  );
  const [incrementalRows, accounts] = await Promise.all([
    listVisibleTransactions(db, start),
    listBankAccounts(db),
  ]);
  // 混合 dirty：增量窗口（dirty_from）尚未發布期間，使用者改了窗口外舊
  // 交易的分類／偏好或改了分類規則，dirtyDays／dirtyRuleIds 與 dirty_from
  // 並存。窗口內的 dirty 已被增量重算涵蓋；窗口外的受影響日期必須一併
  // 載入重算，否則 publish 會清掉 dirty 表而漏算舊交易。
  let earlyRows: typeof incrementalRows = [];
  if (
    start &&
    (state.dirtyDays.some((day) => day < start) ||
      state.dirtyRuleIds.length > 0)
  ) {
    const dirtyDays = await resolveDirtyDays(
      db,
      state.dirtyDays,
      state.dirtyRuleIds,
    );
    const earlyDays = [...dirtyDays].filter((day) => day < start);
    if (earlyDays.length > 0)
      earlyRows = await loadDirtyWindowRows(db, earlyDays);
  }
  const rows = [
    ...new Map(
      [...earlyRows, ...incrementalRows].map((row) => [row.id, row]),
    ).values(),
  ];
  const matches: BankMatch[] = [];
  // 有窗口外 dirty 交易時，配對候選（對手／退款原始消費）的結果也一併發布。
  const candidateResults: (BankResult & { id: string })[] | undefined =
    earlyRows.length > 0 ? [] : undefined;
  const computed = await presentBankTransactions(
    db,
    rows,
    accounts,
    loadPaymentAccountSources(db),
    matches,
    !start,
    start,
    candidateResults,
  );
  const results = computed.map((row) => {
    if (!row.classification)
      throw new Error("Missing transaction classification");
    return { ...row, classification: row.classification };
  });
  const ids = new Set([
    ...rows.map((row) => row.id),
    ...(candidateResults ?? []).map((row) => row.id),
  ]);
  await publishBankResults(
    db,
    revision,
    start,
    [...results, ...(candidateResults ?? [])],
    matches.filter((m) => ids.has(m.id)),
    undefined,
    // 配對刪除範圍除增量窗口外，再含本次重算的窗口外 dirty 交易與候選。
    earlyRows.length > 0 ? [...ids] : undefined,
  );
}

// 只載入 dirty 日當天交易；同日互轉／沖銷、卡費競爭者、退款原始消費
// 等配對候選由 presentBankTransactions 補齊並一併發布其結果。
// 退款對手（90 天）另以配對表與潛在退款查詢補入 rows。

/** dirty 日期加上規則變更受影響的交易日（舊分類結果日＋新 pattern 命中日）。 */
async function resolveDirtyDays(
  db: D1Database,
  dirtyDays: string[],
  dirtyRuleIds: string[],
) {
  const days = new Set(dirtyDays);
  if (dirtyRuleIds.length > 0) {
    // 規則變更：先前由該規則分類的交易日，加上新 pattern 命中的交易日。
    // 輕量掃描只讀比對欄位（約交易筆數列），遠低於全量重算的讀取放大。
    const [resultDays, rules, scan] = await Promise.all([
      listRuleResultDays(db, dirtyRuleIds),
      listEnabledClassificationRules(db),
      listRuleScanTransactions(db),
    ]);
    for (const day of resultDays) days.add(day);
    const changed = rules.filter((rule) => dirtyRuleIds.includes(rule.id));
    if (changed.length > 0) {
      for (const tx of scan) {
        if (
          tx.day &&
          changed.some(
            (rule) =>
              (!rule.target_type || rule.target_type === "bank_transaction") &&
              matchesClassificationRule(rule, { ...tx, effectiveDate: tx.day }),
          )
        ) {
          days.add(tx.day);
        }
      }
    }
  }
  return days;
}

/** 載入 dirty 日當天交易，並補入既有配對對手與潛在退款對手。 */
async function loadDirtyWindowRows(db: D1Database, days: string[]) {
  const windowRows = await listVisibleTransactionsOnDays(db, days);
  // 補入窗口外的既有配對對手與潛在退款對手，其結果可能被分類變更影響。
  const windowIds = new Set(windowRows.map((row) => row.id));
  const purchases = windowRows
    .filter((row) => row.accountType === "credit" && row.amount < 0)
    .map((row) => ({
      accountId: row.accountId,
      day: getAutomaticTransferDay(row) ?? "",
    }))
    .filter((row) => row.day);
  const [peerIds, refundIds] = await Promise.all([
    listMatchPeerIds(db, [...windowIds]),
    listPotentialRefundIds(db, purchases),
  ]);
  const extraIds = [...new Set([...peerIds, ...refundIds])].filter(
    (id) => !windowIds.has(id),
  );
  const extraRows =
    extraIds.length > 0 ? await listBankTransactionsByIds(db, extraIds) : [];
  return [...windowRows, ...extraRows];
}

async function refreshDirtyWindows(
  db: D1Database,
  revision: number,
  dirtyDays: string[],
  dirtyRuleIds: string[],
) {
  const days = await resolveDirtyDays(db, dirtyDays, dirtyRuleIds);
  const [rows, accounts] = await Promise.all([
    loadDirtyWindowRows(db, [...days]),
    listBankAccounts(db),
  ]);
  const matches: BankMatch[] = [];
  const candidateResults: (BankResult & { id: string })[] = [];
  // boundaryDay 傳空字串：配對候選由 presentBankTransactions 依 rows 日期
  // 自行補齊（同日對手、退款原始消費、卡費帳單窗口），不假設連續區間。
  const computed = await presentBankTransactions(
    db,
    rows,
    accounts,
    loadPaymentAccountSources(db),
    matches,
    false,
    "",
    candidateResults,
  );
  const results = computed.map((row) => {
    if (!row.classification)
      throw new Error("Missing transaction classification");
    return { ...row, classification: row.classification };
  });
  const ids = new Set([
    ...rows.map((row) => row.id),
    ...candidateResults.map((row) => row.id),
  ]);
  await publishBankResults(
    db,
    revision,
    "",
    [...results, ...candidateResults],
    matches.filter((m) => ids.has(m.id)),
    [...ids],
  );
}

export async function safelyRefreshBankResults(
  db: D1Database,
  options: { debounce?: boolean } = {},
) {
  try {
    await refreshBankResults(db, options);
  } catch {
    console.error("[bank] 無法更新交易計算結果，暫用即時計算");
  }
}

export const WRITE_REFRESH_SETTLE_MS = 3_000;
const latestWriteTickets = new WeakMap<D1Database, number>();

export async function readBankResultRevision(db: D1Database | undefined) {
  if (!db || typeof db.prepare !== "function") return null;
  try {
    return await currentRevision(db);
  } catch {
    return null;
  }
}

/**
 * 後緣版號靜置合併閘門：僅在寫入實際推進 revision 時排入 3 秒靜置，
 * 連續寫入期間後續請求接手最新 ticket／revision，只由最後一次寫入執行一次重算。
 */
export async function refreshBankResultsAfterWrite(
  db: D1Database,
  beforeRevision: number | null,
  options: {
    settleMs?: number;
    wait?: (ms: number) => Promise<void>;
  } = {},
) {
  try {
    const target = await pendingRevisionNumber(db);
    if (
      target === null ||
      (beforeRevision !== null && target <= beforeRevision)
    ) {
      return;
    }
    const ticket = (latestWriteTickets.get(db) ?? 0) + 1;
    latestWriteTickets.set(db, ticket);
    const settleMs = options.settleMs ?? WRITE_REFRESH_SETTLE_MS;
    const wait =
      options.wait ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    await wait(settleMs);
    if (latestWriteTickets.get(db) !== ticket) return;
    const current = await pendingRevisionNumber(db);
    if (current !== target) return;
    await safelyRefreshBankResults(db);
  } catch {
    console.error("[bank] 無法更新交易計算結果，暫用即時計算");
  }
}

type TransactionWithResult = BankTransactionPageRow & {
  storedResult: BankResult | null;
};
function readPublishedResults(rows: TransactionWithResult[]) {
  if (rows.every((row) => row.storedResult)) {
    return rows.map(
      ({ effectiveDate: _date, updatedAt: _updated, storedResult, ...tx }) => ({
        ...normalizeBankTransactionDisplay(tx),
        ...storedResult!,
      }),
    );
  }
  return null;
}

async function presentBankTransactions(
  db: D1Database,
  rows: TransactionWithResult[],
  accounts: BankAccountRows,
  paymentSources: Promise<Settled<PaymentAccountSourceRows>>,
  matches?: BankMatch[],
  complete = false,
  // 增量重算的窗口起點：rows 已含此日（含）之後全部可見交易，
  // 配對候選只需補窗口外的對手，不必把窗口內交易再撈一次。
  boundaryDay = "",
  // Dirty 窗口重算：配對候選（同日對手、卡費競爭者、退款原始消費）的
  // 結果也可能改變，一併回傳發布，不必把候選日全部交易拉進 rows。
  candidateResults?: (BankResult & { id: string })[],
) {
  if (!matches) {
    const stored = readPublishedResults(rows);
    if (stored) return stored;
  }
  const transactions = rows.map(({ storedResult: _result, ...row }) => row);
  const rules = loadClassificationRules(db);
  // Page overrides load beside the transfer candidates; only candidates from
  // outside the page need a further round trip. 全量重算（complete）時整表
  // 讀覆寫與 AI 分類，省去上萬筆 ID 的 json_each 逐筆反查。
  const pageOverrides = complete
    ? settle(listClassificationOverrides(db, null))
    : loadClassificationOverrides(db, transactions);
  const [matching, refundPurchaseCandidates] = await Promise.all([
    loadMatchingContext(
      db,
      transactions,
      accounts,
      paymentSources,
      complete,
      !!matches,
      boundaryDay,
    ),
    complete
      ? []
      : loadRefundPurchaseCandidates(db, transactions, !!matches, boundaryDay),
  ]);
  const transferCandidates = matching.transactions;
  const transactionsById = new Map(
    transferCandidates.map((row) => [row.id, row]),
  );
  for (const row of refundPurchaseCandidates) transactionsById.set(row.id, row);
  const transactionsForClassification = [...transactionsById.values()];
  const pageIds = new Set(transactions.map((row) => row.id));
  const [
    rulesResult,
    pageOverridesResult,
    candidateOverridesResult,
    aiClassificationsResult,
    latestPostedDays,
  ] = await Promise.all([
    rules,
    pageOverrides,
    complete
      ? settle(Promise.resolve([]))
      : loadClassificationOverrides(
          db,
          transactionsForClassification.filter(
            (transaction) => !pageIds.has(transaction.id),
          ),
        ),
    settle(
      listAiClassifications(db, complete ? null : [...transactionsById.keys()]),
    ),
    loadLatestPostedDaysForPendingCards(
      db,
      transactionsForClassification,
      !!matches,
    ),
  ]);
  const syncedDayByAccountId = resolveSyncedDayByAccountId(
    accounts,
    latestPostedDays,
  );
  const stalePendingIds = findStaleCardAuthorizationIds(
    transactionsForClassification,
    syncedDayByAccountId,
  );
  let classificationMap: Map<string, ClassificationResult>;
  let classificationsReady = true;
  try {
    if (!rulesResult.ok) throw rulesResult.error;
    if (!pageOverridesResult.ok) throw pageOverridesResult.error;
    if (!candidateOverridesResult.ok) throw candidateOverridesResult.error;
    classificationMap = classifyTransactions(
      transactionsForClassification.map((transaction) => ({
        id: transaction.id,
        description: transaction.description,
        counterparty: transaction.counterparty,
        sourceId: transaction.sourceId,
        amount: transaction.amount,
        accountType: transaction.accountType,
        effectiveDate:
          getAutomaticTransferDay(transaction) ?? transaction.effectiveDate,
      })),
      [...pageOverridesResult.value, ...candidateOverridesResult.value],
      rulesResult.value,
    );
  } catch (error) {
    if (matches) throw error;
    console.error("[classify] resolveClassifications failed:", error);
    classificationMap = new Map();
    classificationsReady = false;
  }
  // AI results fill in what overrides and rules left unclassified, and replace
  // system rules that keep the money in calculation; an undetermined answer
  // keeps the rule.
  if (classificationsReady && aiClassificationsResult.ok) {
    for (const row of aiClassificationsResult.value) {
      if (!row.categoryId || !row.label) continue;
      if (!isAiClassifiable(classificationMap.get(row.transactionId))) continue;
      classificationMap.set(row.transactionId, {
        categoryId: row.categoryId,
        label: row.label,
        source: "ai",
        ...(row.excludedFromCalculation === 1
          ? { excludedFromCalculation: true }
          : {}),
      });
    }
  } else if (!aiClassificationsResult.ok) {
    if (matches) throw aiClassificationsResult.error;
    console.error(
      "[classify] load AI classifications failed:",
      aiClassificationsResult.error,
    );
  }

  const eligibleTransactions = transferCandidates.filter((transaction) => {
    const classification = classificationMap.get(transaction.id);
    return (
      // An explicit include preference or user classification wins.
      transaction.calculationPreference !== 0 &&
      classification?.source !== "override" &&
      classification?.source !== "user_rule"
    );
  });
  // A user rule that excludes one side from calculation (e.g. an own-account
  // transfer category) may still serve as the pairing counterpart, so the other
  // side is recognized as a transfer between own accounts. The rule-matched side
  // keeps its own classification.
  const transferPairingTransactions = transferCandidates.filter(
    (transaction) => {
      const classification = classificationMap.get(transaction.id);
      return (
        transaction.calculationPreference !== 0 &&
        (classification?.source === "user_rule"
          ? classification.excludedFromCalculation === true
          : classification?.source !== "override")
      );
    },
  );
  const transfers = classificationsReady
    ? findAutomaticTransferPairs(transferPairingTransactions)
    : [];
  const offsets = classificationsReady
    ? findAutomaticCreditOffsetPairs(eligibleTransactions)
    : [];
  const automaticTransferIds = new Set(
    transfers
      .flat()
      .filter((id) => classificationMap.get(id)?.source !== "user_rule"),
  );
  const automaticCreditOffsetIds = new Set(offsets.flat());
  for (const [id, peer] of transfers)
    matches?.push({ id, peer, type: "transfer" });
  for (const [id, peer] of offsets)
    matches?.push({ id, peer, type: "credit_offset" });
  if (classificationsReady) {
    const maskedTransferIds = findOwnAccountMaskedTransferIds(
      eligibleTransactions,
      accounts,
    );
    for (const id of maskedTransferIds) {
      if (!classificationMap.get(id)?.excludedFromCalculation)
        automaticTransferIds.add(id);
    }

    if (matching.receipts.length || matching.bills.length) {
      const payments = new Map<string, BankMatch>();
      const matched = findAutomaticCardPaymentTransactionIds({
        onMatch: (id, target) => {
          if (!payments.has(id))
            payments.set(id, { id, type: "card_payment", ...target });
        },
        depositOutflows: eligibleTransactions.filter(
          (tx) =>
            !automaticTransferIds.has(tx.id) &&
            !maskedTransferIds.has(tx.id) &&
            !automaticCreditOffsetIds.has(tx.id),
        ),
        cardPaymentReceipts: matching.receipts,
        bills: matching.bills,
        paymentAccountByCardId: matching.paymentAccountByCardId,
      });
      matches?.push(...payments.values());
      for (const id of matched) automaticTransferIds.add(id);
    }
  }
  const calculatedTransactions = transactionsForClassification.filter(
    (transaction) =>
      !resolveCalculationExclusion({
        ...transaction,
        stalePending: stalePendingIds.has(transaction.id),
        classificationExcludedFromCalculation: classificationMap.get(
          transaction.id,
        )?.excludedFromCalculation,
      }),
  );
  const refundPurchaseIds = classificationsReady
    ? matchRefundsToPurchases(transactions, calculatedTransactions)
    : new Map<string, string>();
  for (const [id, peer] of refundPurchaseIds)
    matches?.push({ id, peer, type: "refund" });
  // Month ranges hold both sides of a same-day pair, so no extra lookup is needed.
  const sameDayRefundOffsetIds = classificationsReady
    ? findSameDayRefundOffsetTransactionIds(
        calculatedTransactions.filter((transaction) => {
          const classification = classificationMap.get(transaction.id);
          return (
            // An explicit include preference or user classification wins.
            transaction.calculationPreference !== 0 &&
            classification?.source !== "override" &&
            classification?.source !== "user_rule"
          );
        }),
        (id, peer) => matches?.push({ id, peer, type: "refund_offset" }),
      )
    : new Set<string>();

  // A refund takes its purchase's category, also over an AI guess. A rule or
  // manual category still wins, and only counts as a refund when it agrees
  // with the purchase.
  const refundClassification = (
    transactionId: string,
  ): ClassificationResult | undefined => {
    const purchaseId = refundPurchaseIds.get(transactionId);
    const own = classificationMap.get(transactionId);
    const purchase = purchaseId ? classificationMap.get(purchaseId) : undefined;
    if (!own || !purchase) return own;
    if (own.source === "fallback" || own.source === "ai")
      return {
        categoryId: purchase.categoryId,
        label: purchase.label,
        source: "auto_refund",
        refund: true,
      };
    return own.categoryId === purchase.categoryId
      ? { ...own, refund: true }
      : own;
  };

  const refundOrOffsetClassification = (transactionId: string) => {
    const classification = refundClassification(transactionId);
    return classification && sameDayRefundOffsetIds.has(transactionId)
      ? { ...classification, excludedFromCalculation: true }
      : classification;
  };

  const buildRow = (input: BankTransactionPageRow) => {
    const {
      effectiveDate: _effectiveDate,
      updatedAt: _updatedAt,
      ...transaction
    } = input;
    const classification = automaticCreditOffsetIds.has(transaction.id)
      ? {
          categoryId: "fee",
          label: "手續費",
          source: "auto_offset" as const,
          excludedFromCalculation: true,
        }
      : automaticTransferIds.has(transaction.id)
        ? {
            categoryId: "transfer",
            label: "轉帳",
            source: "auto_transfer" as const,
            excludedFromCalculation: true,
          }
        : refundOrOffsetClassification(transaction.id);
    const stalePending = stalePendingIds.has(transaction.id);
    return {
      ...normalizeBankTransactionDisplay(transaction),
      ...(stalePending ? { stalePending: true } : {}),
      excludedFromCalculation: resolveCalculationExclusion({
        transferPeerId: transaction.transferPeerId,
        accountType: transaction.accountType,
        amount: transaction.amount,
        description: transaction.description,
        counterparty: transaction.counterparty,
        calculationPreference: transaction.calculationPreference,
        classificationExcludedFromCalculation:
          classification?.excludedFromCalculation,
        stalePending,
      }),
      classification,
      stalePending,
    };
  };
  if (candidateResults) {
    const rowIds = new Set(transactions.map((tx) => tx.id));
    for (const tx of transactionsForClassification) {
      if (rowIds.has(tx.id)) continue;
      const built = buildRow(tx);
      if (!built.classification) continue;
      candidateResults.push({
        id: tx.id,
        classification: built.classification,
        excludedFromCalculation: built.excludedFromCalculation,
        stalePending: built.stalePending,
      });
    }
  }
  return transactions.map((tx) => {
    const { stalePending, ...row } = buildRow(tx);
    return {
      ...row,
      ...(stalePending ? { stalePending: true as const } : {}),
    } as typeof row & { stalePending?: boolean };
  });
}

/** 所有同日互轉與卡費候選共用一次交易查詢，包含頁外扣款的同日對手。 */
async function loadMatchingContext(
  db: D1Database,
  transactions: BankTransactionPageRow[],
  accounts: BankAccountRows,
  paymentSources: Promise<Settled<PaymentAccountSourceRows>>,
  complete: boolean,
  strict: boolean,
  boundaryDay = "",
) {
  const paymentAccountByCardId = new Map<string, string | null>();
  const days = new Set<string>();
  const outflowDays = new Set<string>();
  const payerIds = new Set<string>();
  const hasCards = accounts.some((row) => row.accountType === "credit");
  for (const tx of transactions) {
    const day = getAutomaticTransferDay(tx);
    if (!day || !Number.isFinite(Date.parse(day))) continue;
    days.add(day);
    if (
      hasCards &&
      tx.status === "posted" &&
      tx.amount < 0 &&
      isDepositAccountType(tx.accountType)
    ) {
      outflowDays.add(day);
      payerIds.add(tx.accountId);
    }
  }
  let bills: CardPaymentBill[] = [];
  if (outflowDays.size) {
    const sources = await paymentSources;
    if (strict && !sources.ok) throw sources.error;
    if (sources.ok) {
      const resolved = resolvePaymentAccounts(accounts, sources.value);
      for (const card of accounts) {
        if (card.accountType === "credit")
          paymentAccountByCardId.set(
            card.id,
            resolved.get(card.id)?.paymentAccountId ?? null,
          );
      }
    }
    const cardIds = [...paymentAccountByCardId]
      .filter(([, payer]) => payer !== null && payerIds.has(payer))
      .map(([id]) => id);
    try {
      bills = await listCreditCardBillsForMatching(db, cardIds);
    } catch (error) {
      if (strict) throw error;
      console.error("[card-payment] load bills failed:", error);
    }

    if (complete)
      return {
        transactions,
        bills,
        paymentAccountByCardId,
        receipts: transactions.filter(
          (tx) =>
            tx.calculationPreference !== 0 && isCardPaymentReceivedText(tx),
        ),
      };
    // 扣款 → 入帳 → 競爭扣款，雙向唯一只需查這兩步，不會沿配對鏈重分配。
    const span = CARD_PAYMENT_POST_LAG_DAYS + CARD_PAYMENT_EARLY_RECEIPT_DAYS;
    for (const day of outflowDays) {
      for (let offset = -span; offset <= span; offset++)
        days.add(shiftDay(day, offset));
    }
    // 入帳歸屬需要相鄰帳期；只有覆蓋本次扣款日的帳單需要載入窗口內交易。
    const visibleDays = [...outflowDays];
    for (const bill of bills) {
      if (!visibleDays.some((day) => day >= bill.from && day <= bill.to))
        continue;
      const to = shiftDay(bill.to, CARD_PAYMENT_POST_LAG_DAYS);
      for (
        let day = shiftDay(bill.from, -CARD_PAYMENT_EARLY_RECEIPT_DAYS);
        day <= to;
        day = shiftDay(day, 1)
      )
        days.add(day);
    }
  }

  try {
    // 增量窗口內的候選已在 transactions 裡，只撈邊界外的對手日。
    const candidateDays = boundaryDay
      ? [...days].filter((day) => day < boundaryDay)
      : [...days];
    const candidates = complete
      ? []
      : await listBankTransactionsForTransferMatching(db, candidateDays);
    const byId = new Map(transactions.map((tx) => [tx.id, tx]));
    for (const tx of candidates) {
      const day = getAutomaticTransferDay(tx);
      if (day && days.has(day)) byId.set(tx.id, tx);
    }
    const rows = [...byId.values()];
    return {
      transactions: rows,
      bills,
      paymentAccountByCardId,
      receipts: outflowDays.size
        ? rows.filter(
            (tx) =>
              tx.calculationPreference !== 0 && isCardPaymentReceivedText(tx),
          )
        : [],
    };
  } catch (error) {
    if (strict) throw error;
    console.error("[transfer] load matching transactions failed:", error);
    return { transactions, bills: [], receipts: [], paymentAccountByCardId };
  }
}

/** Loads earlier card purchases that refunds on the page may return. */
async function loadRefundPurchaseCandidates(
  db: D1Database,
  transactions: BankTransactionPageRow[],
  strict: boolean,
  boundaryDay = "",
) {
  const refunds = transactions.filter(isRefundCandidate);
  const fullRange = refundOriginalDayRange(refunds);
  if (!fullRange) return [];
  // 增量窗口內的原始消費已在 transactions 裡，只補邊界外的。
  const range = boundaryDay
    ? { from: fullRange.from, to: shiftDay(boundaryDay, -1) }
    : fullRange;
  if (range.from > range.to) return [];
  try {
    return await listBankTransactionsForRefundMatching(
      db,
      [...new Set(refunds.map((refund) => refund.accountId))],
      range,
    );
  } catch (error) {
    if (strict) throw error;
    console.error("[refund] load refund candidates failed:", error);
    return [];
  }
}

/** Loads latest posted dates for card accounts with pending authorizations across page and out-of-page candidates. */
async function loadLatestPostedDaysForPendingCards(
  db: D1Database,
  transactions: BankTransactionPageRow[],
  strict: boolean,
) {
  const pendingAccountIds = [
    ...new Set(
      transactions.filter(isCardAuthorizationPending).map((tx) => tx.accountId),
    ),
  ];
  if (pendingAccountIds.length === 0) return new Map<string, string>();
  try {
    return await listLatestPostedDaysByAccountIds(db, pendingAccountIds);
  } catch (error) {
    if (strict) throw error;
    console.error("[stale-auth] load latest posted days failed:", error);
    return new Map<string, string>();
  }
}

export async function getCreditCardBillPage(
  db: D1Database,
  limit: number,
  cursor?: CreditCardBillPageCursor,
) {
  const rows = await listCreditCardBills(db, limit + 1, cursor);
  const hasMore = rows.length > limit;
  const bills = rows.slice(0, limit);
  return { hasMore, bills, last: bills.at(-1) };
}

export async function getCreditCardBillsRange(
  db: D1Database,
  range: MonthDateRange,
) {
  return listCreditCardBillsInRange(db, range);
}
