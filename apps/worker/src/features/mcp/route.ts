import {
  createMcpHandler,
  McpServer,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { sanitizeDatabaseError } from "../../db";
import { honoFactory } from "../../platform/hono";
import { isDemoMode } from "../../platform/http";
import {
  McpToolInputError,
  getFinancialOverview,
  getSyncStatus,
  listInvestmentHoldings,
  listBankTransactions,
  listInvestmentTransactions,
} from "./service";
import { analysisSchema, analyzeActivities } from "./analysis";

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

/** 組合成功回應：同時回傳 structuredContent 與序列化後的文字內容（content）以相容各 MCP 用戶端。 */
function structuredResult(structuredContent: Record<string, unknown>) {
  return {
    structuredContent,
    content: [
      { type: "text" as const, text: JSON.stringify(structuredContent) },
    ],
  };
}

/** 成功時同時回傳 structuredContent 與序列化後的文字內容（content）以相容各 MCP 用戶端，陣列以 results 包裝。錯誤只回通用訊息，細節消毒後寫入 log。 */
async function jsonResult(
  tool: string,
  load: () => Promise<Record<string, unknown> | unknown[]>,
) {
  try {
    const data = await load();
    return structuredResult(Array.isArray(data) ? { results: data } : data);
  } catch (error) {
    if (error instanceof McpToolInputError)
      return {
        isError: true,
        content: [{ type: "text" as const, text: error.message }],
      };
    const safeError = sanitizeDatabaseError(error);
    console.error(
      JSON.stringify({
        event: "mcp_tool_failed",
        tool,
        message:
          safeError instanceof Error ? safeError.message : String(safeError),
      }),
    );
    return {
      isError: true,
      content: [{ type: "text" as const, text: "讀取資料失敗，請稍後再試。" }],
    };
  }
}

// 本 fork 的 MCP 只開放唯讀 allowlist：whoami、淨資產總覽、投資持倉、買賣明細、銀行明細、收支統計、同步狀態。
// 上游的 sync_sources、record_manual_transactions、list_api_endpoints、
// query_api、call_api 已移除，AI 助理無法觸發同步、寫入資料或呼叫網頁版 API；
// 同步與設定一律由使用者在網頁版操作。
// 身分驗證由 Composition Root 掛在 /mcp 的 accessMiddleware 負責。
function createServer(db: D1Database, accessEmail: string | undefined) {
  const server = new McpServer({ name: "all-set-tw", version: "0.1.0" });

  server.registerTool(
    "whoami",
    {
      description: "回傳目前透過 Cloudflare Access 登入的使用者。",
      annotations: READ_ONLY,
    },
    async () => ({
      structuredContent: { email: accessEmail ?? null },
      content: [
        {
          type: "text" as const,
          text: accessEmail
            ? `已登入：${accessEmail}`
            : "已通過驗證，但沒有可顯示的 email（本機開發或 service token）。",
        },
      ],
    }),
  );

  server.registerTool(
    "get_financial_overview",
    {
      description:
        "目前淨資產總覽（新台幣），與 App 總覽相同計算：netWorth = assets − creditCardDebt − loanDebt。creditCardDebt 為負數表示信用卡溢繳餘額，已計入淨資產；missingExchangeRateCurrencies 列出缺匯率而未計入的幣別。",
      annotations: READ_ONLY,
    },
    () => jsonResult("get_financial_overview", () => getFinancialOverview(db)),
  );

  server.registerTool(
    "list_investment_holdings",
    {
      description:
        "列出股票、ETF、基金、加密貨幣等投資部位的最新持倉（原幣別市值與數量）。",
      annotations: READ_ONLY,
    },
    () =>
      jsonResult("list_investment_holdings", () => listInvestmentHoldings(db)),
  );

  server.registerTool(
    "list_investment_transactions",
    {
      description:
        "列出投資買賣明細（最新在前）：成交日期、代號、買賣別、股數、成交價與金額（股數×成交價，不含手續費與證交稅）。可選 symbol 只看單一代號，limit 預設 100、上限 500。",
      inputSchema: {
        symbol: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: READ_ONLY,
    },
    (input) =>
      jsonResult("list_investment_transactions", () =>
        listInvestmentTransactions(db, input),
      ),
  );

  server.registerTool(
    "list_bank_transactions",
    {
      description:
        "列出銀行與信用卡交易明細（最新在前）：日期、金額（負數為支出）、說明與帳戶末四碼。可選 connectorId 只看單一來源（例如 ctbc），limit 預設 100、上限 500。證券交割款在成交日 T+2 從交割帳戶扣款。",
      inputSchema: {
        connectorId: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: READ_ONLY,
    },
    (input) =>
      jsonResult("list_bank_transactions", () =>
        listBankTransactions(db, input),
      ),
  );

  server.registerTool(
    "analyze_activity",
    {
      description:
        "統計指定起訖日內的收入或支出（含頭尾，最多 12 個月份，資料多時按季分查）。日期口徑為消費日（authorizedAt 優先、無授權日時用入帳日，台北時區），跨月刷卡計入消費月份、不計入入帳月份。預設只計入收支（卡費扣繳與自有帳戶轉帳配對後排除），支出為正、退款為負，台幣金額按目前匯率換算，缺匯率略過並列出。可依 month/category/account/source/merchant 分組排名，跨期排名須用 nextOffset 逐期取齊所有頁，以 account.key 辨識帳戶，加總後再排名。",
      inputSchema: analysisSchema,
      annotations: READ_ONLY,
    },
    (input) =>
      jsonResult("analyze_activity", () => analyzeActivities(db, input)),
  );

  server.registerTool(
    "get_sync_status",
    {
      description:
        "已設定資料來源的同步狀態：connectorId、名稱、running（排隊或執行中）、lastSuccessAt 上次成功時間、lastStatus 與 lastError 最近一次結果、manualRun 最近一次由網頁觸發的背景同步（status：queued、running、completed、failed、needs_user_action、cancelled）。needs_user_action 表示需要使用者到網頁版完成驗證或更新帳密。",
      annotations: READ_ONLY,
    },
    () => jsonResult("get_sync_status", () => getSyncStatus(db)),
  );

  return server;
}

/** api 參數保留給 Composition Root 相容；唯讀版 MCP 不再呼叫網頁版 API。 */
export function createMcpRoutes(_api?: unknown) {
  const mcpRoutes = honoFactory.createApp();

  mcpRoutes.all("/", (c) => {
    // Demo 站不開放 MCP，避免公開可被任意呼叫的端點。
    if (isDemoMode(c.env)) return c.notFound();

    const request = c.req.raw;
    const rejected = originValidationResponse(request, [
      new URL(request.url).hostname,
    ]);
    if (rejected) return rejected;

    const accessEmail = c.get("accessEmail");
    return createMcpHandler(() => createServer(c.env.DB, accessEmail)).fetch(
      request,
    );
  });

  return mcpRoutes;
}
