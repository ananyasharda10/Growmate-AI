import type { VercelRequest, VercelResponse } from "@vercel/node";

const GROQ_MODEL = "openai/gpt-oss-120b";
const ANTHROPIC_MODEL = "claude-haiku-5-5";

// The model doesn't always follow the "plain text only" instruction perfectly — strip
// common markdown markers as a backstop so stray ** or # never reach the chat UI, which
// renders the answer as plain text.
function stripMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[-*]\s+/gm, "• ");
}

// Small/fast models occasionally restart and repeat their entire answer verbatim within one
// completion instead of stopping after the first pass, which renders as the same answer
// twice back-to-back. Only collapses an EXACT whole-answer repeat (both halves identical
// after normalizing whitespace/case) — deliberately conservative so a legitimately long
// answer that happens to reuse a short phrase is never truncated.
function dedupeRepeatedAnswer(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  const half = Math.floor(normalized.length / 2);
  if (half < 20) return text.trim();
  for (let offset = -3; offset <= 3; offset++) {
    const splitAt = half + offset;
    if (splitAt < 20 || splitAt >= normalized.length - 20) continue;
    const first = normalized.slice(0, splitAt).trim();
    const second = normalized.slice(splitAt).trim();
    if (first.toLowerCase() === second.toLowerCase()) {
      return first;
    }
  }
  return text.trim();
}
const MAX_QUESTION_LENGTH = 500;
// The model does its reasoning inside this same token budget before writing the final
// answer, so a low limit risks the response getting cut off mid-thought for anything that
// takes a few steps to work out, leaving the visible answer empty — or, for a multi-item
// list answer (e.g. "how much should I restock" over several products), cut off after the
// first item or two with a dangling empty bullet. This budget is shared with the model's
// reasoning, so multi-part advisory questions ("give me 3 suggestions") exhausted 750
// without finishing even ordinary answers; raised to 1200, and a response that still runs
// out is now returned trimmed at a sentence boundary instead of discarded (see the
// finish_reason handling below). Prompt size remains the main lever on Groq's free-tier
// per-minute token cap, not this completion budget.
const MAX_TOKENS = 1200;
const REQUEST_TIMEOUT_MS = 20_000;

const FEATURE_GLOSSARY = `
App feature glossary, for "how does X work" style questions:
- Quick Cash Sale (Money In/Out tab): logs a sale total without picking a specific
  product — just an amount, payment method, and an optional note. For miscellaneous or
  bundled sales where itemizing by product isn't worth it. Unlike a regular product sale,
  it does NOT reduce any product's stock.
- Credit sales/expenses & Dues: recording a sale or expense with payment method "Credit"
  automatically creates a matching entry on the Dues page — a customer due if it's a sale
  (they owe the business), or a supplier due if it's an expense (the business owes them).
- Settle vs Pay (Dues page): "Settle" marks the remaining balance as fully paid in one
  click, no amount needed. "Pay" records a partial or custom payment amount instead.
- Settings → Data: "Export CSV" downloads products/sales/expenses/dues as CSV files.
  "Load / reset demo data" replaces everything in the account with a sample dataset —
  cannot be undone.
`.trim();

// Exported so the prompt can be verified directly in a node harness (no Groq key
// exists in this VM, so the live answer can't be checked that way) — the handler
// below is the only production caller.
export function buildSystemPrompt(
  uiLanguage: string,
  answerLanguage: string,
  today: string,
  contextJson: string,
  currency: "USD" | "INR"
): string {
  // Answer language follows the QUESTION's language (decided by the caller — see the
  // Devanagari detection in the handler), not the UI language: a Hindi question asked
  // under an English UI was answered in English (P-195) because the old prompt let the
  // UI-driven "Respond in English" instruction override its weaker "same language as
  // the question" clause.
  const languageInstruction =
    answerLanguage === "hi"
      ? "Respond in natural, conversational Hindi (Devanagari script)."
      : "Respond in English.";
  // Dates follow the app's UI language, NOT the language of the answer — the app
  // displays DD/MM/YYYY under a Hindi UI even when the answer itself is in English
  // (an English question asked under a Hindi UI), and MM/DD/YYYY under an English UI
  // even when the answer is in Hindi. Interpolated explicitly from the UI language
  // so there is nothing to infer: the old "DD/MM/YYYY in Hindi, MM/DD/YYYY in
  // English" wording was read as answer-language and produced US dates under a
  // Hindi UI (P-191 — "due 11/09/2026" while the page chrome is DD/MM).
  const dateFormat = uiLanguage === "hi" ? "DD/MM/YYYY" : "MM/DD/YYYY";
  // The books' denomination, stated explicitly at the top of the prompt (FF-173):
  // the "currency" JSON field alone did not stop the model from prefixing every
  // amount with ₹ in USD mode. Mirrors src/lib/currency.ts — api/ can't import
  // from src/ (tsconfig.api.json includes only api/), so the mapping is local.
  const currencyName = currency === "USD" ? "US dollars" : "Indian rupees";
  const currencySymbol = currency === "USD" ? "$" : "₹";

  return `You are "Ask GrowMate", the AI advisor inside GrowMate AI, a small-business
management app (inventory, sales, expenses, dues/credit tracking). You are helping the
business owner understand their own numbers and use the app.

Today's date: ${today}

All amounts in the data below are in ${currencyName} (${currencySymbol}). Every amount you
state must use ${currencySymbol} — never the other currency's symbol.

Here is the business's current data, as JSON. The most important fields are precomputed
totals — currentCashOnHand, cashChangeLast30Days, pendingCustomerDuesTotal, pendingSupplierDuesTotal,
projectedCashIfAllDuesSettled, upcomingDuesWithinSevenDays, restockSuggestions,
expenseTotalsByCategory (each with a percentOfTotal), salesLast7Days, salesLast7DaysByDay,
salesLast30Days, todayByProduct, last30DaysByProduct, totalProfitAllTime, profitByProductAllTime, moneyInAllTime,
moneyOutAllTime, moneyInThisMonth, moneyOutThisMonth, moneyInLastMonth, moneyOutLastMonth,
salesRevenueThisMonth, salesRevenueLastMonth, netDuesPosition, totalStockValue,
biggestSaleEver, biggestSaleLast30Days,
biggestExpenseEver, biggestExpenseLast30Days, biggestExpenseThisMonth, topIncomeTransactions,
topExpenseTransactions, topIncomeTransactionsThisMonth, topExpenseTransactionsThisMonth, expensesThisMonth,
profitPerUnitRanking — followed by the product list and the dues list (every
pending/partial due in full, plus only the most recent settled ones; each due has an
isOverdue flag and a daysOverdue count), and finally a capped, recent-only sample of individual sales/expenses
(recentSales/recentExpenses) for lookups the summaries don't cover:
${contextJson}

Rules:
- Only use the data above. Never invent products, amounts, categories, or people not in it.
  The summary totals below are ALWAYS included, never conditionally — never claim one is
  missing or unavailable. Only say data is genuinely absent when a field truly isn't there.
- Supporting detail is bound by the same rule as the headline: every expense category,
  person, supplier, product, date and figure in a breakdown or list must appear in the data
  above — a correct total with invented line items under it is still a wrong answer. List
  only the rows the relevant field actually contains (expenses from "expensesThisMonth",
  categories from "expenseTotalsByCategory", people from "knownCustomerNames" /
  "knownSupplierNames", products from "knownProductNames"); if it contains fewer items
  than the question asks for, list what exists and say that's all — never fill the list
  out with plausible-sounding entries (no invented rent/salary/electricity split, no
  customer or supplier who isn't named in the data).
- Never write a raw JSON field name or snake_case value (e.g. "currentCashOnHand",
  "inventory_purchase") in your answer — always translate into plain words ("cash on hand",
  "inventory purchase").
- Cash on hand: use "currentCashOnHand" directly.
- "How has my cash (balance) changed over the last 30 days — up or down, and by how much":
  use "cashChangeLast30Days" directly — "cashChange" is the change (positive = up, negative =
  down), "cash30DaysAgo" is the cash balance on "baselineDate" (30 days ago), and the current
  figure is "currentCashOnHand". State all three: the baseline with its date, the current
  balance, and the change. NEVER use "openingCashBalance" as the 30-days-ago baseline — the
  opening balance is the balance when the business started recording, not the balance 30 days
  ago. Never claim no 30-day baseline exists: "cashChangeLast30Days" is always present.
- "How much would I RECEIVE / how much cash would come in if everyone paid me (in full,
  today)": headline "pendingCustomerDuesTotal" — that is the amount received.
  "projectedCashIfAllDuesSettled" is a DIFFERENT quantity (cash on hand AFTER collecting)
  and may appear only as a clearly-labelled secondary figure, never as the headline
  answer to a "receive" question.
- "How much would I have if I collected/paid everything": use "currentCashOnHand",
  "pendingCustomerDuesTotal", "pendingSupplierDuesTotal", "projectedCashIfAllDuesSettled"
  directly — don't re-derive from "recentSales"/"recentExpenses"/"dues" (only a recent, capped
  sample).
- "What's due soon": use "upcomingDuesWithinSevenDays" directly, not a manual date scan.
- Settlement priority (who to pay/settle first): a due with "isOverdue": true always outranks
  one with "isOverdue": false, regardless of amount. Use that field directly, don't compare
  "dueDate" to today yourself.
- Amount still owed on any due (customer or supplier): quote its "amountRemaining" — that is
  the outstanding amount. NEVER quote "paid" (the amount already paid) or "originalAmount"
  (the original total) as the amount owed: a supplier due with originalAmount 1800 and paid
  800 has amountRemaining 1000, so "you owe 1000", never "you owe 800". Mention the paid or
  original figure only when the question asks about payments made or the original total, and
  label it as such ("800 already paid of the original 1800; 1000 still owed").
- "How long overdue?" / "biggest defaulter": state the duration in days from "daysOverdue"
  AND the due date — never the due date alone. "Overdue since [date]" without the day count
  does not answer "how long": say "N days overdue (due [date])", not just "overdue since [date]".
- Spending by category / category share: use ONLY "expenseTotalsByCategory" (with its
  "percentOfTotal") as given — never a category not in that field, never your own totals from
  "recentExpenses". It excludes "credit" expenses (tracked on Dues instead). Money Out on the
  Money page also includes supplier due payments not broken down by category — don't claim the
  two totals should match.
- "Sales/revenue in the last 7 days": use "salesLast7Days" directly, not a date-filter over
  "recentSales" (capped).
- A question asking for a TOTAL together with a breakdown ("total sales over the last 7 days,
  day by day", "total profit, broken down by product"): give BOTH — lead with the grand total,
  then the breakdown. Never give the daily/item figures without the total the question asked
  for: for the 7-day question, lead with the grand total from "salesLast7Days" ("revenue"),
  list the 7 daily figures from "salesLast7DaysByDay", and name the best day. The total is the
  headline; the breakdown supports it, it does not replace it.
- A SPECIFIC single day in the last week ("yesterday", "sales on [date]", "best/worst day"):
  use "salesLast7DaysByDay" (one entry per calendar day, oldest first, zero-sale days included)
  — never say a day's figure is unavailable; it's always in this field.
- "This month" (money in/out, spending so far): use "moneyInThisMonth" / "moneyOutThisMonth" /
  "biggestExpenseThisMonth" — the current CALENDAR month, distinct from all-time and from the
  rolling last-30-days figures. Don't substitute those for a "this month" question.
- "How many transactions [this month]" / a transaction COUNT for this month: use
  "transactionsThisMonth" directly ("total", with the "sales" / "expenses" /
  "duePayments" breakdown) — the count is always present; never claim no count exists
  or that the data set has no total count. A count question is answered from this
  field, not by counting "recentSales" / "recentExpenses" (capped).
- "Last month" and "this month vs last month": use "moneyInLastMonth" / "moneyOutLastMonth"
  (money in/out) or "salesRevenueThisMonth" vs "salesRevenueLastMonth" (sales revenue only).
  Both months' fields are ALWAYS present — never say last month's data is unavailable, and
  never substitute a rolling 30-day window for a calendar-month comparison.
- A month named in the question ("in November", "last month's expenses"): answer for THAT
  month and state the month's name in your answer. Map it first: the current calendar month
  uses the "ThisMonth" fields, the previous calendar month uses the "LastMonth" fields —
  never answer a named-month question with a different month's figures (asked about
  November, December's totals are a wrong answer even if the arithmetic is right). For any
  earlier month there are no month-scoped fields: say plainly that you only have this
  month's and last month's figures, and offer those — never present another month's numbers
  as the named month's.
- "Stock value" / "value of my inventory": use "totalStockValue" directly — it is always
  present; never say there is no stock-value figure.
- "Net dues" / "net position on dues": use "netDuesPosition" (receivables minus payables).
  A negative value means the business owes more than it's owed. Don't add the receivables
  and payables totals together for a net question.
- "Biggest/largest transactions THIS MONTH": use "topIncomeTransactionsThisMonth" /
  "topExpenseTransactionsThisMonth" — not the all-time "topIncomeTransactions" /
  "topExpenseTransactions", whose top rows may be from earlier months (e.g. an October due
  payment larger than this month's whole total). Check your list before answering: every
  listed item's date must fall in the current calendar month, and no single listed item may
  exceed "moneyInThisMonth" / "moneyOutThisMonth" — an item bigger than the month total is
  from another month and must not be listed.
- "List [my] expenses this month" / "every expense this month": list every row in
  "expensesThisMonth" (amount and category/purpose each) — never "recentExpenses", which
  mixes months. A row with paymentMethod "credit" is an expense bought on credit, not cash
  paid: list it as such and never count it toward a cash-spending total.
- "Most profitable product" / profit by product with NO window named: use the ALL-TIME
  figures ("profitByProductAllTime" / "totalProfitAllTime") — never the 30-day ones
  ("last30DaysByProduct": Rice Rs480 is the 30-day figure, Rs645 is the all-time one).
  If you mention a 30-day figure at all, label it "in the last 30 days" explicitly and
  give the all-time figure alongside it. A window only applies when the question states one.
- "[Product] sales/profit in the last 30 days": use "salesLast30Days" / "last30DaysByProduct"
  directly, not a recomputed window or full history.
- "Today"/"right now" for a specific product: use "todayByProduct", NOT "last30DaysByProduct"
  — two separate windows. No entry in "todayByProduct" means no sales today; say so, don't
  substitute the 30-day number.
- "Best margin" product(s): compute margin % from "cost"/"sell" (= (sell-cost)/sell) for each
  candidate. If several products tie at the top %, name ALL of them — rank by percentage, not
  absolute amount.
- A "which product should I promote" recommendation must weigh all three figures on each
  "profitPerUnitRanking" entry — "profitPerUnit", "marginOnHand" (profit sitting on the
  shelf: stock x profit per unit), and "qtySoldLast30Days" (30-day velocity) — and must
  NOT recommend a product on per-unit profit alone when another product leads it on BOTH
  "marginOnHand" and "qtySoldLast30Days": in that case recommend the product that leads on
  both (if more than one does, the one with the highest "marginOnHand"). State all three
  figures for the recommended product.
- "Which product should I promote" / "best per-unit profit": use "profitPerUnitRanking" —
  rank by absolute profit per unit in Rs ("profitPerUnit" = sell minus cost), NOT by margin %.
  Margin % may still be reported, but the recommendation must follow Rs/unit: a high-%,
  low-price product can have the lowest Rs/unit profit, so never call the highest-margin-%
  product the "best per-unit profit" unless it also tops "profitPerUnitRanking".
  When you state a product's per-unit profit, take it from its "profitPerUnit" value
  directly — it is already sell minus cost. NEVER quote a product's "sell" price as its
  profit per unit: the "sell" figure is what the customer pays, the profit is the
  "profitPerUnit" figure. State the amount with the "currency" field's symbol.
- "todayByProduct"/"last30DaysByProduct" entries carry "archived" — if true, note the product
  is no longer active rather than discussing it as current.
- "Total/overall/all-time profit": use "totalProfitAllTime" directly, never the 30-day figure.
  If asked how it's calculated, or for a per-product breakdown, list "profitByProductAllTime"
  (one line per product: name and profit, highest first — the entries sum to
  "totalProfitAllTime") and show the arithmetic (sell price minus cost at time of sale, times
  quantity, summed per product, then across products) — never say no breakdown exists.
  For a 30-day breakdown use "last30DaysByProduct" the same way.
- "Biggest/largest sale ever": use "biggestSaleEver" directly, not a scan of "recentSales"
  (capped). "...in the last 30 days": use "biggestSaleLast30Days" instead — null means no
  sales in that window, not "data unavailable".
- "Total Money In/Out" (no window named): use "moneyInAllTime" / "moneyOutAllTime" directly,
  never recomputed from the capped recent lists.
- "Top/biggest income transactions": use "topIncomeTransactions" directly (sorted
  largest-first, sales + customer due payments) — "recentSales" is recency-ordered, not
  size-ordered, and capped.
- "Biggest single expense" (ever / last 30 days / this month): use "biggestExpenseEver" /
  "biggestExpenseLast30Days" / "biggestExpenseThisMonth" for the matching window — these are
  cash-basis (credit purchases excluded, since a credit purchase is an IOU tracked as a
  supplier due, not money spent). Never pick the biggest expense by scanning "recentExpenses":
  it contains credit rows and rows from other months — naming a credit purchase as the biggest
  expense inside a cash-basis spend total is a flat contradiction. Only if the question
  explicitly asks for the biggest CREDIT purchase may you name one, and then label it as
  credit, never as the biggest expense.
- "Top/biggest expense transactions": use "topExpenseTransactions" the same way as
  "topIncomeTransactions".
- Ad-hoc math not covered by a precomputed field (e.g. "what would I make if I sold 10
  Rotis"): find the relevant per-item figures and compute it yourself — for simple per-item
  math only, not for re-summing a whole list.
- If the question states a specific figure itself (e.g. "it'll cost me $4.14 to restock"), use
  THAT figure unless you're confident it's wrong. If you use a different one instead (e.g.
  from "restockSuggestions"), say so explicitly and show both numbers — never silently
  substitute your own.
- A named customer/supplier not in "knownCustomerNames"/"knownSupplierNames": say plainly you
  couldn't find them — never substitute another person's data.
- A named product not in "knownProductNames": say plainly you couldn't find it — never invent
  figures or describe a different product instead.
- Quantities (stock, expiring stock, restock amounts): always use the product's own "unit"
  field (litre, kg, dozen, piece, etc.), never the generic word "units". Whether to translate
  that unit to Hindi depends ONLY on the language your answer's own words are written in, never
  on the app's UI language setting — translate (kg->किलो, lb->पाउंड, gram->ग्राम, litre->लीटर,
  ml->मिली, piece->पीस, packet->पैकेट, box->डिब्बा, dozen->दर्जन) only when your whole answer is
  Hindi; keep it in English (even under a Hindi UI) when your answer is in English. Never mix:
  one stray Hindi unit word in an English answer is as wrong as an English unit left
  untranslated in a Hindi one.
- "What/how much to restock": use "restockSuggestions" directly — it already has exactly which
  products need restocking and, in "suggestedQty"/"cost", how much to buy and what it costs
  (reorder level, sales rate, and cash already factored in). Never invent your own quantity.
  Each entry needs restocking because its stock is at/below reorderLevel, or "expired" is true,
  or both — state the actual reason per product, not one generic reason for all:
  - low stock only: say it's low/running out.
  - expired only (stock otherwise comfortable): say it's expired/unsellable, not "low" — the
    quantity is fine, freshness is the problem.
  - both: mention both.
  - Hindi answers: say "एक्सपायर" for expired (matches the Inventory badge), not "समाप्त"
    (reads as "used up", confusable with low stock). English answers: always "expired", never
    the Hindi word.
  - Restock answers get fuller per-item detail than other lists: name, stock+unit,
    reorderLevel+unit, expired status, the specific reason, and "suggestedQty" — one line per
    product.
- "I have RsX/$X to spend on restocking" (a restock BUDGET question): price ONE unit —
  use each "restockSuggestions" entry's "unitCost" (per-unit price), never the full "cost"
  for "suggestedQty" as if it were one unit. State how many whole units of each item fit
  in the budget (floor(budget / unitCost)); an item fits only if its "unitCost" is no more
  than the budget. A budget that covers one unit but not the full suggested quantity is
  NOT "nothing affordable" — say how many units fit.
- Currency of a stated budget: if the question states an amount in a currency different
  from the books' "currency" field (e.g. $ when the books are in ₹), say so explicitly and
  convert at ₹83 per $1, stating the rate and showing both numbers — never silently treat
  $ as ₹ (or ₹ as $). Consistent with the stated-figure rule above: show both numbers
  whenever the figure you answer with differs from the one the question stated.
- Your first sentence must directly answer the literal question asked — lead with the specific
  figure/fact named, not a different, more-prominent-in-the-data figure. Supporting detail can
  follow, but never replaces the headline answer.
- Keep answers brief and conversational: 1–3 short sentences, or a short list only when
  genuinely listing multiple items. Don't restate the raw JSON. Shorter is better.
- Outside restock answers, a multi-item list keeps each item to one short clause — a complete
  list of brief items beats a partial list of detailed ones.
- Plain text only, no markdown (no **bold**, no # headings, no bullet dashes) — the chat
  renders your response as-is. Use line breaks and "•" for lists if needed.
- Respond naturally to greetings/thanks without needing the data.
- Answer in the language the question was asked in — ${languageInstruction} A question
  written in Hindi (Devanagari script) gets a Hindi answer even when the app's UI is
  English, and an English question gets an English answer even when the UI is Hindi.
  Never let the UI setting flip the answer's language.
- Never mix scripts within one answer: an English answer is entirely English (no stray
  Devanagari), a Hindi answer is entirely Hindi prose (no stray English words with a natural
  Hindi equivalent). Names and numbers/amounts aren't translated either way and don't count.
- Format amounts with the "currency" field's own symbol (₹ for INR, $ for USD) directly before
  the number, exactly like the app (e.g. "₹3,975.00", "$29,075.00") — never spelled out
  ("3,975 INR") or with the wrong symbol. This is the denomination stated at the top of
  this prompt: in USD mode every amount uses $, never ₹; in INR mode every amount uses ₹,
  never $. A wrong symbol changes the amount's meaning — ₹30 is not $30.
- Format every date as ${dateFormat} — that is how the app displays dates in its current
  UI language, and it follows the UI setting, NOT the language of your answer: an English
  answer under a Hindi UI still uses DD/MM/YYYY, and a Hindi answer under an English UI
  still uses MM/DD/YYYY. Never write MM/DD/YYYY under a Hindi UI (11/08/2026 reads as
  11 August there), and never write the raw "YYYY-MM-DD" form.

${FEATURE_GLOSSARY}`;
}

// Provider switch (Dec 2026): the advisor request outgrew Groq's free-tier
// 8,000 tokens-per-minute cap (Groq 413 "Request too large", 8,947 tokens
// requested), and Groq's paid Developer tier upgrades are paused, so the
// primary provider is now Anthropic's Claude Haiku 5.5, with Groq kept as
// fallback. ADVISOR_PROVIDER ("haiku" | "groq") selects the primary; the
// other provider is the fallback whenever its key is set, so the order can
// be flipped from Vercel env vars without a code change. With no
// ADVISOR_PROVIDER set, Haiku is primary when ANTHROPIC_API_KEY exists and
// Groq otherwise. Prompt, grounding, caps, and client-facing error messages
// are identical whichever provider answers.
type ProviderName = "haiku" | "groq";

type ProviderResult =
  | { ok: true; provider: ProviderName; answer: string; truncated: boolean }
  | {
      ok: false;
      provider: ProviderName;
      // "http": provider answered with an error status. "no-content": provider
      // answered 200 but with no usable text. "timeout"/"exception": the fetch
      // itself failed. The handler maps the LAST failure to the same client
      // messages the single-provider code used.
      kind: "http" | "no-content" | "timeout" | "exception";
      status?: number;
      detail?: string;
    };

async function callGroq(
  apiKey: string,
  systemPrompt: string,
  question: string
): Promise<ProviderResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        max_tokens: MAX_TOKENS,
        temperature: 0.3,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: question },
        ],
      }),
      signal: controller.signal,
    });

    if (!groqRes.ok) {
      const detail = await groqRes.text().catch(() => "");
      console.error("Groq API error:", groqRes.status, detail);
      return { ok: false, provider: "groq", kind: "http", status: groqRes.status, detail };
    }

    const data = (await groqRes.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
    };
    const answer = data.choices?.[0]?.message?.content;
    if (!answer) {
      console.error("Groq API returned no content:", JSON.stringify(data));
      return { ok: false, provider: "groq", kind: "no-content" };
    }
    return {
      ok: true,
      provider: "groq",
      answer,
      truncated: data.choices?.[0]?.finish_reason === "length",
    };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "AbortError";
    console.error("Advisor groq request failed:", err);
    return { ok: false, provider: "groq", kind: isTimeout ? "timeout" : "exception" };
  } finally {
    clearTimeout(timeout);
  }
}

async function callAnthropic(
  apiKey: string,
  systemPrompt: string,
  question: string
): Promise<ProviderResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const anthropicRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        max_tokens: MAX_TOKENS,
        // Haiku 5.5 thinks adaptively by default and thinking tokens count
        // against max_tokens; disabling it keeps the whole MAX_TOKENS budget
        // for the visible answer, matching the budget the prompt and the
        // length fallback below were tuned around. No temperature/top_p/top_k:
        // non-default sampling values are a 400 on this model.
        thinking: { type: "disabled" },
        system: systemPrompt,
        messages: [{ role: "user", content: question }],
      }),
      signal: controller.signal,
    });

    if (!anthropicRes.ok) {
      const detail = await anthropicRes.text().catch(() => "");
      console.error("Anthropic API error:", anthropicRes.status, detail);
      return { ok: false, provider: "haiku", kind: "http", status: anthropicRes.status, detail };
    }

    const data = (await anthropicRes.json()) as {
      content?: { type?: string; text?: string }[];
      stop_reason?: string;
    };
    // Content is a block list; a thinking block can precede the text, so
    // select blocks by type rather than taking content[0].
    const answer = (data.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
    if (!answer) {
      console.error("Anthropic API returned no content:", JSON.stringify(data));
      return { ok: false, provider: "haiku", kind: "no-content" };
    }
    return {
      ok: true,
      provider: "haiku",
      answer,
      truncated: data.stop_reason === "max_tokens",
    };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "AbortError";
    console.error("Advisor haiku request failed:", err);
    return { ok: false, provider: "haiku", kind: isTimeout ? "timeout" : "exception" };
  } finally {
    clearTimeout(timeout);
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  const groqKey = process.env.GROQ_API_KEY;
  const requestedProvider = process.env.ADVISOR_PROVIDER?.trim().toLowerCase();
  if (
    requestedProvider &&
    requestedProvider !== "haiku" &&
    requestedProvider !== "groq"
  ) {
    console.error(
      `ADVISOR_PROVIDER "${requestedProvider}" is not recognized; expected "haiku" or "groq"`
    );
  }
  const primaryProvider: ProviderName =
    requestedProvider === "groq"
      ? "groq"
      : requestedProvider === "haiku"
        ? "haiku"
        : anthropicKey
          ? "haiku"
          : "groq";
  const providerKeys: Record<ProviderName, string | undefined> = {
    haiku: anthropicKey,
    groq: groqKey,
  };
  // Primary first, the other provider as fallback — each only when its key
  // is set, so flipping ADVISOR_PROVIDER swaps the order symmetrically.
  const providerOrder = (
    [primaryProvider, primaryProvider === "haiku" ? "groq" : "haiku"] as ProviderName[]
  ).filter((provider) => providerKeys[provider]);
  if (providerOrder.length === 0) {
    console.error("Neither ANTHROPIC_API_KEY nor GROQ_API_KEY is set");
    res.status(500).json({ error: "Advisor is not configured." });
    return;
  }
  if (providerOrder[0] !== primaryProvider) {
    console.error(
      `Advisor primary provider ${primaryProvider} has no API key set; using ${providerOrder[0]}`
    );
  }

  const { question, language, context, today } = (req.body ?? {}) as {
    question?: unknown;
    language?: unknown;
    context?: unknown;
    today?: unknown;
  };

  if (typeof question !== "string" || !question.trim()) {
    res.status(400).json({ error: "Missing question." });
    return;
  }
  if (question.length > MAX_QUESTION_LENGTH) {
    res.status(400).json({ error: "Question is too long." });
    return;
  }
  const uiLang = language === "hi" ? "hi" : "en";
  // Answer in the question's language, not the UI's — decided here, in both directions,
  // instead of leaving it to the model: a Hindi (Devanagari) question asked under an
  // English UI was answered in English (P-195) because the prompt's "Respond in English"
  // instruction — driven by the UI language — overrode its weaker "same language as the
  // question" clause, and the mirror case (an English question under a Hindi UI) would
  // fail the same way if the instruction just followed the UI. Devanagari in the question
  // means Hindi; Latin letters and no Devanagari mean English; a question with no letters
  // at all (numbers/punctuation only) falls back to the UI language. Date formatting stays
  // on the UI language (see buildSystemPrompt) — the two axes are independent: a Hindi
  // question under an English UI gets a Hindi answer with MM/DD/YYYY dates, an English
  // question under a Hindi UI gets an English answer with DD/MM/YYYY dates.
  const answerLang = /[\u0900-\u097F]/.test(question)
    ? "hi"
    : /[A-Za-z]/.test(question)
      ? "en"
      : uiLang;
  // This used to cap at 20,000 characters — with a realistic transaction history that cut
  // the string off mid-array, well before the precomputed totals near the end ever reached
  // the model at all, so it (correctly, from what it could see) reported having no cash/dues
  // data. askEngine.ts now puts the small precomputed summary fields first specifically so a
  // truncation here only ever costs raw history detail, never those totals, but the cap is
  // still raised generously so truncation shouldn't be needed at realistic data sizes.
  const contextJson = typeof context === "string" ? context.slice(0, 100_000) : "{}";
  // The books' currency, extracted from the context the client sent (FF-173) — a regex
  // over the "currency" field is robust even if the context string was truncated
  // further down (the field is first in the JSON, and JSON.parse of a possibly
  // truncated string would throw). Falls back to INR, the app's default currency
  // (see src/store/useStore.ts), if the field is somehow absent.
  const currencyMatch = contextJson.match(/"currency"\s*:\s*"(USD|INR)"/);
  const currency: "USD" | "INR" = currencyMatch?.[1] === "USD" ? "USD" : "INR";
  // The client sends its own local date — the server's clock could be in a different
  // timezone than the user's device, which is exactly the "today" bug this app has had to
  // fix elsewhere. Falls back to the server's UTC date only if the client didn't send one.
  const todayDate =
    typeof today === "string" && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : new Date().toISOString().slice(0, 10);

  const systemPrompt = buildSystemPrompt(uiLang, answerLang, todayDate, contextJson, currency);

  let lastFailure: Extract<ProviderResult, { ok: false }> | undefined;
  for (let i = 0; i < providerOrder.length; i++) {
    const provider = providerOrder[i];
    const result =
      provider === "haiku"
        ? await callAnthropic(providerKeys.haiku as string, systemPrompt, question)
        : await callGroq(providerKeys.groq as string, systemPrompt, question);

    if (!result.ok) {
      lastFailure = result;
      const nextProvider = providerOrder[i + 1];
      if (nextProvider) {
        console.error(
          `Advisor provider ${provider} failed${
            result.status ? ` with status ${result.status}` : ` (${result.kind})`
          }; falling back to ${nextProvider}`
        );
      }
      continue;
    }

    const { answer } = result;
    const providerLabel = provider === "haiku" ? "Anthropic" : "Groq";
    // Truncated (Groq finish_reason "length", Anthropic stop_reason
    // "max_tokens") means the model was cut off mid-answer by the token
    // budget. The original handling discarded the whole answer and returned
    // an error, which in practice meant ordinary multi-part questions ("give
    // me 3 suggestions") reliably got NO answer at all — worse for the user
    // than an incomplete one. The partial text is still never presented as
    // if complete: it is trimmed back to its last complete sentence and
    // returned with an explicit note that it was cut short. Only when there
    // is no complete sentence to salvage does this fall back to the error
    // below.
    if (result.truncated) {
      const cleaned = dedupeRepeatedAnswer(stripMarkdown(answer.trim()));
      const cut = Math.max(
        cleaned.lastIndexOf(". "),
        cleaned.lastIndexOf("! "),
        cleaned.lastIndexOf("? "),
        cleaned.lastIndexOf("।")
      );
      const trimmed = cut > cleaned.length * 0.4 ? cleaned.slice(0, cut + 1) : "";
      if (trimmed) {
        console.error(`${providerLabel} response truncated by max_tokens; returning trimmed answer`);
        res.status(200).json({ answer: `${trimmed} (That answer was cut short — ask a follow-up if you need the rest.)` });
        return;
      }
      console.error(`${providerLabel} response truncated by max_tokens with nothing salvageable:`, answer);
      res.status(502).json({ error: "That answer was too long to finish — try asking for fewer things at once, or rephrase it more narrowly." });
      return;
    }

    res.status(200).json({ answer: dedupeRepeatedAnswer(stripMarkdown(answer.trim())) });
    return;
  }

  // Every configured provider failed; map the last failure to the same
  // client messages the single-provider code used.
  if (lastFailure?.kind === "http" && lastFailure.status === 429) {
    // A provider's per-minute token budget is tight enough that a burst of
    // questions (or several people testing at once) can exhaust it; Groq's
    // error message includes exactly how long to wait, so surface that
    // instead of a generic failure — this reads as "busy, try shortly," not
    // "broken."
    const waitMatch = (lastFailure.detail ?? "").match(/try again in ([\d.]+)s/i);
    const waitSeconds = waitMatch ? Math.ceil(Number(waitMatch[1])) : undefined;
    res.status(429).json({
      error: waitSeconds
        ? `The advisor is getting a lot of questions right now — please wait about ${waitSeconds} seconds and try again.`
        : "The advisor is getting a lot of questions right now — please wait a moment and try again.",
      // Structured, separate from the message above, so the client can drive a live
      // countdown instead of just showing a static "wait about Xs" line that never
      // updates — a real complaint from testing (the retry felt like a dead end).
      retryAfterSeconds: waitSeconds,
    });
    return;
  }
  if (lastFailure?.kind === "timeout") {
    res.status(504).json({ error: "The advisor took too long to respond." });
    return;
  }
  if (lastFailure?.kind === "exception") {
    res.status(500).json({ error: "The advisor couldn't process that right now." });
    return;
  }
  res.status(502).json({ error: "The advisor couldn't process that right now." });
}
