import {
  readBankResultRevision,
  refreshBankResultsAfterWrite,
  safelyRefreshBankResults,
} from "./features/bank/service";
import { activityRoutes } from "./features/activity/route";
import { bankCalculationRoutes } from "./features/bank/calculation-route";
import { bankNoteRoutes } from "./features/bank/note-route";
import { bankRoutes } from "./features/bank/route";
import { classificationRoutes } from "./features/classification/route";
import { connectorRoutes } from "./features/connectors/route";
import { exchangeRateRoutes } from "./features/exchange-rates/route";
import { investmentRoutes } from "./features/investments/route";
import { loanRoutes } from "./features/loans/route";
import { safelySyncLoanBalances } from "./features/loans/service";
import { invoiceRoutes } from "./features/invoices/route";
import { manualAssetRoutes } from "./features/manual-assets/route";
import { manualTransactionRoutes } from "./features/manual-transactions/route";
import { createMcpRoutes } from "./features/mcp/route";
import { netWorthRoutes } from "./features/net-worth/route";
import { notificationRoutes } from "./features/notifications/route";
import { ocrRoutes } from "./features/ocr/route";
import { syncRoutes } from "./features/sync/route";
import { syncReportRoutes } from "./features/sync/reports/route";
import { refreshBankResultsAfterQueue } from "./features/sync/scheduling/batch-finalization";
import { syncScheduleRoutes } from "./features/sync/scheduling/route";
import {
  consumeScheduledSyncQueue,
  enqueueScheduledSync,
} from "./features/sync/scheduling/queue";
import { accessMiddleware } from "./middleware/access";
import { safelyKickAiClassification } from "./features/classification/ai-service";
import { safelyKickRecurringMerchants } from "./features/classification/recurring-merchant-service";
import { connectorContextMiddleware } from "./middleware/connector-context";
import type { Env, SyncQueueMessage } from "./platform/env";
import { honoFactory } from "./platform/hono";
import {
  apiErrorResponse,
  demoReadOnlyMiddleware,
  isDemoMode,
} from "./platform/http";

export { MegabankEgress } from "./platform/megabank-egress-object";
export { FubonEgress } from "./platform/fubon-egress-object";
export { CryptoBrowserEgress } from "./platform/crypto-browser-egress-object";

export const app = honoFactory.createApp();
export const api = honoFactory.createApp();

api.use("*", accessMiddleware);
api.use("*", demoReadOnlyMiddleware);
api.use("*", async (c, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(c.req.method) || isDemoMode(c.env)) {
    await next();
    return;
  }
  let executionCtx: typeof c.executionCtx | undefined;
  try {
    executionCtx = c.executionCtx;
  } catch {
    // 測試環境未提供 ExecutionContext。
  }
  if (!executionCtx) {
    await next();
    return;
  }
  const beforeRevision = await readBankResultRevision(c.env.DB);
  await next();
  if (c.res.status >= 400) {
    return;
  }
  executionCtx.waitUntil(
    refreshBankResultsAfterWrite(c.env.DB, beforeRevision),
  );
});
api.use("/connectors/:connectorId/*", connectorContextMiddleware);

api.route("/", manualAssetRoutes);
api.route("/", manualTransactionRoutes);
api.route("/", exchangeRateRoutes);
api.route("/", invoiceRoutes);
api.route("/", classificationRoutes);
api.route("/", activityRoutes);
api.route("/", bankCalculationRoutes);
api.route("/", bankNoteRoutes);
api.get("/runtime", (c) => c.json({ demoMode: isDemoMode(c.env) }));
api.route("/", ocrRoutes);
api.route("/", investmentRoutes);
api.route("/", loanRoutes);
api.route("/", bankRoutes);
api.route("/", netWorthRoutes);
api.route("/", notificationRoutes);
api.route("/", connectorRoutes);
api.route("/", syncScheduleRoutes);
api.route("/", syncReportRoutes);
api.route("/", syncRoutes);

api.onError(apiErrorResponse);
app.route("/api", api);
app.use("/mcp", accessMiddleware);
app.route("/mcp", createMcpRoutes(api));
app.get("*", async (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(enqueueScheduledSync(env));
    // refresh 與 AI 分類跟同步同節奏：每 12 小時一次（一天 2 次，
    // UTC 00:00 / 12:00 = 台北 08:00 / 20:00），
    // 不隨 */10 cron 無條件全量重算燒 D1 讀取額度。
    const now = new Date();
    if (
      !isDemoMode(env) &&
      now.getUTCMinutes() < 10 &&
      now.getUTCHours() % 12 === 0
    ) {
      ctx.waitUntil(safelyRefreshBankResults(env.DB, { debounce: true }));
      // Demo deployments never start background work.
      ctx.waitUntil(safelyKickAiClassification(env));
      ctx.waitUntil(safelyKickRecurringMerchants(env));
      ctx.waitUntil(safelySyncLoanBalances(env.DB));
    }
  },
  async queue(batch: MessageBatch<SyncQueueMessage>, env) {
    const { aiScanContinues } = await consumeScheduledSyncQueue(batch, env);
    // 預設批次與分段 AI 分類進行中不逐一重算，分別由結案或最後一段統一處理。
    if (!isDemoMode(env) && !aiScanContinues)
      await refreshBankResultsAfterQueue(env.DB);
  },
} satisfies ExportedHandler<Env, SyncQueueMessage>;
