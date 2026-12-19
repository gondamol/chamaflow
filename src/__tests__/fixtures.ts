import type { Chama, Contribution } from '../types';

export function makeChama(overrides: Partial<Chama> = {}): Chama {
  return {
    id: 'ch1',
    name: 'Test Chama',
    description: '',
    contributionAmount: 2000,
    currency: 'KES',
    cycleDay: 5,
    cycleFrequency: 'weekly',
    nextMeetingDate: '2026-01-01',
    currentCycle: 1,
    mpesaTill: '',
    mpesaPaybill: '',
    mpesaAccountRef: '',
    paymentPartner: 'manual',
    mode: 'hybrid',
    adminName: 'Admin',
    adminPhone: '0700000000',
    members: [{ id: 'm', name: 'Member', phone: '0700000001', joinedAt: '2026-01-01' }],
    contributions: [],
    payouts: [],
    fines: [],
    loans: [],
    loanRepayments: [],
    payoutOrder: ['m'],
    createdAt: '2026-01-01T00:00:00.000Z',
    cloudShareCode: null,
    cloudSyncedAt: null,
    cloudRev: 0,
    auditLog: [],
    ...overrides,
  } as Chama;
}

export function contribution(id: string, amount: number, status: Contribution['status'] = 'confirmed'): Contribution {
  return { id, memberId: 'm', amount, date: '2026-01-01', note: '', cycle: 1, status, mpesaCode: '' } as Contribution;
}
