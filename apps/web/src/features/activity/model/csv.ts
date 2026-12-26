import type { ActivityItem } from "./types";
import { activityDateKey } from "./list";

const HEADERS = [
  "日期",
  "商家／標題",
  "分類",
  "金額",
  "幣別",
  "來源",
  "機構",
  "帳戶",
  "狀態",
  "不計入收支",
  "備註",
] as const;

const SOURCE_LABELS: Record<ActivityItem["source"], string> = {
  bank: "銀行",
  card: "信用卡",
  investment: "投資",
  invoice: "發票",
};

function escapeCell(value: string | number | undefined): string {
  if (value === undefined) return "";
  const text = String(value);
  // 防止試算表把商家名稱等文字當公式執行；數字（如負金額）保持原樣。
  const safe =
    typeof value === "string" && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** 目前篩選後的活動清單轉 CSV；加 UTF-8 BOM 讓 Excel 正確開啟中文。 */
export function buildActivityCsv(items: ActivityItem[]): string {
  const rows = items.map((item) =>
    [
      activityDateKey(item),
      item.merchant ?? item.title,
      item.category,
      item.amount,
      item.currency,
      SOURCE_LABELS[item.source],
      item.institutionName,
      item.accountName,
      item.status,
      item.excludedFromCalculation ? "是" : "否",
      item.note,
    ]
      .map(escapeCell)
      .join(","),
  );
  return `\uFEFF${[HEADERS.join(","), ...rows].join("\r\n")}\r\n`;
}

export function downloadActivityCsv(items: ActivityItem[], filename: string) {
  const blob = new Blob([buildActivityCsv(items)], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
