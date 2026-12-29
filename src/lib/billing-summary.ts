import { localDateKey } from "./calendar.ts";

export type BillingPeriod = "today" | "1m" | "3m" | "6m" | "1y" | "all";

export interface BillingSummaryBillItem {
  category?: string;
  qty: number;
  unit: number;
}

export interface BillingSummaryBill {
  id: string;
  date: string;
  amount: number;
  status: string;
  deletedAt?: string;
  items?: BillingSummaryBillItem[];
}

export const BILLING_PERIOD_OPTIONS: ReadonlyArray<{
  value: BillingPeriod;
  label: string;
  months?: number;
}> = [
  { value: "today", label: "Today" },
  { value: "1m", label: "1 Month", months: 1 },
  { value: "3m", label: "3 Months", months: 3 },
  { value: "6m", label: "6 Months", months: 6 },
  { value: "1y", label: "1 Year", months: 12 },
  { value: "all", label: "All Time" },
];

function subtractLocalMonths(date: Date, months: number): Date {
  const result = new Date(date.getFullYear(), date.getMonth() - months, 1);
  const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(date.getDate(), lastDay));
  return result;
}

export function getBillingPeriodStartKey(period: BillingPeriod, now = new Date()): string | null {
  if (period === "all") return null;
  if (period === "today") return localDateKey(now);
  const option = BILLING_PERIOD_OPTIONS.find((item) => item.value === period);
  if (!option?.months) return null;
  return localDateKey(subtractLocalMonths(now, option.months));
}

export function filterBillsByPeriod<T extends BillingSummaryBill>(
  bills: readonly T[],
  period: BillingPeriod,
  now = new Date(),
): T[] {
  const startKey = getBillingPeriodStartKey(period, now);
  return bills.filter((bill) => {
    if (bill.deletedAt || bill.status === "Void") return false;
    const dateKey = (bill.date || "").slice(0, 10);
    if (!dateKey && period !== "all") return false;
    if (period === "today") return dateKey === startKey;
    if (!startKey) return true;
    return dateKey >= startKey;
  });
}

export interface BillingCategorySummary {
  category: string;
  amount: number;
}

export interface BillingPeriodSummary {
  totalAmount: number;
  paidAmount: number;
  pendingAmount: number;
  invoiceCount: number;
  paidCount: number;
  pendingCount: number;
  categoryTotals: BillingCategorySummary[];
}

export function summarizeBills(
  bills: readonly BillingSummaryBill[],
  period: BillingPeriod,
  now = new Date(),
): BillingPeriodSummary {
  const matching = filterBillsByPeriod(bills, period, now);
  let totalAmount = 0;
  let paidAmount = 0;
  let pendingAmount = 0;
  let paidCount = 0;
  let pendingCount = 0;
  const categoryMap = new Map<string, number>();

  for (const bill of matching) {
    const amount = Number(bill.amount) || 0;
    totalAmount += amount;
    if (bill.status === "Paid") {
      paidAmount += amount;
      paidCount += 1;
    } else {
      pendingAmount += amount;
      pendingCount += 1;
    }

    if (bill.items?.length) {
      for (const item of bill.items) {
        const category = item.category?.trim() || "Other";
        const lineAmount = (Number(item.qty) || 0) * (Number(item.unit) || 0);
        if (lineAmount > 0) {
          categoryMap.set(category, (categoryMap.get(category) ?? 0) + lineAmount);
        }
      }
    }
  }

  const categoryTotals = Array.from(categoryMap.entries())
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount);

  return {
    totalAmount,
    paidAmount,
    pendingAmount,
    invoiceCount: matching.length,
    paidCount,
    pendingCount,
    categoryTotals,
  };
}
