/**
 * Role permissions, mirrored from the database rules in
 * supabase/migrations/20261220000000_accounts_roles_audit.sql. The database is
 * the enforcement point; this copy only stops the UI from offering actions
 * the server would refuse.
 */
import type { AuditAction, Role } from './types';

export const ROLE_LABEL: Record<Role, string> = {
  chair: 'Chair',
  treasurer: 'Treasurer',
  secretary: 'Secretary',
  member: 'Member (read only)',
};

const SECRETARY: ReadonlySet<AuditAction> = new Set<AuditAction>([
  'member.add',
  'member.update',
  'member.leave',
  'contribution.claim',
  'cycle.advance',
  'order.change',
  'settings.update',
]);

/** Settings a secretary may not change (money / payment details). */
export const SECRETARY_LOCKED_SETTINGS = ['contributionAmount', 'mpesaTill', 'mpesaPaybill', 'mpesaAccountRef', 'paymentPartner'];

/** No role (local or unprotected group) = full access, as before. */
export function canRecord(role: Role | undefined, action: AuditAction): boolean {
  if (!role || role === 'chair' || role === 'treasurer') return true;
  if (role === 'secretary') return SECRETARY.has(action);
  return false;
}

export function isReadOnly(role: Role | undefined): boolean {
  return role === 'member';
}

export function canHandleMoney(role: Role | undefined): boolean {
  return !role || role === 'chair' || role === 'treasurer';
}

export function canInvite(role: Role | undefined, target: Role): boolean {
  if (role === 'chair') return true;
  if (role === 'treasurer') return target === 'secretary' || target === 'member';
  return false;
}

export function explainRefusal(role: Role, action: AuditAction): string {
  if (role === 'member') return 'You have read-only access to this group.';
  return `As ${ROLE_LABEL[role].toLowerCase()} you cannot do this (${action}). Ask the treasurer or chair.`;
}
