import { describe, expect, it } from 'vitest';
import { centsToFixed, fromCents, parseAmountInput, parseMoney, percentOf, sumAmounts, toCents } from '../money';
import { calcInterest, calcTotalDue, issueLoan, loanBalance, repayLoan, totalLoanOut } from '../loans';
import { memberCycleStatus, money, potTotal, unpaidMembers } from '../lib';
import { contribution, makeChama } from './fixtures';

describe('money module', () => {
  it('parses exactly to cents and rounds half-up', () => {
    expect(toCents(1.005)).toBe(101);
    expect(parseMoney('2,000')).toBe(200000);
    expect(parseMoney('KES 1,500.50')).toBe(150050);
    expect(parseMoney('abc')).toBe(0);
    expect(percentOf(33300, 2.5)).toBe(833);
    expect(fromCents(833)).toBe(8.33);
    expect(centsToFixed(-5)).toBe('-0.05');
    expect(parseAmountInput('99.999')).toBe(100);
    expect(sumAmounts([{ a: 0.1 }, { a: 0.2 }], (r) => r.a)).toBe(30);
  });

  it('money() formats via cents', () => {
    expect(money(0.1 + 0.2)).toBe(money(0.3));
  });
});

describe('table-banking loans', () => {
  const funded = () => makeChama({ contributions: [contribution('c1', 5000), contribution('c2', 5000)] });

  it('issues a loan with exact interest and total due', () => {
    const { chama, loan, error } = issueLoan(funded(), {
      memberId: 'm',
      principal: 333,
      interestRate: 2.5,
      dueDate: '2026-02-01',
    });
    expect(error).toBeUndefined();
    expect(loan!.interestAmount).toBe(8.33);
    expect(loan!.totalDue).toBe(341.33);
    expect(calcTotalDue(333, 2.5)).toBe(341.33);
    expect(potTotal(chama)).toBe(10000 - 333);
  });

  it('refuses to lend more than the pot', () => {
    const r = issueLoan(funded(), { memberId: 'm', principal: 10000.01, interestRate: 10, dueDate: '' });
    expect(r.error).toMatch(/Pot only has enough/);
  });

  it('repaying one cent short leaves the loan active with 0.01 due', () => {
    const { chama, loan } = issueLoan(funded(), { memberId: 'm', principal: 333, interestRate: 2.5, dueDate: '' });
    const r = repayLoan(chama, { loanId: loan!.id, amount: 341.32 });
    const after = r.chama.loans[0]!;
    expect(after.status).toBe('active'); // old code: >= totalDue - 0.001 with float drift
    expect(loanBalance(after)).toBe(0.01);
    expect(totalLoanOut(r.chama)).toBe(0.01);
  });

  it('partial repayments in odd cents settle the loan exactly', () => {
    let { chama, loan } = issueLoan(funded(), { memberId: 'm', principal: 1000.1, interestRate: 10, dueDate: '' });
    for (const amt of [366.7, 366.7, 366.71]) chama = repayLoan(chama, { loanId: loan!.id, amount: amt }).chama;
    const after = chama.loans[0]!;
    expect(after.repaid).toBe(1100.11);
    expect(after.status).toBe('repaid');
    expect(loanBalance(after)).toBe(0);
  });

  it('over-payment is capped at the balance', () => {
    const { chama, loan } = issueLoan(funded(), { memberId: 'm', principal: 100, interestRate: 10, dueDate: '' });
    const r = repayLoan(chama, { loanId: loan!.id, amount: 500 });
    expect(r.chama.loanRepayments[0]!.amount).toBe(110);
    expect(r.chama.loans[0]!.status).toBe('repaid');
  });

  it('calcInterest matches the documented rule', () => {
    expect(calcInterest(2345, 3.5)).toBe(82.08);
    expect(calcInterest(0, 10)).toBe(0);
  });
});

describe('pot and cycle status', () => {
  it('pot = confirmed contributions + paid fines + repayments - payouts - principals', () => {
    const chama = makeChama({
      contributions: [contribution('a', 2000), contribution('b', 1999.99), contribution('x', 500, 'claimed')],
      fines: [
        { id: 'f1', memberId: 'm', amount: 50.05, reason: '', date: '', paid: true },
        { id: 'f2', memberId: 'm', amount: 100, reason: '', date: '', paid: false },
      ],
      payouts: [{ id: 'p', memberId: 'm', amount: 3000.02, date: '', cycle: 1, note: '' }],
    });
    expect(potTotal(chama)).toBe(1050.02);
  });

  it('member status compares contributions in cents', () => {
    const chama = makeChama({
      contributionAmount: 0.3,
      contributions: [contribution('a', 0.1), contribution('b', 0.2)],
    });
    expect(memberCycleStatus(chama, 'm')).toBe('paid');
    expect(unpaidMembers(chama)).toHaveLength(0);
  });
});
