import type { Due, Expense, Product, Sale, StockMovement } from "../types";
import { addDays, daysBetween, localDateOf, todayISO } from "./id";

// ---------- Margins ----------
// Gross margin = (sell - cost) / sell. This is NOT markup, which would be (sell - cost) / cost.
export function grossMarginPercent(cost: number, sell: number): number {
  if (!sell) return 0;
  return ((sell - cost) / sell) * 100;
}

export function marginAmount(cost: number, sell: number): number {
  return sell - cost;
}

// ---------- Cash ----------
export function cashReceivedFromSales(sales: Sale[]): number {
  return sales.filter((s) => s.paymentMethod !== "credit").reduce((sum, s) => sum + s.total, 0);
}

export function cashPaidForExpenses(expenses: Expense[]): number {
  return expenses.filter((e) => e.paymentMethod !== "credit").reduce((sum, e) => sum + e.amount, 0);
}

export function duePaymentsTotal(dues: Due[], type: "customer" | "supplier"): number {
  return dues
    .filter((d) => d.type === type)
    .reduce((sum, d) => sum + d.payments.reduce((s, p) => s + p.amount, 0), 0);
}

export function cashOnHand(openingCashBalance: number, sales: Sale[], expenses: Expense[], dues: Due[]): number {
  const total =
    openingCashBalance +
    cashReceivedFromSales(sales) +
    duePaymentsTotal(dues, "customer") -
    cashPaidForExpenses(expenses) -
    duePaymentsTotal(dues, "supplier");
  // A single malformed record (e.g. a non-numeric amount from corrupted or hand-edited data)
  // would otherwise NaN-poison this total, and NaN is not a rendering error — it silently
  // formats as blank/odd text wherever "cash on hand" is shown. Never let that happen.
  return Number.isFinite(total) ? total : 0;
}

export function salesRevenueTotal(sales: Sale[]): number {
  return sales.reduce((sum, s) => sum + s.total, 0);
}

// ---------- Dues ----------
export function dueAmountPaid(due: Due): number {
  return due.payments.reduce((s, p) => s + p.amount, 0);
}

export function dueAmountRemaining(due: Due): number {
  return Math.max(0, due.originalAmount - dueAmountPaid(due));
}

// The part of one payment that exceeds what was owed when it was recorded —
// e.g. paying Rs1,000 against Rs700 outstanding carries Rs300 of excess
// (FF-177). The full amount received is recorded so cash stays truthful;
// this derives the excess portion for display ("includes Rs300 extra")
// without any extra stored field. Payments are walked in recorded order, so
// only the payment that crosses the original amount carries the excess.
export function duePaymentExcess(due: Due, paymentId: string): number {
  let cumulative = 0;
  for (const p of due.payments) {
    const before = cumulative;
    cumulative += p.amount;
    if (p.id === paymentId) {
      return Math.max(0, cumulative - Math.max(due.originalAmount, before));
    }
  }
  return 0;
}

export function isDueOverdue(due: Due, today: string = todayISO()): boolean {
  if (due.status === "settled") return false;
  if (!due.dueDate) return false;
  return due.dueDate < today;
}

// ---------- Stock velocity ----------
// The window is anchored to calendar days, not to the wall-clock instant.
// The old cutoff (now minus 30 days, to the second) let the boundary day's
// sales fall out of the window as time passed within a day — seed sales are
// stamped 09:00Z, so the flip happened at 01:00 local — and "Stock lasts"
// drifted with no change to stock or sales. A stock-in and its reversal
// straddling that flip could never restore the original figure (Rice:
// ~52d, +5 kg -> ~61d, reversal -> ~56d instead of ~52d). There is no
// cached velocity anywhere: stockIn/stockAdjust touch only products and
// movements, never sales — the drifting cutoff was the whole cause.
// Calendar days keep the velocity fixed for the whole day; it only moves
// at midnight, when "last 30 days" legitimately slides by one day.
export function avgDailySalesQty(productId: string, sales: Sale[], windowDays = 30): number {
  const startDay = addDays(todayISO(), -(windowDays - 1));
  const recent = sales.filter((s) => s.productId === productId && localDateOf(s.date) >= startDay);
  if (recent.length === 0) return 0;
  const totalQty = recent.reduce((sum, s) => sum + s.quantity, 0);
  return totalQty / windowDays;
}

export function estimatedDaysRemaining(stock: number, avgDailyQty: number): number | null {
  if (avgDailyQty <= 0) return null;
  return Math.max(0, Math.round(stock / avgDailyQty));
}

export function isExpiringSoon(product: Product, withinDays = 7, today: string = todayISO()): boolean {
  if (!product.expiryDate) return false;
  const d = daysBetween(today, product.expiryDate);
  return d >= 0 && d <= withinDays;
}

export function isExpired(product: Product, today: string = todayISO()): boolean {
  if (!product.expiryDate) return false;
  return product.expiryDate < today;
}

// ---------- Restock recommendations ----------
export interface RestockSuggestion {
  product: Product;
  currentStock: number;
  avgDailyQty: number;
  estimatedDaysRemaining: number | null;
  idealSuggestedQty: number;
  affordableQty: number;
  cost: number;
  cashAfterPurchase: number;
  constrained: boolean;
  upcomingSupplierDueTotal: number;
}

export function buildRestockSuggestions(
  products: Product[],
  sales: Sale[],
  cashAvailable: number,
  upcomingSupplierDueTotal: number
): RestockSuggestion[] {
  // Expired stock isn't sellable regardless of how much of it is sitting on the shelf, so it
  // needs replacing even when the raw quantity is well above the reorder level.
  const needing = products.filter((p) => !p.archived && (p.stock <= p.reorderLevel || isExpired(p)));

  let remainingCash = Math.max(0, cashAvailable - upcomingSupplierDueTotal);
  const results: RestockSuggestion[] = [];

  const sorted = [...needing].sort((a, b) => a.stock / (a.reorderLevel || 1) - b.stock / (b.reorderLevel || 1));

  for (const product of sorted) {
    const avgDailyQty = avgDailySalesQty(product.id, sales);
    const days = estimatedDaysRemaining(product.stock, avgDailyQty);
    // Simply enough to reach the reorder level, not a buffer above it — a reported
    // mismatch between this figure and the Inventory page's own reorder level/stock numbers
    // showed that a buffer here reads as the app recommending a wrong quantity, not a
    // deliberate safety margin. An earlier version also took the max with a 14-day
    // sales-rate projection (ceil(avgDailyQty * 14)); that term silently dominated the
    // deficit for most products, so the advisor quoted restock quantities (and costs)
    // well above the actual shortfall — e.g. 7 dozen eggs when 1 dozen was missing.
    // The sales rate is still reported on the suggestion (avgDailyQty /
    // estimatedDaysRemaining) as urgency context; it no longer sizes the order.
    const byReorderLevel = Math.max(product.reorderLevel - product.stock, 0);
    // Expired stock that's already at/above the reorder level has byReorderLevel of 0 (there's
    // "enough" by the numbers), but none of it is sellable — this floor is only there for that
    // case, so a non-expired low-stock product is governed purely by byReorderLevel
    // above, not nudged up to a full reorderLevel's worth regardless of how little is missing.
    const expiredMinimum = isExpired(product) ? product.reorderLevel || 1 : 0;
    const idealSuggestedQty = Math.max(byReorderLevel, expiredMinimum);

    const idealCost = idealSuggestedQty * product.cost;
    let affordableQty = idealSuggestedQty;
    let constrained = false;

    if (idealCost > remainingCash) {
      constrained = true;
      affordableQty = product.cost > 0 ? Math.floor(remainingCash / product.cost) : 0;
    }

    const cost = affordableQty * product.cost;
    remainingCash = Math.max(0, remainingCash - cost);

    results.push({
      product,
      currentStock: product.stock,
      avgDailyQty,
      estimatedDaysRemaining: days,
      idealSuggestedQty,
      affordableQty,
      cost,
      cashAfterPurchase: remainingCash,
      constrained,
      upcomingSupplierDueTotal,
    });
  }

  return results;
}

// ---------- Waste / expiry ----------
export function wastedInventoryValue(movements: StockMovement[], products: Product[]): number {
  const productMap = new Map(products.map((p) => [p.id, p]));
  return movements
    .filter((m) => m.type === "expired")
    .reduce((sum, m) => {
      const product = productMap.get(m.productId);
      if (!product) return sum;
      return sum + Math.abs(m.quantity) * product.cost;
    }, 0);
}

// ---------- Analytics ----------
export interface WeekSalesDay {
  key: string;
  label: string;
  total: number;
}

// Shared by the Dashboard's and Analytics' weekly sales charts, so both always agree on which
// 7 days are shown and how much each one totals.
export function buildWeekSalesData(sales: Sale[], today: string, weekdayLocale: string): WeekSalesDay[] {
  const days: WeekSalesDay[] = [];
  for (let i = 6; i >= 0; i--) {
    const dateKey = addDays(today, -i);
    // Parsed with an explicit local time-of-day, not just new Date(dateKey) — a bare
    // "YYYY-MM-DD" string parses as UTC midnight, which toLocaleDateString then renders back
    // in the local timezone, silently shifting the weekday label a day off for anyone west
    // of UTC (exactly a bar-label-vs-tooltip mismatch this avoids).
    const label = new Date(`${dateKey}T00:00:00`).toLocaleDateString(weekdayLocale, { weekday: "short" });
    days.push({ key: dateKey, label, total: 0 });
  }
  const indexByKey = new Map(days.map((d, idx) => [d.key, idx]));
  for (const s of sales) {
    const idx = indexByKey.get(localDateOf(s.date));
    if (idx !== undefined) days[idx].total += s.total;
  }
  return days;
}

export function moneyInOutByMonth(sales: Sale[], expenses: Expense[], dues: Due[], months = 6, locale = "en-US") {
  const buckets: { key: string; label: string; moneyIn: number; moneyOut: number }[] = [];
  const now = new Date();
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const label = d.toLocaleDateString(locale, { month: "short" });
    buckets.push({ key, label, moneyIn: 0, moneyOut: 0 });
  }
  const bucketIndex = new Map(buckets.map((b, i) => [b.key, i]));

  const keyOf = (dateStr: string) => dateStr.slice(0, 7);

  for (const s of sales) {
    if (s.paymentMethod === "credit") continue;
    const idx = bucketIndex.get(keyOf(s.date));
    if (idx !== undefined) buckets[idx].moneyIn += s.total;
  }
  for (const e of expenses) {
    if (e.paymentMethod === "credit") continue;
    const idx = bucketIndex.get(keyOf(e.date));
    if (idx !== undefined) buckets[idx].moneyOut += e.amount;
  }
  for (const d of dues) {
    for (const p of d.payments) {
      const idx = bucketIndex.get(keyOf(p.date));
      if (idx === undefined) continue;
      if (d.type === "customer") buckets[idx].moneyIn += p.amount;
      else buckets[idx].moneyOut += p.amount;
    }
  }

  return buckets;
}

export function topSellersByUnits(sales: Sale[], products: Product[], limit = 5) {
  const qtyByProduct = new Map<string, number>();
  for (const s of sales) {
    if (!s.productId) continue;
    qtyByProduct.set(s.productId, (qtyByProduct.get(s.productId) ?? 0) + s.quantity);
  }
  const productMap = new Map(products.map((p) => [p.id, p]));
  return [...qtyByProduct.entries()]
    .map(([productId, qty]) => ({ product: productMap.get(productId), qty }))
    .filter((x) => x.product && !x.product.archived)
    .sort((a, b) => b.qty - a.qty)
    .slice(0, limit) as { product: Product; qty: number }[];
}

export function topEarnersByRevenue(sales: Sale[], products: Product[], limit = 5) {
  const revByProduct = new Map<string, number>();
  for (const s of sales) {
    if (!s.productId) continue;
    revByProduct.set(s.productId, (revByProduct.get(s.productId) ?? 0) + s.total);
  }
  const productMap = new Map(products.map((p) => [p.id, p]));
  return [...revByProduct.entries()]
    .map(([productId, revenue]) => ({ product: productMap.get(productId), revenue }))
    .filter((x) => x.product && !x.product.archived)
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, limit) as { product: Product; revenue: number }[];
}

export function bestMargins(products: Product[], limit = 5) {
  return [...products]
    .filter((p) => !p.archived)
    .map((p) => ({ product: p, marginPct: grossMarginPercent(p.cost, p.sell), marginAmt: marginAmount(p.cost, p.sell) }))
    .sort((a, b) => b.marginPct - a.marginPct)
    .slice(0, limit);
}

export function moveSpeed(products: Product[], sales: Sale[], windowDays = 30) {
  // Same calendar-day window as avgDailySalesQty and the advisor context's
  // last30DaysByProduct ([today-(windowDays-1), today]), so the Analytics /
  // Dashboard / Advisor "Moves fast / slow" figures always agree with the
  // quantities the advisor is given. The old instant cutoff (now minus
  // windowDays, to the second) included a 31st day in the early morning —
  // seed sales are stamped 09:00Z, so before 01:00 Pacific the card read
  // Roti 98 sold while the advisor context said 93 — and the boundary
  // day's sales fell out of the window as the day progressed.
  const startDay = addDays(todayISO(), -(windowDays - 1));
  return products
    .filter((p) => !p.archived)
    .map((p) => {
      const sold = sales
        .filter((s) => s.productId === p.id && localDateOf(s.date) >= startDay)
        .reduce((sum, s) => sum + s.quantity, 0);
      const speed: "Fast" | "Slow" = sold >= p.reorderLevel ? "Fast" : "Slow";
      return { product: p, sold, speed };
    })
    .sort((a, b) => a.sold - b.sold);
}
