/**
 * The single definition of "what does this operating expense cost in month M".
 *
 * WHY THIS FILE EXISTS. /tools/expenses lets a recurring expense be edited in
 * two scopes. "Entire series" writes expenses.amount. "This record only" writes
 * expenses.amount_overrides, a { "YYYY-MM": number } map keyed by the month of
 * the occurrence it applies to. Both are saved and both render correctly on the
 * Expenses page.
 *
 * Nothing downstream read amount_overrides. Not the Monthly P&L Breakdown, not
 * the Excel export, not the Sales report's expense totals. Every one of them
 * expanded a series with `Number(exp.amount) || 0` and selected a column list
 * that did not even fetch the overrides, so a single-occurrence amount edit
 * changed the Expenses page and nothing else, silently, with no error anywhere.
 *
 * Found 2026-12-01 from a real report. A monthly series was set to 0 for the
 * whole series, and the one month that had actually been paid was re-entered on
 * that occurrence alone. The P&L did not move, because the saved row was:
 *
 *   amount            0.00     <- the only value the P&L ever read
 *   amount_overrides  { "<that month>": <the real amount> }
 *
 * Four of the account's series carried overrides at that moment, in both
 * directions, and the year's operating-expense total was wrong by their sum.
 *
 * ⚠️ Writing a per-occurrence amount is NOT enough to get it into the P&L. The
 * reader must select amount_overrides AND resolve it per month. Use
 * EXPENSE_PL_SELECT for the first and this module's expanders for the second;
 * there is no third way that stays correct.
 *
 * ⚠️ A series whose base amount is 0 is still a real expense. Two readers
 * short-circuited on `if (amount <= 0) continue`, which drops exactly the row
 * above -- the base is 0 and every real charge lives in an override. Filter on
 * the RESOLVED occurrence amount or not at all.
 */

import {
  addDays,
  addMonths,
  addQuarters,
  addWeeks,
  addYears,
  endOfYear,
  isAfter,
  isBefore,
  startOfYear,
} from "date-fns";

/**
 * The column list every P&L-side reader of `expenses` must select.
 *
 * Kept as one exported string so a reader cannot forget amount_overrides --
 * forgetting it fails silently, which is how this bug survived. `category` is
 * included because the breakdown and the export both group by it.
 */
export const EXPENSE_PL_SELECT =
  "id,amount,amount_overrides,category,frequency,expense_date,end_date,is_advertising_cost,skipped_months";

export interface ExpenseOccurrenceRow {
  amount: number | string | null;
  /** { "YYYY-MM": amount } — a per-occurrence override written by /tools/expenses. */
  amount_overrides?: Record<string, number> | null;
  frequency: string | null;
  expense_date: string;
  end_date: string | null;
  skipped_months?: string[] | null;
  category?: string | null;
  is_advertising_cost?: boolean | null;
}

/** One resolved charge: the month it lands in and what it costs. */
export interface ExpenseOccurrence {
  /** 0-based month index, matching Date#getMonth. */
  m: number;
  amount: number;
  /** "YYYY-MM" of this occurrence. */
  monthKey: string;
  /** true when the amount came from amount_overrides rather than the base. */
  overridden: boolean;
}

/** "YYYY-MM" for a date, in LOCAL time. */
export const monthKeyOf = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;

/**
 * Parse a Postgres DATE ("YYYY-MM-DD") as a LOCAL date.
 *
 * Never use `new Date("YYYY-MM-DD")` — that parses as UTC midnight and rolls
 * back a day in negative timezones, so an expense dated the 1st lands in the
 * previous month. See [DATE Column TZ Parsing].
 */
export function parseLocalDate(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(s);
}

/**
 * What one occurrence of `exp` costs in the given month.
 *
 * An override wins over the base amount, and only for its own month. A
 * single-record edit is an explicit statement about that month; it must not
 * leak into any other occurrence. Mirrors expandRecurringExpenses() in
 * /tools/expenses, which is what the seller sees when they make the edit.
 */
export function occurrenceAmount(exp: ExpenseOccurrenceRow, monthKey: string): number {
  const override = (exp.amount_overrides ?? {})[monthKey];
  if (typeof override === "number" && Number.isFinite(override)) return override;
  return Number(exp.amount) || 0;
}

export interface ExpandOptions {
  /**
   * Do not charge occurrences after this date. Defaults to now.
   *
   * Recurring operating expenses (Salary, Rent) must not pre-charge a month
   * that has not been paid yet, or every current year shows a full twelve
   * months of payroll against part of a year of sales.
   */
  cap?: Date;
}

/**
 * Expand one expense into every charge that lands inside `year`.
 *
 * This is the one expander. The Monthly P&L Breakdown and the Excel export both
 * call it, so the two cannot disagree about what a series costs -- which they
 * did: the export multiplied a quarterly series by a month count while the
 * screen stepped it quarter by quarter, and the two handled `annually`
 * differently again.
 */
export function expandExpenseIntoYear(
  exp: ExpenseOccurrenceRow,
  year: number,
  opts: ExpandOptions = {},
): ExpenseOccurrence[] {
  const yearStart = startOfYear(new Date(year, 0, 1));
  const yearEnd = endOfYear(new Date(year, 0, 1));
  const start = parseLocalDate(exp.expense_date);
  const end = exp.end_date ? parseLocalDate(exp.end_date) : yearEnd;
  const today = opts.cap ?? new Date();
  const cap = isAfter(yearEnd, today) ? today : yearEnd;

  const out: ExpenseOccurrence[] = [];
  const skipped = new Set((exp.skipped_months ?? []).map((s) => s.slice(0, 7)));

  const push = (d: Date) => {
    if (isBefore(d, yearStart) || isAfter(d, yearEnd)) return;
    if (isAfter(d, end)) return;
    if (isAfter(d, cap)) return;
    if (d.getFullYear() !== year) return;
    const monthKey = monthKeyOf(d);
    if (skipped.has(monthKey)) return;
    const overrides = exp.amount_overrides ?? {};
    const override = overrides[monthKey];
    const overridden = typeof override === "number" && Number.isFinite(override);
    out.push({
      m: d.getMonth(),
      amount: overridden ? (override as number) : Number(exp.amount) || 0,
      monthKey,
      overridden,
    });
  };

  const SAFETY = 5000;
  let i = 0;
  const step = (advance: (d: Date) => Date) => {
    let d = new Date(start);
    while (i++ < SAFETY && !isAfter(d, end) && !isAfter(d, yearEnd)) {
      push(d);
      d = advance(d);
    }
  };

  switch (exp.frequency) {
    case "one_time":
    case "once":
      push(start);
      break;
    case "daily": step((d) => addDays(d, 1)); break;
    case "weekly": step((d) => addWeeks(d, 1)); break;
    case "monthly": step((d) => addMonths(d, 1)); break;
    case "quarterly": step((d) => addQuarters(d, 1)); break;
    case "half_yearly": step((d) => addMonths(d, 6)); break;
    case "annually":
    case "yearly":
    case "annual":
      step((d) => addYears(d, 1));
      break;
    default: push(start);
  }
  return out;
}

/** Total for one month of `year`, overrides applied. */
export function expenseTotalForMonth(
  exp: ExpenseOccurrenceRow,
  year: number,
  month0: number,
  opts: ExpandOptions = {},
): number {
  return expandExpenseIntoYear(exp, year, opts)
    .filter((o) => o.m === month0)
    .reduce((acc, o) => acc + o.amount, 0);
}

/** Per-month totals (12 entries) for a whole set of expenses, overrides applied. */
export function monthlyTotals(
  expenses: ExpenseOccurrenceRow[],
  year: number,
  opts: ExpandOptions = {},
): number[] {
  const out = Array(12).fill(0) as number[];
  for (const exp of expenses) {
    for (const o of expandExpenseIntoYear(exp, year, opts)) out[o.m] += o.amount;
  }
  return out;
}

/** The category label a row is grouped under. One definition, two reports. */
export const expenseCategory = (exp: ExpenseOccurrenceRow): string =>
  (exp.category && String(exp.category).trim()) || "Uncategorized";
