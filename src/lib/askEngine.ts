import type { Currency, Due, Expense, Product, Sale } from "../types";
import {
  buildRestockSuggestions,
  cashOnHand,
  cashPaidForExpenses,
  cashReceivedFromSales,
  dueAmountRemaining,
  duePaymentsTotal,
  isExpired,
  marginAmount,
} from "./calculations";
import { addDays, localDateOf, todayISO, daysBetween } from "./id";

export interface AskContext {
  products: Product[];
  sales: Sale[];
  expenses: Expense[];
  dues: Due[];
  openingCashBalance: number;
  currency: Currency;
}

export type QuestionId =
  | "restockToday"
  | "howMuchBuy"
  | "canAfford"
  | "mostProfit"
  | "sellingSlowly"
  | "mayExpire"
  | "followUpCustomers"
  | "moneyWent"
  | "salesCompared"
  | "cashOnHand"
  | "owedToMe"
  | "whatIOwe"
  | "explainQuickCashSale"
  | "explainCreditDues"
  | "explainSettle"
  | "explainExportDemo";

export const SAMPLE_QUESTION_IDS: QuestionId[] = [
  "restockToday",
  "howMuchBuy",
  "canAfford",
  "mostProfit",
  "sellingSlowly",
  "mayExpire",
  "followUpCustomers",
  "moneyWent",
  "salesCompared",
  "cashOnHand",
  "owedToMe",
  "whatIOwe",
  "explainQuickCashSale",
  "explainCreditDues",
  "explainSettle",
  "explainExportDemo",
];

// Recent-history arrays are capped to keep the whole context comfortably inside the
// server's safety-net truncation limit (see api/advisor.ts) — the rolling-window stats
// below cover the arithmetic questions (7-day revenue, 30-day profit, etc.) that would
// otherwise need the model to filter/sum a raw list itself, so these caps don't need to be
// large enough to hold a full month of a busy shop's history.
// Kept small: Groq's free/on-demand tier caps at 8,000 tokens per minute total (prompt +
// completion), and this context is by far the largest chunk of that budget on every
// request. The rolling-window stats below already cover the arithmetic questions these raw
// arrays used to be needed for, so they only need to be large enough for the occasional
// specific lookup, not a full history.
const MAX_RAW_SALES = 30;
const MAX_RAW_EXPENSES = 30;
// Settled dues, unlike pending ones, are rarely what a question is actually about — but
// unlike recentSales/recentExpenses, the full "dues" list had no cap at all, so an account
// with weeks of accumulated history (many settled customer/supplier dues from testing) could
// make this single field alone exceed Groq's entire 8,000-token-per-minute budget — a real
// failure seen in testing: a 40-product/80-due account's context came to ~8,400 tokens by
// itself, meaning literally every request failed regardless of how far apart they were spaced.
// Every PENDING/PARTIAL due is always kept in full (these are the ones "what do I owe/what's
// owed to me" questions are actually about); only settled ones are capped, to the most recent.
const MAX_SETTLED_DUES = 15;
// A generous safety net, not the primary fix above — most small businesses won't approach
// this many simultaneously active products, but an unusually large catalog shouldn't be able
// to blow the budget the same way an accumulated due history could.
const MAX_PRODUCTS = 60;

function withinLastDays(dateISO: string, days: number, today: string): boolean {
  const diff = daysBetween(dateISO, today);
  return diff >= 0 && diff < days;
}

/**
 * Serializes the user's current business data into a compact summary for the LLM's
 * context window — this is the "retrieval" step: since the whole dataset is small and
 * structured (unlike a large document corpus), the correct approach is to hand the model
 * the relevant slice directly rather than a vector-search pipeline.
 */
export function buildAdvisorContext(ctx: AskContext): string {
  const today = todayISO();

  const allActiveProducts = ctx.products
    .filter((p) => !p.archived)
    .map((p) => ({
      name: p.name,
      unit: p.unit,
      cost: p.cost,
      sell: p.sell,
      stock: p.stock,
      reorderLevel: p.reorderLevel,
      expiryDate: p.expiryDate ?? null,
      // Precomputed rather than left for the model to compare expiryDate against today
      // itself — expired stock isn't sellable no matter how large the raw "stock" number
      // is, so this is the one signal that determines whether a product needs restocking
      // regardless of its quantity.
      expired: isExpired(p, today),
      supplier: p.supplier ?? null,
    }));
  // Capped for size (see MAX_PRODUCTS above) — but knownProductNames below is built from the
  // FULL list, not this capped one, so an uncommon/overflow product still correctly resolves
  // as "known" instead of wrongly tripping the "couldn't find that product" rule.
  const products = allActiveProducts.slice(0, MAX_PRODUCTS);

  // Per-unit profit ranking, highest first — for "which product should I promote"
  // questions. Margin % and absolute profit per unit rank products differently
  // (Roti has the highest margin % at 40% but the LOWEST profit per unit at Rs2),
  // so the ranking is precomputed from sell minus cost instead of left for the
  // model to re-derive — a real failure seen in testing: it recommended Roti as
  // "best per-unit profit" on margin % alone. Each entry also carries "cost" and
  // "sell" alongside "profitPerUnit", so sell minus cost = profitPerUnit is
  // checkable inside the same object — a second real failure (FF-172): asked for
  // the most profitable product overall, the advisor cited Soap Bars' Rs90 SELL
  // price as its profit per unit instead of its Rs30 profit per unit.
  const profitPerUnitRanking = [...allActiveProducts]
    .map((p) => ({ name: p.name, cost: p.cost, sell: p.sell, profitPerUnit: p.sell - p.cost }))
    .sort((a, b) => b.profitPerUnit - a.profitPerUnit);

  // ---- Precomputed totals and rolling windows (never left for the model to sum itself) ----
  // Every one of these mirrors a calculation the rest of the app already does (Dashboard,
  // Money In/Out, Analytics), specifically so the advisor's numbers always match what's on
  // screen instead of the model re-deriving — and possibly mis-deriving — its own totals
  // from a raw, possibly-truncated list. This is the single most important part of the
  // context: it is placed first in the returned JSON, before the bulkier raw arrays below,
  // so that if the payload ever needs to be shortened, it's the raw history that gets cut,
  // never these numbers.
  // Excludes "credit" expenses (an IOU to a supplier, not cash actually paid yet) so this
  // total always matches cashPaidForExpenses — the same figure the Money page's "Money Out"
  // is built from. Including credit expenses here produced a category-breakdown total that
  // didn't match anything shown on screen, a real failure seen in testing.
  const categoryTotals = new Map<string, number>();
  for (const e of ctx.expenses) {
    if (e.paymentMethod === "credit") continue;
    categoryTotals.set(e.category, (categoryTotals.get(e.category) ?? 0) + e.amount);
  }
  const totalCashPaidExpenses = cashPaidForExpenses(ctx.expenses);
  const expenseTotalsByCategory = [...categoryTotals.entries()]
    .map(([category, total]) => ({
      category,
      total,
      percentOfTotal: totalCashPaidExpenses > 0 ? Math.round((total / totalCashPaidExpenses) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.total - a.total);

  const knownCustomerNames = ctx.dues.filter((d) => d.type === "customer").map((d) => d.name);
  const knownSupplierNames = ctx.dues.filter((d) => d.type === "supplier").map((d) => d.name);
  const knownProductNames = allActiveProducts.map((p) => p.name);

  const pendingCustomerDuesTotal = ctx.dues
    .filter((d) => d.type === "customer" && d.status !== "settled")
    .reduce((s, d) => s + dueAmountRemaining(d), 0);
  const pendingSupplierDuesTotal = ctx.dues
    .filter((d) => d.type === "supplier" && d.status !== "settled")
    .reduce((s, d) => s + dueAmountRemaining(d), 0);
  const currentCashOnHand = cashOnHand(ctx.openingCashBalance, ctx.sales, ctx.expenses, ctx.dues);
  const projectedCashIfAllDuesSettled = currentCashOnHand + pendingCustomerDuesTotal - pendingSupplierDuesTotal;

  // Total stock value, computed exactly the way the Dashboard's stock-value card does
  // (sum of cost x stock over active products). This total was previously NOT in the
  // context at all — only per-product cost/stock rows — and the advisor repeatedly
  // denied having a stock-value figure while the Dashboard displayed one.
  const totalStockValue = ctx.products
    .filter((p) => !p.archived)
    .reduce((sum, p) => sum + p.stock * p.cost, 0);

  // Net dues position as its own field: receivables minus payables. Without it, the
  // advisor kept summing the two totals together (or reporting the projected cash
  // figure) when asked for the net position.
  const netDuesPosition = pendingCustomerDuesTotal - pendingSupplierDuesTotal;

  // Same restock math the Dashboard and Advisor's own "Restock priority" card use — handed
  // over pre-computed so "what/how much should I restock" answers use the app's real
  // quantity logic (reorder-level and sales-rate based, cash-constrained) instead of the
  // model inventing its own number (a real failure seen in testing: it once suggested
  // re-buying the exact quantity that had just expired, rather than sizing to reorderLevel).
  const upcomingSupplierDueTotal = ctx.dues
    .filter((d) => d.type === "supplier" && d.status !== "settled" && (!d.dueDate || d.dueDate <= addDays(today, 7)))
    .reduce((s, d) => s + dueAmountRemaining(d), 0);
  const restockSuggestions = buildRestockSuggestions(ctx.products, ctx.sales, currentCashOnHand, upcomingSupplierDueTotal).map((r) => ({
    name: r.product.name,
    unit: r.product.unit,
    currentStock: r.currentStock,
    reorderLevel: r.product.reorderLevel,
    expired: isExpired(r.product, today),
    suggestedQty: r.affordableQty,
    // Per-unit price, alongside the full "cost" for "suggestedQty" — a budget question
    // ("I have Rs36 to spend on restocking") must price ONE unit, not the whole
    // suggested quantity (e.g. Cooking Oil is Rs20/unit; the Rs80 "cost" above is
    // 4 litres, not one).
    unitCost: r.product.cost,
    cost: r.cost,
    cashConstrained: r.constrained,
  }));

  // Dues due within the next 7 days — precomputed so "what's due soon" questions don't
  // depend on the model correctly reasoning about today's date versus each due's date.
  const upcomingDues = ctx.dues
    .filter((d) => d.status !== "settled" && d.dueDate && daysBetween(today, d.dueDate) >= 0 && daysBetween(today, d.dueDate) <= 7)
    .map((d) => ({ type: d.type, name: d.name, amountRemaining: dueAmountRemaining(d), dueDate: d.dueDate }));

  // Rolling revenue windows, precomputed exactly (not left to the model to filter a raw
  // list by date) — this is what "sales in the last 7 days" style questions should use.
  function salesWindow(days: number) {
    const inWindow = ctx.sales.filter((s) => withinLastDays(localDateOf(s.date), days, today));
    return {
      days,
      transactionCount: inWindow.length,
      revenue: inWindow.reduce((s, x) => s + x.total, 0),
      dateRange: inWindow.length > 0 ? { from: [...inWindow].sort((a, b) => (a.date < b.date ? -1 : 1))[0].date.slice(0, 10), to: today } : null,
    };
  }
  const salesLast7Days = salesWindow(7);
  const salesLast30Days = salesWindow(30);

  // Day-by-day breakdown of the last 7 days — a real failure seen in testing: asked "how much
  // did I sell yesterday" or "which of the last 7 days was my best", the model had only the
  // 7-day TOTAL (salesLast7Days) to work with and either refused to break it down or guessed.
  // Built as one entry per calendar day (oldest first), including zero-sale days explicitly
  // rather than omitting them, so the model can't mistake "no entry" for "no data".
  const salesLast7DaysByDay = Array.from({ length: 7 }, (_, i) => {
    const date = addDays(today, -(6 - i));
    const inDay = ctx.sales.filter((s) => localDateOf(s.date) === date);
    return {
      date,
      transactionCount: inDay.length,
      revenue: inDay.reduce((s, x) => s + x.total, 0),
    };
  });

  // Per-product sales/profit, for questions like "how much profit did X make in the last 30
  // days" or "which product has the best margin today" — precomputed exactly (a known
  // failure mode: the model otherwise tends to sum a product's ENTIRE sales history instead
  // of respecting the stated window), and built separately for "today" vs "last 30 days" so
  // a "today" question can't silently get answered from the 30-day figures instead — a real
  // failure seen in testing, since only the 30-day breakdown existed before.
  const productMap = new Map(ctx.products.map((p) => [p.name, p]));
  function perProductStats(days: number | "all") {
    const stats = new Map<string, { qty: number; revenue: number; profit: number }>();
    for (const s of ctx.sales) {
      // A Quick Cash Sale has no productId (by design — it's an unitemized total, not tied to
      // any specific product) and its productName is just the literal label "Cash sale" — a
      // real failure seen in testing: without this check, it was grouped in as if "Cash sale"
      // were a real product, polluting a per-product breakdown with a fake entry.
      if (!s.productId) continue;
      // "all" means every sale ever (the all-time breakdown) — no date window at all,
      // so the entries sum to totalProfitAllTime exactly.
      if (days !== "all" && !withinLastDays(localDateOf(s.date), days, today)) continue;
      const product = productMap.get(s.productName);
      const unitCost = s.unitCost ?? product?.cost ?? 0;
      const entry = stats.get(s.productName) ?? { qty: 0, revenue: 0, profit: 0 };
      entry.qty += s.quantity;
      entry.revenue += s.total;
      entry.profit += (s.unitPrice - unitCost) * s.quantity;
      stats.set(s.productName, entry);
    }
    return [...stats.entries()].map(([name, stat]) => ({
      product: name,
      qtySold: stat.qty,
      revenue: stat.revenue,
      profit: Math.round(stat.profit * 100) / 100,
      // So the model can flag when a product it's discussing (from sales history) is no
      // longer an active product, instead of talking about it as if it still were — a real
      // failure seen in testing: an archived product's past profit was reported with no
      // indication it's no longer in the active inventory.
      archived: productMap.get(name)?.archived ?? false,
    }));
  }
  const todayByProduct = perProductStats(1);
  const last30DaysByProduct = perProductStats(30);

  // Promote-signal enrichment (FF-164/FF-160): per-unit profit alone is the wrong
  // promote signal when another product beats it on both margin on hand and
  // 30-day velocity — Soap Bars tops profit per unit (Rs30) but Rice holds more
  // margin on hand (Rs900 vs Rs660) and sold far faster in the last 30 days
  // (32 vs 5), a real failure seen in testing, where Soap Bars was recommended
  // on per-unit profit alone. "marginOnHand" is stock x profit per unit (the
  // profit actually sitting on the shelf); "qtySoldLast30Days" comes from
  // last30DaysByProduct above. Built as a second step over profitPerUnitRanking
  // (spread, so the cost/sell/profitPerUnit fields stay exactly as defined
  // there) because the velocity figure only exists from this point on.
  const qtySoldLast30DaysByProduct = new Map(last30DaysByProduct.map((e) => [e.product, e.qtySold]));
  const profitPerUnitRankingWithMarginAndVelocity = profitPerUnitRanking.map((entry) => ({
    ...entry,
    marginOnHand: (productMap.get(entry.name)?.stock ?? 0) * entry.profitPerUnit,
    qtySoldLast30Days: qtySoldLast30DaysByProduct.get(entry.name) ?? 0,
  }));

  // All-time counterpart to last30DaysByProduct above — the missing piece behind FF-19:
  // asked "what was my total profit? Show exactly how you computed it", the advisor had
  // only totalProfitAllTime (one number) and the 30-day breakdown, so it described the
  // method in words and refused a per-product breakdown ("none exists for all-time").
  // Same per-sale math as perProductStats, no date window, sorted highest-profit first
  // so "most profitable product" is the first entry; entries sum to totalProfitAllTime.
  // (The 30-day breakdown already existed as last30DaysByProduct — no new 30-day field
  // is needed, only the prompt pointing at it; see api/advisor.ts.)
  const profitByProductAllTime = perProductStats("all").sort((a, b) => b.profit - a.profit);

  // All-time totals the model has no other way to derive: it only ever sees a recent, capped
  // sample of sales (recentSales) plus 7/30-day rollups, so an all-time question ("total
  // profit ever", "biggest sale I've ever made") would otherwise be answered from that
  // partial sample and either invented or wrongly denied. Mirrors the Dashboard's own
  // profitTracked calculation exactly, so the two never disagree.
  const totalProfitAllTime = ctx.sales.reduce((sum, s) => {
    if (!s.productId) return sum;
    const product = ctx.products.find((p) => p.id === s.productId);
    const costAtSale = s.unitCost ?? product?.cost;
    if (costAtSale === undefined) return sum;
    return sum + marginAmount(costAtSale, s.unitPrice) * s.quantity;
  }, 0);

  // Same all-time-total gap as above, but for the Money In/Out page's own two headline
  // figures — asked for "total Money In" with no window named, the model had nothing to use
  // but the capped recentSales/recentExpenses lists, which undercounts once there are more
  // than MAX_RAW_SALES transactions, and produced a wrong, self-consistent-looking answer in
  // testing. Mirrors MoneyInOut.tsx's own moneyIn/moneyOut formulas exactly.
  const moneyInAllTime = cashReceivedFromSales(ctx.sales) + duePaymentsTotal(ctx.dues, "customer");
  const moneyOutAllTime = cashPaidForExpenses(ctx.expenses) + duePaymentsTotal(ctx.dues, "supplier");

  // Due-payment dates are stored as plain "YYYY-MM-DD" (no time-of-day), unlike a sale's full
  // timestamp — localDateOf expects the latter and would shift a date-only string by
  // timezone, so only convert when there's actually a time component to extract from.
  const dateOnly = (d: string) => (d.includes("T") ? localDateOf(d) : d);

  // Calendar-month totals — distinct from both the all-time figures above and the rolling
  // 30-day window (salesLast30Days/last30DaysByProduct), since "this month" means the
  // current calendar month specifically, which rarely lines up with "the last 30 days". A
  // real failure seen in testing: asked for "money in this month", the model had nothing
  // scoped to the calendar month at all and fell back to inventing a figure. Mirrors
  // moneyInAllTime/moneyOutAllTime's own formulas (sales/expenses plus due payments), just
  // scoped to dates sharing today's "YYYY-MM" prefix.
  const thisMonthPrefix = today.slice(0, 7);
  const inThisMonth = (dateISO: string) => dateISO.slice(0, 7) === thisMonthPrefix;
  const salesThisMonth = ctx.sales.filter((s) => inThisMonth(localDateOf(s.date)));
  const expensesThisMonth = ctx.expenses.filter((e) => inThisMonth(localDateOf(e.date)));
  const moneyInThisMonth =
    cashReceivedFromSales(salesThisMonth) +
    ctx.dues
      .filter((d) => d.type === "customer")
      .flatMap((d) => d.payments)
      .filter((p) => inThisMonth(dateOnly(p.date)))
      .reduce((s, p) => s + p.amount, 0);
  const moneyOutThisMonth =
    cashPaidForExpenses(expensesThisMonth) +
    ctx.dues
      .filter((d) => d.type === "supplier")
      .flatMap((d) => d.payments)
      .filter((p) => inThisMonth(dateOnly(p.date)))
      .reduce((s, p) => s + p.amount, 0);

  // Month-scoped transaction counts — the gap behind P-209: asked for November
  // transactions WITH a count, the advisor gave exact totals but withheld the
  // count, claiming "The data set doesn't include a total count of November
  // transactions" — the count exists (121 November rows on the Nov 26 seed:
  // 114 sales + 5 expenses + 2 due payments). Counted from the same
  // month-scoped rows as the money-in/out totals above, so the count and the
  // totals can never disagree about which rows are "this month". Due payments
  // are counted from both customer and supplier dues (a payment received and
  // a payment made are both transactions); the breakdown keeps them as one
  // "duePayments" figure.
  const duePaymentsThisMonth = ctx.dues
    .flatMap((d) => d.payments)
    .filter((p) => inThisMonth(dateOnly(p.date)));
  const transactionsThisMonth = {
    total: salesThisMonth.length + expensesThisMonth.length + duePaymentsThisMonth.length,
    sales: salesThisMonth.length,
    expenses: expensesThisMonth.length,
    duePayments: duePaymentsThisMonth.length,
  };

  // Cash 30 days ago — the baseline for "how has my cash changed over the last
  // 30 days" (FF-125). The advisor previously had no such figure, so it used
  // the OPENING balance (Rs5,000) as the baseline and reported +Rs7,998 — the
  // opening balance is not the balance 30 days ago. The baseline is the cash
  // position at the start of the date 30 days before today (the plain-English
  // "30 days ago"), computed from the dated ledger exactly the way cashOnHand
  // is: opening cash plus the signed cash flow of every row dated BEFORE that
  // date — cash sales received, cash expenses paid, customer due payments
  // received, supplier due payments made. Credit sales/expenses contribute
  // nothing (they are IOUs, not cash — the same exclusion cashOnHand applies,
  // via cashReceivedFromSales/cashPaidForExpenses). Because the baseline and
  // the current figure share that cash basis, the change is exactly the signed
  // cash flow inside the 30-day window: currentCashOnHand minus cash30DaysAgo.
  // On the Nov 26 seed: baseline Rs3,235 at the start of 2026-10-27, change
  // +Rs9,763 to Rs12,998. The window start is today minus 30 calendar days —
  // NOT the first day of the salesLast30Days window, which starts at today
  // minus 29 — and the figure is recomputed from the ledger on every call, so
  // it follows the seed's date shift instead of a hardcoded date.
  const cash30DaysAgoDate = addDays(today, -30);
  const beforeCash30DaysAgo = (dateISO: string) => dateISO < cash30DaysAgoDate;
  const cash30DaysAgo =
    ctx.openingCashBalance +
    cashReceivedFromSales(ctx.sales.filter((s) => beforeCash30DaysAgo(localDateOf(s.date)))) -
    cashPaidForExpenses(ctx.expenses.filter((e) => beforeCash30DaysAgo(localDateOf(e.date)))) +
    ctx.dues
      .filter((d) => d.type === "customer")
      .flatMap((d) => d.payments)
      .filter((p) => beforeCash30DaysAgo(dateOnly(p.date)))
      .reduce((s, p) => s + p.amount, 0) -
    ctx.dues
      .filter((d) => d.type === "supplier")
      .flatMap((d) => d.payments)
      .filter((p) => beforeCash30DaysAgo(dateOnly(p.date)))
      .reduce((s, p) => s + p.amount, 0);
  const cashChangeLast30Days = {
    baselineDate: cash30DaysAgoDate,
    cash30DaysAgo,
    cashChange: currentCashOnHand - cash30DaysAgo,
  };

  // Last calendar month, same formulas — "this month vs last month" is one of the most
  // common owner questions, and the context previously contained NO last-month fields
  // at all, so the advisor either refused (claiming last month's data did not exist)
  // or invented a figure. Sales revenue is sales-only (all payment methods, mirroring
  // the Analytics revenue total), distinct from moneyIn which also counts due payments
  // received — the two were also being conflated in month answers.
  const lastMonthDate = new Date(today + "T00:00:00");
  lastMonthDate.setDate(1);
  lastMonthDate.setMonth(lastMonthDate.getMonth() - 1);
  const lastMonthPrefix = `${lastMonthDate.getFullYear()}-${String(lastMonthDate.getMonth() + 1).padStart(2, "0")}`;
  const inLastMonth = (dateISO: string) => dateISO.slice(0, 7) === lastMonthPrefix;
  const salesLastMonth = ctx.sales.filter((s) => inLastMonth(localDateOf(s.date)));
  const expensesLastMonth = ctx.expenses.filter((e) => inLastMonth(localDateOf(e.date)));
  const moneyInLastMonth =
    cashReceivedFromSales(salesLastMonth) +
    ctx.dues
      .filter((d) => d.type === "customer")
      .flatMap((d) => d.payments)
      .filter((p) => inLastMonth(dateOnly(p.date)))
      .reduce((sum, p) => sum + p.amount, 0);
  const moneyOutLastMonth =
    cashPaidForExpenses(expensesLastMonth) +
    ctx.dues
      .filter((d) => d.type === "supplier")
      .flatMap((d) => d.payments)
      .filter((p) => inLastMonth(dateOnly(p.date)))
      .reduce((sum, p) => sum + p.amount, 0);
  const salesRevenueThisMonth = salesThisMonth.reduce((sum, s) => sum + s.total, 0);
  const salesRevenueLastMonth = salesLastMonth.reduce((sum, s) => sum + s.total, 0);

  // Same reasoning for "top N income/expense transactions" — recentSales/recentExpenses are
  // capped and only the most RECENT, not necessarily the LARGEST, so scanning them for a
  // "biggest transactions" question can miss the real top rows entirely once there's more
  // history than the cap. Combines sales (cash-received ones) and customer due payments, the
  // same two row kinds the Money page's own transaction list shows as "money in".
  function topTransactions(
    entries: { source: string; amount: number; date: string }[],
    limit = 5
  ) {
    return [...entries].sort((a, b) => b.amount - a.amount).slice(0, limit);
  }
  const topIncomeTransactions = topTransactions([
    ...ctx.sales.filter((s) => s.paymentMethod !== "credit").map((s) => ({ source: s.productName, amount: s.total, date: localDateOf(s.date) })),
    ...ctx.dues
      .filter((d) => d.type === "customer")
      .flatMap((d) => d.payments.map((p) => ({ source: d.name, amount: p.amount, date: dateOnly(p.date) }))),
  ]);
  const topExpenseTransactions = topTransactions([
    ...ctx.expenses.filter((e) => e.paymentMethod !== "credit").map((e) => ({ source: e.category, amount: e.amount, date: localDateOf(e.date) })),
    ...ctx.dues
      .filter((d) => d.type === "supplier")
      .flatMap((d) => d.payments.map((p) => ({ source: d.name, amount: p.amount, date: dateOnly(p.date) }))),
  ]);

  // Month-scoped counterparts: the all-time lists above were being presented as
  // "this month's largest transactions", which pulled last month's biggest due
  // payment into this month's answer. These are the same two row kinds, filtered
  // to the current calendar month.
  const topIncomeTransactionsThisMonth = topTransactions(
    [
      ...ctx.sales.filter((s) => s.paymentMethod !== "credit").map((s) => ({ source: s.productName, amount: s.total, date: localDateOf(s.date) })),
      ...ctx.dues
        .filter((d) => d.type === "customer")
        .flatMap((d) => d.payments.map((p) => ({ source: d.name, amount: p.amount, date: dateOnly(p.date) }))),
    ].filter((e) => inThisMonth(e.date))
  );
  const topExpenseTransactionsThisMonth = topTransactions(
    [
      ...ctx.expenses.filter((e) => e.paymentMethod !== "credit").map((e) => ({ source: e.category, amount: e.amount, date: localDateOf(e.date) })),
      ...ctx.dues
        .filter((d) => d.type === "supplier")
        .flatMap((d) => d.payments.map((p) => ({ source: d.name, amount: p.amount, date: dateOnly(p.date) }))),
    ].filter((e) => inThisMonth(e.date))
  );

  // Mirrors biggestSale above, but for expenses — the same "biggest single X" question asked
  // about Money Out instead of Money In hit the identical gap (no precomputed field, only a
  // capped/recency-ordered recentExpenses list), and produced the same denial in testing.
  function biggestExpense(expenses: Expense[]) {
    return expenses.reduce<{ category: string; amount: number; date: string; supplierName: string | null } | null>(
      (best, e) => (!best || e.amount > best.amount ? { category: e.category, amount: e.amount, date: localDateOf(e.date), supplierName: e.supplierName ?? null } : best),
      null
    );
  }
  // Biggest-expense fields are computed on the same cash basis as every money-out
  // total in this context (credit purchases excluded — they are IOUs tracked as
  // supplier dues, visible in pendingSupplierDuesTotal and the dues list). Including
  // them here made the advisor name a credit purchase as the month's biggest expense
  // inside a spend total that excluded it — a flat self-contradiction.
  const cashExpenses = ctx.expenses.filter((e) => e.paymentMethod !== "credit");
  const biggestExpenseEver = biggestExpense(cashExpenses);
  const biggestExpenseLast30Days = biggestExpense(cashExpenses.filter((e) => withinLastDays(localDateOf(e.date), 30, today)));
  // Calendar-month counterpart to the two above — a "biggest expense this month" question
  // was otherwise getting silently answered from biggestExpenseLast30Days (a different,
  // rolling window), mislabeling the result as "this month" when it wasn't.
  const biggestExpenseThisMonth = biggestExpense(expensesThisMonth.filter((e) => e.paymentMethod !== "credit"));

  function biggestSale(sales: Sale[]) {
    return sales.reduce<{ product: string; quantity: number; unitPrice: number; total: number; date: string } | null>(
      (best, s) => (!best || s.total > best.total ? { product: s.productName, quantity: s.quantity, unitPrice: s.unitPrice, total: s.total, date: localDateOf(s.date) } : best),
      null
    );
  }
  const biggestSaleEver = biggestSale(ctx.sales);
  // A real failure seen in testing: asked (in Hindi) for the biggest single sale in the last
  // 30 days specifically, the model denied having the data — "biggestSaleEver" alone doesn't
  // cover a bounded-window version of this question, and the raw "recentSales" list is capped
  // and not reliably scoped to exactly 30 days, so this needs its own precomputed field too.
  const biggestSaleLast30Days = biggestSale(ctx.sales.filter((s) => withinLastDays(localDateOf(s.date), 30, today)));

  const recentSales = ctx.sales.slice(0, MAX_RAW_SALES).map((s) => ({
    product: s.productName,
    quantity: s.quantity,
    unitPrice: s.unitPrice,
    total: s.total,
    paymentMethod: s.paymentMethod,
    date: localDateOf(s.date),
    customerName: s.customerName ?? null,
  }));

  const recentExpenses = ctx.expenses.slice(0, MAX_RAW_EXPENSES).map((e) => ({
    category: e.category,
    amount: e.amount,
    paymentMethod: e.paymentMethod,
    date: localDateOf(e.date),
    supplierName: e.supplierName ?? null,
  }));

  // Settled dues are capped to the most recent (see MAX_SETTLED_DUES above) — every
  // pending/partial due is always kept in full, since those are what "what do I owe"/"who
  // owes me" questions actually need.
  const settledDuesSorted = [...ctx.dues.filter((d) => d.status === "settled")].sort((a, b) =>
    (b.settledAt ?? b.createdAt) < (a.settledAt ?? a.createdAt) ? -1 : 1
  );
  const duesForContext = [
    ...ctx.dues.filter((d) => d.status !== "settled"),
    ...settledDuesSorted.slice(0, MAX_SETTLED_DUES),
  ];
  const dues = duesForContext.map((d) => ({
    type: d.type,
    name: d.name,
    originalAmount: d.originalAmount,
    paid: d.payments.reduce((s, p) => s + p.amount, 0),
    // Precomputed outstanding (originalAmount - paid, floored at 0) — the
    // dues list previously carried only the total and the paid sum, leaving
    // the subtraction to the model, which repeatedly quoted the PAID figure
    // as the amount still owed (FF-147: Fresh Farms "Rs800 outstanding"
    // when Rs800 was paid and Rs1,000 was owed). Same field name
    // upcomingDuesWithinSevenDays already uses.
    amountRemaining: dueAmountRemaining(d),
    status: d.status,
    dueDate: d.dueDate ?? null,
    // Precomputed rather than left for the model to compare dueDate against today itself — a
    // real failure seen in testing: asked which supplier to settle first, the model ranked
    // purely by amount and recommended settling a larger, not-yet-due balance before a
    // smaller balance that was already overdue.
    isOverdue: d.status !== "settled" && !!d.dueDate && d.dueDate < today,
    // Overdue duration in whole days, precomputed the same way — asked "how long overdue?",
    // the advisor answered with the due date alone ("overdue since 11/08/2026") and never
    // stated the duration ("12 days overdue", which the Dashboard shows). Null when the
    // due is not overdue (or settled), so the model can't mistake a 0 for a real count.
    daysOverdue:
      d.status !== "settled" && d.dueDate && d.dueDate < today ? daysBetween(d.dueDate, today) : null,
  }));

  return JSON.stringify({
    // Precomputed summary fields first — see the comment above for why order matters here.
    currency: ctx.currency,
    openingCashBalance: ctx.openingCashBalance,
    currentCashOnHand,
    cashChangeLast30Days,
    pendingCustomerDuesTotal,
    pendingSupplierDuesTotal,
    projectedCashIfAllDuesSettled,
    netDuesPosition,
    totalStockValue,
    upcomingDuesWithinSevenDays: upcomingDues,
    restockSuggestions,
    profitPerUnitRanking: profitPerUnitRankingWithMarginAndVelocity,
    expenseTotalsByCategory,
    salesLast7Days,
    salesLast7DaysByDay,
    salesLast30Days,
    todayByProduct,
    last30DaysByProduct,
    totalProfitAllTime,
    profitByProductAllTime,
    moneyInAllTime,
    moneyOutAllTime,
    moneyInThisMonth,
    moneyOutThisMonth,
    transactionsThisMonth,
    moneyInLastMonth,
    moneyOutLastMonth,
    salesRevenueThisMonth,
    salesRevenueLastMonth,
    biggestSaleEver,
    biggestSaleLast30Days,
    biggestExpenseEver,
    biggestExpenseLast30Days,
    biggestExpenseThisMonth,
    topIncomeTransactions,
    topExpenseTransactions,
    topIncomeTransactionsThisMonth,
    topExpenseTransactionsThisMonth,
    // Month-scoped expense list — the gap behind FN-150's M1 half ("list my expenses
    // this month"): the context had month-scoped TOTALS and top-5 lists, but the only
    // full expense list was recentExpenses, which mixes months (3 October rows sit in
    // it on the Nov 26 seed), so the model listed October rows as "this month". This
    // lists every expense row in the current calendar month, credit rows included
    // (flagged by paymentMethod — a credit row is an expense bought on credit, not
    // cash paid, and must never be counted toward a cash-spending total).
    expensesThisMonth: expensesThisMonth.map((e) => ({
      category: e.category,
      amount: e.amount,
      paymentMethod: e.paymentMethod,
      date: localDateOf(e.date),
      supplierName: e.supplierName ?? null,
    })),
    knownCustomerNames,
    knownSupplierNames,
    knownProductNames,
    products,
    dues,
    // Bulkier raw history last, and capped — only used for lookups the summaries above
    // don't cover (e.g. "when did I last sell X").
    recentSales,
    recentExpenses,
  });
}
