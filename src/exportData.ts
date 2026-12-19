/**
 * Exports and backups: CSV (journal, audit trail, member statement, group
 * summary), WhatsApp statement text, and full JSON backup / restore.
 */
import type { AppState, Chama } from './types';
import { appendAudit, verifyAuditChain } from './audit';
import { migrateState, money, uid } from './lib';
import { centsToFixed, fromCents } from './money';
import { sha256Hex } from './sha256';
import { type JournalRow, type MemberStatement, groupSummary, journal } from './statements';
import { stableStringify } from './syncOutbox';
import { type Lang, t } from './i18n';

// ─── CSV ───

/** A numeric cell we produced ourselves (never formula-guarded). */
export type NumCell = { n: string };
export type Cell = string | number | NumCell | null | undefined;

const num = (cents: number): NumCell => ({ n: centsToFixed(cents) });

/**
 * RFC 4180 quoting plus spreadsheet formula-injection guard: free-text cells
 * starting with = + - @ tab or CR get a leading apostrophe, so a member name
 * like "=HYPERLINK(...)" is shown as text in Excel/Sheets.
 */
export function csvCell(value: Cell): string {
  let s: string;
  if (value === null || value === undefined) s = '';
  else if (typeof value === 'object') s = value.n;
  else if (typeof value === 'number') s = String(value);
  else {
    s = value;
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: Cell[][]): string {
  // BOM so Excel opens UTF-8 (names with accents, Swahili) correctly.
  return `\uFEFF${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

export function journalCsv(chama: Chama, rows: JournalRow[] = journal(chama)): string {
  return toCsv(
    ['date', 'type', 'member', 'cycle', 'amount', 'pot_effect', 'currency', 'mpesa_ref', 'status', 'reverses_entry', 'note', 'entry_id'],
    rows.map((r) => [r.date, r.kind, r.memberName, r.cycle ?? '', num(r.amountCents), num(r.potCents), chama.currency, r.ref, r.status, r.reversalOf ?? '', r.note, r.id]),
  );
}

export function auditCsv(chama: Chama): string {
  return toCsv(
    ['seq', 'time', 'actor', 'action', 'summary', 'pot_effect', 'target', 'prev_hash', 'hash'],
    (chama.auditLog || []).map((e) => [e.seq, e.at, e.actor, e.action, e.summary, e.potDeltaCents ? num(e.potDeltaCents) : '', e.target ?? '', e.prevHash, e.hash]),
  );
}

export function groupSummaryCsv(chama: Chama): string {
  const { rows } = groupSummary(chama);
  return toCsv(
    ['member', 'phone', 'status', 'contributed', 'claims_pending', 'fines', 'payouts', 'loans_taken', 'repaid', 'loan_balance', 'net_savings'],
    rows.map(({ member: m, totals: x }) => [
      m.name, m.phone, m.leftAt ? `left ${m.leftAt}` : 'active',
      num(x.contributedCents), num(x.pendingClaimsCents), num(x.finesCents), num(x.payoutsCents),
      num(x.loansTakenCents), num(x.repaidCents), num(x.loanBalanceCents), num(x.netSavingsCents),
    ]),
  );
}

export function memberStatementCsv(st: MemberStatement, lang: Lang = 'en'): string {
  const L = t(lang);
  return toCsv(
    [L.date, L.type, L.cycle, L.amount, L.ref, L.status, L.note],
    st.lines.map((r) => [r.date, L[`kind_${r.kind}`], r.cycle ?? '', num(r.amountCents), r.ref, L[`status_${r.status}`], r.note]),
  );
}

/** Short statement for WhatsApp (members read it on the phone). */
export function memberStatementText(st: MemberStatement, lang: Lang = 'en'): string {
  const L = t(lang);
  const m = (c: number) => money(fromCents(c), st.currency);
  const x = st.totals;
  const lines = [
    L.waIntro(st.member.name.split(' ')[0] || st.member.name, st.chamaName),
    '',
    `${L.contributed}: *${m(x.contributedCents)}*`,
  ];
  if (x.pendingClaimsCents) lines.push(`${L.pendingClaims}: ${m(x.pendingClaimsCents)}`);
  if (x.payoutsCents) lines.push(`${L.payouts}: ${m(x.payoutsCents)}`);
  if (x.finesCents) lines.push(`${L.fines}: ${m(x.finesCents)}`);
  if (x.loansTakenCents) lines.push(`${L.loansTaken}: ${m(x.loansTakenCents)} · ${L.repaid}: ${m(x.repaidCents)}`);
  if (x.loanBalanceCents) lines.push(`${L.loanBalance}: *${m(x.loanBalanceCents)}*`);
  lines.push(`${L.netSavings}: *${m(x.netSavingsCents)}*`);
  const recent = st.lines.slice(0, 5);
  if (recent.length) {
    lines.push('');
    for (const r of recent) {
      const flag = L[`status_${r.status}`];
      lines.push(`• ${r.date} ${L[`kind_${r.kind}`]} ${m(r.amountCents)}${r.ref ? ` (${r.ref})` : ''}${flag ? ` [${flag}]` : ''}`);
    }
  }
  lines.push('', L.waOutro);
  return lines.join('\n');
}

// ─── JSON backup ───

export interface BackupFile {
  app: 'chamaflow';
  kind: 'backup';
  version: 1;
  exportedAt: string;
  chamas: Chama[];
  /** sha256 of the canonical chamas array: detects a damaged or hand-edited file */
  sha256: string;
}

export function makeBackup(state: AppState, onlyChamaId?: string, exportedAt = new Date().toISOString()): BackupFile {
  const chamas = onlyChamaId ? state.chamas.filter((c) => c.id === onlyChamaId) : state.chamas;
  return { app: 'chamaflow', kind: 'backup', version: 1, exportedAt, chamas, sha256: sha256Hex(stableStringify(chamas)) };
}

export type ParsedBackup =
  | { ok: true; chamas: Chama[]; exportedAt: string; warnings: string[] }
  | { ok: false; error: string };

const MONEY_ARRAYS = ['contributions', 'payouts', 'fines', 'loans', 'loanRepayments'] as const;

function shapeError(c: unknown, i: number): string | null {
  if (!c || typeof c !== 'object') return `Group ${i + 1} is not an object`;
  const o = c as Record<string, unknown>;
  if (typeof o.name !== 'string' || !o.name) return `Group ${i + 1} has no name`;
  if (!Array.isArray(o.members)) return `${o.name}: members missing`;
  for (const k of MONEY_ARRAYS) {
    const arr = o[k];
    if (arr === undefined && (k === 'loans' || k === 'loanRepayments')) continue;
    if (!Array.isArray(arr)) return `${o.name}: ${k} missing`;
    for (const row of arr as Record<string, unknown>[]) {
      const amount = k === 'loans' ? row?.principal : row?.amount;
      if (typeof amount !== 'number' || !Number.isFinite(amount)) return `${o.name}: a ${k} entry has an invalid amount`;
      if (typeof row.id !== 'string') return `${o.name}: a ${k} entry has no id`;
    }
  }
  return null;
}

export function parseBackup(text: string): ParsedBackup {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: 'This file is not a ChamaFlow backup (not JSON).' };
  }
  const b = data as Partial<BackupFile>;
  if (!b || b.app !== 'chamaflow' || b.kind !== 'backup' || !Array.isArray(b.chamas)) {
    return { ok: false, error: 'This file is not a ChamaFlow backup.' };
  }
  if (b.version !== 1) return { ok: false, error: `Backup version ${String(b.version)} is newer than this app. Update ChamaFlow first.` };
  for (let i = 0; i < b.chamas.length; i++) {
    const err = shapeError(b.chamas[i], i);
    if (err) return { ok: false, error: `Backup is damaged: ${err}` };
  }
  const warnings: string[] = [];
  if (b.sha256 !== sha256Hex(stableStringify(b.chamas))) {
    warnings.push('The file was changed after it was exported (checksum does not match). Check the figures before relying on them.');
  }
  const chamas = migrateState({ chamas: b.chamas, activeChamaId: null }).chamas;
  for (const c of chamas) {
    const chain = verifyAuditChain(c.auditLog);
    if (!chain.ok) warnings.push(`${c.name}: history check failed at entry ${chain.seq} (${chain.reason}).`);
  }
  return { ok: true, chamas, exportedAt: String(b.exportedAt || ''), warnings };
}

/**
 * A restored group becomes a new local copy, unlinked from the cloud (so a
 * restore can never overwrite the cloud copy). Its history records the restore.
 */
export function restoreAsCopy(c: Chama, actor: string, exportedAt: string): Chama {
  const restored: Chama = {
    ...c,
    id: uid('ch'),
    name: c.name,
    cloudShareCode: null,
    cloudSyncedAt: null,
    cloudRev: 0,
    cloudSyncedFingerprint: undefined,
  };
  return appendAudit(restored, {
    actor,
    action: 'backup.restore',
    summary: `Restored from a backup exported ${exportedAt || 'at an unknown time'}${c.cloudShareCode ? ` (was cloud group ${c.cloudShareCode}; not linked)` : ''}`,
  });
}

// ─── browser download helper ───

export function downloadText(filename: string, text: string, mime = 'text/csv;charset=utf-8'): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function safeFileName(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'chama';
}
