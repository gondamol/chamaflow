/**
 * Audited ledger operations. The UI changes a chama only through these
 * functions, so every change lands in the append-only audit log (audit.ts).
 *
 * Rules that make the ledger trustworthy:
 *  - Money rows are never edited or deleted. A mistake is corrected by a
 *    reversing entry: a new row with the negated amount and `reversalOf` set
 *    to the original id. Both rows stay visible in statements and exports.
 *  - A row can be reversed once; a reversal cannot itself be reversed (record
 *    the right amount again instead).
 *  - Claims ("Nililipa") are resolved, not edited: claimed -> confirmed | rejected.
 *  - Members are never deleted; they "leave" (leftAt), keeping their history.
 *  - Payouts and loans cannot exceed the pot.
 *
 * Every function returns { chama } on success or { chama: <unchanged>, error }.
 */
import type {
  Chama,
  Contribution,
  ContributionStatus,
  CycleFrequency,
  Fine,
  Loan,
  LoanRepayment,
  Member,
  PaymentPartner,
  Payout,
} from './types';
import { appendAudit } from './audit';
import {
  activeMembers,
  confirmContribution,
  makeContribution,
  membersInPayoutOrder,
  money,
  movePayoutOrder,
  potTotalCents,
  rejectClaim,
  skipNextPayout,
  today,
  uid,
} from './lib';
import { issueLoan as issueLoanRaw, loanBalanceCents, markLoanDefaulted, memberName, repayLoan as repayLoanRaw } from './loans';
import { fromCents, toCents } from './money';

export type LedgerResult = { chama: Chama; error?: string };

const fail = (chama: Chama, error: string): LedgerResult => ({ chama, error });

function fmt(chama: Chama, cents: number): string {
  return money(fromCents(cents), chama.currency);
}

function codeSuffix(code?: string): string {
  return code ? ` (M-Pesa ${code})` : '';
}

function cleanReason(reason: string | undefined): string {
  return (reason || '').trim().slice(0, 200);
}

// ─── members ───

export function addMember(chama: Chama, input: { name: string; phone?: string }, actor: string): LedgerResult {
  const name = input.name.trim();
  if (!name) return fail(chama, 'Enter the member name');
  if (activeMembers(chama).some((m) => m.name.toLowerCase() === name.toLowerCase())) {
    return fail(chama, `${name} is already a member`);
  }
  const m: Member = { id: uid('m'), name, phone: (input.phone || '').trim(), joinedAt: today() };
  const order = chama.payoutOrder.length ? chama.payoutOrder : activeMembers(chama).map((x) => x.id);
  return {
    chama: appendAudit(
      { ...chama, members: [...chama.members, m], payoutOrder: [...order, m.id] },
      { actor, action: 'member.add', target: m.id, summary: `Added member ${name}` },
    ),
  };
}

export function updateMember(
  chama: Chama,
  memberId: string,
  patch: { name?: string; phone?: string },
  actor: string,
): LedgerResult {
  const m = chama.members.find((x) => x.id === memberId);
  if (!m) return fail(chama, 'Member not found');
  const name = patch.name !== undefined ? patch.name.trim() : m.name;
  const phone = patch.phone !== undefined ? patch.phone.trim() : m.phone;
  if (!name) return fail(chama, 'Name cannot be empty');
  if (name === m.name && phone === m.phone) return { chama };
  const data: Record<string, unknown> = {};
  if (name !== m.name) data.name = { from: m.name, to: name };
  if (phone !== m.phone) data.phone = { from: m.phone, to: phone };
  return {
    chama: appendAudit(
      { ...chama, members: chama.members.map((x) => (x.id === memberId ? { ...x, name, phone } : x)) },
      { actor, action: 'member.update', target: memberId, summary: `Updated member ${m.name}`, data },
    ),
  };
}

export function memberLeaves(chama: Chama, memberId: string, reason: string, actor: string): LedgerResult {
  const m = chama.members.find((x) => x.id === memberId);
  if (!m) return fail(chama, 'Member not found');
  if (m.leftAt) return fail(chama, `${m.name} already left`);
  const owing = (chama.loans || []).filter((l) => l.memberId === memberId && l.status === 'active');
  if (owing.length) return fail(chama, `${m.name} still has an active loan. Record repayment or mark it defaulted first.`);
  return {
    chama: appendAudit(
      {
        ...chama,
        members: chama.members.map((x) => (x.id === memberId ? { ...x, leftAt: today() } : x)),
        payoutOrder: chama.payoutOrder.filter((id) => id !== memberId),
      },
      { actor, action: 'member.leave', target: memberId, summary: `${m.name} left the group${reason ? `: ${cleanReason(reason)}` : ''}` },
    ),
  };
}

// ─── contributions ───

export function recordContribution(
  chama: Chama,
  input: { memberId: string; amount: number; status: Exclude<ContributionStatus, 'rejected'>; mpesaCode?: string; note?: string },
  actor: string,
): LedgerResult {
  const m = chama.members.find((x) => x.id === input.memberId);
  if (!m) return fail(chama, 'Pick a member');
  if (m.leftAt) return fail(chama, `${m.name} has left the group`);
  const cents = toCents(input.amount);
  if (cents <= 0) return fail(chama, 'Enter an amount above zero');
  const code = (input.mpesaCode || '').trim().toUpperCase();
  if (code && chama.contributions.some((c) => c.mpesaCode === code && c.status !== 'rejected' && !c.reversalOf)) {
    return fail(chama, `M-Pesa code ${code} is already recorded. Check for a duplicate.`);
  }
  const c = makeContribution({
    memberId: m.id,
    amount: fromCents(cents),
    cycle: chama.currentCycle,
    mpesaCode: code,
    note: input.note,
    status: input.status,
  });
  const confirmed = input.status === 'confirmed';
  return {
    chama: appendAudit(
      { ...chama, contributions: [c, ...chama.contributions] },
      {
        actor,
        action: confirmed ? 'contribution.record' : 'contribution.claim',
        target: c.id,
        summary: confirmed
          ? `Recorded ${fmt(chama, cents)} from ${m.name}, cycle ${c.cycle}${codeSuffix(code)}`
          : `${m.name} claims ${fmt(chama, cents)} paid, cycle ${c.cycle}${codeSuffix(code)}`,
        potDeltaCents: confirmed ? cents : undefined,
      },
    ),
  };
}

export function confirmClaim(chama: Chama, contributionId: string, mpesaCode: string | undefined, actor: string): LedgerResult {
  const c = chama.contributions.find((x) => x.id === contributionId);
  if (!c) return fail(chama, 'Claim not found');
  if (c.status !== 'claimed') return fail(chama, 'Only open claims can be confirmed');
  const code = (mpesaCode ?? c.mpesaCode).trim().toUpperCase();
  if (code && chama.contributions.some((x) => x.id !== c.id && x.mpesaCode === code && x.status === 'confirmed' && !x.reversalOf)) {
    return fail(chama, `M-Pesa code ${code} is already on a confirmed payment.`);
  }
  const cents = toCents(c.amount);
  return {
    chama: appendAudit(confirmContribution(chama, c.id, { mpesaCode: code }), {
      actor,
      action: 'contribution.confirm',
      target: c.id,
      summary: `Confirmed ${fmt(chama, cents)} from ${memberName(chama, c.memberId)}${codeSuffix(code)}`,
      potDeltaCents: cents,
    }),
  };
}

export function rejectContributionClaim(chama: Chama, contributionId: string, reason: string, actor: string): LedgerResult {
  const c = chama.contributions.find((x) => x.id === contributionId);
  if (!c) return fail(chama, 'Claim not found');
  if (c.status !== 'claimed') return fail(chama, 'Only open claims can be rejected');
  const why = cleanReason(reason) || 'Could not verify payment';
  return {
    chama: appendAudit(rejectClaim(chama, c.id, why), {
      actor,
      action: 'contribution.reject',
      target: c.id,
      summary: `Rejected claim of ${fmt(chama, toCents(c.amount))} from ${memberName(chama, c.memberId)}: ${why}`,
    }),
  };
}

// ─── reversals (corrections) ───

type Reversible = { id: string; amount: number; reversalOf?: string };

function reversalCheck<T extends Reversible>(rows: readonly T[], id: string, reason: string): string | T {
  const row = rows.find((r) => r.id === id);
  if (!row) return 'Entry not found';
  if (row.reversalOf) return 'This is already a correction. Record the right amount as a new entry instead.';
  if (rows.some((r) => r.reversalOf === id)) return 'This entry was already reversed';
  if (!cleanReason(reason)) return 'Give a reason for the correction (it is shown to members)';
  return row;
}

export function reverseContribution(chama: Chama, id: string, reason: string, actor: string): LedgerResult {
  const row = reversalCheck(chama.contributions, id, reason);
  if (typeof row === 'string') return fail(chama, row);
  if (row.status !== 'confirmed') return fail(chama, 'Only confirmed payments can be reversed. Reject open claims instead.');
  const cents = toCents(row.amount);
  const rev: Contribution = {
    ...row,
    id: uid('c'),
    amount: fromCents(-cents),
    date: today(),
    note: `Correction: ${cleanReason(reason)}`,
    mpesaCode: '',
    reversalOf: row.id,
    resolvedAt: undefined,
    resolveNote: undefined,
  };
  return {
    chama: appendAudit(
      { ...chama, contributions: [rev, ...chama.contributions] },
      {
        actor,
        action: 'contribution.reverse',
        target: row.id,
        summary: `Reversed ${fmt(chama, cents)} from ${memberName(chama, row.memberId)} (cycle ${row.cycle}): ${cleanReason(reason)}`,
        potDeltaCents: -cents,
      },
    ),
  };
}

// ─── payouts ───

export function recordPayout(chama: Chama, input: { memberId: string; amount: number; note?: string }, actor: string): LedgerResult {
  const m = chama.members.find((x) => x.id === input.memberId);
  if (!m) return fail(chama, 'Pick a member');
  const cents = toCents(input.amount);
  if (cents <= 0) return fail(chama, 'Enter an amount above zero');
  const pot = potTotalCents(chama);
  if (cents > pot) return fail(chama, `The pot only has ${fmt(chama, pot)}. Cannot pay out ${fmt(chama, cents)}.`);
  const p: Payout = {
    id: uid('p'),
    memberId: m.id,
    amount: fromCents(cents),
    date: today(),
    cycle: chama.currentCycle,
    note: (input.note || '').trim() || 'Merry-go-round payout',
  };
  return {
    chama: appendAudit(
      { ...chama, payouts: [p, ...chama.payouts] },
      { actor, action: 'payout.record', target: p.id, summary: `Paid out ${fmt(chama, cents)} to ${m.name}, cycle ${p.cycle}`, potDeltaCents: -cents },
    ),
  };
}

export function reversePayout(chama: Chama, id: string, reason: string, actor: string): LedgerResult {
  const row = reversalCheck(chama.payouts, id, reason);
  if (typeof row === 'string') return fail(chama, row);
  const cents = toCents(row.amount);
  const rev: Payout = { ...row, id: uid('p'), amount: fromCents(-cents), date: today(), note: `Correction: ${cleanReason(reason)}`, reversalOf: row.id };
  return {
    chama: appendAudit(
      { ...chama, payouts: [rev, ...chama.payouts] },
      { actor, action: 'payout.reverse', target: row.id, summary: `Reversed payout of ${fmt(chama, cents)} to ${memberName(chama, row.memberId)}: ${cleanReason(reason)}`, potDeltaCents: cents },
    ),
  };
}

// ─── fines ───

export function recordFine(chama: Chama, input: { memberId: string; amount: number; reason: string }, actor: string): LedgerResult {
  const m = chama.members.find((x) => x.id === input.memberId);
  if (!m) return fail(chama, 'Pick a member');
  const cents = toCents(input.amount);
  if (cents <= 0) return fail(chama, 'Enter an amount above zero');
  const f: Fine = { id: uid('f'), memberId: m.id, amount: fromCents(cents), date: today(), reason: cleanReason(input.reason) || 'Fine', paid: true };
  return {
    chama: appendAudit(
      { ...chama, fines: [f, ...chama.fines] },
      { actor, action: 'fine.record', target: f.id, summary: `Fine of ${fmt(chama, cents)} paid by ${m.name}: ${f.reason}`, potDeltaCents: cents },
    ),
  };
}

export function reverseFine(chama: Chama, id: string, reason: string, actor: string): LedgerResult {
  const row = reversalCheck(chama.fines, id, reason);
  if (typeof row === 'string') return fail(chama, row);
  const cents = toCents(row.amount);
  const rev: Fine = { ...row, id: uid('f'), amount: fromCents(-cents), date: today(), reason: `Correction: ${cleanReason(reason)}`, reversalOf: row.id };
  return {
    chama: appendAudit(
      { ...chama, fines: [rev, ...chama.fines] },
      { actor, action: 'fine.reverse', target: row.id, summary: `Reversed fine of ${fmt(chama, cents)} for ${memberName(chama, row.memberId)}: ${cleanReason(reason)}`, potDeltaCents: -cents },
    ),
  };
}

// ─── loans ───

export function issueLoan(chama: Chama, input: Parameters<typeof issueLoanRaw>[1], actor: string): LedgerResult {
  const m = chama.members.find((x) => x.id === input.memberId);
  if (m?.leftAt) return fail(chama, `${m.name} has left the group`);
  const res = issueLoanRaw(chama, input);
  if (res.error || !res.loan) return fail(chama, res.error || 'Could not issue loan');
  const l = res.loan;
  return {
    chama: appendAudit(res.chama, {
      actor,
      action: 'loan.issue',
      target: l.id,
      summary: `Loan of ${fmt(chama, toCents(l.principal))} to ${memberName(chama, l.memberId)} at ${l.interestRate}% flat, total due ${fmt(chama, toCents(l.totalDue))} by ${l.dueDate}`,
      potDeltaCents: -toCents(l.principal),
    }),
  };
}

export function repayLoan(chama: Chama, input: Parameters<typeof repayLoanRaw>[1], actor: string): LedgerResult {
  const loan = (chama.loans || []).find((l) => l.id === input.loanId);
  const res = repayLoanRaw(chama, input);
  if (res.error || !loan) return fail(chama, res.error || 'Loan not found');
  const repayment = res.chama.loanRepayments[0]!;
  const cents = toCents(repayment.amount);
  const after = res.chama.loans.find((l) => l.id === loan.id)!;
  return {
    chama: appendAudit(res.chama, {
      actor,
      action: 'loan.repay',
      target: repayment.id,
      summary:
        `Repayment of ${fmt(chama, cents)} from ${memberName(chama, loan.memberId)}${codeSuffix(repayment.mpesaCode)}` +
        (after.status === 'repaid' ? ' (loan fully repaid)' : `, balance ${fmt(chama, loanBalanceCents(after))}`),
      potDeltaCents: cents,
    }),
  };
}

export function defaultLoan(chama: Chama, loanId: string, actor: string): LedgerResult {
  const loan = (chama.loans || []).find((l) => l.id === loanId);
  if (!loan || loan.status !== 'active') return fail(chama, 'Only active loans can be marked defaulted');
  return {
    chama: appendAudit(markLoanDefaulted(chama, loanId), {
      actor,
      action: 'loan.default',
      target: loanId,
      summary: `Loan to ${memberName(chama, loan.memberId)} marked defaulted, balance ${fmt(chama, loanBalanceCents(loan))}`,
    }),
  };
}

/** Reverse a repayment entered by mistake. The loan balance goes back up. */
export function reverseRepayment(chama: Chama, id: string, reason: string, actor: string): LedgerResult {
  const row = reversalCheck(chama.loanRepayments || [], id, reason);
  if (typeof row === 'string') return fail(chama, row);
  const loan = chama.loans.find((l) => l.id === row.loanId);
  if (!loan) return fail(chama, 'Loan not found');
  if (loan.status === 'reversed') return fail(chama, 'That loan was reversed');
  const cents = toCents(row.amount);
  const rev: LoanRepayment = { ...row, id: uid('lr'), amount: fromCents(-cents), date: today(), mpesaCode: '', note: `Correction: ${cleanReason(reason)}`, reversalOf: row.id };
  const repaidCents = Math.max(0, toCents(loan.repaid) - cents);
  const loans = chama.loans.map((l) =>
    l.id === loan.id
      ? { ...l, repaid: fromCents(repaidCents), status: l.status === 'repaid' && repaidCents < toCents(l.totalDue) ? ('active' as const) : l.status }
      : l,
  );
  return {
    chama: appendAudit(
      { ...chama, loans, loanRepayments: [rev, ...chama.loanRepayments] },
      { actor, action: 'repayment.reverse', target: row.id, summary: `Reversed repayment of ${fmt(chama, cents)} from ${memberName(chama, row.memberId)}: ${cleanReason(reason)}`, potDeltaCents: -cents },
    ),
  };
}

/**
 * Cancel a loan disbursement entered by mistake. Only allowed while nothing has
 * been repaid on it (reverse the repayments first). Adds a negative-principal
 * row so the pot gets the principal back; both rows are marked 'reversed'.
 */
export function reverseLoan(chama: Chama, id: string, reason: string, actor: string): LedgerResult {
  const loans = chama.loans || [];
  const row = loans.find((l) => l.id === id);
  if (!row) return fail(chama, 'Loan not found');
  const check = reversalCheck(loans.map((l) => ({ ...l, amount: l.principal })), id, reason);
  if (typeof check === 'string') return fail(chama, check);
  if (toCents(row.repaid) > 0) return fail(chama, 'Reverse the repayments on this loan first');
  const p = toCents(row.principal);
  const rev: Loan = {
    ...row,
    id: uid('ln'),
    principal: fromCents(-p),
    interestAmount: fromCents(-toCents(row.interestAmount)),
    totalDue: fromCents(-toCents(row.totalDue)),
    repaid: 0,
    issuedAt: today(),
    guarantorIds: [],
    note: `Correction: ${cleanReason(reason)}`,
    status: 'reversed',
    reversalOf: row.id,
  };
  return {
    chama: appendAudit(
      { ...chama, loans: [rev, ...loans.map((l) => (l.id === id ? { ...l, status: 'reversed' as const } : l))] },
      { actor, action: 'loan.reverse', target: id, summary: `Reversed loan of ${fmt(chama, p)} to ${memberName(chama, row.memberId)}: ${cleanReason(reason)}`, potDeltaCents: p },
    ),
  };
}

// ─── cycle, order, settings ───

export function advanceCycle(chama: Chama, actor: string): LedgerResult {
  const next = chama.currentCycle + 1;
  return {
    chama: appendAudit({ ...chama, currentCycle: next }, { actor, action: 'cycle.advance', summary: `Started cycle ${next}` }),
  };
}

export function changeOrder(
  chama: Chama,
  op: { kind: 'move'; memberId: string; dir: -1 | 1 } | { kind: 'skip' },
  actor: string,
): LedgerResult {
  const before = membersInPayoutOrder(chama).map((m) => m.name);
  const changed = op.kind === 'skip' ? skipNextPayout(chama) : movePayoutOrder(chama, op.memberId, op.dir);
  const after = membersInPayoutOrder(changed).map((m) => m.name);
  if (before.join('\u0000') === after.join('\u0000')) return { chama };
  return {
    chama: appendAudit(changed, {
      actor,
      action: 'order.change',
      summary: op.kind === 'skip' ? `Skipped ${before[0] ?? ''}'s turn` : `Changed payout order`,
      data: { from: before, to: after },
    }),
  };
}

export type SettingsPatch = Partial<
  Pick<
    Chama,
    | 'name'
    | 'description'
    | 'contributionAmount'
    | 'mpesaTill'
    | 'mpesaPaybill'
    | 'mpesaAccountRef'
    | 'paymentPartner'
    | 'cycleFrequency'
    | 'nextMeetingDate'
    | 'adminName'
    | 'adminPhone'
  >
>;

const SETTING_LABELS: Record<keyof SettingsPatch, string> = {
  name: 'group name',
  description: 'description',
  contributionAmount: 'contribution amount',
  mpesaTill: 'Till',
  mpesaPaybill: 'Paybill',
  mpesaAccountRef: 'account ref',
  paymentPartner: 'payment method',
  cycleFrequency: 'meeting frequency',
  nextMeetingDate: 'next meeting date',
  adminName: 'admin name',
  adminPhone: 'admin phone',
};

export function updateSettings(chama: Chama, patch: SettingsPatch, actor: string): LedgerResult {
  const data: Record<string, { from: unknown; to: unknown }> = {};
  const next: Chama = { ...chama };
  for (const [k, v] of Object.entries(patch) as [keyof SettingsPatch, unknown][]) {
    if (v === undefined) continue;
    let value = v;
    if (k === 'contributionAmount') {
      const cents = toCents(v as number);
      if (cents <= 0) return fail(chama, 'Contribution amount must be above zero');
      value = fromCents(cents);
    }
    if (k === 'name' && !String(v).trim()) return fail(chama, 'Group name cannot be empty');
    if (typeof value === 'string') value = value.trim();
    if (chama[k] === value) continue;
    data[k] = { from: chama[k], to: value };
    (next as unknown as Record<string, unknown>)[k] = value;
  }
  const keys = Object.keys(data) as (keyof SettingsPatch)[];
  if (keys.length === 0) return { chama };
  return {
    chama: appendAudit(next, {
      actor,
      action: 'settings.update',
      summary: `Changed ${keys.map((k) => SETTING_LABELS[k]).join(', ')}`,
      data,
    }),
  };
}

export const FREQUENCIES: CycleFrequency[] = ['weekly', 'biweekly', 'monthly'];
export const PARTNERS: PaymentPartner[] = ['manual', 'mpesa_stk', 'bank_label'];

/** Ids of rows that have been reversed (for greying them out in lists). */
export function reversedIds(chama: Chama): Set<string> {
  const ids = new Set<string>();
  for (const rows of [chama.contributions, chama.payouts, chama.fines, chama.loans || [], chama.loanRepayments || []] as {
    reversalOf?: string;
  }[][]) {
    for (const r of rows) if (r.reversalOf) ids.add(r.reversalOf);
  }
  return ids;
}
