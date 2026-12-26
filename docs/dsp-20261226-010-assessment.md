# DSP-20261226-010 Segment 1：D1 讀取最佳化評估與上游 PR #540 比對報告

- **評估分支**：`agy/dsp-20261226-010-d1-opt`（基於 `main` `7980a409`）
- **上游參照**：`TedLin1993/all-set-tw` PR #540（`b583d7b0`、`e366f5f9`、`41cb7685`，合併 commit `6693a9ea`）
- **範圍**：純程式碼與查詢計畫評估（Segment 1），不修改生產程式碼、不推送、不部署。

---

## 一、基準資料量假設與評估總覽

為統一量化 D1 `rows_read`（SQLite B-tree 每走訪一筆索引或主表列皆計入讀取），本報告以 **8 年（96 個月）個人帳務歷史**為估算基準：

| 資料表                            | 8 年基準列數 | 分布假設                                       |
| --------------------------------- | -----------: | ---------------------------------------------- |
| `bank_transactions`               |     `12,000` | 平均約 `125` 筆／月、`~4.1` 筆／日             |
| `bank_transaction_results`        |     `12,000` | 與可見銀行／信用卡交易 1:1                     |
| `bank_accounts`                   |         `15` | 存款帳戶約 `10` 個、信用卡／貸款約 `5` 個      |
| `bank_transaction_preferences`    |      `1,200` | 約 10% 交易含備註或手動計算排除設定            |
| `bank_transaction_matches`        |      `1,000` | 互轉、卡費、退款與沖銷配對紀錄                 |
| `credit_card_bills`               |        `480` | 5 張信用卡 × 96 個帳期                         |
| `invoices`                        |      `8,000` | 平均約 `83` 張／月                             |
| `invoice_transaction_preferences` |      `2,400` | 約 30% 發票曾建立 `linked`／`separate` 決定    |
| `investment_transactions`         |      `1,200` | 集保與券商歷史買賣明細（平均約 `12.5` 筆／月） |

### 總覽結論表

| 項目                                             | 狀態判定                                                                                                                                                                                                          | 目前每次呼叫讀取估計（12k／8 年）                                                                                                                | 建議修法摘要                                                                                                                                                                                                            | 風險                  | 預期節省                                                                        |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------- |
| **(a) 增量／區間讀取搭配 `ORDER BY` 全表掃描**   | **確認存在**（發生於增量 `refreshBankResults` 的 `listVisibleTransactions` 及無 `ANALYZE` 下的 `resultStartDay`；雙邊閉區間查詢則未全掃）                                                                         | 單次增量 refresh 約 **`39,000–87,000` 列**（視 `sqlite_stat1` 是否存在）                                                                         | 移除 `listVisibleTransactions`／`listVisibleTransactionsOnDays` 多餘 `.orderBy(...)`；`resultStartDay` 加 `INDEXED BY idx_bank_results_pending`；選配 `bank_transaction_results(classification_rule_id)` partial index  | **低（Low）**         | 降至 `~1,200–2,000` 列／次，**節省約 `95%–98%`**（省 `37k–85k` 列／次）         |
| **(b) `analyze_activity` 單月查詢仍全表掃描**    | **部分確認／精確拆解**（已發布態下**不會**全掃 12k `bank_transactions`，但因漏傳 `range` **必全掃 8 年 `invoice_transaction_preferences`** 並逐筆反查 `bank_transactions`，且無條件讀 `investment_transactions`） | 單月查詢（已發布態）約 **`5,800–8,900` 列**（其中 `4,800–7,200` 列來自發票配對偏好全掃）                                                         | `getActivityItemsInRange` 將 `range` 下推至 `listInvoiceTransactionPreferences(db, range)`；`!input.query` 時略過 `getInvestmentTransactionsRange`；純銀行／卡別且不依商家分組或搜尋時略過發票查詢                      | **低（Low）**         | 單月查詢降至 `~800–1,400` 列／次，**節省約 `80%–86%`**（省 `4.7k–7.5k` 列／次） |
| **(c) API 寫入路徑無 debounce 立即觸發 refresh** | **確認存在**（全域 `api.use("*")` 對所有非 GET 寫入立即 `waitUntil(safelyRefreshBankResults)`；Queue 非預設批次如 AI 分段分類亦逐段重算）                                                                         | 連續 `N` 次寫入放大 `N` 倍：單筆覆寫 `~400–1,200` 列 × `N`；**規則編輯／重排 `~25,000–37,000` 列 × `N`**；扣款帳戶／手動交易 `~39,000+` 列 × `N` | 採用 **3 秒後緣靜置合併閘門（Trailing-Edge Revision-Settle Gate）**＋限縮於實際推進 `revision` 的寫入＋AI 分類佇列 `aiScanContinues` 延後重算（**切勿**套用 10 分鐘前緣跳過，否則配合 12h Cron 會卡住 12 小時未發布態） | **低至中（Low–Med）** | 連續 `N` 次寫入合併為 `1` 次，**批次操作節省 `(N-1)/N`（約 `80%–90%`）**        |
| **上游 PR #540 比對**                            | **保留我方 `0095`/`0096` 核心架構，選擇性擷取局部優點**                                                                                                                                                           | 上游規則變更與帳單異動仍 100% 全量重算，單筆分類窗口寬達 108 天                                                                                  | 嚴禁合併上游 `0093`；選擇性納入 `INDEXED BY`、全量 `null` 整表讀覆寫／AI、3 秒寫入靜置與 `aiScanContinues`、`pendingRevision` 單一 SQL，並修補我方 `dirty_from` 與 `dirtyDays`/`dirtyRuleIds` 並存邊界                  | **低（Low）**         | 兼具我方規則／帳單增量優勢與上游固定開銷削減                                    |

---

## 二、任務一：三項 D1 讀取最佳化候選詳細評估

### 候選 (a)：增量／區間讀取使用 `ORDER BY`（及 `MIN()` 索引陷阱）導致全表掃描

#### 1. 現況確認與精確位置

**判定：確認存在（Confirmed）**。經載入本專案 `0001`–`0096` 全部遷移並以 SQLite 3.53 實測 `EXPLAIN QUERY PLAN`（涵蓋無 `ANALYZE` 與有 `ANALYZE` 兩種狀態），問題集中於**銀行結果增量重算路徑**的兩處查詢；至於一般 API 月份雙邊閉區間讀取則已正確走交易日索引，兩者須明確區分：

1. **核心全掃點 1：`listVisibleTransactions(db, start)` 的單邊區間 ＋ `ORDER BY`**
   - **檔案與行號**：`apps/worker/src/features/bank/repository.ts:223-233`（由 `refreshBankResults` 於 `apps/worker/src/features/bank/service.ts:281` 呼叫；基礎查詢定義於 `bankTransactionQuery` `apps/worker/src/features/bank/repository.ts:127-166`）。
   - **查詢形狀**：
     ```sql
     SELECT txn.id, txn.connector_id, ..., preference.excluded_from_calculation, preference.note, NULL AS storedResult
     FROM bank_transactions txn
     INNER JOIN bank_accounts account ON account.id = txn.account_id
     LEFT JOIN bank_transaction_preferences preference ON preference.transaction_id = txn.id
     WHERE account.canonical_account_id IS NULL
       AND (txn.status <> 'pending' OR txn.matched_transaction_id IS NULL)
       AND (CASE WHEN length(txn.authorized_at) > 10
              THEN COALESCE(date(txn.authorized_at, '+8 hours'), substr(txn.authorized_at, 1, 10))
              ELSE substr(COALESCE(txn.authorized_at, txn.posted_date), 1, 10) END) >= ?
     ORDER BY txn.effective_date DESC, txn.updated_at DESC, txn.id DESC;
     ```
   - **全掃成因（`EXPLAIN QUERY PLAN` 實證）**：
     - `bank_transactions` 上同時存在交易日運算式索引 `idx_bank_transactions_transaction_day`（`apps/worker/migrations/0040_bank_transaction_day_index.sql:3`）與分頁排序索引 `idx_bank_transactions_effective_updated (effective_date DESC, updated_at DESC, id DESC)`（`apps/worker/migrations/0012_sync_staging_and_query_indexes.sql:19`）。
     - 由於 `bankTransactionDay`（優先取 `authorized_at` 換算台北日）與虛擬欄位 `effective_date`（`COALESCE(posted_date, authorized_at, '')`）定義不同，走 `idx_bank_transactions_transaction_day` 無法直接滿足 `ORDER BY`，必須額外付出 `USE TEMP B-TREE FOR ORDER BY` 排序成本。
     - 當 `WHERE` 僅有**單邊開放下界** `(<bankTransactionDay>) >= ?` 時，SQLite 成本估算器為了省去排序（或高估單邊不等式選擇率），直接放棄 `idx_bank_transactions_transaction_day`：
       - **未執行 `ANALYZE` 時**：`SCAN txn USING INDEX idx_bank_transactions_effective_updated` → **全掃 12,000 筆索引＋主表列**，並逐筆對 `bank_accounts` 與 `bank_transaction_preferences` 做主鍵查找。
       - **已執行 `ANALYZE` 時**：`SCAN account` → `SEARCH txn USING INDEX idx_bank_transactions_account_posted_date (account_id=?)` ＋ `USE TEMP B-TREE FOR ORDER BY` → **依然逐一掃過所有有效帳戶底下的全部 12,000 筆歷史交易**。
     - 事實上，`listVisibleTransactions` 僅供 `refreshBankResults` 計算並寫入 `bank_transaction_results`／`bank_transaction_matches`，下游互轉（`apps/worker/src/features/bank/transfer-matching.ts:353,420`）與退款配對（`apps/worker/src/features/bank/refund-matching.ts:203,206`）皆在記憶體內自行排序，完全不依賴 SQL 回傳順序。同理，`listVisibleTransactionsOnDays`（`apps/worker/src/features/bank/repository.ts:236-250`）雖走 `IN json_each` 索引而未全掃，其 `.orderBy(...)` 亦屬多餘的暫存排序。

2. **核心全掃點 2：`resultStartDay(db, start, span)` 的 `MIN(<expr>)` 索引誤選**
   - **檔案與行號**：`apps/worker/src/features/bank/result-repository.ts:46-77`（未入帳授權子查詢位於第 `68-73` 行）。
   - **查詢形狀**：
     ```sql
     SELECT min(CASE WHEN length(txn.authorized_at) > 10 ... END)
     FROM bank_transactions txn
     JOIN bank_accounts acct ON acct.id = txn.account_id
     LEFT JOIN bank_transaction_results res ON res.transaction_id = txn.id
     WHERE txn.status = 'pending' AND txn.matched_transaction_id IS NULL
       AND acct.account_type = 'credit' AND coalesce(res.stale_pending, 0) = 0;
     ```
   - **全掃成因**：在缺乏 `sqlite_stat1` 統計資訊時，SQLite 的 `MIN()` 最佳化（行為等同 `ORDER BY <bankTransactionDay> ASC LIMIT 1`）會選用 `SEARCH txn USING INDEX idx_bank_transactions_transaction_day`，從 8 年前第一筆歷史交易開始由舊到新逐筆掃描並 JOIN `bank_accounts` 與 `bank_transaction_results`，完全忽略 `0090_bank_transaction_results.sql:35` 的 `idx_bank_results_pending` 與 `0091_refresh_debounce_and_pending_index.sql:6` 的 `idx_bank_transactions_pending_unmatched` 兩個 partial index。當目前無未過期的信用卡 `pending` 交易（最常見常態）時，會從頭到尾掃完 12,000 筆交易才回傳 `NULL`。

3. **其餘帶 `ORDER BY` 之區間讀取盤點（釐清未全掃項目與次要缺口）**
   - `listBankTransactions(db, limit, cursor, range)`（`apps/worker/src/features/bank/repository.ts:340-361`）與 `listBankTransactionsInRange(db, range, days)`（`apps/worker/src/features/bank/repository.ts:363-382`）：未帶 `range` 時直接順掃 `idx_bank_transactions_effective_updated` 並於 `LIMIT` 停止；帶 `range` 時因同時具備雙邊界 `>= range.from AND < range.to`，SQLite 實測（無論 1 個月或 12 個月、有無 `ANALYZE`）皆走 `SEARCH txn USING INDEX idx_bank_transactions_transaction_day (<expr>>? AND <expr><?)` 後僅對該區間結果做暫存 B-tree 排序，**不會全掃 12,000 筆主表**。
   - `listInvoicesInRange`（`apps/worker/src/features/invoices/repository.ts:80-102`）與 `listInvestmentTransactionsInRange`（`apps/worker/src/features/investments/repository.ts:130-154`）：分別命中 `idx_invoices_page` 與 `idx_investment_transactions_effective_updated`，亦無全表掃描。
   - **次要索引缺口**：規則變更時 `listRuleResultDays`（`apps/worker/src/features/bank/repository.ts:327-338`）查詢 `WHERE res.classification_rule_id IN (...)`，因 `bank_transaction_results` 無 `classification_rule_id` 索引而全掃 `12,000` 列結果表；即時計算遇信用卡 `pending` 時，`listLatestPostedDaysByAccountIds`（`apps/worker/src/features/bank/repository.ts:438-463`）會掃描該信用卡帳戶全部歷史交易。

#### 2. 每次呼叫讀取列數估算（~12k 交易／8 年歷史）

以日常單一來源同步後觸發增量 `refreshBankResults`（例如新交易落在今日，回推帳單與卡費窗口約 30–45 天、實際僅需重算約 `125–180` 筆交易）為例：

- `listVisibleTransactions(db, start)`：`12,000`（索引）+ `12,000`（`bank_transactions` 主表）+ `12,000`（`bank_accounts` PK）+ `~1,200`（`bank_transaction_preferences` 命中列）≈ **`~37,200` 列**。
- `resultStartDay(db, start, span)`：無 `ANALYZE` 時 `12,000`（索引）+ `12,000`（主表）+ `12,000`（`acct` PK）+ `12,000`（`res` PK）≈ **`~48,000` 列**（有 `ANALYZE` 時走 partial index 約 `10` 列，另加 `credit_card_bills` 掃描 `~480` 列）。
- 配對候選與 `publishBankResults`（含 `bank_transaction_matches` 掃描 `~1,000` 列）：約 `~1,500–2,500` 列。
- **目前每次增量 refresh 總讀取量**：**約 `39,000–87,000` 列**（增量重算實際付出的讀取成本與全量重算幾乎相同）。

#### 3. 具體修正方案、風險與預期節省

1. **移除無需排序查詢的 `.orderBy(...)`**：刪除 `listVisibleTransactions`（`apps/worker/src/features/bank/repository.ts:231`）與 `listVisibleTransactionsOnDays`（`apps/worker/src/features/bank/repository.ts:248`）的 `.orderBy(desc(txn.effectiveDate), desc(txn.updatedAt), desc(txn.id))`。實測移除後，不論有無 `ANALYZE`，SQLite 一律改走 `SEARCH txn USING INDEX idx_bank_transactions_transaction_day (<expr>>?)`。
2. **固定 `resultStartDay` 使用待入帳 partial index**：於 `apps/worker/src/features/bank/result-repository.ts:68` 將 `FROM bank_transactions txn` 改為 `FROM bank_transactions txn INDEXED BY idx_bank_results_pending`（同時**完整保留**本分支 `JOIN bank_accounts ... LEFT JOIN bank_transaction_results ... AND coalesce(res.stale_pending, 0) = 0` 條件）。
3. **（選配索引）補齊規則結果索引**：新增遷移建立 `CREATE INDEX IF NOT EXISTS idx_bank_transaction_results_rule ON bank_transaction_results(classification_rule_id) WHERE classification_rule_id IS NOT NULL`，使規則變更時的 `listRuleResultDays` 免掃 `12,000` 列 `bank_transaction_results`。

- **風險評級**：**低（Low）** — `bank_transaction_results` 與 `bank_transaction_matches` 皆以主鍵批次寫入，所有配對邏輯內部均獨立排序，不依賴 SQL 輸出順序；`idx_bank_results_pending` 自 migration `0090` 起即存在且 `WHERE` 條件完全吻合。
- **預期節省**：30 天增量窗口的 `refreshBankResults` 每次讀取降至 **`~1,200–2,000` 列**，**每次呼叫節省約 `37,000–85,000` 列（降幅 `95%–98%`）**。

---

### 候選 (b)：`analyze_activity`（MCP 活動統計）單月查詢全表掃描

#### 1. 現況確認與精確位置

**判定：部分確認／精確拆解（Confirmed on `invoice_transaction_preferences` full-scan & unpruned multi-source reads; Refuted on `bank_transactions` 12k full-scan when published）**。

追蹤 `analyze_activity` 呼叫鏈（`apps/worker/src/features/mcp/route.ts:132-141` → `analyzeActivities` `apps/worker/src/features/mcp/analysis.ts:151-273` → `getActivityItemsInRange` `apps/worker/src/features/activity/service.ts:68-105`）：

1. **已驗證未全掃的部分（常態 `published = revision` 下不會全掃 `bank_transactions` 與 `invoices`）**：
   - `analyzeActivities`（`apps/worker/src/features/mcp/analysis.ts:164-169`）將輸入 `[from, to]` 轉為半開區間 `range = { from, to: to + 1 day }` 傳入 `getActivityItemsInRange(db, range)`。
   - `getBankRange(db, range)` 呼叫 `listBankTransactionsInRange`（`apps/worker/src/features/bank/repository.ts:363-382`），走 `idx_bank_transactions_transaction_day` 雙邊界範圍搜尋；`getInvoicesRange(db, range)` 呼叫 `listInvoicesInRange`（`apps/worker/src/features/invoices/repository.ts:80-102`），透過 `invoiceDayInRange`（第 `16-23` 行）走 `idx_invoices_page` 範圍搜尋。單月查詢僅讀取當月交易與當月發票，**不會全掃 12,000 筆 `bank_transactions` 或 8,000 筆 `invoices`**。

2. **確認全表掃描的部分：`listInvoiceTransactionPreferences(db)` 漏傳 `range`**
   - **檔案與行號**：`apps/worker/src/features/activity/service.ts:76` 呼叫 `listInvoiceTransactionPreferences(db)`（定義於 `apps/worker/src/features/activity/repository.ts:80-137`）。
   - **查詢形狀（目前未帶 `range` 時實際執行的 SQL）**：
     ```sql
     SELECT invoice_id, transaction_id, decision, created_at, updated_at
     FROM invoice_transaction_preferences
     WHERE NOT EXISTS (
       SELECT id FROM bank_transactions bank_tx
       WHERE bank_tx.id = invoice_transaction_preferences.transaction_id
         AND bank_tx.status = 'pending'
         AND bank_tx.matched_transaction_id IS NOT NULL
     )
     ORDER BY updated_at DESC, invoice_id ASC;
     ```
   - **全掃成因**：`listInvoiceTransactionPreferences(db, range?)` 在 `apps/worker/src/features/activity/repository.ts:100-115` 其實**已經實作了 `range` 下推過濾**（查詢發票日落在 `[range.from - 45 天, range.to + 14 天]` 內的偏好，且前端 API `apps/worker/src/features/activity/route.ts:265` 與 AI 分類 `apps/worker/src/features/classification/ai-service.ts:289` 皆有傳入 `range`）。唯獨 `getActivityItemsInRange`（`activity/service.ts:76`，同時被 MCP `analyze_activity` 與 `mcp/service.ts:231` `loadCashFlowMonths` 共用）漏傳了 `range`！
   - 結果即使只查 **1 個月**（甚至 1 天），D1 每次都會 `SCAN invoice_transaction_preferences USING INDEX idx_invoice_transaction_preferences_updated_at` **全表掃描 8 年所有發票配對紀錄**，並對每一筆紀錄執行相關子查詢以主鍵探測 `bank_transactions`！

3. **確認冗餘跨表查詢與未發布態放大**：
   - **無條件讀取 `investment_transactions`**：`getActivityItemsInRange`（`apps/worker/src/features/activity/service.ts:75`）一律呼叫 `getInvestmentTransactionsRange(db, range)`。然而 `analyze_activity` 強制 `flow: z.enum(["income", "expense"])`（`apps/worker/src/features/mcp/analysis.ts:74`），而 `activityCashFlow`（`shared/activity/flow.ts:9-23`）對 `source === "investment"` 一律回傳 `null`；證券成交在 `analyze_activity` 中唯一的間接作用是在 `buildActivityItems`（`shared/activity/items.ts:78-140`）配對交割款以附加股票名稱至 `subtitle`/`searchText`。當未指定 `input.query` 時，查詢 `investment_transactions` 完全多餘（且在 `ANALYZE` 後若當月有集保 `113`/`123` 買賣，`supersededTdccTradeSql` `apps/worker/src/db/investment-transactions.ts:19-36` 會掃描全部 `connector_id = 'sinotrade'` 的歷史成交列）。
   - **`source` 篩選未下推**：當 `input.source` 為 `"bank"`｜`"card"`｜`"manual"` 且無 `input.query`、亦未以 `"merchant"` 分組時，發票配對不會改變銀行交易的金額、幣別、日期、排除狀態或分類，卻仍無條件讀取發票與發票配對表。（註：反之當 `input.source === "invoice"` 時**仍須讀取同區間銀行／信用卡交易**，否則已配對刷卡的發票會被誤判為獨立發票而重複計入支出）。
   - **未發布態（`published <> revision`）退回即時計算的掃描**：若呼叫時恰逢寫入後尚未完成重算，`getBankRange` 會退回即時執行 `presentBankTransactions`，進而觸發無日期限制的 `listCreditCardBillsForMatching`（`apps/worker/src/features/bank/repository.ts:466-496`，全掃 `~480` 筆帳單），且若該月含信用卡 `pending` 交易更會觸發 `listLatestPostedDaysByAccountIds`（`bank/repository.ts:438-463`）掃描該卡 8 年全部歷史交易。

#### 2. 每次呼叫讀取列數估算（~12k 交易／8 年歷史，單月查詢）

- `listInvoiceTransactionPreferences(db)`（漏傳 `range` 全掃）：`2,400`（索引）+ `2,400`（偏好主表）+ `~2,400`（`bank_transactions` 相關子查詢 PK 探測）≈ **`~4,800–7,200` 列**。
- `getBankRange(db, range)`（已發布態，單月 `~125` 筆交易）：`~125` 筆交易索引與主表 + `account`／`preference`／`bank_transaction_results`／`classification_categories` 主鍵查找 + 帳戶快照 ≈ **`~750–900` 列**（若處於未發布態且有信用卡 `pending`，額外暴增 `~3,000–6,000` 列）。
- `getInvoicesRange(db, range)`（單月 `~83` 張發票）：約 **`~170` 列**。
- `getInvestmentTransactionsRange(db, range)`（單月 `~13` 筆成交，含集保／永豐去重子查詢）：約 **`~50–600` 列**。
- **目前單月 `analyze_activity` 總讀取量**：**約 `5,800–8,900` 列／次**（逾 80% 浪費在 `invoice_transaction_preferences` 全表掃描）。

#### 3. 具體修正方案（`WHERE` Pushdown）、風險與預期節省

1. **下推 `range` 至發票配對偏好查詢（必做）**：將 `apps/worker/src/features/activity/service.ts:76` 的 `listInvoiceTransactionPreferences(db)` 改為 `listInvoiceTransactionPreferences(db, range)`。
   - **正確性證明**：`linkInvoiceToTransaction`（`activity/service.ts:127`）透過 `isManualInvoiceMatchCandidate` 限制手動配對的交易日必落在發票日 `[-14 天, +45 天]` 內（`MANUAL_INVOICE_MATCH_MAX_EARLY_DAYS = 14`、`MANUAL_INVOICE_MATCH_MAX_DAYS = 45`）。因此任何一端落在 `[range.from, range.to)` 內的跨月配對，其發票日必落在 `[range.from - 45 天, range.to + 14 天]` 內，與 `activity/repository.ts:106-112` 的子查詢範圍完全吻合，`loadLinkedCounterparts` 不會遺漏任何跨月配對。
2. **依 `query` 與 `source` 剪枝不必要資料表查詢**：擴充 `getActivityItemsInRange(db, range, options?: { includeTrades?: boolean; includeInvoices?: boolean })`：
   - 在 `analyzeActivities`（`apps/worker/src/features/mcp/analysis.ts:168`）當 `!input.query` 時傳入 `includeTrades: false`，直接略過 `getInvestmentTransactionsRange`。
   - 當 `input.source` 為 `"bank"`｜`"card"`｜`"manual"` 且 `!input.query` 且 `!groupBy.includes("merchant")` 時傳入 `includeInvoices: false`，一併略過 `getInvoicesRange`、`listInvoiceTransactionPreferences` 與 `listInvoiceMatchingRules`。
   - 保留 `@taiwan-fin-hub/shared` 在記憶體內的活動配對與匯率聚合邏輯（不改寫為巨型 SQL `GROUP BY`，以免破壞玉山授權生命週期去重、發票規則唯一性配對與外幣缺匯率提示的一致性）。

- **風險評級**：**低（Low）** — `listInvoiceTransactionPreferences(db, range)` 已於前端活動頁與 AI 分類長期運行，邊界條件完整涵蓋跨月手動配對。
- **預期節省**：單月 `analyze_activity` 每次呼叫讀取量由 `~5,800–8,900` 列降至 **`~800–1,400` 列**，**每次呼叫節省約 `4,700–7,500` 列（降幅 `80%–86%`）**，且同步降低 MCP `getCashFlow` 的讀取量。

---

### 候選 (c)：API 寫入路徑無 debounce 直接觸發重算

#### 1. 現況確認與精確位置

**判定：確認存在（Confirmed）**。

- **API 全域寫入攔截器**：`apps/worker/src/index.ts:47-63`
  ```ts
  api.use("*", async (c, next) => {
    await next();
    if (
      c.res.status >= 400 ||
      ["GET", "HEAD", "OPTIONS"].includes(c.req.method) ||
      isDemoMode(c.env)
    ) {
      return;
    }
    ...
    executionCtx?.waitUntil(safelyRefreshBankResults(c.env.DB));
  });
  ```
- **重算防抖實作位置**：`apps/worker/src/features/bank/service.ts:227-243`（`REFRESH_DEBOUNCE_MS = 10 * 60 * 1000`）。目前全專案**僅有** 12 小時排程 Cron（`apps/worker/src/index.ts:105`）傳入 `{ debounce: true }`；API 寫入路徑（`index.ts:62`）未傳入任何選項，亦無靜置合併機制。
- **同類路徑補充（Queue 消費者）**：`apps/worker/src/index.ts:111-115` 呼叫 `refreshBankResultsAfterQueue(env.DB)`（`apps/worker/src/features/sync/scheduling/batch-finalization.ts:41-46`）。當沒有開啟中的預設排程批次時（例如 `run-ai-classification` AI 自動分類分段鏈式佇列、手動觸發佇列等），每處理完一個分段訊息就會無 debounce 立即重算一次。

#### 2. 每次呼叫讀取列數估算（~12k 交易／8 年歷史）

當使用者在介面連續操作時，每次 HTTP `POST`/`PUT`/`PATCH`/`DELETE` 回應後都會立刻在背景平行啟動一次完整的 `refreshBankResults`（注意：即使較早啟動的執行在最後 `publishBankResults` 因 `revision` CAS 不符而放棄寫入，**前面的 D1 查詢讀取額度已 100% 消耗完畢**）：

1. **連續編輯／啟停／重排分類規則（`classification_rules`）**：每次寫入觸發 `refreshDirtyWindows`（`apps/worker/src/features/bank/service.ts:313-399`），同時執行 `listRuleScanTransactions`（`bank/repository.ts:302-324`，全掃 `12,000` 筆 `bank_transactions` + `12,000` 筆 `bank_accounts` PK）與 `listRuleResultDays`（`bank/repository.ts:327-338`，全掃 `12,000` 筆 `bank_transaction_results`），**單次寫入即讀取約 `25,000–37,000` 列**。若連續調整或排序 5 條規則，瞬間消耗 **`~125,000–185,000` 列**。
2. **連續單筆分類覆寫／切換排除計算（`classification_overrides`／`bank_transaction_preferences`）**：在 `0096` 下每次 dirty-window 重算讀取該日交易、雙向配對、潛在退款與分類規則／覆寫／AI 結果，約 **`~400–1,200` 列／次**；連續點擊 10 筆即觸發 10 次獨立重算（`~4,000–12,000` 列）。
3. **連續新增／修改手動交易或設定扣款帳戶**：手動交易寫入 `bank_transactions` 走 `dirty_from` 增量路徑（未修候選 (a) 前每次 `~39,000–87,000` 列）；修改信用卡／貸款扣款帳戶（`bank_account_payment_accounts`）觸發 `dirty_from = ''` 全量重算（每次 `~40,000–60,000` 列），連續設定 3 個帳戶即消耗 **`~120,000–180,000` 列**。
4. **無關 API 寫入（如儲存純備註、匯率、手動資產、OCR、排程設定）**：常態 `published = revision` 時，`pendingRevision`（`result-repository.ts:18-26`）僅讀 `1` 列即結束；但若當下恰有未發布版號（例如處於排程 debounce 期間），任何無關寫入都會立刻穿透 debounce 強制執行重算。

#### 3. 具體修正方案（後緣靜置合併閘門）、風險與預期節省

> **關鍵設計警告：不可直接在 API 寫入套用現有 `{ debounce: true }`（10 分鐘 `last_published_at` 冷卻跳過）！**
> 本分支已於 `bdfaafa0` 將 `scheduled` Cron 的補償 `refreshBankResults` 改為**每 12 小時才執行一次**（`apps/worker/src/index.ts:98-105`，UTC 00:00／12:00）。若 API 寫入採用「距上次發布未滿 10 分鐘就直接 return 跳過」的前緣冷卻，使用者在第一次修改發布後 10 分鐘內做的第二次修改將無人接手重算，導致 `published <> revision` 長達 **12 小時**，期間所有網頁與 MCP 讀取都會被迫退回高成本的即時計算！

**正確具體方案**：

1. **實作後緣版號靜置合併閘門 `refreshBankResultsAfterWrite`（`WRITE_SETTLE_MS = 3_000`）**：
   - 在 `api.use("*")` middleware 中，於 `await next()` 前後檢查（或於 `waitUntil` 入口讀取 `before = await pendingRevision(db)`），僅當存在待發布版號**且該次請求確實推進了 `revision`**（例如在 middleware 針對非 GET 請求先讀或於寫入後比對版號，或排除確定不影響 `bank_result_state` 的路由如 `/ocr`、`/notifications`、`/manual-assets`、`/exchange-rates`）時，才進入 `waitUntil`。
   - 在 `waitUntil` 內靜置 `3,000 ms`（Workers 回應後 `waitUntil` 生命週期達 30 秒，sleep 不計 CPU 時間且完全不拖慢 API 回應；靜置期間前端立刻發出的重新載入請求會因 `bankTransactionQuery` `repository.ts:139` 檢查 `published = revision` 為 false 而自動單頁即時計算，**100% 保證 Read-After-Write 最新結果**）。
   - 靜置結束後再讀一次 `pendingRevision(db)`：若 `after?.revision !== before.revision`（代表 3 秒內又有新一筆寫入接手），當前 invocation 直接退出（僅耗 `1` 列讀取），只由最後一筆寫入執行一次合併後的 `safelyRefreshBankResults(db)`。
2. **合併 AI 分類分段佇列重算**：於 `consumeScheduledSyncQueue`（`apps/worker/src/features/sync/scheduling/queue.ts`）回傳 `{ aiScanContinues }`，當 `run-ai-classification` 尚有後續分段訊息已排入佇列時，`apps/worker/src/index.ts:114` 暫不呼叫 `refreshBankResultsAfterQueue`，待最後一段完成後一次重算。

- **風險評級**：**低至中（Low–Medium）** — 須注意測試環境注入 `waitForWrites` 避免測試等待 3 秒，並確認靜置時間（3 秒）遠低於 Workers `waitUntil` 30 秒限制；因讀取端已有 `published = revision` 自動 fallback 保護，不會產生髒讀。
- **預期節省**：連續 `N` 次寫入（或 `N` 段 AI 分類佇列）由重算 `N` 次降至 **`1` 次**，**批次編輯情境節省 `(N - 1) / N`（約 `80%–90%` 讀取量）**。

---

## 三、任務二：上游 PR #540 與本分支 Migration 0096 比對

上游 PR #540（合併為 `6693a9ea`）實際由 3 個 commits 組成：

1. `b583d7b0`：《降低交易結果重算的固定讀取量》
2. `e366f5f9`：《合併連續寫入與 AI 掃描期間的交易結果重算》
3. `41cb7685`：《改舊交易分類時只重算受影響的日期範圍》（新增上游 `0093_bank_result_dirty_days.sql`）

### 1. 架構與涵蓋範圍逐項對照

| 比對維度                                        | 本分支（`0091` + `0095` + `0096` + `7980a409`）                                                                                                       | 上游 PR #540（`b583d7b0` + `e366f5f9` + `41cb7685`）                                                                                        | 優劣與相容性評估                                                                                                                                                                                                                                       |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Migration 編號與 Schema**                     | 已部署 `0091`（`last_published_at`）、`0092`/`0093`（貸款條款與餘額）、`0094`、`0095`、`0096`（`bank_result_dirty_days` + `bank_result_dirty_rules`） | 新增 `0093_bank_result_dirty_days.sql`（僅 `bank_result_dirty_days`，無 `last_published_at`、無 `bank_result_dirty_rules`）                 | **嚴重衝突**：編號 `0093` 直接撞號，且上游 trigger 與 `publishBankResults` 會抹除我方 `last_published_at` 與 `dirty_rules`                                                                                                                             |
| **分類規則異動（`classification_rules`）**      | **局部重算**：trigger 寫入 `bank_result_dirty_rules`，不動 `dirty_from`；`refreshDirtyWindows` 掃描比對欄位找出受影響日期後僅重算該批日期             | **全量重算（`dirty_from = ''`）**：完全未修改 `0090` 的規則 triggers，新增／修改／啟停／排序規則皆全表重算並重寫 12k 結果                   | **我方大幅領先**：解決規則微調與排序的高昂重算成本                                                                                                                                                                                                     |
| **信用卡帳單異動（`credit_card_bills`）**       | **增量重算（`0095`）**：僅將 `dirty_from` 拉至該帳單繳款窗口起點                                                                                      | **全量重算（`dirty_from = ''`）**：帳單同步有任何異動即全量重算                                                                             | **我方大幅領先**                                                                                                                                                                                                                                       |
| **歷史逾期 `pending` 交易（`stale_pending`）**  | **不拖累窗口（`0095`）**：`resultStartDay` 排除 `coalesce(res.stale_pending, 0) = 1`，舊孤兒授權不再無限拉長窗口                                      | **永久拖累窗口**：`resultStartDay` 未排除 `stale_pending = 1`，只要有一筆歷史未配對 `pending` 即永遠拉回該歷史日                            | **我方領先**；但上游加了 `INDEXED BY idx_bank_results_pending` 避免無 `ANALYZE` 時的 `MIN()` 全掃（可結合兩者）                                                                                                                                        |
| **單筆覆寫／AI／計算偏好窗口大小**              | **精準窄窗口**：僅載入 dirty 當日交易（`~4–5` 筆）＋`bank_transaction_matches` 雙向對手＋（僅當含信用卡負額消費時）90 天內同卡正額退款候選            | **寬區間窗口（`rangesAroundDays`）**：對每個 dirty day 無條件展開 **`[d - 16 天, d + 92 天]`**（至少 108 天＋重疊帳單期，約 `450+` 筆交易） | **我方讀取量低約一個數量級**；且我方 trigger 直接以 `+8 hours` 算台北日，上游用 UTC `substr` 再靠 `±2` 天補償                                                                                                                                          |
| **空轉防護與 `publishBankResults` 清理 DELETE** | `7980a409` 已實作空轉直接標記 `published` 返回，並將清理 `DELETE` 拆為兩句走索引                                                                      | `b583d7b0` 以 `CROSS JOIN ... UNION ALL` 拆兩段走索引；無獨立空轉快速返回                                                                   | **雙方皆已解決清理全掃**；我方另有空轉防護                                                                                                                                                                                                             |
| **全量重算時載入覆寫與 AI 分類**                | 傳入 `[...transactionsById.keys()]`（12k ID 序列化為 `json_each` 逐筆反查）                                                                           | `b583d7b0` 於 `complete = true` 時傳 `null` 直接整表讀取 `classification_overrides` 與 `ai_classifications`                                 | **上游較佳且無衝突**：全量重算時整表讀小表可省下 12k 次索引探測                                                                                                                                                                                        |
| **連續寫入與 AI 佇列重算合併**                  | 尚無 API 寫入靜置合併；AI 分類佇列每段結束皆重算                                                                                                      | `e366f5f9` 提供 `refreshBankResultsAfterWrite`（3 秒靜置）與 `aiScanContinues`                                                              | **上游機制有幫助**（惟須補上請求版號比對，避免無關寫入併發雙重重算）                                                                                                                                                                                   |
| **`pendingRevision` 原子性與混合異動邊界**      | `pendingRevision` 分兩次查詢讀 state 與 dirty 表；**且當 `state.start < '9999-12-31'` 時會跳過 `refreshDirtyWindows` 並直接清空 dirty 表**            | `pendingRevision` 以單一 SQL `json_group_array` 同快照讀取；`pendingRanges` 會將 `dirty_from` 區間與 `dirty_days` 區間聯集合併              | **發現我方潛在邊界缺口**：若同步使 `dirty_from = '2026-12-26'` 尚未發布，期間使用者改了 `2022-05-10` 舊交易分類或改了規則，我方 `service.ts:264` 會因 `state.start < '9999-12-31'` 僅跑 `2026-12` 增量卻清空 `dirty_days`/`dirty_rules` 而漏算舊交易！ |

### 2. 採納與處置建議（Recommendation）

**建議：保留我方 `0095`/`0096` 架構，選擇性擷取／改寫 PR #540 的四項非 Schema 局部優點（Keep ours + Cherry-pick / Adapt parts），絕不直接合併上游分支。**

1. **嚴禁合併／捨棄的部分**：
   - **不採納**上游 `0093_bank_result_dirty_days.sql`（與我方 `0093_loan_balance_source.sql` 衝突，且退化失去 `bank_result_dirty_rules`、`0095` 帳單增量與 `0091` `last_published_at`）。
   - **不採納**上游 `rangesAroundDays` 的 108 天寬區間掃描取代我方 `refreshDirtyWindows`。
2. **建議於下一階段（實作 Segment）選擇性改寫納入的項目**：
   - **擷取自 `b583d7b0`**：
     1. `resultStartDay`（`apps/worker/src/features/bank/result-repository.ts:68`）加上 `INDEXED BY idx_bank_results_pending`，同時保留我方 `acct.account_type = 'credit' AND coalesce(res.stale_pending, 0) = 0` 條件。
     2. 全量重算（`complete === true`）時，`listClassificationOverrides(db, null)` 與 `listAiClassifications(db, null)` 改為整表讀取，省去 12,000 筆 ID 的 `json_each` 主鍵反查。
   - **擷取並改良自 `e366f5f9`**：
     3. 納入 `refreshBankResultsAfterWrite`（3 秒後緣靜置合併）與 Queue `aiScanContinues` 延後重算，並加上「僅在請求推進 `revision` 時排程」防護，直接解決候選 (c)。
   - **借鏡自 `41cb7685` 修補我方邊界**：
     4. 將 `pendingRevision`（`apps/worker/src/features/bank/result-repository.ts:18-40`）合併為單一 SQL（以子查詢 `json_group_array` 一次讀回 `dirtyDays` 與 `dirtyRuleIds`），並在 `refreshBankResults`（`apps/worker/src/features/bank/service.ts:264-285`）當 `state.start !== ""` 且 `state.start < "9999-12-31"` 但同時存在 `dirtyDays`（早於 `start`）或 `dirtyRuleIds` 時，先執行或合併 `refreshDirtyWindows` 的受影響交易，確保同步期間修改舊交易分類或規則絕不漏算。

---

## 四、建議實作優先序（供後續 Segment 參考）

1. **P0（最低風險、立竿見影）**：
   - 候選 (a)：移除 `listVisibleTransactions`／`listVisibleTransactionsOnDays` 的 `.orderBy(...)`，並於 `resultStartDay` 補上 `INDEXED BY idx_bank_results_pending`。
   - 候選 (b)：`getActivityItemsInRange` 補傳 `listInvoiceTransactionPreferences(db, range)`，並在 `analyzeActivities` 無 `query` 時略過 `getInvestmentTransactionsRange`。
2. **P1（寫入風暴防護與邊界一致性）**：
   - 候選 (c) ＋ PR #540 `e366f5f9`：實作改良版 `refreshBankResultsAfterWrite`（3 秒後緣靜置）與 `aiScanContinues` 佇列重算合併。
   - PR #540 `41cb7685`／`b583d7b0` 局部借鏡：`pendingRevision` 單一 SQL 讀取、修補 `dirty_from < '9999-12-31'` 並存 `dirtyDays`/`dirtyRuleIds` 的漏算邊界、全量重算 `null` 整表讀覆寫與 AI 分類。
3. **P2（選配索引最佳化）**：
   - 新增 partial index `idx_bank_transaction_results_rule` 加速規則變更時的 `listRuleResultDays`。
