import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../sha256';
import { appendAudit, hashAuditEntry, verifyAuditChain } from '../audit';
import { migrateState } from '../lib';
import type { Chama } from '../types';
import { contribution, makeChama } from './fixtures';

describe('sha256', () => {
  it('matches FIPS 180-2 vectors and node:crypto reference values', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
    // Reference values from node:crypto createHash('sha256') (padding edge cases 55/56/64 bytes, UTF-8).
    const cases: [string, string][] = [
      ['Habari, mwanachama!', '470910d8f75a44e9d15ec696e93cfb34746b2b3515b8d1df0fba8094f7c2da93'],
      ['é'.repeat(100), 'f42ec48e1e4b487e590e0b3d4e58437c8327efa855d769709f4942a4f73a7eb6'],
      ['x'.repeat(55), 'd5e285683cd4efc02d021a5c62014694958901005d6f71e89e0989fac77e4072'],
      ['x'.repeat(56), '04c26261370ee7541549d16dee320c723e3fd14671e66a099afe0a377c16888e'],
      ['x'.repeat(64), '7ce100971f64e7001e8fe5a51973ecdfe1ced42befe7ee8d5fd6219506b5393c'],
      ['a'.repeat(1000), '41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3'],
    ];
    for (const [s, hex] of cases) expect(sha256Hex(s)).toBe(hex);
  });
});

const actor = 'Mary';

function chained(): Chama {
  let c = makeChama();
  c = appendAudit(c, { actor, action: 'member.add', summary: 'one' }, '2026-01-01T00:00:00.000Z');
  c = appendAudit(c, { actor, action: 'contribution.record', summary: 'two', potDeltaCents: 200000 }, '2026-01-02T00:00:00.000Z');
  c = appendAudit(c, { actor, action: 'payout.record', summary: 'three', potDeltaCents: -100000 }, '2026-01-03T00:00:00.000Z');
  return c;
}

describe('audit chain', () => {
  it('links entries by hash and verifies', () => {
    const c = chained();
    expect(c.auditLog.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(c.auditLog[0]!.prevHash).toBe('');
    expect(c.auditLog[1]!.prevHash).toBe(c.auditLog[0]!.hash);
    expect(hashAuditEntry(c.auditLog[2]!)).toBe(c.auditLog[2]!.hash);
    expect(verifyAuditChain(c.auditLog)).toEqual({ ok: true, length: 3 });
  });

  it('detects an edited entry', () => {
    const log = chained().auditLog.map((e) => ({ ...e }));
    log[1] = { ...log[1]!, summary: 'two (edited)' };
    expect(verifyAuditChain(log)).toMatchObject({ ok: false, seq: 2 });
  });

  it('detects an edited amount even if the attacker re-hashes that one entry', () => {
    const log = chained().auditLog.map((e) => ({ ...e }));
    const edited = { ...log[1]!, potDeltaCents: 1 };
    log[1] = { ...edited, hash: hashAuditEntry(edited) };
    expect(verifyAuditChain(log)).toMatchObject({ ok: false, seq: 3 });
  });

  it('detects a removed or reordered entry', () => {
    const log = chained().auditLog;
    expect(verifyAuditChain([log[0]!, log[2]!])).toMatchObject({ ok: false, seq: 2 });
    expect(verifyAuditChain([log[1]!, log[0]!, log[2]!])).toMatchObject({ ok: false, seq: 1 });
  });

  it('never mutates the input chama', () => {
    const c = chained();
    const before = JSON.stringify(c);
    appendAudit(c, { actor, action: 'cycle.advance', summary: 'x' });
    expect(JSON.stringify(c)).toBe(before);
  });
});

describe('legacy data migration', () => {
  it('adds one genesis entry to groups saved before the audit trail', () => {
    const legacy = makeChama({ contributions: [contribution('c1', 2000)] }) as Partial<Chama>;
    delete legacy.auditLog;
    const [c] = migrateState({ chamas: [legacy as Chama], activeChamaId: null }).chamas;
    expect(c!.auditLog).toHaveLength(1);
    expect(c!.auditLog[0]).toMatchObject({ seq: 1, action: 'ledger.genesis', data: { ledgerRows: 1, potCents: 200000 } });
    // Running the migration again does not add another genesis entry.
    const [again] = migrateState({ chamas: [c!], activeChamaId: null }).chamas;
    expect(again!.auditLog).toHaveLength(1);
  });
});
