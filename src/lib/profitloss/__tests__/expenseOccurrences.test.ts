// Tests for the single expense expander.
//
// Run: npx vitest run src/lib/profitloss/__tests__/expenseOccurrences.test.ts
//
// Every case here is a way an operating expense can be wrong in the P&L. The
// first block is the reported bug verbatim; the rest are the ways the override
// rule could overreach, because an override that leaks into the wrong month is
// a worse failure than the one being fixed -- it is wrong silently, in a
// direction nobody is looking.

import { describe, it, expect } from 'vitest';
import {
  type ExpenseOccurrenceRow,
  expandExpenseIntoYear,
  expenseTotalForMonth,
  monthlyTotals,
  occurrenceAmount,
  expenseCategory,
  monthKeyOf,
} from '../expenseOccurrences';

/** A mid-year cap, so "today" never moves the test results. */
const CAP = new Date(2026, 11, 1); // 2026-12-01

function row(over: Partial<ExpenseOccurrenceRow> = {}): ExpenseOccurrenceRow {
  return {
    amount: 100,
    amount_overrides: null,
    frequency: 'monthly',
    expense_date: '2026-01-01',
    end_date: null,
    skipped_months: null,
    category: 'Subscriptions',
    ...over,
  };
}

describe('the reported case', () => {
  // A monthly series running Jan--Aug. The whole series was set to 0 and
  // January alone was re-entered on its own occurrence. Reading `amount` gives
  // $0 for the year, which is what the P&L showed.
  //
  // Amounts here are synthetic -- the shape is what matters: a zero base with
  // all the real money in one override.
  const contractor = row({
    amount: 0,
    amount_overrides: { '2026-01': 500 },
    expense_date: '2026-01-01',
    end_date: '2026-08-31',
    category: 'Contractors',
  });

  it('charges the override in its own month', () => {
    expect(expenseTotalForMonth(contractor, 2026, 0, { cap: CAP })).toBe(500);
  });

  it('charges the zero base in every other month of the series', () => {
    for (const m of [1, 2, 3, 4, 5, 6, 7]) {
      expect(expenseTotalForMonth(contractor, 2026, m, { cap: CAP })).toBe(0);
    }
  });

  it('totals the override for the year, not $0', () => {
    const total = monthlyTotals([contractor], 2026, { cap: CAP }).reduce((a, b) => a + b, 0);
    expect(total).toBe(500);
  });

  it('marks the overridden occurrence as such', () => {
    const occ = expandExpenseIntoYear(contractor, 2026, { cap: CAP });
    expect(occ.filter((o) => o.overridden).map((o) => o.monthKey)).toEqual(['2026-01']);
  });

  it('still respects the end date — nothing after August', () => {
    for (const m of [8, 9, 10, 11]) {
      expect(expenseTotalForMonth(contractor, 2026, m, { cap: CAP })).toBe(0);
    }
  });
});

describe('an override applies to its month and no other', () => {
  it('leaves the base amount alone elsewhere', () => {
    const r = row({ amount: 100, amount_overrides: { '2026-10': 20, '2026-11': 20 } });
    const months = monthlyTotals([r], 2026, { cap: CAP });
    expect(months[9]).toBe(20);
    expect(months[10]).toBe(20);
    expect(months[0]).toBe(100);
    expect(months[8]).toBe(100);
  });

  it('ignores an override for a month the series does not reach', () => {
    // A stale override left behind after the series was shortened must not
    // resurrect a charge in a month that has no occurrence.
    const r = row({ end_date: '2026-03-31', amount_overrides: { '2026-09': 5000 } });
    expect(expenseTotalForMonth(r, 2026, 8, { cap: CAP })).toBe(0);
    expect(monthlyTotals([r], 2026, { cap: CAP }).reduce((a, b) => a + b, 0)).toBe(300);
  });

  it('ignores an override in a different year', () => {
    const r = row({ amount_overrides: { '2025-01': 999 } });
    expect(expenseTotalForMonth(r, 2026, 0, { cap: CAP })).toBe(100);
  });

  it('honours an override of exactly 0 rather than falling back to the base', () => {
    // 0 is a real answer: "this month was not paid". `||` would discard it.
    const r = row({ amount: 400, amount_overrides: { '2026-05': 0 } });
    expect(expenseTotalForMonth(r, 2026, 4, { cap: CAP })).toBe(0);
    expect(expenseTotalForMonth(r, 2026, 3, { cap: CAP })).toBe(400);
  });

  it('falls back to the base for a non-numeric or non-finite override', () => {
    const bad = row({ amount: 70, amount_overrides: { '2026-02': NaN } });
    expect(expenseTotalForMonth(bad, 2026, 1, { cap: CAP })).toBe(70);
    const str = row({ amount: 70, amount_overrides: { '2026-02': '5' as unknown as number } });
    expect(expenseTotalForMonth(str, 2026, 1, { cap: CAP })).toBe(70);
  });
});

describe('skipped months beat overrides', () => {
  it('skips the month entirely even when an override exists for it', () => {
    // "This month did not happen" is a stronger statement than "this month cost
    // X". Charging the override would re-add a month the seller removed.
    const r = row({ skipped_months: ['2026-04'], amount_overrides: { '2026-04': 999 } });
    expect(expenseTotalForMonth(r, 2026, 3, { cap: CAP })).toBe(0);
  });
});

describe('the cap never pre-charges a future month', () => {
  it('stops at the cap date', () => {
    const r = row({ amount: 1000 });
    const months = monthlyTotals([r], 2026, { cap: new Date(2026, 5, 15) }); // 15 Jun
    expect(months.slice(0, 6)).toEqual([1000, 1000, 1000, 1000, 1000, 1000]);
    expect(months.slice(6)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('drops an occurrence dated later in the capped month', () => {
    // A series that charges on the 5th has not charged yet on the 1st.
    const r = row({ amount: 100, expense_date: '2026-07-05' });
    expect(expenseTotalForMonth(r, 2026, 11, { cap: new Date(2026, 11, 1) })).toBe(0);
    expect(expenseTotalForMonth(r, 2026, 10, { cap: new Date(2026, 11, 1) })).toBe(100);
  });

  it('charges a whole past year regardless of the cap', () => {
    const r = row({ amount: 10 });
    const months = monthlyTotals([r], 2026, { cap: new Date(2027, 5, 1) });
    expect(months.reduce((a, b) => a + b, 0)).toBe(120);
  });
});

describe('frequencies', () => {
  it('one_time charges once, in its own month', () => {
    const r = row({ frequency: 'one_time', amount: 123.45, expense_date: '2026-10-18' });
    const months = monthlyTotals([r], 2026, { cap: CAP });
    expect(months[9]).toBe(123.45);
    expect(months.reduce((a, b) => a + b, 0)).toBe(123.45);
  });

  it('quarterly steps by quarter rather than being multiplied out', () => {
    // The Excel export used to compute ceil(monthsInRange / 3) * amount, which
    // charged a quarterly series in months it never falls in.
    const r = row({ frequency: 'quarterly', amount: 300, expense_date: '2026-01-01' });
    const months = monthlyTotals([r], 2026, { cap: CAP });
    expect(months).toEqual([300, 0, 0, 300, 0, 0, 300, 0, 0, 300, 0, 0]);
  });

  it('half_yearly charges twice a year', () => {
    const r = row({ frequency: 'half_yearly', amount: 500, expense_date: '2026-02-01' });
    expect(monthlyTotals([r], 2026, { cap: CAP })).toEqual(
      [0, 500, 0, 0, 0, 0, 0, 500, 0, 0, 0, 0],
    );
  });

  it('annually charges once in its anniversary month', () => {
    const r = row({ frequency: 'annually', amount: 99, expense_date: '2026-07-05' });
    const months = monthlyTotals([r], 2026, { cap: CAP });
    expect(months[6]).toBe(99);
    expect(months.reduce((a, b) => a + b, 0)).toBe(99);
  });

  it('accepts the alias spellings the old readers normalised', () => {
    for (const f of ['once', 'yearly', 'annual']) {
      const r = row({ frequency: f, amount: 50, expense_date: '2026-03-10' });
      expect(monthlyTotals([r], 2026, { cap: CAP }).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    }
  });

  it('an unknown frequency charges once instead of silently vanishing', () => {
    const r = row({ frequency: 'fortnightly', amount: 42, expense_date: '2026-03-10' });
    expect(monthlyTotals([r], 2026, { cap: CAP }).reduce((a, b) => a + b, 0)).toBe(42);
  });
});

describe('date parsing stays local', () => {
  it('does not roll an expense dated the 1st into the previous month', () => {
    // new Date("2026-03-01") is UTC midnight, which is February in any negative
    // offset. This is why parseLocalDate exists.
    const r = row({ frequency: 'one_time', expense_date: '2026-03-01', amount: 1 });
    const months = monthlyTotals([r], 2026, { cap: CAP });
    expect(months[2]).toBe(1);
    expect(months[1]).toBe(0);
  });

  it('monthKeyOf pads the month', () => {
    expect(monthKeyOf(new Date(2026, 0, 31))).toBe('2026-01');
    expect(monthKeyOf(new Date(2026, 11, 1))).toBe('2026-12');
  });
});

describe('helpers', () => {
  it('occurrenceAmount resolves the override by month key', () => {
    const r = row({ amount: 10, amount_overrides: { '2026-06': 77 } });
    expect(occurrenceAmount(r, '2026-06')).toBe(77);
    expect(occurrenceAmount(r, '2026-07')).toBe(10);
  });

  it('occurrenceAmount reads a numeric string amount from Postgres', () => {
    // supabase-js hands numeric(12,2) back as a string.
    expect(occurrenceAmount(row({ amount: '1000.00' }), '2026-01')).toBe(1000);
  });

  it('expenseCategory falls back to Uncategorized for blank or missing', () => {
    expect(expenseCategory(row({ category: '  ' }))).toBe('Uncategorized');
    expect(expenseCategory(row({ category: null }))).toBe('Uncategorized');
    expect(expenseCategory(row({ category: ' Rent ' }))).toBe('Rent');
  });
});
