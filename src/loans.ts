import type { Chama, Loan, LoanRepayment, Member } from './types';
import { money, potTotalCents, today, uid } from './lib';
import { type Cents, fromCents, percentOf, sumCents, toCents } from './money';

export function activeLoans(chama: Chama): Loan[] {
  return (chama.loans || []).filter((l) => l.status === 'active');
}

export function loanBalanceCents(loan: Loan): Cents {
  return Math.max(0, toCents(loan.totalDue) - toCents(loan.repaid));
}

export function loanBalance(loan: Loan): number {
  return fromCents(loanBalanceCents(loan));
}

export function totalLoanOut(chama: Chama): number {
  return fromCents(sumCents(activeLoans(chama).map(loanBalanceCents)));
}

export function memberActiveLoans(chama: Chama, memberId: string): Loan[] {
  return activeLoans(chama).filter((l) => l.memberId === memberId);
}

/** Flat interest on the principal, rounded half-up to the cent (integer-cents math). */
export function calcInterest(principal: number, ratePercent: number): number {
  return fromCents(percentOf(toCents(principal), ratePercent || 0));
}

/** principal + flat interest, exact to the cent. */
export function calcTotalDue(principal: number, ratePercent: number): number {
  const p = toCents(principal);
  return fromCents(p + percentOf(p, ratePercent || 0));
}

export function issueLoan(
  chama: Chama,
  input: {
    memberId: string;
    principal: number;
    interestRate: number;
    dueDate: string;
    guarantorIds?: string[];
    note?: string;
  },
): { chama: Chama; error?: string; loan?: Loan } {
  if (!input.memberId) return { chama, error: 'Pick a member' };
  const principalCents = toCents(input.principal);
  if (principalCents <= 0) return { chama, error: 'Enter principal amount' };
  const potCents = potTotalCents(chama);
  if (principalCents > potCents) {
    return {
      chama,
      error: `Pot only has enough for ${money(fromCents(potCents), chama.currency)} — cannot lend ${money(fromCents(principalCents), chama.currency)}`,
    };
  }

  const principal = fromCents(principalCents);
  const interestCents = percentOf(principalCents, input.interestRate || 0);
  const interestAmount = fromCents(interestCents);
  const loan: Loan = {
    id: uid('ln'),
    memberId: input.memberId,
    principal,
    interestRate: input.interestRate,
    interestAmount,
    totalDue: fromCents(principalCents + interestCents),
    repaid: 0,
    issuedAt: today(),
    dueDate: input.dueDate || today(),
    guarantorIds: input.guarantorIds || [],
    note: input.note || 'Table banking loan',
    status: 'active',
    cycle: chama.currentCycle,
  };

  return {
    chama: { ...chama, loans: [loan, ...(chama.loans || [])] },
    loan,
  };
}

export function repayLoan(
  chama: Chama,
  input: {
    loanId: string;
    amount: number;
    mpesaCode?: string;
    note?: string;
  },
): { chama: Chama; error?: string } {
  const loan = (chama.loans || []).find((l) => l.id === input.loanId);
  if (!loan) return { chama, error: 'Loan not found' };
  if (loan.status !== 'active') return { chama, error: 'Loan is not active' };
  const amountCents = toCents(input.amount);
  if (amountCents <= 0) return { chama, error: 'Enter repayment amount' };

  // Integer cents: no float drift and no 0.001 epsilon on "fully paid".
  const payCents = Math.min(amountCents, loanBalanceCents(loan));
  const repaidCents = toCents(loan.repaid) + payCents;
  const fullyPaid = repaidCents >= toCents(loan.totalDue);
  const pay = fromCents(payCents);
  const repaid = fromCents(repaidCents);

  const repayment: LoanRepayment = {
    id: uid('lr'),
    loanId: loan.id,
    memberId: loan.memberId,
    amount: pay,
    date: today(),
    mpesaCode: (input.mpesaCode || '').trim().toUpperCase(),
    note: input.note || '',
  };

  const loans = chama.loans.map((l) =>
    l.id === loan.id
      ? {
          ...l,
          repaid,
          status: fullyPaid ? ('repaid' as const) : ('active' as const),
        }
      : l,
  );

  return {
    chama: {
      ...chama,
      loans,
      loanRepayments: [repayment, ...(chama.loanRepayments || [])],
    },
  };
}

export function markLoanDefaulted(chama: Chama, loanId: string): Chama {
  return {
    ...chama,
    loans: (chama.loans || []).map((l) =>
      l.id === loanId && l.status === 'active' ? { ...l, status: 'defaulted' as const } : l,
    ),
  };
}

export function guarantorNames(chama: Chama, loan: Loan): string {
  if (!loan.guarantorIds?.length) return '—';
  return loan.guarantorIds
    .map((id) => chama.members.find((m) => m.id === id)?.name || id)
    .join(', ');
}

export function memberName(chama: Chama, memberId: string): string {
  return chama.members.find((m) => m.id === memberId)?.name || 'Member';
}

export function overdueLoans(chama: Chama, asOf = today()): Loan[] {
  return activeLoans(chama).filter((l) => l.dueDate && l.dueDate < asOf);
}

export function loanSummary(chama: Chama) {
  const active = activeLoans(chama);
  return {
    activeCount: active.length,
    outstanding: totalLoanOut(chama),
    overdueCount: overdueLoans(chama).length,
    repaidCount: (chama.loans || []).filter((l) => l.status === 'repaid').length,
  };
}

export function otherMembers(chama: Chama, memberId: string): Member[] {
  return chama.members.filter((m) => m.id !== memberId);
}
