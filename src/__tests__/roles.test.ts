import { describe, expect, it } from 'vitest';
import { canHandleMoney, canInvite, canRecord, isReadOnly } from '../roles';
import type { AuditAction } from '../types';
import { buildPublicBoard, parseHashRoute } from '../lib';
import { makeChama } from './fixtures';

const MONEY: AuditAction[] = ['contribution.record', 'contribution.confirm', 'contribution.reject', 'contribution.reverse', 'payout.record', 'fine.record', 'loan.issue', 'loan.repay', 'repayment.reverse'];
const SECRETARY_OK: AuditAction[] = ['member.add', 'member.update', 'member.leave', 'contribution.claim', 'cycle.advance', 'order.change', 'settings.update'];

describe('client role matrix (mirrors the database rules)', () => {
  it('local / unprotected groups keep full access', () => {
    for (const a of [...MONEY, ...SECRETARY_OK]) expect(canRecord(undefined, a)).toBe(true);
    expect(canHandleMoney(undefined)).toBe(true);
  });

  it('chair and treasurer may do everything', () => {
    for (const a of [...MONEY, ...SECRETARY_OK]) {
      expect(canRecord('chair', a)).toBe(true);
      expect(canRecord('treasurer', a)).toBe(true);
    }
  });

  it('secretary: admin and claims only, no money', () => {
    for (const a of SECRETARY_OK) expect(canRecord('secretary', a)).toBe(true);
    for (const a of MONEY) expect(canRecord('secretary', a)).toBe(false);
    expect(canHandleMoney('secretary')).toBe(false);
  });

  it('member: read only', () => {
    for (const a of [...MONEY, ...SECRETARY_OK]) expect(canRecord('member', a)).toBe(false);
    expect(isReadOnly('member')).toBe(true);
  });

  it('invites: chair any role, treasurer secretary/member only, others none', () => {
    expect(canInvite('chair', 'chair')).toBe(true);
    expect(canInvite('treasurer', 'member')).toBe(true);
    expect(canInvite('treasurer', 'secretary')).toBe(true);
    expect(canInvite('treasurer', 'chair')).toBe(false);
    expect(canInvite('treasurer', 'treasurer')).toBe(false);
    expect(canInvite('secretary', 'member')).toBe(false);
    expect(canInvite('member', 'member')).toBe(false);
  });
});

describe('links', () => {
  const route = (hash: string) => {
    (globalThis as unknown as { window: unknown }).window = { location: { hash } };
    return parseHashRoute();
  };

  it('recognises safe board and invite links, and nothing looser', () => {
    expect(route('#/b/' + 'a'.repeat(32))).toEqual({ type: 'safeBoard', token: 'a'.repeat(32) });
    expect(route('#/join/' + 'f'.repeat(64))).toEqual({ type: 'join', token: 'f'.repeat(64) });
    expect(route('#/b/' + 'a'.repeat(31))).toEqual({ type: 'app' });
    expect(route('#/join/' + 'g'.repeat(64))).toEqual({ type: 'app' });
    expect(route('#/live/abcd2345')).toEqual({ type: 'live', code: 'ABCD2345' });
  });

  it('the public board never carries the share code (it is the group password)', () => {
    const board = buildPublicBoard(makeChama({ cloudShareCode: 'SECRET23', cloudRev: 4 }));
    expect(board.liveCode).toBeNull();
    expect(JSON.stringify(board)).not.toContain('SECRET23');
  });
});
