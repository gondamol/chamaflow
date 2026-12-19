import { describe, expect, it } from 'vitest';
import type { Chama } from '../types';
import {
  addMember,
  advanceCycle,
  changeOrder,
  confirmClaim,
  defaultLoan,
  issueLoan,
  memberLeaves,
  recordContribution,
  recordFine,
  recordPayout,
  rejectContributionClaim,
  repayLoan,
  reverseContribution,
  reverseFine,
  reverseLoan,
  reversePayout,
  reverseRepayment,
  updateMember,
  updateSettings,
  type LedgerResult,
} from '../ledger';
import { memberPaidInCycle, membersInPayoutOrder, potTotalCents, unpaidMembers } from '../lib';
import { verifyAuditChain } from '../audit';
import { groupSummary, journal, journalPotCents, memberTotals } from '../statements';
import { makeChama } from './fixtures';

const A = 'Mary (Treasurer)';

/** Unwrap a successful result; fail the test on error. */
function ok(r: LedgerResult): Chama {
  expect(r.error).toBeUndefined();
  return r.chama;
}

function twoMembers(): Chama {
  let c = makeChama({ members: [], payoutOrder: [] });
  c = ok(addMember(c, { name: 'Amina', phone: '0712000001' }, A));
  c = ok(addMember(c, { name: 'James', phone: '0712000002' }, A));
  return c;
}
const ids = (c: Chama) => c.members.map((m) => m.id);

describe('every change is audited', () => {
  it('appends one entry per operation with actor and pot effect, chain intact', () => {
    let c = twoMembers();
    const [a, b] = ids(c);
    c = ok(recordContribution(c, { memberId: a!, amount: 2000, status: 'confirmed', mpesaCode: 'qh1' }, A));
    c = ok(recordContribution(c, { memberId: b!, amount: 2000, status: 'claimed' }, A));
    c = ok(recordPayout(c, { memberId: a!, amount: 1500 }, A));
    c = ok(recordFine(c, { memberId: b!, amount: 200, reason: 'Late' }, A));
    c = ok(advanceCycle(c, A));
    expect(c.auditLog.map((e) => e.action)).toEqual([
      'member.add',
      'member.add',
      'contribution.record',
      'contribution.claim',
      'payout.record',
      'fine.record',
      'cycle.advance',
    ]);
    expect(c.auditLog.every((e) => e.actor === A)).toBe(true);
    expect(c.auditLog.map((e) => e.potDeltaCents ?? 0)).toEqual([0, 0, 200000, 0, -150000, 20000, 0]);
    expect(verifyAuditChain(c.auditLog).ok).toBe(true);
    expect(c.contributions[1]!.mpesaCode).toBe('QH1');
  });

  it('failed operations change nothing and add no entry', () => {
    const c = twoMembers();
    const r = recordPayout(c, { memberId: ids(c)[0]!, amount: 1 }, A);
    expect(r.error).toMatch(/pot only has/i);
    expect(r.chama).toBe(c);
  });
});

describe('contributions and claims', () => {
  it('claims enter the pot only when confirmed; reject keeps them out', () => {
    let c = twoMembers();
    const [a, b] = ids(c);
    c = ok(recordContribution(c, { memberId: a!, amount: 2000, status: 'claimed', mpesaCode: 'AAA' }, A));
    c = ok(recordContribution(c, { memberId: b!, amount: 2000, status: 'claimed' }, A));
    expect(potTotalCents(c)).toBe(0);
    const [claimB, claimA] = c.contributions;
    c = ok(confirmClaim(c, claimA!.id, undefined, A));
    c = ok(rejectContributionClaim(c, claimB!.id, 'No such M-Pesa code', A));
    expect(potTotalCents(c)).toBe(200000);
    expect(confirmClaim(c, claimB!.id, undefined, A).error).toMatch(/open claims/);
    expect(rejectContributionClaim(c, claimA!.id, 'x', A).error).toMatch(/open claims/);
    expect(c.auditLog.at(-1)!.summary).toContain('No such M-Pesa code');
  });

  it('refuses a duplicate M-Pesa code', () => {
    let c = twoMembers();
    const [a, b] = ids(c);
    c = ok(recordContribution(c, { memberId: a!, amount: 2000, status: 'confirmed', mpesaCode: 'QH12ABC' }, A));
    expect(recordContribution(c, { memberId: b!, amount: 2000, status: 'confirmed', mpesaCode: 'qh12abc' }, A).error).toMatch(/already recorded/);
  });

  it('rejects zero, negative and non-member amounts', () => {
    const c = twoMembers();
    expect(recordContribution(c, { memberId: ids(c)[0]!, amount: 0, status: 'confirmed' }, A).error).toBeTruthy();
    expect(recordContribution(c, { memberId: ids(c)[0]!, amount: -5, status: 'confirmed' }, A).error).toBeTruthy();
    expect(recordContribution(c, { memberId: 'nobody', amount: 5, status: 'confirmed' }, A).error).toBeTruthy();
  });
});

describe('corrections are reversing entries, never edits', () => {
  it('reverses a confirmed contribution: original kept, pot and cycle status updated', () => {
    let c = twoMembers();
    const [a] = ids(c);
    c = ok(recordContribution(c, { memberId: a!, amount: 2000, status: 'confirmed' }, A));
    const original = c.contributions[0]!;
    c = ok(reverseContribution(c, original.id, 'Entered for the wrong member', A));
    expect(c.contributions).toHaveLength(2);
    expect(c.contributions.find((x) => x.id === original.id)).toEqual(original); // untouched
    const rev = c.contributions[0]!;
    expect(rev).toMatchObject({ amount: -2000, reversalOf: original.id, status: 'confirmed', memberId: a });
    expect(potTotalCents(c)).toBe(0);
    expect(memberPaidInCycle(c, a!, 1)).toBe(0);
    expect(unpaidMembers(c).map((m) => m.id)).toContain(a);
    expect(c.auditLog.at(-1)).toMatchObject({ action: 'contribution.reverse', target: original.id, potDeltaCents: -200000 });
  });

  it('cannot reverse twice, reverse a reversal, reverse a claim, or skip the reason', () => {
    let c = twoMembers();
    const [a] = ids(c);
    c = ok(recordContribution(c, { memberId: a!, amount: 2000, status: 'confirmed' }, A));
    const id = c.contributions[0]!.id;
    expect(reverseContribution(c, id, '  ', A).error).toMatch(/reason/);
    c = ok(reverseContribution(c, id, 'typo', A));
    expect(reverseContribution(c, id, 'again', A).error).toMatch(/already reversed/);
    expect(reverseContribution(c, c.contributions[0]!.id, 'undo', A).error).toMatch(/already a correction/);
    c = ok(recordContribution(c, { memberId: a!, amount: 50, status: 'claimed' }, A));
    expect(reverseContribution(c, c.contributions[0]!.id, 'x', A).error).toMatch(/Reject open claims/);
  });

  it('reverses payouts and fines', () => {
    let c = twoMembers();
    const [a, b] = ids(c);
    c = ok(recordContribution(c, { memberId: a!, amount: 3000, status: 'confirmed' }, A));
    c = ok(recordPayout(c, { memberId: b!, amount: 2500 }, A));
    c = ok(recordFine(c, { memberId: b!, amount: 100, reason: 'Late' }, A));
    expect(potTotalCents(c)).toBe(60000);
    c = ok(reversePayout(c, c.payouts[0]!.id, 'Paid the wrong person', A));
    c = ok(reverseFine(c, c.fines[0]!.id, 'Waived by meeting', A));
    expect(potTotalCents(c)).toBe(300000);
    expect(memberTotals(c, b!)).toMatchObject({ payoutsCents: 0, finesCents: 0 });
  });

  it('reverses a repayment (loan becomes active again) and a loan disbursement', () => {
    let c = twoMembers();
    const [a, b] = ids(c);
    c = ok(recordContribution(c, { memberId: a!, amount: 10000, status: 'confirmed' }, A));
    c = ok(issueLoan(c, { memberId: b!, principal: 1000, interestRate: 10, dueDate: '2026-02-01' }, A));
    const loanId = c.loans[0]!.id;
    c = ok(repayLoan(c, { loanId, amount: 1100, mpesaCode: 'RP1' }, A));
    expect(c.loans[0]!.status).toBe('repaid');
    expect(reverseLoan(c, loanId, 'wrong', A).error).toMatch(/repayments on this loan first/);
    c = ok(reverseRepayment(c, c.loanRepayments[0]!.id, 'Code did not exist', A));
    expect(c.loans.find((l) => l.id === loanId)).toMatchObject({ status: 'active', repaid: 0 });
    expect(potTotalCents(c)).toBe(900000);
    c = ok(reverseLoan(c, loanId, 'Meeting cancelled the loan', A));
    expect(potTotalCents(c)).toBe(1000000);
    expect(c.loans.find((l) => l.id === loanId)!.status).toBe('reversed');
    expect(memberTotals(c, b!)).toMatchObject({ loansTakenCents: 0, loanBalanceCents: 0, repaidCents: 0 });
    expect(repayLoan(c, { loanId, amount: 1 }, A).error).toMatch(/not active/);
  });
});

describe('guards', () => {
  it('payouts and loans cannot exceed the pot', () => {
    let c = twoMembers();
    const [a, b] = ids(c);
    c = ok(recordContribution(c, { memberId: a!, amount: 1000, status: 'confirmed' }, A));
    expect(recordPayout(c, { memberId: b!, amount: 1000.01 }, A).error).toMatch(/pot only has/i);
    expect(issueLoan(c, { memberId: b!, principal: 1001, interestRate: 0, dueDate: '' }, A).error).toMatch(/Pot only has/);
    ok(recordPayout(c, { memberId: b!, amount: 1000 }, A));
  });

  it('a member who leaves keeps history, leaves the order, cannot leave with a loan', () => {
    let c = twoMembers();
    const [a, b] = ids(c);
    c = ok(recordContribution(c, { memberId: a!, amount: 5000, status: 'confirmed' }, A));
    c = ok(issueLoan(c, { memberId: b!, principal: 1000, interestRate: 0, dueDate: '' }, A));
    expect(memberLeaves(c, b!, '', A).error).toMatch(/active loan/);
    c = ok(memberLeaves(c, a!, 'Relocated', A));
    expect(membersInPayoutOrder(c).map((m) => m.id)).toEqual([b]);
    expect(c.members).toHaveLength(2);
    expect(memberTotals(c, a!).contributedCents).toBe(500000);
    expect(recordContribution(c, { memberId: a!, amount: 1, status: 'confirmed' }, A).error).toMatch(/left/);
    expect(groupSummary(c).rows).toHaveLength(2);
  });

  it('member and settings edits record before/after; no-op edits add nothing', () => {
    let c = twoMembers();
    const [a] = ids(c);
    c = ok(updateMember(c, a!, { phone: '0799000000' }, A));
    expect(c.auditLog.at(-1)).toMatchObject({ action: 'member.update', data: { phone: { from: '0712000001', to: '0799000000' } } });
    c = ok(updateSettings(c, { contributionAmount: 2500, mpesaTill: ' 555 ' }, A));
    expect(c.contributionAmount).toBe(2500);
    expect(c.mpesaTill).toBe('555');
    expect(c.auditLog.at(-1)!.data).toEqual({ contributionAmount: { from: 2000, to: 2500 }, mpesaTill: { from: '', to: '555' } });
    const n = c.auditLog.length;
    c = ok(updateSettings(c, { contributionAmount: 2500 }, A));
    expect(c.auditLog).toHaveLength(n);
    expect(updateSettings(c, { contributionAmount: 0 }, A).error).toBeTruthy();
    expect(addMember(c, { name: 'amina' }, A).error).toMatch(/already a member/);
  });

  it('order changes are audited with the before/after order', () => {
    let c = twoMembers();
    c = ok(changeOrder(c, { kind: 'move', memberId: ids(c)[1]!, dir: -1 }, A));
    expect(c.auditLog.at(-1)!.data).toEqual({ from: ['Amina', 'James'], to: ['James', 'Amina'] });
    const n = c.auditLog.length;
    c = ok(changeOrder(c, { kind: 'move', memberId: ids(c)[1]!, dir: -1 }, A)); // already first
    expect(c.auditLog).toHaveLength(n);
  });
});

describe('journal reconciles with the pot (randomised)', () => {
  it('sum of journal pot effects == pot, and audit pot deltas == pot, after 300 random operations', () => {
    expect.hasAssertions();
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
    let c = twoMembers();
    c = ok(addMember(c, { name: 'Grace' }, A));
    for (let i = 0; i < 300; i++) {
      const m = pick(c.members).id;
      const amt = Math.round(rnd() * 500000) / 100;
      const ops: (() => LedgerResult)[] = [
        () => recordContribution(c, { memberId: m, amount: amt, status: rnd() < 0.7 ? 'confirmed' : 'claimed' }, A),
        () => {
          const claim = c.contributions.find((x) => x.status === 'claimed');
          return claim ? (rnd() < 0.5 ? confirmClaim(c, claim.id, undefined, A) : rejectContributionClaim(c, claim.id, 'no', A)) : { chama: c };
        },
        () => recordPayout(c, { memberId: m, amount: amt / 3 }, A),
        () => recordFine(c, { memberId: m, amount: amt / 10, reason: 'x' }, A),
        () => issueLoan(c, { memberId: m, principal: amt / 2, interestRate: pick([0, 5, 10, 12.5]), dueDate: '' }, A),
        () => {
          const l = c.loans.find((x) => x.status === 'active');
          return l ? repayLoan(c, { loanId: l.id, amount: amt / 4 }, A) : { chama: c };
        },
        () => {
          const l = c.loans.find((x) => x.status === 'active');
          return l ? defaultLoan(c, l.id, A) : { chama: c };
        },
        () => {
          const rows = journal(c).filter((r) => r.status === 'ok' && r.kind !== 'claim');
          if (!rows.length) return { chama: c };
          const r = pick(rows);
          const fns = { contribution: reverseContribution, payout: reversePayout, fine: reverseFine, loan: reverseLoan, repayment: reverseRepayment };
          return fns[r.kind as keyof typeof fns](c, r.id, 'random correction', A);
        },
      ];
      const k = Math.floor(rnd() * ops.length);
      const res = ops[k]!();
      if (!res.error) c = res.chama;
      // Money can only leave the pot by payout/loan if the pot covers it. (A correction may
      // legitimately show a shortfall: the money was already paid out on a wrong entry.)
      if ((k === 2 || k === 4) && !res.error) expect(potTotalCents(c)).toBeGreaterThanOrEqual(0);
    }
    const pot = potTotalCents(c);
    expect(journalPotCents(journal(c))).toBe(pot);
    expect(c.auditLog.reduce((s, e) => s + (e.potDeltaCents ?? 0), 0)).toBe(pot);
    expect(verifyAuditChain(c.auditLog).ok).toBe(true);
    // Statement totals across members add up too.
    const t = groupSummary(c).rows.reduce(
      (s, r) => s + r.totals.contributedCents + r.totals.finesCents + r.totals.repaidCents - r.totals.payoutsCents - r.totals.loansTakenCents,
      0,
    );
    expect(t).toBe(pot);
  });
});
