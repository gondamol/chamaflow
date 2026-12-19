/**
 * Statements derived from the ledger: per-member statements, the group
 * summary, and the journal (every money row, including corrections).
 * Pure functions over a Chama; all sums in integer cents.
 */
import type { Chama, Member } from './types';
import { isConfirmed, potTotalCents } from './lib';
import { loanBalanceCents } from './loans';
import { type Cents, toCents } from './money';
import { reversedIds } from './ledger';

export type JournalKind = 'contribution' | 'claim' | 'payout' | 'fine' | 'loan' | 'repayment';

export interface JournalRow {
  id: string;
  date: string;
  kind: JournalKind;
  memberId: string;
  memberName: string;
  /** Effect on the pot in cents (+ in, - out). 0 for open/rejected claims. */
  potCents: Cents;
  /** Amount as recorded (cents, signed for corrections) */
  amountCents: Cents;
  cycle?: number;
  ref: string;
  note: string;
  status: 'ok' | 'pending' | 'rejected' | 'reversed' | 'correction';
  reversalOf?: string;
}

function nameOf(chama: Chama, id: string): string {
  return chama.members.find((m) => m.id === id)?.name || 'Former member';
}

/** Every money row, newest first. Open claims and rejected claims have potCents 0. */
export function journal(chama: Chama): JournalRow[] {
  const reversed = reversedIds(chama);
  const st = (id: string, reversalOf?: string): JournalRow['status'] =>
    reversalOf ? 'correction' : reversed.has(id) ? 'reversed' : 'ok';
  const rows: JournalRow[] = [];
  for (const c of chama.contributions) {
    const cents = toCents(c.amount);
    const status: JournalRow['status'] =
      c.status === 'claimed' ? 'pending' : c.status === 'rejected' ? 'rejected' : st(c.id, c.reversalOf);
    rows.push({
      id: c.id,
      date: c.date,
      kind: c.status === 'confirmed' ? 'contribution' : 'claim',
      memberId: c.memberId,
      memberName: nameOf(chama, c.memberId),
      potCents: isConfirmed(c) ? cents : 0,
      amountCents: cents,
      cycle: c.cycle,
      ref: c.mpesaCode || '',
      note: c.status === 'rejected' ? `${c.note} (rejected: ${c.resolveNote || ''})`.trim() : c.note,
      status,
      reversalOf: c.reversalOf,
    });
  }
  for (const p of chama.payouts) {
    const cents = toCents(p.amount);
    rows.push({ id: p.id, date: p.date, kind: 'payout', memberId: p.memberId, memberName: nameOf(chama, p.memberId), potCents: -cents, amountCents: cents, cycle: p.cycle, ref: '', note: p.note, status: st(p.id, p.reversalOf), reversalOf: p.reversalOf });
  }
  for (const f of chama.fines) {
    const cents = f.paid ? toCents(f.amount) : 0;
    rows.push({ id: f.id, date: f.date, kind: 'fine', memberId: f.memberId, memberName: nameOf(chama, f.memberId), potCents: cents, amountCents: toCents(f.amount), ref: '', note: f.reason, status: st(f.id, f.reversalOf), reversalOf: f.reversalOf });
  }
  for (const l of chama.loans || []) {
    const cents = toCents(l.principal);
    rows.push({ id: l.id, date: l.issuedAt, kind: 'loan', memberId: l.memberId, memberName: nameOf(chama, l.memberId), potCents: -cents, amountCents: cents, cycle: l.cycle, ref: '', note: l.reversalOf ? l.note : `${l.note} · ${l.interestRate}% · due ${l.dueDate}`, status: st(l.id, l.reversalOf), reversalOf: l.reversalOf });
  }
  for (const r of chama.loanRepayments || []) {
    const cents = toCents(r.amount);
    rows.push({ id: r.id, date: r.date, kind: 'repayment', memberId: r.memberId, memberName: nameOf(chama, r.memberId), potCents: cents, amountCents: cents, ref: r.mpesaCode || '', note: r.note, status: st(r.id, r.reversalOf), reversalOf: r.reversalOf });
  }
  // Stable: date desc, then keep insertion (arrays are newest-first already).
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r.date === b.r.date ? a.i - b.i : a.r.date < b.r.date ? 1 : -1))
    .map((x) => x.r);
}

/** Journal pot effects must add up to the pot. Used by tests and the UI check badge. */
export function journalPotCents(rows: readonly JournalRow[]): Cents {
  return rows.reduce((s, r) => s + r.potCents, 0);
}

export interface MemberTotals {
  contributedCents: Cents;
  pendingClaimsCents: Cents;
  finesCents: Cents;
  payoutsCents: Cents;
  loansTakenCents: Cents;
  interestCents: Cents;
  repaidCents: Cents;
  loanBalanceCents: Cents;
  /** contributions - payouts received: what the member has in the pot (merry-go-round position) */
  netSavingsCents: Cents;
}

export interface MemberStatement {
  member: Member;
  chamaName: string;
  currency: string;
  generatedAt: string;
  lines: JournalRow[];
  totals: MemberTotals;
}

export function memberTotals(chama: Chama, memberId: string): MemberTotals {
  const sum = <T>(rows: readonly T[], f: (r: T) => Cents) => rows.reduce((s, r) => s + f(r), 0);
  const contribs = chama.contributions.filter((c) => c.memberId === memberId);
  const loans = (chama.loans || []).filter((l) => l.memberId === memberId);
  const contributedCents = sum(contribs.filter(isConfirmed), (c) => toCents(c.amount));
  const payoutsCents = sum(chama.payouts.filter((p) => p.memberId === memberId), (p) => toCents(p.amount));
  return {
    contributedCents,
    pendingClaimsCents: sum(contribs.filter((c) => c.status === 'claimed'), (c) => toCents(c.amount)),
    finesCents: sum(chama.fines.filter((f) => f.memberId === memberId && f.paid), (f) => toCents(f.amount)),
    payoutsCents,
    loansTakenCents: sum(loans, (l) => toCents(l.principal)),
    interestCents: sum(loans, (l) => toCents(l.interestAmount)),
    repaidCents: sum((chama.loanRepayments || []).filter((r) => r.memberId === memberId), (r) => toCents(r.amount)),
    loanBalanceCents: sum(loans.filter((l) => l.status === 'active' || l.status === 'defaulted'), loanBalanceCents),
    netSavingsCents: contributedCents - payoutsCents,
  };
}

export function memberStatement(chama: Chama, memberId: string, generatedAt = new Date().toISOString()): MemberStatement | null {
  const member = chama.members.find((m) => m.id === memberId);
  if (!member) return null;
  return {
    member,
    chamaName: chama.name,
    currency: chama.currency,
    generatedAt,
    lines: journal(chama).filter((r) => r.memberId === memberId),
    totals: memberTotals(chama, memberId),
  };
}

export interface GroupSummaryRow {
  member: Member;
  totals: MemberTotals;
}

export function groupSummary(chama: Chama): { rows: GroupSummaryRow[]; potCents: Cents } {
  return {
    rows: chama.members.map((member) => ({ member, totals: memberTotals(chama, member.id) })),
    potCents: potTotalCents(chama),
  };
}
