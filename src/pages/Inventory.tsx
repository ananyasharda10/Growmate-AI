import { useMemo, useState } from "react";
import {
  ArrowDownCircle,
  ArrowUpCircle,
  Clock,
  Download,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
} from "lucide-react";
import { useStore } from "../store/useStore";
import { useT } from "../lib/i18n/useT";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { Badge } from "../components/ui/Badge";
import { Modal, ConfirmDialog } from "../components/ui/Modal";
import { Input, Label, NumberInput, Select, Textarea } from "../components/ui/Field";
import { formatMoney } from "../lib/currency";
import { formatDate } from "../lib/dateFormat";
import { UNITS, type Product, type StockMovementType, type Unit } from "../types";
import {
  avgDailySalesQty,
  estimatedDaysRemaining,
  grossMarginPercent,
  isExpired,
  isExpiringSoon,
} from "../lib/calculations";
import { todayISO } from "../lib/id";
import { downloadCsvFile } from "../lib/exportCsv";

const emptyForm = {
  name: "",
  unit: "piece" as Unit,
  cost: 0,
  sell: 0,
  stock: 0,
  reorderLevel: 5,
  expiryDate: "",
  supplier: "",
};

interface ProductFormPayload {
  name: string;
  unit: Unit;
  cost: number;
  sell: number;
  stock: number;
  reorderLevel: number;
  expiryDate?: string;
  supplier?: string;
}

const LARGE_QTY_THRESHOLD = 10000;
const MAX_NAME_LENGTH = 100;

// Only pairs where a straightforward numeric conversion actually makes sense. Anything else
// (e.g. piece <-> kg) has no sensible automatic factor, so the user is only ever offered to
// keep the number as-is for those.
const UNIT_CONVERSION: Partial<Record<Unit, Partial<Record<Unit, number>>>> = {
  kg: { gram: 1000, lb: 2.2046226218 },
  gram: { kg: 0.001, lb: 0.0022046226 },
  lb: { kg: 0.45359237, gram: 453.59237 },
  litre: { ml: 1000 },
  ml: { litre: 0.001 },
};

function getConversionFactor(from: Unit, to: Unit): number | undefined {
  return UNIT_CONVERSION[from]?.[to];
}
const MAX_PRICE = 10_000_000;
const MAX_DISPLAYED_DAYS = 999;

export function Inventory() {
  const { t, language } = useT();
  const products = useStore((s) => s.products);
  const sales = useStore((s) => s.sales);
  const movements = useStore((s) => s.movements);
  const addProduct = useStore((s) => s.addProduct);
  const updateProduct = useStore((s) => s.updateProduct);
  const deleteProduct = useStore((s) => s.deleteProduct);
  const restoreProduct = useStore((s) => s.restoreProduct);
  const permanentlyDeleteProduct = useStore((s) => s.permanentlyDeleteProduct);
  const stockIn = useStore((s) => s.stockIn);
  const stockAdjust = useStore((s) => s.stockAdjust);
  const currency = useStore((s) => s.settings.currency);
  const defaultLowStock = useStore((s) => s.settings.defaultLowStockLevel);

  const [search, setSearch] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [formError, setFormError] = useState("");

  const [stockInTarget, setStockInTarget] = useState<Product | null>(null);
  const [stockInQty, setStockInQty] = useState(1);
  const [stockInNote, setStockInNote] = useState("");
  const [stockInError, setStockInError] = useState("");

  const [adjustTarget, setAdjustTarget] = useState<Product | null>(null);
  const [adjustType, setAdjustType] = useState<StockMovementType>("damaged");
  const [adjustQty, setAdjustQty] = useState(1);
  const [adjustNote, setAdjustNote] = useState("");
  const [adjustError, setAdjustError] = useState("");

  const [pendingLargeQty, setPendingLargeQty] = useState<{ type: "stockIn" | "adjust" | "productForm"; qty: number } | null>(null);
  const [pendingProductPayload, setPendingProductPayload] = useState<ProductFormPayload | null>(null);
  const [pendingProductResultMsg, setPendingProductResultMsg] = useState<string | null>(null);
  const [pendingUnitChange, setPendingUnitChange] = useState<{ payload: ProductFormPayload; from: Unit; to: Unit } | null>(null);
  const [unitChangeResultMsg, setUnitChangeResultMsg] = useState<string | null>(null);
  const [pendingZeroStock, setPendingZeroStock] = useState<ProductFormPayload | null>(null);
  const [pendingBelowCost, setPendingBelowCost] = useState<ProductFormPayload | null>(null);

  const [historyTarget, setHistoryTarget] = useState<Product | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Product | null>(null);
  const [deleteResultMsg, setDeleteResultMsg] = useState<string | null>(null);
  const [deleteForeverTarget, setDeleteForeverTarget] = useState<Product | null>(null);

  const visibleProducts = useMemo(() => {
    return products
      .filter((p) => (showArchived ? p.archived : !p.archived))
      .filter((p) => p.name.toLowerCase().includes(search.toLowerCase()));
  }, [products, search, showArchived]);
  const archivedCount = products.filter((p) => p.archived).length;

  // Includes archived products in the match — an archived product keeps its name, so adding a
  // new active product with the exact same name is just as much a duplicate as two active
  // products sharing a name, even though it previously went unflagged (a real failure seen in
  // testing: archiving a product and re-adding it under the same name created a silent
  // duplicate with no warning, since the check only ever looked at active products).
  const matchingProduct = useMemo(() => {
    const key = form.name.trim().toLowerCase();
    if (!key) return undefined;
    return products.find((p) => p.id !== editing?.id && p.name.trim().toLowerCase() === key);
  }, [form.name, products, editing]);

  const negativeMargin = Number(form.cost) > 0 && Number(form.sell) > 0 && Number(form.cost) > Number(form.sell);

  function openAdd() {
    setEditing(null);
    setForm({ ...emptyForm, reorderLevel: defaultLowStock });
    setFormError("");
    setFormOpen(true);
  }

  function openEdit(p: Product) {
    setEditing(p);
    setForm({
      name: p.name,
      unit: p.unit,
      cost: p.cost,
      sell: p.sell,
      stock: p.stock,
      reorderLevel: p.reorderLevel,
      expiryDate: p.expiryDate ?? "",
      supplier: p.supplier ?? "",
    });
    setFormError("");
    setFormOpen(true);
  }

  // A validation error from a failed submit is form-level (one shared formError string),
  // so it goes stale the moment the user edits any field — clear it on edit and let the
  // next submit re-derive it, instead of leaving the old message up until then.
  function updateForm(patch: Partial<typeof emptyForm>) {
    setForm({ ...form, ...patch });
    setFormError("");
  }

  function saveForm() {
    const payload = {
      name: form.name.trim(),
      unit: form.unit,
      cost: Number(form.cost),
      sell: Number(form.sell),
      stock: Number(form.stock),
      reorderLevel: Number(form.reorderLevel),
      expiryDate: form.expiryDate || undefined,
      supplier: form.supplier.trim() || undefined,
    };
    if (!payload.name) {
      setFormError(t("inventory.nameRequired"));
      return;
    }
    if (payload.name.length > MAX_NAME_LENGTH) {
      setFormError(t("inventory.nameTooLong", { max: MAX_NAME_LENGTH }));
      return;
    }
    if (payload.sell <= 0) {
      setFormError(t("inventory.invalidSellPrice"));
      return;
    }
    if (payload.cost <= 0) {
      setFormError(t("inventory.invalidCostPrice"));
      return;
    }
    if (payload.stock < 0 || payload.reorderLevel < 0) {
      setFormError(t("inventory.invalidNegativeValue"));
      return;
    }
    if (payload.cost > MAX_PRICE || payload.sell > MAX_PRICE) {
      setFormError(t("inventory.priceTooHigh"));
      return;
    }
    setFormError("");

    // A sell price below cost means every sale loses money — usually a typo, but not always
    // (e.g. a deliberate loss-leader or clearance item), so this asks for confirmation rather
    // than blocking outright. Applies to edits too, not just new products.
    if (payload.sell < payload.cost) {
      setPendingBelowCost(payload);
      return;
    }
    continueAfterBelowCostCheck(payload);
  }

  function continueAfterBelowCostCheck(payload: ProductFormPayload) {
    // A brand-new product with 0 stock is easy to create by mistake (forgot to enter the
    // quantity received) — worth an explicit confirmation, the same way a 0 sell price is
    // rejected outright. Not applied to edits: a stock going down to 0 on an existing
    // product (sold out) is a completely normal, frequent event, not a suspicious one.
    if (!editing && payload.stock === 0) {
      setPendingZeroStock(payload);
      return;
    }

    // Changing the unit relabels the same stock number without converting it (15 litre
    // silently becoming 15 kg) unless the user is explicitly asked what they meant.
    if (editing && editing.unit !== payload.unit && payload.stock > 0) {
      setPendingUnitChange({ payload, from: editing.unit, to: payload.unit });
      return;
    }
    proceedAfterUnitCheck(payload);
  }

  // resultMsg (the unit-change outcome) is only ever shown once the product is actually
  // committed — it must survive an intermediate large-quantity confirmation, not fire the
  // moment the unit choice is made, or it would claim a change was saved before it was.
  function proceedAfterUnitCheck(payload: ProductFormPayload, resultMsg?: string) {
    if (payload.stock > LARGE_QTY_THRESHOLD) {
      setPendingProductPayload(payload);
      setPendingProductResultMsg(resultMsg ?? null);
      setPendingLargeQty({ type: "productForm", qty: payload.stock });
      return;
    }
    commitProductForm(payload, resultMsg);
  }

  function commitProductForm(payload: ProductFormPayload, resultMsg?: string) {
    if (editing) {
      updateProduct(editing.id, payload);
    } else {
      addProduct(payload);
    }
    setFormOpen(false);
    if (resultMsg) setUnitChangeResultMsg(resultMsg);
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    const result = await deleteProduct(deleteTarget.id);
    if (result.archived) {
      setDeleteResultMsg(t("inventory.archivedMsg", { name: deleteTarget.name }));
    }
    setDeleteTarget(null);
  }

  function submitStockIn() {
    if (!stockInTarget) return;
    if (stockInQty <= 0) {
      setStockInError(t("inventory.invalidStockInQty"));
      return;
    }
    setStockInError("");
    if (stockInQty > LARGE_QTY_THRESHOLD) {
      setPendingLargeQty({ type: "stockIn", qty: stockInQty });
      return;
    }
    doStockIn();
  }

  function doStockIn() {
    if (!stockInTarget) return;
    stockIn(stockInTarget.id, stockInQty, stockInNote || undefined);
    setStockInTarget(null);
    setStockInQty(1);
    setStockInNote("");
    setStockInError("");
  }

  function submitAdjust() {
    if (!adjustTarget || adjustQty === 0) return;
    const delta = adjustType === "adjustment" ? adjustQty : -Math.abs(adjustQty);
    if (adjustTarget.stock + delta < 0) {
      setAdjustError(t("inventory.adjustExceedsStock", { stock: adjustTarget.stock, unit: t(`enums.unit.${adjustTarget.unit}`) }));
      return;
    }
    setAdjustError("");
    if (Math.abs(adjustQty) > LARGE_QTY_THRESHOLD) {
      setPendingLargeQty({ type: "adjust", qty: adjustQty });
      return;
    }
    doAdjust();
  }

  function doAdjust() {
    if (!adjustTarget) return;
    const delta = adjustType === "adjustment" ? adjustQty : -Math.abs(adjustQty);
    stockAdjust(adjustTarget.id, adjustType as "damaged" | "expired" | "adjustment", delta, adjustNote || undefined);
    setAdjustTarget(null);
    setAdjustQty(1);
    setAdjustNote("");
  }

  function exportProducts() {
    downloadCsvFile("products.csv", [
      ["name", "unit", "cost", "sell", "stock", "reorderLevel", "expiryDate", "supplier", "archived"],
      ...products.map((p) => [p.name, p.unit, p.cost, p.sell, p.stock, p.reorderLevel, p.expiryDate, p.supplier, String(p.archived)]),
    ]);
  }

  return (
    <div>
      <div className="mb-6 flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">{t("inventory.title")}</h1>
          <p className="mt-1 text-sm text-gray-500">{t("inventory.subtitle")}</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" icon={<Download size={16} />} onClick={exportProducts}>
            {t("settings.exportCsvBtn")}
          </Button>
          <Button icon={<Plus size={16} />} onClick={openAdd}>
            {t("inventory.addProduct")}
          </Button>
        </div>
      </div>

      <div className="mb-4 flex items-center gap-3">
        <div className="relative flex-1">
          <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <Input placeholder={t("inventory.searchPlaceholder")} className="pl-9" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <button
          onClick={() => setShowArchived((v) => !v)}
          className={`cursor-pointer rounded-lg border px-3.5 py-2.5 text-sm font-medium ${
            showArchived ? "border-brand-500 bg-brand-50 text-brand-700" : "border-gray-200 bg-white text-gray-600"
          }`}
        >
          {showArchived ? t("inventory.showingArchived") : t("inventory.showArchived")} ({archivedCount})
        </button>
      </div>

      <Card className="overflow-x-auto">
        <table className="w-full min-w-[900px] text-sm">
          <thead>
            <tr className="border-b border-gray-100 text-left text-xs font-semibold uppercase tracking-wide text-gray-500">
              <th className="px-5 py-3">{t("inventory.colProduct")}</th>
              <th className="px-3 py-3">{t("inventory.colCost")}</th>
              <th className="px-3 py-3">{t("inventory.colSell")}</th>
              <th className="px-3 py-3">{t("inventory.colMargin")}</th>
              <th className="px-3 py-3">{t("inventory.colStock")}</th>
              <th className="px-3 py-3">{t("inventory.colReorder")}</th>
              <th className="px-3 py-3" title={t("inventory.colDaysLeftHint")}>
                {t("inventory.colDaysLeft")}
              </th>
              <th className="px-3 py-3">{t("inventory.colSupplier")}</th>
              <th className="px-5 py-3 text-right">{t("inventory.colActions")}</th>
            </tr>
          </thead>
          <tbody>
            {visibleProducts.length === 0 && (
              <tr>
                <td colSpan={9} className="px-5 py-10 text-center text-gray-400">
                  {t("inventory.noProductsFound")}
                </td>
              </tr>
            )}
            {visibleProducts.map((p) => {
              const low = p.stock <= p.reorderLevel;
              const expSoon = isExpiringSoon(p);
              const expired = isExpired(p);
              const avgQty = avgDailySalesQty(p.id, sales);
              const days = estimatedDaysRemaining(p.stock, avgQty);
              const margin = grossMarginPercent(p.cost, p.sell);
              return (
                <tr key={p.id} className={`border-b border-gray-50 ${low ? "bg-red-50/40" : ""}`}>
                  <td className="px-5 py-3">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-gray-800">{p.name}</span>
                      <span className="text-xs text-gray-400">/{t(`enums.unit.${p.unit}`)}</span>
                      {low && <Badge tone="red">{t("inventory.badgeLow")}</Badge>}
                      {expired && <Badge tone="red">{t("inventory.badgeExpired")}</Badge>}
                      {!expired && expSoon && <Badge tone="amber">{t("inventory.badgeExpiresSoon")}</Badge>}
                      {p.archived && <Badge tone="gray">{t("inventory.badgeArchived")}</Badge>}
                    </div>
                    {p.expiryDate && (
                      <p className="mt-0.5 text-xs text-gray-400">{t("inventory.expiresLabel", { date: formatDate(p.expiryDate, language) })}</p>
                    )}
                  </td>
                  <td className="px-3 py-3 text-gray-600">{formatMoney(p.cost, currency)}</td>
                  <td className="px-3 py-3 text-gray-600">{formatMoney(p.sell, currency)}</td>
                  <td className="px-3 py-3 font-semibold text-brand-700">{margin.toFixed(0)}%</td>
                  <td className="px-3 py-3 font-semibold text-gray-800">
                    {p.stock} {t(`enums.unit.${p.unit}`)}
                  </td>
                  <td className="px-3 py-3 text-gray-500">{p.reorderLevel}</td>
                  <td className="px-3 py-3 text-gray-500">
                    {days === null
                      ? t("common.dash")
                      : days > MAX_DISPLAYED_DAYS
                      ? t("inventory.daysLeftCappedSuffix", { days: MAX_DISPLAYED_DAYS })
                      : t("inventory.daysLeftSuffix", { days })}
                  </td>
                  <td className="px-3 py-3 text-gray-500">{p.supplier || t("common.dash")}</td>
                  <td className="px-5 py-3">
                    <div className="flex items-center justify-end gap-1.5">
                      {p.archived ? (
                        <>
                          <IconAction title={t("inventory.historyTooltip")} onClick={() => setHistoryTarget(p)}>
                            <Clock size={16} />
                          </IconAction>
                          <IconAction title={t("settings.restoreBtn")} onClick={() => restoreProduct(p.id)}>
                            <RotateCcw size={16} />
                          </IconAction>
                          <IconAction title={t("settings.deleteForeverBtn")} onClick={() => setDeleteForeverTarget(p)} danger>
                            <Trash2 size={16} />
                          </IconAction>
                        </>
                      ) : (
                        <>
                          <IconAction
                            title={t("inventory.stockInTooltip")}
                            onClick={() => {
                              // Reset the quantity/note left over from whichever product this
                              // dialog was last used for — otherwise the last-typed value
                              // (e.g. "50") shows up as if it were this product's default.
                              setStockInQty(1);
                              setStockInNote("");
                              setStockInError("");
                              setStockInTarget(p);
                            }}
                          >
                            <ArrowDownCircle size={16} />
                          </IconAction>
                          <IconAction
                            title={t("inventory.adjustTooltip")}
                            onClick={() => {
                              setAdjustError("");
                              setAdjustType("damaged");
                              setAdjustQty(1);
                              setAdjustNote("");
                              setAdjustTarget(p);
                            }}
                          >
                            <ArrowUpCircle size={16} />
                          </IconAction>
                          <IconAction title={t("inventory.historyTooltip")} onClick={() => setHistoryTarget(p)}>
                            <Clock size={16} />
                          </IconAction>
                          <IconAction title={t("inventory.editTooltip")} onClick={() => openEdit(p)}>
                            <Pencil size={16} />
                          </IconAction>
                          <IconAction title={t("inventory.deleteTooltip")} onClick={() => setDeleteTarget(p)} danger>
                            <Trash2 size={16} />
                          </IconAction>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
      {/* Explicit aria-label with the full text, same mitigation as the Money page's
          transaction rows and the Dashboard's stat cards — an accessibility-tree read was
          reported cutting this text off mid-sentence despite the full sentence being visibly
          rendered with no CSS truncation anywhere in this element. */}
      <p className="mt-2 text-xs text-gray-400" aria-label={t("inventory.daysLeftNote")}>
        {t("inventory.daysLeftNote")}
      </p>

      {/* Add / Edit form */}
      <Modal open={formOpen} onClose={() => setFormOpen(false)} title={editing ? t("inventory.editModalTitle") : t("inventory.addModalTitle")}>
        <div className="space-y-4">
          <div>
            <Label>{t("inventory.productNameLabel")}</Label>
            <Input maxLength={MAX_NAME_LENGTH} value={form.name} onChange={(e) => updateForm({ name: e.target.value })} />
            {/* A paste longer than the limit is cut down to exactly MAX_NAME_LENGTH characters
                silently (the browser's own maxlength behavior) — this count is the only
                visible signal that happened, since nothing else would show up as an explicit
                warning. */}
            <p className="mt-1 text-xs text-gray-400">{t("inventory.charCount", { count: form.name.length, max: MAX_NAME_LENGTH })}</p>
          </div>
          {matchingProduct && (
            <p className="rounded-lg border border-amber-100 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              {matchingProduct.archived
                ? t("inventory.duplicateArchivedNameNotice", { name: matchingProduct.name })
                : t("inventory.duplicateNameNotice", { name: matchingProduct.name })}
            </p>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>{t("inventory.unitLabel")}</Label>
              <Select value={form.unit} onChange={(e) => updateForm({ unit: e.target.value as Unit })}>
                {UNITS.map((u) => (
                  <option key={u} value={u}>
                    {t(`enums.unit.${u}`)}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label>{t("inventory.supplierOptionalLabel")}</Label>
              <Input value={form.supplier} onChange={(e) => updateForm({ supplier: e.target.value })} />
            </div>
            <div>
              <Label>{t("inventory.costPriceLabel")}</Label>
              <NumberInput value={form.cost} onChange={(cost) => updateForm({ cost })} />
            </div>
            <div>
              <Label>{t("inventory.sellPriceLabel")}</Label>
              <NumberInput value={form.sell} onChange={(sell) => updateForm({ sell })} />
            </div>
            <div>
              <Label>{t("inventory.stockLabel")}</Label>
              <NumberInput value={form.stock} onChange={(stock) => updateForm({ stock })} />
            </div>
            <div>
              <Label>{t("inventory.reorderLevelLabel")}</Label>
              <NumberInput value={form.reorderLevel} onChange={(reorderLevel) => updateForm({ reorderLevel })} />
            </div>
            <div className="col-span-2">
              <Label>{t("inventory.expiryDateOptionalLabel")}</Label>
              <Input type="date" value={form.expiryDate} onChange={(e) => updateForm({ expiryDate: e.target.value })} min={todayISO()} />
            </div>
          </div>
          {negativeMargin && (
            <p className="rounded-lg border border-amber-100 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              {t("inventory.negativeMarginWarning", { percent: grossMarginPercent(Number(form.cost), Number(form.sell)).toFixed(0) })}
            </p>
          )}
          {formError && <p className="text-sm text-red-600">{formError}</p>}
          <Button fullWidth onClick={saveForm}>
            {matchingProduct
              ? editing
                ? t("inventory.saveAnywayBtn")
                : t("inventory.createSeparateBtn")
              : editing
              ? t("inventory.saveChangesBtn")
              : t("inventory.addProductBtn")}
          </Button>
        </div>
      </Modal>

      {/* Stock in */}
      <Modal open={!!stockInTarget} onClose={() => setStockInTarget(null)} title={t("inventory.stockInTitle", { name: stockInTarget?.name ?? "" })}>
        <div className="space-y-4">
          <div>
            <Label>{t("inventory.quantityUnitLabel", { unit: stockInTarget ? t(`enums.unit.${stockInTarget.unit}`) : "" })}</Label>
            <NumberInput value={stockInQty} onChange={setStockInQty} />
          </div>
          <div>
            <Label>{t("inventory.noteOptionalLabel")}</Label>
            <Textarea rows={2} value={stockInNote} onChange={(e) => setStockInNote(e.target.value)} />
          </div>
          {stockInError && <p className="text-sm text-red-600">{stockInError}</p>}
          <Button fullWidth onClick={submitStockIn}>
            {t("inventory.addStockBtn")}
          </Button>
        </div>
      </Modal>

      {/* Adjust / damage / expire */}
      <Modal
        open={!!adjustTarget}
        onClose={() => {
          setAdjustTarget(null);
          setAdjustError("");
        }}
        title={t("inventory.adjustTitle", { name: adjustTarget?.name ?? "" })}
      >
        <div className="space-y-4">
          <div>
            <Label>{t("inventory.typeLabel")}</Label>
            <Select value={adjustType} onChange={(e) => setAdjustType(e.target.value as StockMovementType)}>
              <option value="damaged">{t("inventory.typeDamaged")}</option>
              <option value="expired">{t("inventory.typeExpired")}</option>
              <option value="adjustment">{t("inventory.typeAdjustment")}</option>
            </Select>
          </div>
          <div>
            <Label>
              {adjustType === "adjustment"
                ? t("inventory.changeQtyLabel")
                : t("inventory.quantityUnitLabel", { unit: adjustTarget ? t(`enums.unit.${adjustTarget.unit}`) : "" })}
            </Label>
            <NumberInput value={adjustQty} onChange={setAdjustQty} />
          </div>
          <div>
            <Label>{t("inventory.noteOptionalLabel")}</Label>
            <Textarea rows={2} value={adjustNote} onChange={(e) => setAdjustNote(e.target.value)} />
          </div>
          {adjustError && <p className="text-sm text-red-600">{adjustError}</p>}
          <Button fullWidth onClick={submitAdjust}>
            {t("inventory.saveBtn")}
          </Button>
        </div>
      </Modal>

      {/* History */}
      <Modal open={!!historyTarget} onClose={() => setHistoryTarget(null)} title={t("inventory.historyTitle", { name: historyTarget?.name ?? "" })}>
        <ul className="divide-y divide-gray-100">
          {movements
            .filter((m) => m.productId === historyTarget?.id)
            // Chronological (oldest first), like a ledger: the newest-first sort
            // listed sales dated before the "Product added" row after it (e.g.
            // Soap Bars sales 10/21 and 10/13 after "Product added" 10/23),
            // which reads as out of order. Compare parsed instants, not raw
            // strings, so date-only and timestamp forms sort the same way.
            .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
            .map((m) => (
              <li key={m.id} className="flex items-center justify-between py-2.5 text-sm">
                <div>
                  <p className="font-medium text-gray-700">{t(`enums.movementType.${m.type}`)}</p>
                  <p className="text-xs text-gray-400">{formatDate(m.date, language)} {m.note ? `· ${m.note}` : ""}</p>
                </div>
                <span className={`font-semibold ${m.quantity >= 0 ? "text-brand-600" : "text-red-500"}`}>
                  {m.quantity >= 0 ? "+" : ""}
                  {m.quantity}
                </span>
              </li>
            ))}
          {movements.filter((m) => m.productId === historyTarget?.id).length === 0 && (
            <li className="py-6 text-center text-sm text-gray-400">{t("inventory.noMovements")}</li>
          )}
        </ul>
      </Modal>

      <ConfirmDialog
        open={!!deleteTarget}
        title={t("inventory.deleteConfirmTitle")}
        message={t("inventory.deleteConfirmMsg", { name: deleteTarget?.name ?? "" })}
        confirmLabel={t("common.delete")}
        danger
        onConfirm={confirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />

      <ConfirmDialog
        open={!!deleteResultMsg}
        title={t("inventory.archivedTitle")}
        message={deleteResultMsg ?? ""}
        confirmLabel={t("common.gotIt")}
        onConfirm={() => setDeleteResultMsg(null)}
        onCancel={() => setDeleteResultMsg(null)}
      />

      <ConfirmDialog
        open={!!pendingLargeQty}
        title={t("inventory.largeQtyTitle")}
        message={t("inventory.largeQtyMsg", { qty: pendingLargeQty?.qty ?? 0 })}
        confirmLabel={t("common.confirm")}
        onConfirm={() => {
          if (pendingLargeQty?.type === "stockIn") doStockIn();
          if (pendingLargeQty?.type === "adjust") doAdjust();
          if (pendingLargeQty?.type === "productForm" && pendingProductPayload) {
            commitProductForm(pendingProductPayload, pendingProductResultMsg ?? undefined);
          }
          setPendingLargeQty(null);
          setPendingProductPayload(null);
          setPendingProductResultMsg(null);
        }}
        onCancel={() => {
          setPendingLargeQty(null);
          setPendingProductPayload(null);
          setPendingProductResultMsg(null);
        }}
      />

      <ConfirmDialog
        open={!!pendingBelowCost}
        title={t("inventory.belowCostTitle")}
        message={t("inventory.belowCostMsg")}
        confirmLabel={t("inventory.belowCostConfirmBtn")}
        onConfirm={() => {
          const payload = pendingBelowCost;
          setPendingBelowCost(null);
          if (payload) continueAfterBelowCostCheck(payload);
        }}
        onCancel={() => setPendingBelowCost(null)}
      />

      <ConfirmDialog
        open={!!pendingZeroStock}
        title={t("inventory.zeroStockTitle")}
        message={t("inventory.zeroStockMsg")}
        confirmLabel={t("inventory.zeroStockConfirmBtn")}
        onConfirm={() => {
          const payload = pendingZeroStock;
          setPendingZeroStock(null);
          if (payload) proceedAfterUnitCheck(payload);
        }}
        onCancel={() => setPendingZeroStock(null)}
      />

      <Modal
        open={!!pendingUnitChange}
        onClose={() => setPendingUnitChange(null)}
        title={t("inventory.unitChangeTitle")}
      >
        {pendingUnitChange && (
          <div className="space-y-4">
            <p className="text-sm text-gray-600">
              {t("inventory.unitChangeMsg", {
                stock: pendingUnitChange.payload.stock,
                from: t(`enums.unit.${pendingUnitChange.from}`),
                to: t(`enums.unit.${pendingUnitChange.to}`),
              })}
            </p>
            <div className="flex flex-col gap-2">
              {(() => {
                const factor = getConversionFactor(pendingUnitChange.from, pendingUnitChange.to);
                if (!factor) return null;
                const converted = Math.round(pendingUnitChange.payload.stock * factor * 100) / 100;
                return (
                  <Button
                    fullWidth
                    onClick={() => {
                      const payload = { ...pendingUnitChange.payload, stock: converted };
                      const resultMsg = t("inventory.unitChangeConvertedMsg", {
                        from: `${pendingUnitChange.payload.stock} ${t(`enums.unit.${pendingUnitChange.from}`)}`,
                        to: `${converted} ${t(`enums.unit.${pendingUnitChange.to}`)}`,
                      });
                      setPendingUnitChange(null);
                      proceedAfterUnitCheck(payload, resultMsg);
                    }}
                  >
                    {t("inventory.unitChangeConvertBtn", { result: `${converted} ${t(`enums.unit.${pendingUnitChange.to}`)}` })}
                  </Button>
                );
              })()}
              <Button
                fullWidth
                variant="outline"
                onClick={() => {
                  const payload = pendingUnitChange.payload;
                  const resultMsg = t("inventory.unitChangeKeptMsg", {
                    stock: payload.stock,
                    unit: t(`enums.unit.${pendingUnitChange.to}`),
                  });
                  setPendingUnitChange(null);
                  proceedAfterUnitCheck(payload, resultMsg);
                }}
              >
                {t("inventory.unitChangeKeepBtn")}
              </Button>
              <Button fullWidth variant="ghost" onClick={() => setPendingUnitChange(null)}>
                {t("common.cancel")}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={!!unitChangeResultMsg}
        title={t("inventory.unitChangeDoneTitle")}
        message={unitChangeResultMsg ?? ""}
        confirmLabel={t("common.gotIt")}
        onConfirm={() => setUnitChangeResultMsg(null)}
        onCancel={() => setUnitChangeResultMsg(null)}
      />

      <ConfirmDialog
        open={!!deleteForeverTarget}
        title={t("settings.deleteForeverTitle")}
        message={t("settings.deleteForeverMsg", { name: deleteForeverTarget?.name ?? "" })}
        confirmLabel={t("settings.deleteForeverBtn")}
        danger
        onConfirm={() => {
          if (deleteForeverTarget) permanentlyDeleteProduct(deleteForeverTarget.id);
          setDeleteForeverTarget(null);
        }}
        onCancel={() => setDeleteForeverTarget(null)}
      />
    </div>
  );
}

function IconAction({
  children,
  title,
  onClick,
  danger,
}: {
  children: React.ReactNode;
  title: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      title={title}
      aria-label={title}
      onClick={onClick}
      className={`cursor-pointer rounded-md border border-gray-200 p-1.5 hover:bg-gray-50 ${
        danger ? "text-red-500 hover:bg-red-50" : "text-gray-500"
      }`}
    >
      {children}
    </button>
  );
}
