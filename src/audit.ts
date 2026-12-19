/**
 * Append-only, hash-chained audit trail for a chama.
 *
 * Every change to the ledger, members or settings appends one AuditEntry. Each
 * entry stores the hash of the previous one, so removing or editing an old
 * entry breaks the chain and verifyAuditChain() reports where. The local chain
 * is corruption/tamper *evidence*; the authoritative copy lives in the cloud
 * (chama_audit table, insert-only) once a group is synced, where the server
 * also records who pushed each entry.
 *
 * This module has no dependency on lib.ts (lib imports it for migration).
 */
import type { AuditAction, AuditEntry, Chama } from './types';
import { sha256Hex } from './sha256';
import { stableStringify } from './syncOutbox';

export const DEFAULT_ACTOR = 'Treasurer (this phone)';

export type AuditInput = {
  actor: string;
  action: AuditAction;
  target?: string;
  summary: string;
  potDeltaCents?: number;
  data?: Record<string, unknown>;
};

function auditId(): string {
  return `au_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

export function hashAuditEntry(entry: Omit<AuditEntry, 'hash'> | AuditEntry): string {
  const { hash: _ignored, ...rest } = entry as AuditEntry;
  void _ignored;
  return sha256Hex(stableStringify(rest));
}

export function buildAuditEntry(prev: AuditEntry | undefined, input: AuditInput, at: string): AuditEntry {
  const base: Omit<AuditEntry, 'hash'> = {
    id: auditId(),
    seq: (prev?.seq ?? 0) + 1,
    at,
    actor: (input.actor || DEFAULT_ACTOR).slice(0, 80),
    action: input.action,
    ...(input.target ? { target: input.target } : {}),
    summary: input.summary.slice(0, 300),
    ...(input.potDeltaCents ? { potDeltaCents: input.potDeltaCents } : {}),
    ...(input.data ? { data: input.data } : {}),
    prevHash: prev?.hash ?? '',
  };
  return { ...base, hash: hashAuditEntry(base) };
}

/** Return a copy of `chama` with one more audit entry. Never mutates. */
export function appendAudit(chama: Chama, input: AuditInput, at = new Date().toISOString()): Chama {
  const log = chama.auditLog || [];
  return { ...chama, auditLog: [...log, buildAuditEntry(log[log.length - 1], input, at)] };
}

export type ChainCheck = { ok: true; length: number } | { ok: false; seq: number; reason: string };

export function verifyAuditChain(log: readonly AuditEntry[] | undefined): ChainCheck {
  const entries = log || [];
  let prev: AuditEntry | undefined;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.seq !== i + 1) return { ok: false, seq: i + 1, reason: 'entry missing or out of order' };
    if (e.prevHash !== (prev?.hash ?? '')) return { ok: false, seq: e.seq, reason: 'does not link to the previous entry' };
    if (hashAuditEntry(e) !== e.hash) return { ok: false, seq: e.seq, reason: 'entry was changed after it was recorded' };
    prev = e;
  }
  return { ok: true, length: entries.length };
}

/**
 * First entry for groups created before the audit trail existed. Records what
 * the ledger looked like at that point, so later history has a fixed start.
 */
export function genesisInput(chama: Chama, potCents: number): AuditInput {
  const rows =
    (chama.contributions?.length || 0) +
    (chama.payouts?.length || 0) +
    (chama.fines?.length || 0) +
    (chama.loans?.length || 0) +
    (chama.loanRepayments?.length || 0);
  return {
    actor: 'ChamaFlow',
    action: 'ledger.genesis',
    summary: `History starts here: ${chama.members?.length || 0} members and ${rows} ledger entries recorded before the audit trail was turned on.`,
    data: {
      members: chama.members?.length || 0,
      ledgerRows: rows,
      potCents,
    },
  };
}
