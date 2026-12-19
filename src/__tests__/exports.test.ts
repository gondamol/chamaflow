import { describe, expect, it } from 'vitest';
import type { Chama } from '../types';
import { addMember, recordContribution, recordPayout, reverseContribution, type LedgerResult } from '../ledger';
import {
  auditCsv,
  csvCell,
  groupSummaryCsv,
  journalCsv,
  makeBackup,
  memberStatementCsv,
  memberStatementText,
  parseBackup,
  restoreAsCopy,
} from '../exportData';
import { groupSummary, memberStatement } from '../statements';
import { verifyAuditChain } from '../audit';
import { contribution, makeChama } from './fixtures';

const A = 'Tester';
const ok = (r: LedgerResult): Chama => {
  expect(r.error).toBeUndefined();
  return r.chama;
};

function sample(): Chama {
  let c = makeChama({ members: [], payoutOrder: [], cloudShareCode: 'ABCDEFGH', cloudRev: 4 });
  c = ok(addMember(c, { name: 'Amina, "Mama Njeri"', phone: '0712000001' }, A));
  c = ok(addMember(c, { name: '=HYPERLINK("http://evil")', phone: '0712000002' }, A));
  const [a, b] = c.members.map((m) => m.id);
  c = ok(recordContribution(c, { memberId: a!, amount: 2000, status: 'confirmed', mpesaCode: 'QH1' }, A));
  c = ok(recordContribution(c, { memberId: b!, amount: 1500.5, status: 'confirmed' }, A));
  c = ok(recordContribution(c, { memberId: b!, amount: 700, status: 'claimed' }, A));
  c = ok(recordPayout(c, { memberId: a!, amount: 1000 }, A));
  c = ok(reverseContribution(c, c.contributions.find((x) => x.mpesaCode === 'QH1')!.id, 'wrong member', A));
  return c;
}

describe('CSV', () => {
  it('quotes per RFC 4180 and guards spreadsheet formulas in text only', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell('=1+2')).toBe("'=1+2");
    expect(csvCell('-cmd')).toBe("'-cmd");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell({ n: '-2000.00' })).toBe('-2000.00');
    expect(csvCell(null)).toBe('');
  });

  it('journal CSV has every money row with signed pot effect', () => {
    const csv = journalCsv(sample());
    const lines = csv.replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(lines[0]).toBe('date,type,member,cycle,amount,pot_effect,currency,mpesa_ref,status,reverses_entry,note,entry_id');
    expect(lines).toHaveLength(1 + 5);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv).toContain(',-2000.00,-2000.00,KES,,correction,');
    expect(csv).toContain(',700.00,0.00,KES,,pending,');
  });

  it('summary, audit and member statement CSVs render', () => {
    const c = sample();
    expect(groupSummaryCsv(c)).toContain('"Amina, ""Mama Njeri""",0712000001,active,0.00,0.00,0.00,1000.00');
    const audit = auditCsv(c).trim().split('\r\n');
    expect(audit).toHaveLength(1 + c.auditLog.length);
    const st = memberStatement(c, c.members[1]!.id)!;
    expect(memberStatementCsv(st, 'sw').split('\r\n')[0]).toContain('Tarehe');
  });
});

describe('statements', () => {
  it('group statement counts only confirmed contributions (claims separate)', () => {
    const c = makeChama({
      contributions: [contribution('c1', 2000), contribution('c2', 500, 'claimed'), contribution('c3', 900, 'rejected')],
    });
    const [row] = groupSummary(c).rows;
    expect(row!.totals.contributedCents).toBe(200000);
    expect(row!.totals.pendingClaimsCents).toBe(50000);
  });

  it('member statement WhatsApp text in both languages', () => {
    const c = sample();
    const st = memberStatement(c, c.members[0]!.id, '2026-12-19T10:00:00Z')!;
    expect(st.totals).toMatchObject({ contributedCents: 0, payoutsCents: 100000, netSavingsCents: -100000 });
    const en = memberStatementText(st, 'en');
    expect(en).toContain('Payouts received');
    expect(en).toContain('[correction]');
    expect(memberStatementText(st, 'sw')).toContain('Malipo uliyopokea');
  });
});

describe('backup and restore', () => {
  it('round-trips a backup exactly', () => {
    const c = sample();
    const b = makeBackup({ chamas: [c], activeChamaId: c.id });
    const parsed = parseBackup(JSON.stringify(b));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.warnings).toEqual([]);
    expect(parsed.chamas[0]).toEqual(c);
  });

  it('warns when the file was edited or the history chain is broken', () => {
    const c = sample();
    const b = makeBackup({ chamas: [c], activeChamaId: null });
    const tampered = JSON.parse(JSON.stringify(b));
    tampered.chamas[0].payouts[0].amount = 1;
    const p1 = parseBackup(JSON.stringify(tampered));
    expect(p1.ok && p1.warnings.join(' ')).toMatch(/checksum/);

    tampered.chamas[0].auditLog[3].summary = 'nothing to see';
    const p2 = parseBackup(JSON.stringify(tampered));
    expect(p2.ok && p2.warnings.join(' ')).toMatch(/history check failed at entry 4/);
  });

  it('rejects files that are not backups or are damaged', () => {
    expect(parseBackup('not json')).toMatchObject({ ok: false });
    expect(parseBackup('{"app":"other"}')).toMatchObject({ ok: false });
    expect(parseBackup(JSON.stringify({ app: 'chamaflow', kind: 'backup', version: 9, chamas: [] }))).toMatchObject({ ok: false, error: expect.stringMatching(/newer/) });
    const bad = makeBackup({ chamas: [sample()], activeChamaId: null });
    (bad.chamas[0]!.contributions[0] as unknown as { amount: string }).amount = 'lots';
    expect(parseBackup(JSON.stringify(bad))).toMatchObject({ ok: false, error: expect.stringMatching(/invalid amount/) });
  });

  it('restores as an unlinked local copy and records the restore', () => {
    const c = sample();
    const r = restoreAsCopy(c, A, '2026-12-01T00:00:00Z');
    expect(r.id).not.toBe(c.id);
    expect(r).toMatchObject({ cloudShareCode: null, cloudRev: 0, cloudSyncedAt: null });
    expect(r.auditLog.at(-1)).toMatchObject({ action: 'backup.restore' });
    expect(r.auditLog.at(-1)!.summary).toContain('ABCDEFGH');
    expect(verifyAuditChain(r.auditLog).ok).toBe(true);
    expect(r.contributions).toEqual(c.contributions);
  });
});
