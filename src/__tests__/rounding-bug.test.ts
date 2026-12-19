import { describe, expect, it } from 'vitest';
import { calcInterest, issueLoan } from '../loans';
import { potTotal } from '../lib';
import { contribution, makeChama } from './fixtures';

// Regression for float money (audit C-chamaflow §2, loans.ts:20-22, 82; lib.ts:333-340).
describe('ledger rounding', () => {
  it('flat interest rounds half-up to the cent', () => {
    expect(calcInterest(333, 2.5)).toBe(8.33); // 8.325 -> 8.33 (float gave 8.32)
    expect(calcInterest(1005, 0.1)).toBe(1.01); // 1.005 -> 1.01 (float gave 1.00)
  });

  it('pot returns to exactly zero after paying out what came in', () => {
    const chama = makeChama({
      contributions: [contribution('a', 0.1), contribution('b', 0.2)],
      payouts: [{ id: 'p', memberId: 'm', amount: 0.3, date: '2026-01-02', cycle: 1, note: '' }],
    });
    expect(potTotal(chama)).toBe(0);
  });

  it('total due shown matches the cents sum of principal + interest', () => {
    const funded = makeChama({ contributions: [contribution('c', 10000)] });
    const { loan } = issueLoan(funded, { memberId: 'm', principal: 1000.1, interestRate: 10, dueDate: '2026-02-01' });
    expect(loan!.totalDue).toBe(1100.11); // float: 1000.1 + 100.01 = 1100.1100000000001
  });
});
