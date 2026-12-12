// Short-term budget: a month-by-month plan for one to three years in net euros. Money left after
// incomes, expenses and loan payments goes to envelopes (savings pockets) by an ordered queue;
// a prepayment envelope is swept into a loan on set months. No taxes, no returns, no inflation —
// the yearly plan models those. Stored in ctx.api.storage under budgets.v1; written by the budget
// page and, as a draft, by the MCP server, so the schema is the validation boundary.
import { z } from 'zod';

const money = z.number().finite().min(0);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
const name = z.string().min(1).max(60);
/** A calendar month, "2026-11" */
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

export const MAX_BUDGET_MONTHS = 36;

/** A monthly amount from `from` up to, not including, `to`; null — from the start, to the end. */
export const BudgetLineSchema = z.object({
  name,
  amount: money,
  from: month.nullable(),
  to: month.nullable(),
});

/** A one-time income or expense; an expense with an envelope is paid from it first. */
export const OneTimeItemSchema = z.object({
  name,
  month,
  amount: money,
  kind: z.enum(['income', 'expense']),
  envelopeId: id.nullable(),
});

/** A savings pocket; accountId — the Wealthfolio account that holds it, to compare with the fact. */
export const EnvelopeSchema = z.object({
  id,
  name,
  /** Balance at the start of the first month */
  balance: money,
  accountId: z.string().min(1).nullable(),
});

/** An annuity loan; the payment is due every month while there is a balance. */
export const BudgetLoanSchema = z.object({
  id,
  name,
  /** Balance at the start of the first month */
  balance: money,
  /** Annual nominal rate (TIN) */
  rate: z.number().finite().min(0).max(0.5),
  payment: money,
  liabilityId: z.string().min(1).nullable(),
});

/**
 * One step of the queue that shares out the month's free money, in order. fixed — an amount a
 * month, up to cap if set; fill — up to a target balance; rest — everything left. whileLoan — the
 * step runs only while that loan has a balance at the start of the month. goalId — a Wealthfolio
 * goal whose target amount the budget page uses instead of target.
 */
export const BudgetStepSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('fixed'),
    envelopeId: id,
    amount: money,
    cap: money.nullable(),
    whileLoan: id.nullable(),
  }),
  z.object({ kind: z.literal('fill'), envelopeId: id, target: money, goalId: z.string().min(1).optional() }),
  z.object({ kind: z.literal('rest'), envelopeId: id, whileLoan: id.nullable() }),
]);

/**
 * Part of the envelope goes into the loan at the end of a month: every null — once, in `from`;
 * otherwise every `every` months from `from` up to and including `to` (null — to the end of the
 * budget). percent — a share of the envelope (amount 0…1, 1 — all of it), and the whole balance
 * at once when the envelope covers it in any month of that span; fixed — amount euros, or what the
 * envelope holds if less. term — reducir plazo, payment — reducir cuota. Once the loan is repaid,
 * what is left in the envelope returns to the next month's free money.
 */
export const PrepaymentSchema = z.object({
  envelopeId: id,
  loanId: id,
  from: month,
  every: z.number().int().min(1).max(12).nullable(),
  to: month.nullable(),
  effect: z.enum(['term', 'payment']),
  mode: z.enum(['percent', 'fixed']).default('percent'),
  amount: money.default(1),
});

/**
 * Prepayments saved before the schedule listed calendar months (1–12) instead: they start at the
 * first such month of the budget and repeat at the shortest gap between them.
 */
function scheduleLegacyPrepayments(raw: unknown): unknown {
  const b = raw as { start?: unknown; prepayments?: unknown } | null;
  if (typeof b?.start !== 'string' || !Array.isArray(b.prepayments)) return raw;
  const start = b.start;
  const prepayments = b.prepayments.map((p: { months?: unknown; every?: unknown }) => {
    if (p?.every !== undefined || !Array.isArray(p?.months)) return p;
    const months = [...new Set(p.months as number[])].sort((x, y) => x - y);
    // shortcut: unevenly spaced months (e.g. Mar and Dec) become the shortest gap; none — once at the start.
    if (!months.length) return { ...p, from: start, every: null, to: null };
    const first = Array.from({ length: 12 }, (_, i) => addMonths(start, i)).find((m) =>
      months.includes(Number(m.slice(5))),
    );
    const every = Math.min(...months.map((m, i) => (months[(i + 1) % months.length] - m + 12) % 12 || 12));
    return { ...p, from: first, every, to: null };
  });
  return { ...b, prepayments };
}

export const BudgetSchema = z.preprocess(
  scheduleLegacyPrepayments,
    z
    .object({
      name,
      start: month,
      months: z.number().int().min(1).max(MAX_BUDGET_MONTHS),
      incomes: z.array(BudgetLineSchema).max(30),
      expenses: z.array(BudgetLineSchema).max(30),
      oneTime: z.array(OneTimeItemSchema).max(100),
      envelopes: z.array(EnvelopeSchema).max(20),
      loans: z.array(BudgetLoanSchema).max(10),
      steps: z.array(BudgetStepSchema).max(30),
      prepayments: z.array(PrepaymentSchema).max(10),
    })
    .superRefine((b, ctx) => {
      const envelopes = new Set(b.envelopes.map((e) => e.id));
      const loans = new Set(b.loans.map((l) => l.id));
      const check = (ok: boolean, path: (string | number)[], message: string) => {
        if (!ok) ctx.addIssue({ code: 'custom', path, message });
      };
      check(envelopes.size === b.envelopes.length, ['envelopes'], 'Envelope ids must be unique');
      check(loans.size === b.loans.length, ['loans'], 'Loan ids must be unique');
      b.oneTime.forEach((o, i) =>
        check(o.envelopeId === null || envelopes.has(o.envelopeId), ['oneTime', i, 'envelopeId'], 'Unknown envelope'),
      );
      b.steps.forEach((s, i) => {
        check(envelopes.has(s.envelopeId), ['steps', i, 'envelopeId'], 'Unknown envelope');
        if (s.kind !== 'fill') {
          check(s.whileLoan === null || loans.has(s.whileLoan), ['steps', i, 'whileLoan'], 'Unknown loan');
        }
      });
      b.prepayments.forEach((p, i) => {
        check(envelopes.has(p.envelopeId), ['prepayments', i, 'envelopeId'], 'Unknown envelope');
        check(loans.has(p.loanId), ['prepayments', i, 'loanId'], 'Unknown loan');
        check(p.mode !== 'percent' || p.amount <= 1, ['prepayments', i, 'amount'], 'A share is at most 1');
        check(p.to === null || p.to >= p.from, ['prepayments', i, 'to'], 'Ends before it starts');
      });
    }),
);

export type BudgetLine = z.infer<typeof BudgetLineSchema>;
export type OneTimeItem = z.infer<typeof OneTimeItemSchema>;
export type Envelope = z.infer<typeof EnvelopeSchema>;
export type BudgetLoan = z.infer<typeof BudgetLoanSchema>;
export type BudgetStep = z.infer<typeof BudgetStepSchema>;
export type Prepayment = z.infer<typeof PrepaymentSchema>;
export type Budget = z.infer<typeof BudgetSchema>;

/** "2026-11" plus n months. */
export function addMonths(m: string, n: number): string {
  const [y, mm] = m.split('-').map(Number);
  const k = y * 12 + (mm - 1) + n;
  return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`;
}

/** An empty budget starting this month: the user fills it in. */
export function newBudget(today: Date): Budget {
  const start = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
  return {
    name: 'Budget',
    start,
    months: 12,
    incomes: [],
    expenses: [],
    oneTime: [],
    envelopes: [],
    loans: [],
    steps: [],
    prepayments: [],
  };
}
