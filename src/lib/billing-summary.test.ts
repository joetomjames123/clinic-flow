import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  BILLING_PERIOD_OPTIONS,
  getBillingPeriodStartKey,
  summarizeBills,
  type BillingSummaryBill,
} from "./billing-summary.ts";

test("billing period options expose Today, 1 Month, 3 Months, 6 Months, 1 Year, and All Time", () => {
  assert.deepEqual(
    BILLING_PERIOD_OPTIONS.map((o) => [o.value, o.label]),
    [
      ["today", "Today"],
      ["1m", "1 Month"],
      ["3m", "3 Months"],
      ["6m", "6 Months"],
      ["1y", "1 Year"],
      ["all", "All Time"],
    ],
  );
});

test("getBillingPeriodStartKey clamps month-end dates without overflowing", () => {
  const now = new Date(2026, 2, 31, 14, 0, 0); // 2026-03-31 local
  assert.equal(getBillingPeriodStartKey("today", now), "2026-03-31");
  assert.equal(getBillingPeriodStartKey("1m", now), "2026-02-28");
  assert.equal(getBillingPeriodStartKey("3m", now), "2025-12-31");
  assert.equal(getBillingPeriodStartKey("6m", now), "2025-09-30");
  assert.equal(getBillingPeriodStartKey("1y", now), "2025-03-31");
  assert.equal(getBillingPeriodStartKey("all", now), null);
});

test("summarizeBills aggregates totals, paid vs pending, and item categories while excluding Void and deleted bills", () => {
  const now = new Date(2026, 11, 29, 12, 0, 0); // 2026-12-29
  const sampleBills: BillingSummaryBill[] = [
    {
      id: "INV-1",
      date: "2026-12-29",
      amount: 1200,
      status: "Paid",
      items: [
        { category: "Consultation", qty: 1, unit: 500 },
        { category: "Pharmacy", qty: 2, unit: 350 },
      ],
    },
    {
      id: "INV-2",
      date: "2026-12-29",
      amount: 800,
      status: "Pending",
      items: [{ category: "Lab", qty: 1, unit: 800 }],
    },
    {
      id: "INV-3",
      date: "2026-12-05",
      amount: 1500,
      status: "Paid",
      items: [{ category: "Consultation", qty: 1, unit: 1500 }],
    },
    {
      id: "INV-4",
      date: "2026-10-10",
      amount: 2000,
      status: "Paid",
    },
    {
      id: "INV-5",
      date: "2026-07-15",
      amount: 3000,
      status: "Pending",
    },
    {
      id: "INV-6",
      date: "2026-01-10",
      amount: 4000,
      status: "Paid",
    },
    {
      id: "INV-7",
      date: "2024-05-01",
      amount: 5000,
      status: "Paid",
    },
    {
      id: "INV-VOID",
      date: "2026-12-29",
      amount: 9999,
      status: "Void",
    },
    {
      id: "INV-TRASH",
      date: "2026-12-29",
      amount: 9999,
      status: "Paid",
      deletedAt: "2026-12-29T10:00:00Z",
    },
  ];

  const today = summarizeBills(sampleBills, "today", now);
  assert.equal(today.totalAmount, 2000);
  assert.equal(today.paidAmount, 1200);
  assert.equal(today.pendingAmount, 800);
  assert.equal(today.invoiceCount, 2);
  assert.deepEqual(today.categoryTotals, [
    { category: "Lab", amount: 800 },
    { category: "Pharmacy", amount: 700 },
    { category: "Consultation", amount: 500 },
  ]);

  assert.equal(summarizeBills(sampleBills, "1m", now).totalAmount, 3500);
  assert.equal(summarizeBills(sampleBills, "3m", now).totalAmount, 5500);
  assert.equal(summarizeBills(sampleBills, "6m", now).totalAmount, 8500);
  assert.equal(summarizeBills(sampleBills, "1y", now).totalAmount, 12500);
  assert.equal(summarizeBills(sampleBills, "all", now).totalAmount, 17500);
});

test("clinical admin billing page gates Today's Amount and period breakdown to clinic_admin only", async () => {
  const billingSource = await readFile(
    new URL("../routes/app.billing.index.tsx", import.meta.url),
    "utf8",
  );
  assert.match(billingSource, /const isClinicAdmin = user\?\.role === "clinic_admin";/);
  assert.match(billingSource, /\{isClinicAdmin && \(/);
  assert.match(billingSource, /Today&apos;s Amount/);
  assert.match(billingSource, /BILLING_PERIOD_OPTIONS\.map/);
});
