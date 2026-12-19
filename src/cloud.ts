import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Chama } from './types';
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
  if (!client) client = createClient(url, anon);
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
  return pushChama(chama, {
    rpc: (fn, args) => sb.rpc(fn, args) as unknown as PromiseLike<RpcResult>,
    store: outboxStore(),
    newPushId,
    newShareCode: generateShareCode,
  });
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

  const { data, error } = await sb.rpc('get_chama', { p_code: code });

  if (error) return { ok: false, error: error.message };
  const row = (Array.isArray(data) ? data[0] : data) as GetRow | undefined;
  if (!row?.payload) return { ok: false, error: 'No group found for that code' };

  const chama = row.payload;
  return {
    ok: true,
    chama: {
      ...chama,
      cloudShareCode: code,
      cloudRev: Number(row.rev) || chama.cloudRev || 1,
      cloudSyncedAt: row.updated_at || new Date().toISOString(),
      cloudSyncedFingerprint: chamaFingerprint(chama),
    },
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
      const { data, error } = await sb.rpc('get_chama_rev', { p_code: code });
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

export function liveBoardUrl(shareCode: string, origin = window.location.origin): string {
  return `${origin}${window.location.pathname}#/live/${shareCode.trim().toUpperCase()}`;
}
