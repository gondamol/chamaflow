import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import type { Chama, PublicBoardSnapshot, Role } from './types';
import { buildPublicBoard } from './lib';
import {
  chamaFingerprint,
  pushChama,
  type KeyValueStore,
  type PushResult,
  type RpcResult,
} from './syncOutbox';

const url = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim() || '';
const anon = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim() || '';

let client: SupabaseClient | null = null;

export function isCloudConfigured(): boolean {
  return Boolean(url && anon && !url.includes('YOUR_PROJECT'));
}

export function getSupabase(): SupabaseClient | null {
  if (!isCloudConfigured()) return null;
  if (!client) {
    client = createClient(url, anon, {
      auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
  }
  return client;
}

export function cloudStatusLabel(): string {
  if (!isCloudConfigured()) return 'Cloud not configured (local only)';
  return 'Cloud ready';
}

/** Human-friendly 8-char share code (no ambiguous 0/O/1/I). */
export function generateShareCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  const arr = new Uint8Array(8);
  crypto.getRandomValues(arr);
  for (let i = 0; i < 8; i++) out += alphabet[arr[i]! % alphabet.length];
  return out;
}

export type CloudPushResult = PushResult;

export type CloudPullResult =
  | { ok: true; chama: Chama; rev: number; updatedAt: string }
  | { ok: false; error: string };

/** Strip nothing for now — full soft ledger for treasurer/secretary devices. */
export function chamaToCloudPayload(chama: Chama): Chama {
  return { ...chama };
}

/** Matches the server-side check in get_chama/put_chama (8 chars, no 0/O/1/I). */
const SHARE_CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/;

export function normalizeShareCode(code: string): string {
  return code.trim().toUpperCase();
}

export function isValidShareCode(code: string): boolean {
  return SHARE_CODE_RE.test(normalizeShareCode(code));
}

type GetRow = { payload: Chama | null; rev: number | string; updated_at: string | null };

const memoryStore: KeyValueStore = (() => {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
})();

function outboxStore(): KeyValueStore {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // private mode / blocked storage
  }
  return memoryStore;
}

function newPushId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // Fallback for older WebViews without randomUUID (non-secure contexts).
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Push local state through the retry-safe outbox (see syncOutbox.ts): atomic
 * compare-and-swap on rev, idempotent per push id, marked synced only on ack.
 */
export async function pushChamaToCloud(chama: Chama): Promise<CloudPushResult> {
  const sb = getSupabase();
  if (!sb) {
    return {
      ok: false,
      error: 'Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY, then run supabase/schema.sql',
    };
  }
  const existingCode = chama.cloudShareCode ? normalizeShareCode(chama.cloudShareCode) : '';
  if (existingCode && !isValidShareCode(existingCode)) {
    return { ok: false, error: 'Invalid share code on this device' };
  }
  const session = await currentSession();
  // Protected groups (or brand-new groups pushed while signed in) use the
  // validated, audited v3 RPCs. Unprotected groups keep the share-code path.
  const mode = session && (chama.cloudRole || !chama.cloudShareCode) ? 'v3' : 'v2';
  if (chama.cloudRole && !session) {
    return { ok: false, error: 'This group is protected. Sign in to push changes.' };
  }
  const res = await pushChama(chama, {
    rpc: (fn, args) => sb.rpc(fn, args) as unknown as PromiseLike<RpcResult>,
    store: outboxStore(),
    newPushId,
    newShareCode: generateShareCode,
    mode,
    board: mode === 'v3' ? buildPublicBoard(chama) : undefined,
    displayName: session ? displayNameOf(session) : undefined,
  });
  return res;
}

/** Which role the push created/kept, for the caller to store (v3 creates make you chair). */
export function roleAfterFirstPush(chama: Chama, signedIn: boolean): Role | undefined {
  if (chama.cloudRole) return chama.cloudRole;
  return signedIn && !chama.cloudShareCode ? 'chair' : undefined;
}

export async function pullChamaFromCloud(shareCode: string): Promise<CloudPullResult> {
  const sb = getSupabase();
  if (!sb) {
    return {
      ok: false,
      error: 'Cloud not configured on this device',
    };
  }

  const code = normalizeShareCode(shareCode);
  if (!code) return { ok: false, error: 'Enter a share code' };
  if (!isValidShareCode(code)) return { ok: false, error: 'Share codes are 8 letters/digits' };

  const session = await currentSession();
  let row: (GetRow & { role?: Role; member_ref?: string | null; board_token?: string | null }) | undefined;
  if (session) {
    const v3 = await sb.rpc('get_chama_v3', { p_code: code });
    if (!v3.error) {
      row = (Array.isArray(v3.data) ? v3.data[0] : v3.data) as typeof row;
    } else if (!/not protected yet|could not find the function/i.test(v3.error.message) && v3.error.code !== 'PGRST202') {
      return { ok: false, error: v3.error.message };
    }
  }
  if (!row) {
    const { data, error } = await sb.rpc('get_chama', { p_code: code });
    if (error) {
      return {
        ok: false,
        error: /protected/i.test(error.message)
          ? 'This group is protected. Sign in with the account you were invited with.'
          : error.message,
      };
    }
    row = (Array.isArray(data) ? data[0] : data) as GetRow | undefined;
  }
  if (!row?.payload) return { ok: false, error: 'No group found for that code' };

  const { cloudRole: _r, cloudMemberRef: _m, cloudBoardToken: _b, ...chama } = row.payload;
  void _r;
  void _m;
  void _b;
  return {
    ok: true,
    chama: {
      ...chama,
      cloudShareCode: code,
      cloudRev: Number(row.rev) || chama.cloudRev || 1,
      cloudSyncedAt: row.updated_at || new Date().toISOString(),
      cloudSyncedFingerprint: chamaFingerprint(chama as Chama),
      ...(row.role ? { cloudRole: row.role, cloudMemberRef: row.member_ref ?? null, cloudBoardToken: row.board_token ?? null } : {}),
    } as Chama,
    rev: Number(row.rev) || 1,
    updatedAt: row.updated_at || '',
  };
}

const POLL_MS = 15_000;

/**
 * Change feed — returns unsubscribe.
 * Direct table access (and so Realtime postgres_changes) is revoked for the anon key,
 * so this polls the cheap get_chama_rev RPC and only fetches the full payload when
 * the rev differs from `knownRev` / the last seen rev. Polling pauses while the tab is hidden.
 */
export function subscribeCloudChama(
  shareCode: string,
  onChange: (chama: Chama, rev: number) => void,
  knownRev?: number,
  protectedGroup = false,
): () => void {
  const sb = getSupabase();
  const code = normalizeShareCode(shareCode);
  if (!sb || !isValidShareCode(code)) return () => {};

  let stopped = false;
  let lastRev: number | null = knownRev ?? null;
  let inFlight = false;

  const tick = async () => {
    if (stopped || inFlight) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    inFlight = true;
    try {
      const { data, error } = await sb.rpc(protectedGroup ? 'get_chama_rev_v3' : 'get_chama_rev', { p_code: code });
      if (stopped || error || data == null) return;
      const rev = Number(data);
      if (lastRev !== null && rev === lastRev) return;
      lastRev = rev;
      const res = await pullChamaFromCloud(code);
      if (!stopped && res.ok) onChange(res.chama, res.rev);
    } finally {
      inFlight = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), POLL_MS);
  const onVisible = () => {
    if (document.visibilityState === 'visible') void tick();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);

  return () => {
    stopped = true;
    clearInterval(timer);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
  };
}

/**
 * Legacy live board link for UNPROTECTED groups. It contains the share code,
 * which is also the write credential, so the UI warns before sharing it.
 */
export function liveBoardUrl(shareCode: string, origin = window.location.origin): string {
  return `${origin}${window.location.pathname}#/live/${shareCode.trim().toUpperCase()}`;
}

/** Public board link for protected groups: a random token, not a credential. */
export function safeBoardUrl(token: string, origin = window.location.origin): string {
  return `${origin}${window.location.pathname}#/b/${token}`;
}

export async function getPublicBoard(token: string): Promise<{ ok: true; board: PublicBoardSnapshot } | { ok: false; error: string }> {
  const sb = getSupabase();
  if (!sb) return { ok: false, error: 'Cloud not configured' };
  if (!/^[0-9a-f]{32}$/.test(token)) return { ok: false, error: 'This board link is not valid' };
  const { data, error } = await sb.rpc('get_public_board', { p_token: token });
  if (error) return { ok: false, error: error.message };
  const row = (Array.isArray(data) ? data[0] : data) as { board: PublicBoardSnapshot | null } | undefined;
  if (!row?.board) return { ok: false, error: 'This board link has expired. Ask the treasurer for the new one.' };
  return { ok: true, board: row.board };
}

// ─── Accounts (Supabase Auth, email one-time code) ───

export async function currentSession(): Promise<Session | null> {
  const sb = getSupabase();
  if (!sb) return null;
  try {
    const { data } = await sb.auth.getSession();
    return data.session ?? null;
  } catch {
    return null;
  }
}

export function displayNameOf(session: Session | null): string {
  const meta = (session?.user?.user_metadata || {}) as { name?: string };
  return (meta.name || session?.user?.email || session?.user?.phone || '').slice(0, 80);
}

export function onAuthChange(cb: (session: Session | null) => void): () => void {
  const sb = getSupabase();
  if (!sb) return () => {};
  const { data } = sb.auth.onAuthStateChange((_event, session) => cb(session));
  return () => data.subscription.unsubscribe();
}

export async function sendSignInCode(email: string): Promise<{ ok: boolean; error?: string }> {
  const sb = getSupabase();
  if (!sb) return { ok: false, error: 'Cloud not configured' };
  const clean = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return { ok: false, error: 'Enter a valid email address' };
  const { error } = await sb.auth.signInWithOtp({
    email: clean,
    options: { shouldCreateUser: true, emailRedirectTo: `${window.location.origin}/` },
  });
  return error ? { ok: false, error: error.message } : { ok: true };
}

export async function verifySignInCode(email: string, code: string): Promise<{ ok: boolean; error?: string }> {
  const sb = getSupabase();
  if (!sb) return { ok: false, error: 'Cloud not configured' };
  const { error } = await sb.auth.verifyOtp({ email: email.trim().toLowerCase(), token: code.trim(), type: 'email' });
  return error ? { ok: false, error: error.message } : { ok: true };
}

export async function signOut(): Promise<void> {
  await getSupabase()?.auth.signOut();
}

// ─── Roles, invites, server history ───

type Res<T> = { ok: true; data: T } | { ok: false; error: string };

async function call<T>(fn: string, args: Record<string, unknown> = {}): Promise<Res<T>> {
  const sb = getSupabase();
  if (!sb) return { ok: false, error: 'Cloud not configured' };
  try {
    const { data, error } = await sb.rpc(fn, args);
    if (error) {
      if (error.code === 'PGRST202') return { ok: false, error: 'The cloud database needs the accounts update (see DEPLOY.md).' };
      return { ok: false, error: error.message };
    }
    return { ok: true, data: data as T };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Network problem' };
  }
}

/** Role, linked member and board token of the signed-in user for a protected group. */
export async function cloudMeta(code: string): Promise<Res<{ role: Role; member_ref: string | null; board_token: string | null } | null>> {
  const r = await call<{ role: Role; member_ref: string | null; board_token: string | null }[]>('get_chama_v3', { p_code: code });
  if (!r.ok) return /not protected yet/i.test(r.error) ? { ok: true, data: null } : r;
  const row = r.data?.[0];
  return { ok: true, data: row ? { role: row.role, member_ref: row.member_ref, board_token: row.board_token } : null };
}

export const claimChama = (code: string, displayName: string) =>
  call<Role>('claim_chama', { p_code: normalizeShareCode(code), p_display_name: displayName });

export type Membership = { user_id: string; role: Role; display_name: string; member_ref: string | null; created_at: string; is_me: boolean };
export const listMemberships = (code: string) => call<Membership[]>('list_chama_memberships', { p_code: code });
export const createInvite = (code: string, role: Role, memberRef: string | null, ttlHours = 72) =>
  call<string>('create_chama_invite', { p_code: code, p_role: role, p_member_ref: memberRef, p_ttl_hours: ttlHours });
export const acceptInvite = (token: string, displayName: string) =>
  call<{ share_code: string; role: Role }[]>('accept_chama_invite', { p_token: token, p_display_name: displayName });
export const setRole = (code: string, userId: string, role: Role) =>
  call<null>('set_chama_role', { p_code: code, p_user_id: userId, p_role: role });
export const removeMembership = (code: string, userId: string) =>
  call<null>('remove_chama_membership', { p_code: code, p_user_id: userId });
export const linkMember = (code: string, userId: string, memberRef: string) =>
  call<null>('link_chama_member', { p_code: code, p_user_id: userId, p_member_ref: memberRef });
export const rotateBoardToken = (code: string) => call<string>('rotate_board_token', { p_code: code });
export const myChamas = () => call<{ share_code: string; role: Role; name: string; updated_at: string }[]>('my_chamas');

export type ServerAuditRow = {
  seq: number;
  action: string;
  summary: string;
  pot_delta_cents: number | null;
  client_actor: string | null;
  client_at: string | null;
  actor_label: string | null;
  actor_role: string | null;
  received_at: string;
  entry_hash: string;
};
export const serverAuditLog = (code: string, beforeSeq: number | null = null, limit = 100) =>
  call<ServerAuditRow[]>('chama_audit_log', { p_code: code, p_before_seq: beforeSeq, p_limit: limit });

export type StkStatus = {
  status: 'pending' | 'success' | 'failed';
  result_desc: string | null;
  mpesa_receipt: string | null;
  amount: number;
  paid_amount: number | null;
  member_ref: string | null;
  updated_at: string;
};
export async function getStkStatus(code: string, checkoutRequestId: string): Promise<Res<StkStatus | null>> {
  const r = await call<StkStatus[]>('get_stk_status', { p_code: code, p_checkout_request_id: checkoutRequestId });
  return r.ok ? { ok: true, data: r.data?.[0] ?? null } : r;
}

/** Bearer token for our own /api functions (STK), when signed in. */
export async function accessToken(): Promise<string | null> {
  return (await currentSession())?.access_token ?? null;
}
