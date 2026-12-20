import { useMemo, useState } from "react";
import { ArrowDownCircle, ArrowUpCircle, Download, Pencil, Search, Trash2, Wallet } from "lucide-react";
import { useStore } from "../store/useStore";
import { useT } from "../lib/i18n/useT";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { Modal, ConfirmDialog } from "../components/ui/Modal";
import { Input, Label, NumberInput, Select, Textarea } from "../components/ui/Field";
import { formatMoney } from "../lib/currency";
import { formatDate } from "../lib/dateFormat";
import { cashOnHand, cashPaidForExpenses, cashReceivedFromSales, duePaymentExcess, duePaymentsTotal } from "../lib/calculations";
import { PAYMENT_METHODS, EXPENSE_CATEGORY_VALUES, type Currency, type Due, type DuePayment, type Expense, type ExpenseCategory, type PaymentMethod, type Sale } from "../types";
import { addDays, localDateOf, nowISO, todayISO } from "../lib/id";
import { downloadCsvFile } from "../lib/exportCsv";

const MAX_AMOUNT = 10_000_000;
const NOTE_MAX_LENGTH = 200;

// Minimal preset ranges for the Money date filter (P-168), in the same
// toggle-button style as the Inventory archived-products toggle.
const DATE_RANGE_OPTIONS = [
  { value: "all", labelKey: "money.dateFilterAll" },
  { value: "today", labelKey: "money.dateFilterToday" },
  { value: "last7", labelKey: "money.dateFilterLast7Days" },
  { value: "thisMonth", labelKey: "money.dateFilterThisMonth" },
] as const;
type DateRange = (typeof DATE_RANGE_OPTIONS)[number]["value"];

export function MoneyInOut() {
  const { t, language } = useT();
  const allProducts = useStore((s) => s.products);
  const products = useMemo(() => allProducts.filter((p) => !p.archived), [allProducts]);
  const sales = useStore((s) => s.sales);
  const expenses = useStore((s) => s.expenses);
  const dues = useStore((s) => s.dues);
  const currency = useStore((s) => s.settings.currency);
  const openingCashBalance = useStore((s) => s.settings.openingCashBalance);
  const recordSale = useStore((s) => s.recordSale);
  const updateSale = useStore((s) => s.updateSale);
  const deleteSale = useStore((s) => s.deleteSale);
  const recordExpense = useStore((s) => s.recordExpense);
  const updateExpense = useStore((s) => s.updateExpense);
  const deleteExpense = useStore((s) => s.deleteExpense);
  const updateDue = useStore((s) => s.updateDue);
  const stockIn = useStore((s) => s.stockIn);

  const [tab, setTab] = useState<"sale" | "expense">("sale");

  // Sell a product
  const [saleProductId, setSaleProductId] = useState("");
  const [saleQty, setSaleQty] = useState(1);
  const [salePayment, setSalePayment] = useState<PaymentMethod>("cash");
  const [saleCustomer, setSaleCustomer] = useState("");
  const [saleNote, setSaleNote] = useState("");
  const [saleError, setSaleError] = useState("");

  // Quick cash sale
  const [quickAmount, setQuickAmount] = useState(0);
  const [quickNote, setQuickNote] = useState("");
  const [quickPayment, setQuickPayment] = useState<PaymentMethod>("cash");
  const [quickError, setQuickError] = useState("");

  // Expense
  const [expAmount, setExpAmount] = useState(0);
  const [expCategory, setExpCategory] = useState<ExpenseCategory>("inventory_purchase");
  const [expPayment, setExpPayment] = useState<PaymentMethod>("cash");
  const [expSupplier, setExpSupplier] = useState("");
  const [expNote, setExpNote] = useState("");
  const [expProductId, setExpProductId] = useState("");
  const [expQty, setExpQty] = useState(1);
  const [expDate, setExpDate] = useState(todayISO());
  const [expError, setExpError] = useState("");

  const [confirmOverstockOpen, setConfirmOverstockOpen] = useState(false);

  const [editingSale, setEditingSale] = useState<Sale | null>(null);
  const [editSaleError, setEditSaleError] = useState("");
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null);
  const [deleteSaleTarget, setDeleteSaleTarget] = useState<Sale | null>(null);
  const [deleteExpenseTarget, setDeleteExpenseTarget] = useState<Expense | null>(null);
  const [editingDuePayment, setEditingDuePayment] = useState<{ due: Due; payment: DuePayment } | null>(null);
  const [deleteDuePaymentTarget, setDeleteDuePaymentTarget] = useState<{ due: Due; payment: DuePayment } | null>(null);

  const selectedProduct = products.find((p) => p.id === saleProductId);

  const moneyIn = cashReceivedFromSales(sales) + duePaymentsTotal(dues, "customer");
  const moneyOut = cashPaidForExpenses(expenses) + duePaymentsTotal(dues, "supplier");
  const cash = cashOnHand(openingCashBalance, sales, expenses, dues);

  async function submitSale(allowOverstock = false) {
    setSaleError("");
    if (!selectedProduct) {
      setSaleError(t("money.chooseProductFirst"));
      return;
    }
    const result = await recordSale({
      productId: selectedProduct.id,
      productName: selectedProduct.name,
      quantity: saleQty,
      unitPrice: selectedProduct.sell,
      total: selectedProduct.sell * saleQty,
      paymentMethod: salePayment,
      customerName: salePayment === "credit" ? saleCustomer : undefined,
      note: saleNote || undefined,
      isQuickCash: false,
      allowOverstock,
    });
    if (!result.ok) {
      if (result.insufficientStock && !allowOverstock) {
        setConfirmOverstockOpen(true);
        return;
      }
      setSaleError(result.error ?? t("auth.genericError"));
      return;
    }
    setConfirmOverstockOpen(false);
    setSaleProductId("");
    setSaleQty(1);
    setSaleNote("");
    setSaleCustomer("");
  }

  function submitQuickSale() {
    setQuickError("");
    // A tiny positive amount (e.g. 0.001) rounds to "0.00" once formatted, so it must be
    // rejected the same as a literal zero — otherwise a technically-nonzero sale creates a
    // visible "+₹0.00" row that looks exactly like the zero-amount bug this guards against.
    if (Math.round(quickAmount * 100) < 1) {
      setQuickError(t("money.invalidAmount"));
      return;
    }
    if (quickAmount > MAX_AMOUNT) {
      setQuickError(t("money.amountTooHigh"));
      return;
    }
    recordSale({
      productName: "Cash sale",
      quantity: 1,
      unitPrice: quickAmount,
      total: quickAmount,
      paymentMethod: quickPayment,
      note: quickNote || undefined,
      isQuickCash: true,
    });
    setQuickAmount(0);
    setQuickNote("");
  }

  function submitExpense() {
    setExpError("");
    if (Math.round(expAmount * 100) < 1) {
      setExpError(t("money.invalidAmount"));
      return;
    }
    if (expAmount > MAX_AMOUNT) {
      setExpError(t("money.amountTooHigh"));
      return;
    }
    recordExpense({
      amount: expAmount,
      category: expCategory,
      paymentMethod: expPayment,
      supplierName: expPayment === "credit" ? expSupplier : undefined,
      note: expNote || undefined,
      // A bare "YYYY-MM-DD" from the date input, given an explicit local time-of-day rather
      // than passed as-is — expense.date is read elsewhere via localDateOf(), which expects a
      // full instant and would otherwise re-parse a date-only string as UTC midnight and
      // shift it a day for anyone west of UTC.
      date: new Date(`${expDate}T00:00:00`).toISOString(),
    });
    if (expCategory === "inventory_purchase" && expProductId && expQty > 0) {
      stockIn(expProductId, expQty, expNote || undefined);
    }
    setExpAmount(0);
    setExpNote("");
    setExpSupplier("");
    setExpProductId("");
    setExpQty(1);
    setExpDate(todayISO());
  }

  // Every one of these rows feeds directly into Money In / Money Out / Cash on hand above —
  // none of them are filtered out or truncated here, so the totals can always be traced back
  // to a visible row. Only the on-screen list is paginated (via showAllTransactions), never
  // the underlying data the totals are computed from.
  const allTransactions = useMemo(() => {
    const s = sales.map((sale) => ({ kind: "sale" as const, date: sale.date, sale }));
    const e = expenses.map((expense) => ({ kind: "expense" as const, date: expense.date, expense }));
    const d = dues.flatMap((due) =>
      due.payments.map((payment) => ({ kind: "duePayment" as const, date: payment.date, due, payment }))
    );
    return [...s, ...e, ...d].sort((a, b) => (a.date < b.date ? 1 : -1));
  }, [sales, expenses, dues]);

  const [showAllTransactions, setShowAllTransactions] = useState(false);
  const [search, setSearch] = useState("");
  const [dateRange, setDateRange] = useState<DateRange>("all");
  const RECENT_TRANSACTIONS_PREVIEW = 25;
  // The text a row is searchable by: the description it shows — product name
  // (or "Cash sale"), expense category, or who the due payment is from/to —
  // plus its note. Same case-insensitive substring match as the Inventory
  // product search. A plain filter, not a memo: the translated text comes
  // from `t`, a fresh closure every render, so a useMemo here would either
  // re-run every render anyway or trip the exhaustive-deps rule.
  const searchQuery = search.trim().toLowerCase();
  const today = todayISO();
  const last7Start = addDays(today, -6);
  const thisMonth = today.slice(0, 7);
  const filteredTransactions = allTransactions.filter((tx) => {
    if (dateRange !== "all") {
      // Local calendar date: full timestamps via localDateOf, due-payment
      // dates are already plain local "YYYY-MM-DD".
      const d = tx.kind === "duePayment" ? tx.date.slice(0, 10) : localDateOf(tx.date);
      if (dateRange === "today" && d !== today) return false;
      if (dateRange === "last7" && d < last7Start) return false;
      if (dateRange === "thisMonth" && d.slice(0, 7) !== thisMonth) return false;
    }
    if (!searchQuery) return true;
    const text =
      tx.kind === "sale"
        ? `${tx.sale.isQuickCash ? t("money.cashSaleLabel") : tx.sale.productName} ${tx.sale.note ?? ""}`
        : tx.kind === "expense"
          ? `${t(`enums.expenseCategory.${tx.expense.category}`)} ${tx.expense.note ?? ""}`
          : t(tx.due.type === "customer" ? "money.duePaymentFromLabel" : "money.duePaymentToLabel", { name: tx.due.name });
    return text.toLowerCase().includes(searchQuery);
  });
  const recentTransactions = showAllTransactions ? filteredTransactions : filteredTransactions.slice(0, RECENT_TRANSACTIONS_PREVIEW);

  function exportTransactions() {
    downloadCsvFile("transactions.csv", [
      ["date", "type", "description", "amount", "paymentMethod"],
      ...allTransactions.map((tx) => {
        if (tx.kind === "sale") {
          return [localDateOf(tx.sale.date), "sale", tx.sale.isQuickCash ? "Cash sale" : tx.sale.productName, tx.sale.total, tx.sale.paymentMethod];
        }
        if (tx.kind === "expense") {
          return [localDateOf(tx.expense.date), "expense", tx.expense.category, -tx.expense.amount, tx.expense.paymentMethod];
        }
        return [
          tx.payment.date,
          "duePayment",
          t(tx.due.type === "customer" ? "money.duePaymentFromLabel" : "money.duePaymentToLabel", { name: tx.due.name }),
          tx.due.type === "customer" ? tx.payment.amount : -tx.payment.amount,
          "",
        ];
      }),
    ]);
  }

  return (
    <div>
      <div className="mb-6 flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">{t("money.title")}</h1>
          <p className="mt-1 text-sm text-gray-500">{t("money.subtitle")}</p>
        </div>
        <Button variant="outline" icon={<Download size={16} />} onClick={exportTransactions}>
          {t("settings.exportCsvBtn")}
        </Button>
      </div>

      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatBlock icon={<ArrowDownCircle size={18} />} label={t("money.moneyIn")} value={formatMoney(moneyIn, currency)} tone="green" sub={t("money.allTimeLabel")} />
        <StatBlock icon={<ArrowUpCircle size={18} />} label={t("money.moneyOut")} value={formatMoney(moneyOut, currency)} tone="red" sub={t("money.allTimeLabel")} />
        <StatBlock icon={<Wallet size={18} />} label={t("money.cashOnHand")} value={formatMoney(cash, currency)} tone="brand" sub={t("money.allTimeLabel")} />
      </div>

      {/* Credit rows appear in the transaction list below but are excluded from these
          totals (they're IOUs, tracked as dues until paid). Without this note, a user
          summing the visible rows gets a different figure than the totals above and
          has no way to tell why. */}
      {(sales.some((s) => s.paymentMethod === "credit") || expenses.some((e) => e.paymentMethod === "credit")) && (
        <p className="-mt-2 mb-6 text-xs text-gray-400">{t("money.creditExclusionNote")}</p>
      )}

      <div className="mb-4 grid grid-cols-2 rounded-lg bg-gray-100 p-1">
        <button
          onClick={() => setTab("sale")}
          className={`cursor-pointer rounded-md py-2.5 text-sm font-semibold ${tab === "sale" ? "bg-white shadow-sm text-gray-900" : "text-gray-500"}`}
        >
          {t("money.tabRecordSale")}
        </button>
        <button
          onClick={() => setTab("expense")}
          className={`cursor-pointer rounded-md py-2.5 text-sm font-semibold ${tab === "expense" ? "bg-white shadow-sm text-gray-900" : "text-gray-500"}`}
        >
          {t("money.tabRecordExpense")}
        </button>
      </div>

      {tab === "sale" && (
        <div className="mb-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Card className="p-6">
            <h2 className="mb-4 text-base font-semibold text-gray-900">{t("money.sellProductTitle")}</h2>
            <div className="space-y-4">
              <div>
                <Label>{t("money.productLabel")}</Label>
                <Select value={saleProductId} onChange={(e) => setSaleProductId(e.target.value)}>
                  <option value="">{t("money.chooseProduct")}</option>
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {t("money.productOption", { name: p.name, stock: p.stock, unit: t(`enums.unit.${p.unit}`) })}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label>{t("money.quantitySoldLabel")}</Label>
                <NumberInput value={saleQty} onChange={setSaleQty} />
              </div>
              <div>
                <Label>{t("money.paymentMethodLabel")}</Label>
                <Select value={salePayment} onChange={(e) => setSalePayment(e.target.value as PaymentMethod)}>
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {t(`enums.paymentMethod.${m}`)}
                    </option>
                  ))}
                </Select>
              </div>
              {salePayment === "credit" && (
                <div>
                  <Label>{t("money.customerNameLabel")}</Label>
                  <Input value={saleCustomer} onChange={(e) => setSaleCustomer(e.target.value)} placeholder={t("money.whoOwesPlaceholder")} />
                  <p className="mt-1 text-xs text-gray-400">{t("money.addedToDuesNote")}</p>
                </div>
              )}
              <div>
                <Label>{t("money.noteOptionalLabel")}</Label>
                <Input maxLength={NOTE_MAX_LENGTH} value={saleNote} onChange={(e) => setSaleNote(e.target.value)} />
              </div>
              {/* A negative quantity is rejected on submit, so the live preview must not
                  show a negative total for it. Quantity 0 still shows ₹0.00 as before. */}
              {selectedProduct && saleQty >= 0 && (
                <p className="text-sm text-gray-500">
                  {t("money.totalLabel", { amount: formatMoney(selectedProduct.sell * saleQty, currency) })}
                </p>
              )}
              {saleError && <p className="text-sm text-red-600">{saleError}</p>}
              <Button fullWidth onClick={() => submitSale()}>
                {t("money.recordSaleBtn")}
              </Button>
            </div>
          </Card>

          <Card className="p-6">
            <h2 className="mb-4 text-base font-semibold text-gray-900">{t("money.quickCashTitle")}</h2>
            <div className="space-y-4">
              <div>
                <Label>{t("money.totalAmountLabel")}</Label>
                <NumberInput value={quickAmount} onChange={setQuickAmount} />
              </div>
              <div>
                <Label>{t("money.paymentMethodLabel")}</Label>
                <Select value={quickPayment} onChange={(e) => setQuickPayment(e.target.value as PaymentMethod)}>
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {t(`enums.paymentMethod.${m}`)}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label>{t("money.noteOptionalLabel")}</Label>
                <Input
                  maxLength={NOTE_MAX_LENGTH}
                  value={quickNote}
                  onChange={(e) => setQuickNote(e.target.value)}
                  placeholder={t("money.morningRushPlaceholder")}
                />
              </div>
              {quickError && <p className="text-sm text-red-600">{quickError}</p>}
              <Button fullWidth variant="secondary" onClick={submitQuickSale}>
                {t("money.addToTodaysSalesBtn")}
              </Button>
            </div>
          </Card>
        </div>
      )}

      {tab === "expense" && (
        <Card className="mb-6 p-6">
          <h2 className="mb-4 text-base font-semibold text-gray-900">{t("money.recordExpenseTitle")}</h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <Label>{t("money.amountLabel")}</Label>
              <NumberInput value={expAmount} onChange={setExpAmount} />
            </div>
            <div>
              <Label>{t("money.expenseDateLabel")}</Label>
              <Input type="date" max={todayISO()} value={expDate} onChange={(e) => setExpDate(e.target.value)} />
            </div>
            <div>
              <Label>{t("money.categoryLabel")}</Label>
              <Select value={expCategory} onChange={(e) => setExpCategory(e.target.value as ExpenseCategory)}>
                {EXPENSE_CATEGORY_VALUES.map((c) => (
                  <option key={c} value={c}>
                    {t(`enums.expenseCategory.${c}`)}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label>{t("money.paymentMethodLabel")}</Label>
              <Select value={expPayment} onChange={(e) => setExpPayment(e.target.value as PaymentMethod)}>
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {t(`enums.paymentMethod.${m}`)}
                  </option>
                ))}
              </Select>
            </div>
            {expPayment === "credit" && (
              <div>
                <Label>{t("money.supplierNameLabel")}</Label>
                <Input value={expSupplier} onChange={(e) => setExpSupplier(e.target.value)} placeholder={t("money.whoOwePlaceholder")} />
              </div>
            )}
            {expCategory === "inventory_purchase" && (
              <>
                <div>
                  <Label>{t("money.linkProductLabel")}</Label>
                  <Select value={expProductId} onChange={(e) => setExpProductId(e.target.value)}>
                    <option value="">{t("money.linkProductNone")}</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {t("money.productOption", { name: p.name, stock: p.stock, unit: t(`enums.unit.${p.unit}`) })}
                      </option>
                    ))}
                  </Select>
                </div>
                {expProductId && (
                  <div>
                    <Label>{t("money.quantityReceivedLabel")}</Label>
                    <NumberInput value={expQty} onChange={setExpQty} />
                  </div>
                )}
              </>
            )}
            <div className="sm:col-span-2">
              <Label>{t("money.noteOptionalLabel")}</Label>
              <Input maxLength={NOTE_MAX_LENGTH} value={expNote} onChange={(e) => setExpNote(e.target.value)} />
            </div>
          </div>
          {expPayment === "credit" && (
            <p className="mt-2 text-xs text-gray-400">{t("money.addedToDuesSupplierNote")}</p>
          )}
          {expCategory === "inventory_purchase" && expProductId && (
            <p className="mt-2 text-xs text-gray-400">{t("money.linkProductNote")}</p>
          )}
          {expError && <p className="mt-2 text-sm text-red-600">{expError}</p>}
          <Button className="mt-4" onClick={submitExpense}>
            {t("money.recordExpenseBtn")}
          </Button>
        </Card>
      )}

      <div className="mb-4 flex items-center gap-3">
        <div className="relative flex-1">
          <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <Input placeholder={t("money.searchPlaceholder")} className="pl-9" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        {DATE_RANGE_OPTIONS.map((option) => (
          <button
            key={option.value}
            onClick={() => setDateRange(option.value)}
            className={`cursor-pointer rounded-lg border px-3.5 py-2.5 text-sm font-medium ${
              dateRange === option.value ? "border-brand-500 bg-brand-50 text-brand-700" : "border-gray-200 bg-white text-gray-600"
            }`}
          >
            {t(option.labelKey)}
          </button>
        ))}
      </div>

      <Card className="p-6">
        <h2 className="mb-4 text-base font-semibold text-gray-900">{t("money.recentTransactionsTitle")}</h2>
        {filteredTransactions.length === 0 ? (
          <p className="py-6 text-center text-sm text-gray-400">
            {search.trim() ? t("money.noMatchingTransactions") : t("money.noTransactions")}
          </p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {recentTransactions.map((tx) =>
              tx.kind === "duePayment" ? (
                <li
                  key={tx.payment.id}
                  className="flex items-center justify-between py-3"
                  // An explicit, complete label on the row itself — rather than relying on an
                  // assistive technology to correctly compute one by walking the nested
                  // paragraphs/spans below — so the full content (who, when, how much) is
                  // always announced as one clear whole regardless of how any particular
                  // screen reader's own accessible-name computation happens to handle this
                  // layout. A real failure seen in testing: some transaction rows were heard
                  // with no product/party name at all, even though the same text was visibly
                  // on screen.
                  aria-label={`${t(tx.due.type === "customer" ? "money.duePaymentFromLabel" : "money.duePaymentToLabel", { name: tx.due.name })}, ${
                    formatDate(tx.payment.date, language) || t("common.dash")
                  }, ${tx.due.type === "customer" ? "+" : "-"}${formatMoney(tx.payment.amount, currency)}`}
                >
                  <div>
                    <p className="text-sm font-semibold text-gray-800">
                      {t(tx.due.type === "customer" ? "money.duePaymentFromLabel" : "money.duePaymentToLabel", { name: tx.due.name })}
                    </p>
                    <p className="text-xs text-gray-400">
                      {formatDate(tx.payment.date, language) || t("common.dash")}
                      {/* Overpayment excess stays visible on the row itself
                          (FF-177): the full amount received is recorded, and
                          the part beyond what was owed is named here. */}
                      {duePaymentExcess(tx.due, tx.payment.id) > 0 &&
                        ` · ${t("money.duePaymentExtraNote", { amount: formatMoney(duePaymentExcess(tx.due, tx.payment.id), currency) })}`}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className={`font-semibold ${tx.due.type === "customer" ? "text-brand-600" : "text-red-500"}`}>
                      {tx.due.type === "customer" ? "+" : "-"}
                      {formatMoney(tx.payment.amount, currency)}
                    </span>
                    <RowAction
                      label={t("common.edit")}
                      onClick={() => setEditingDuePayment({ due: tx.due, payment: tx.payment })}
                    >
                      <Pencil size={14} />
                    </RowAction>
                    <RowAction
                      label={t("common.delete")}
                      danger
                      onClick={() => setDeleteDuePaymentTarget({ due: tx.due, payment: tx.payment })}
                    >
                      <Trash2 size={14} />
                    </RowAction>
                  </div>
                </li>
              ) : tx.kind === "sale" ? (
                <li
                  key={tx.sale.id}
                  className="flex items-center justify-between py-3"
                  aria-label={`${tx.sale.isQuickCash ? t("money.cashSaleLabel") : tx.sale.productName}, ${formatDate(
                    localDateOf(tx.sale.date),
                    language
                  )}, ${tx.sale.quantity} × ${formatMoney(tx.sale.unitPrice, currency)}, ${t(`enums.paymentMethod.${tx.sale.paymentMethod}`)}, +${formatMoney(
                    tx.sale.total,
                    currency
                  )}`}
                >
                  <div>
                    <p className="text-sm font-semibold text-gray-800">
                      {tx.sale.isQuickCash ? t("money.cashSaleLabel") : tx.sale.productName}
                    </p>
                    <p className="text-xs text-gray-400">
                      {formatDate(localDateOf(tx.sale.date), language)} · {tx.sale.quantity} × {formatMoney(tx.sale.unitPrice, currency)} · {t(`enums.paymentMethod.${tx.sale.paymentMethod}`)}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-semibold text-brand-600">+{formatMoney(tx.sale.total, currency)}</span>
                    <RowAction
                      label={t("common.edit")}
                      onClick={() => {
                        setEditSaleError("");
                        setEditingSale(tx.sale);
                      }}
                    >
                      <Pencil size={14} />
                    </RowAction>
                    <RowAction label={t("common.delete")} danger onClick={() => setDeleteSaleTarget(tx.sale)}>
                      <Trash2 size={14} />
                    </RowAction>
                  </div>
                </li>
              ) : (
                <li
                  key={tx.expense.id}
                  className="flex items-center justify-between py-3"
                  aria-label={`${t(`enums.expenseCategory.${tx.expense.category}`)}, ${formatDate(localDateOf(tx.expense.date), language)}, ${t(
                    `enums.paymentMethod.${tx.expense.paymentMethod}`
                  )}${tx.expense.note ? `, ${tx.expense.note}` : ""}, -${formatMoney(tx.expense.amount, currency)}`}
                >
                  <div>
                    <p className="text-sm font-semibold text-gray-800">{t(`enums.expenseCategory.${tx.expense.category}`)}</p>
                    <p className="text-xs text-gray-400">
                      {formatDate(localDateOf(tx.expense.date), language)} · {t(`enums.paymentMethod.${tx.expense.paymentMethod}`)} {tx.expense.note ? `· ${tx.expense.note}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-semibold text-red-500">-{formatMoney(tx.expense.amount, currency)}</span>
                    <RowAction label={t("common.edit")} onClick={() => setEditingExpense(tx.expense)}>
                      <Pencil size={14} />
                    </RowAction>
                    <RowAction label={t("common.delete")} danger onClick={() => setDeleteExpenseTarget(tx.expense)}>
                      <Trash2 size={14} />
                    </RowAction>
                  </div>
                </li>
              )
            )}
          </ul>
        )}
        {!showAllTransactions && filteredTransactions.length > RECENT_TRANSACTIONS_PREVIEW && (
          <button
            onClick={() => setShowAllTransactions(true)}
            className="mt-4 w-full cursor-pointer rounded-lg border border-gray-200 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50"
          >
            {t("money.showAllTransactionsBtn", { count: filteredTransactions.length })}
          </button>
        )}
      </Card>

      {/* Edit sale modal */}
      <Modal
        open={!!editingSale}
        onClose={() => {
          setEditingSale(null);
          setEditSaleError("");
        }}
        title={t("money.editSaleTitle")}
      >
        {editingSale && (
          <EditSaleForm
            sale={editingSale}
            currency={currency}
            error={editSaleError}
            onCancel={() => {
              setEditingSale(null);
              setEditSaleError("");
            }}
            onSave={(patch) => {
              const result = updateSale(editingSale.id, patch);
              if (!result.ok) {
                setEditSaleError(result.error ?? t("auth.genericError"));
                return;
              }
              setEditSaleError("");
              setEditingSale(null);
            }}
          />
        )}
      </Modal>

      {/* Edit expense modal */}
      <Modal open={!!editingExpense} onClose={() => setEditingExpense(null)} title={t("money.editExpenseTitle")}>
        {editingExpense && (
          <EditExpenseForm
            expense={editingExpense}
            onCancel={() => setEditingExpense(null)}
            onSave={(patch) => {
              updateExpense(editingExpense.id, patch);
              setEditingExpense(null);
            }}
          />
        )}
      </Modal>

      {/* Edit due payment modal */}
      <Modal open={!!editingDuePayment} onClose={() => setEditingDuePayment(null)} title={t("money.editDuePaymentTitle")}>
        {editingDuePayment && (
          <EditDuePaymentForm
            payment={editingDuePayment.payment}
            onCancel={() => setEditingDuePayment(null)}
            onSave={(amount, date) => {
              updateDue(editingDuePayment.due.id, {
                payments: editingDuePayment.due.payments.map((p) =>
                  p.id === editingDuePayment.payment.id ? { ...p, amount, date } : p
                ),
              });
              setEditingDuePayment(null);
            }}
          />
        )}
      </Modal>

      <ConfirmDialog
        open={!!deleteSaleTarget}
        title={t("money.deleteSaleTitle")}
        message={t("money.deleteSaleMsg")}
        confirmLabel={t("common.delete")}
        danger
        onConfirm={() => {
          if (deleteSaleTarget) deleteSale(deleteSaleTarget.id);
          setDeleteSaleTarget(null);
        }}
        onCancel={() => setDeleteSaleTarget(null)}
      />

      <ConfirmDialog
        open={!!deleteExpenseTarget}
        title={t("money.deleteExpenseTitle")}
        message={t("money.deleteExpenseMsg")}
        confirmLabel={t("common.delete")}
        danger
        onConfirm={() => {
          if (deleteExpenseTarget) deleteExpense(deleteExpenseTarget.id);
          setDeleteExpenseTarget(null);
        }}
        onCancel={() => setDeleteExpenseTarget(null)}
      />

      <ConfirmDialog
        open={!!deleteDuePaymentTarget}
        title={t("money.deleteDuePaymentTitle")}
        message={t("money.deleteDuePaymentMsg")}
        confirmLabel={t("common.delete")}
        danger
        onConfirm={() => {
          if (deleteDuePaymentTarget) {
            updateDue(deleteDuePaymentTarget.due.id, {
              payments: deleteDuePaymentTarget.due.payments.filter((p) => p.id !== deleteDuePaymentTarget.payment.id),
            });
          }
          setDeleteDuePaymentTarget(null);
        }}
        onCancel={() => setDeleteDuePaymentTarget(null)}
      />

      <ConfirmDialog
        open={confirmOverstockOpen}
        title={t("money.overstockConfirmTitle")}
        message={
          selectedProduct
            ? t("money.overstockConfirmMsg", { stock: selectedProduct.stock, unit: t(`enums.unit.${selectedProduct.unit}`) })
            : ""
        }
        confirmLabel={t("money.sellAnywayBtn")}
        danger
        onConfirm={() => submitSale(true)}
        onCancel={() => setConfirmOverstockOpen(false)}
      />
    </div>
  );
}

function EditSaleForm({
  sale,
  currency,
  error,
  onSave,
  onCancel,
}: {
  sale: Sale;
  currency: Currency;
  error?: string;
  onSave: (patch: Partial<Sale>) => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [quantity, setQuantity] = useState(sale.quantity);
  const [unitPrice, setUnitPrice] = useState(sale.unitPrice);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(sale.paymentMethod);
  const [note, setNote] = useState(sale.note ?? "");

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>{t("money.quantitySoldLabel")}</Label>
          <NumberInput value={quantity} onChange={setQuantity} />
        </div>
        <div>
          <Label>{t("inventory.sellPriceLabel")}</Label>
          <NumberInput value={unitPrice} onChange={setUnitPrice} />
        </div>
      </div>
      <div>
        <Label>{t("money.paymentMethodLabel")}</Label>
        <Select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}>
          {PAYMENT_METHODS.map((m) => (
            <option key={m} value={m}>
              {t(`enums.paymentMethod.${m}`)}
            </option>
          ))}
        </Select>
      </div>
      <div>
        <Label>{t("dues.noteLabel")}</Label>
        <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      {/* A negative quantity is rejected on save, so the live preview must not show a
          negative total for it — same guard as the record-sale preview (P-208).
          Quantity 0 still shows ₹0.00 as before. */}
      {quantity >= 0 && (
        <p className="text-sm text-gray-500">
          {t("money.newTotalLabel", { amount: formatMoney(quantity * unitPrice, currency) })}
        </p>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex gap-2">
        <Button variant="outline" fullWidth onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button
          fullWidth
          onClick={() =>
            onSave({ quantity, unitPrice, total: quantity * unitPrice, paymentMethod, note: note || undefined, date: nowISO() })
          }
        >
          {t("money.saveChangesBtn")}
        </Button>
      </div>
    </div>
  );
}

function EditExpenseForm({
  expense,
  onSave,
  onCancel,
}: {
  expense: Expense;
  onSave: (patch: Partial<Expense>) => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [amount, setAmount] = useState(expense.amount);
  const [category, setCategory] = useState<ExpenseCategory>(expense.category);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(expense.paymentMethod);
  const [note, setNote] = useState(expense.note ?? "");
  const [date, setDate] = useState(localDateOf(expense.date));
  const [error, setError] = useState("");

  return (
    <div className="space-y-4">
      <div>
        <Label>{t("money.amountLabel")}</Label>
        <NumberInput value={amount} onChange={setAmount} />
      </div>
      <div>
        <Label>{t("money.expenseDateLabel")}</Label>
        <Input type="date" max={todayISO()} value={date} onChange={(e) => setDate(e.target.value)} />
      </div>
      <div>
        <Label>{t("money.categoryLabel")}</Label>
        <Select value={category} onChange={(e) => setCategory(e.target.value as ExpenseCategory)}>
          {EXPENSE_CATEGORY_VALUES.map((c) => (
            <option key={c} value={c}>
              {t(`enums.expenseCategory.${c}`)}
            </option>
          ))}
        </Select>
      </div>
      <div>
        <Label>{t("money.paymentMethodLabel")}</Label>
        <Select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}>
          {PAYMENT_METHODS.map((m) => (
            <option key={m} value={m}>
              {t(`enums.paymentMethod.${m}`)}
            </option>
          ))}
        </Select>
      </div>
      <div>
        <Label>{t("dues.noteLabel")}</Label>
        <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex gap-2">
        <Button variant="outline" fullWidth onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button
          fullWidth
          onClick={() => {
            if (amount <= 0) {
              setError(t("money.invalidAmount"));
              return;
            }
            onSave({ amount, category, paymentMethod, note: note || undefined, date: new Date(`${date}T00:00:00`).toISOString() });
          }}
        >
          {t("money.saveChangesBtn")}
        </Button>
      </div>
    </div>
  );
}

function EditDuePaymentForm({
  payment,
  onSave,
  onCancel,
}: {
  payment: DuePayment;
  onSave: (amount: number, date: string) => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [amount, setAmount] = useState(payment.amount);
  // Payment dates are stored as plain "YYYY-MM-DD" (see addDuePayment), so the
  // stored value is already a valid date-input value — no localDateOf(), which
  // would re-parse a date-only string as UTC midnight and shift it a day.
  const [date, setDate] = useState(payment.date.slice(0, 10));
  const [error, setError] = useState("");
  // No upper cap at the amount owed: a payment can legitimately exceed what
  // was outstanding (the customer paid extra), and the full amount received
  // is what the books must show (FF-177). The old cap here also blocked
  // saving ANY edit — even just the date — to an overpayment recorded from
  // the Dues page, unless the amount was first cut down to what was owed,
  // silently deleting the excess from cash.

  return (
    <div className="space-y-4">
      <div>
        <Label>{t("money.amountLabel")}</Label>
        <NumberInput value={amount} onChange={setAmount} />
      </div>
      <div>
        <Label>{t("money.expenseDateLabel")}</Label>
        <Input type="date" max={todayISO()} value={date} onChange={(e) => setDate(e.target.value)} />
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex gap-2">
        <Button variant="outline" fullWidth onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button
          fullWidth
          onClick={() => {
            if (amount <= 0) {
              setError(t("money.invalidAmount"));
              return;
            }
            // A cleared date keeps the original payment date rather than saving
            // an empty date the list and the month chart cannot place.
            onSave(amount, date || payment.date.slice(0, 10));
          }}
        >
          {t("money.saveChangesBtn")}
        </Button>
      </div>
    </div>
  );
}

function StatBlock({
  icon,
  label,
  value,
  tone,
  sub,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  tone: "green" | "red" | "brand";
  sub?: string;
}) {
  const toneClasses = {
    green: "bg-brand-50 text-brand-700",
    red: "bg-red-50 text-red-600",
    brand: "bg-brand-50 text-brand-700",
  }[tone];
  return (
    <Card className="p-5">
      <div className={`mb-3 flex h-9 w-9 items-center justify-center rounded-lg ${toneClasses}`}>{icon}</div>
      <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">{label}</p>
      <p className="mt-1 text-2xl font-bold text-gray-900">{value}</p>
      {sub && <p className="mt-1 text-xs text-gray-400">{sub}</p>}
    </Card>
  );
}

function RowAction({
  children,
  onClick,
  danger,
  label,
}: {
  children: React.ReactNode;
  onClick: () => void;
  danger?: boolean;
  label: string;
}) {
  return (
    <button
      onClick={onClick}
      title={label}
      aria-label={label}
      className={`cursor-pointer rounded-md p-1.5 hover:bg-gray-100 ${danger ? "text-red-500" : "text-gray-400"}`}
    >
      {children}
    </button>
  );
}
