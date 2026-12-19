/**
 * Retry-safe cloud push for a chama (outbox + idempotent RPCs).
 *
 * - Before sending, the push is recorded in a small outbox (localStorage) with
 *   a client-generated push id, the share code and the base rev. A retry after
 *   a lost response reuses the same push id and share code, so the server can
 *   recognise its own earlier write (replay) instead of reporting a false
 *   conflict or creating a second group under a new code.
 * - The device is marked synced only after the server acknowledges, and it
 *   records the fingerprint of the snapshot that was acknowledged. Edits made
 *   while a push was in flight therefore stay "unsynced".
 * - If the v2 RPCs are not deployed yet (migration not applied), falls back to
 *   the v1 compare-and-swap RPCs (atomic, but not idempotent).
 */
import type { Chama } from './types';

export type RpcResult = { data: unknown; error: { message: string; code?: string } | null };
export type RpcFn = (fn: string, args: Record<string, unknown>) => PromiseLike<RpcResult>;

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type OutboxEntry = {
  pushId: string;
  code: string;
  /** cloud rev this push is based on; 0 = first push (create) */
  baseRev: number;
  /** fingerprints of every payload sent with this push id */
  fingerprints: string[];
};

export type PushResult =
  | { ok: true; shareCode: string; rev: number; syncedFingerprint: string; replayed: boolean }
  | { ok: false; error: string; conflict?: boolean; retryable?: boolean };

export type PushDeps = {
  rpc: RpcFn;
  store: KeyValueStore;
  newPushId: () => string;
  newShareCode: () => string;
  /**
   * v3 = signed-in push to a protected group (create_chama_v3 / put_chama_v3,
   * validated and audited by the database). v2 = share-code push (legacy,
   * unprotected groups). Defaults to v2. If the v3 RPCs are not deployed, v3
   * falls back to v2.
   */
  mode?: 'v2' | 'v3';
  /** Public board snapshot stored next to the payload (v3 only; never contains the share code). */
  board?: unknown;
  /** Name recorded for the signed-in user when a protected group is created. */
  displayName?: string;
};

const OUTBOX_PREFIX = 'chamaflow.outbox.';

// ─── fingerprint: what "the same content" means for sync ───

/** Device-local / cloud metadata: not part of "the same content", never uploaded as ledger. */
const CLOUD_FIELDS = new Set([
  'id',
  'cloudShareCode',
  'cloudRev',
  'cloudSyncedAt',
  'cloudSyncedFingerprint',
  'cloudRole',
  'cloudMemberRef',
  'cloudBoardToken',
]);

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

/** FNV-1a 32-bit over the ledger content, ignoring device-local/cloud metadata. */
export function chamaFingerprint(chama: Chama): string {
  const content: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(chama)) if (!CLOUD_FIELDS.has(k)) content[k] = v;
  const s = stableStringify(content);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * True when this device has ledger edits that are not in the cloud. Groups
 * synced before fingerprints existed are treated as clean (previous behaviour)
 * until their next push or pull.
 */
export function hasUnpushedChanges(chama: Chama): boolean {
  if (!chama.cloudShareCode || !chama.cloudSyncedFingerprint) return false;
  return chamaFingerprint(chama) !== chama.cloudSyncedFingerprint;
}

/** Should a polled remote version replace local state automatically? */
export function shouldAutoApplyRemote(local: Chama, remoteRev: number): boolean {
  return remoteRev > (Number(local.cloudRev) || 0) && !hasUnpushedChanges(local);
}

// ─── outbox storage ───

export function readOutbox(store: KeyValueStore, chamaId: string): OutboxEntry | null {
  try {
    const raw = store.getItem(OUTBOX_PREFIX + chamaId);
    return raw ? (JSON.parse(raw) as OutboxEntry) : null;
  } catch {
    return null;
  }
}

function writeOutbox(store: KeyValueStore, chamaId: string, entry: OutboxEntry): void {
  store.setItem(OUTBOX_PREFIX + chamaId, JSON.stringify(entry));
}

export function clearOutbox(store: KeyValueStore, chamaId: string): void {
  store.removeItem(OUTBOX_PREFIX + chamaId);
}

// ─── push ───

type V2Row = { ok: boolean; rev: number | string | null; replay?: boolean };

function firstRow<T>(data: unknown): T | undefined {
  return (Array.isArray(data) ? data[0] : data) as T | undefined;
}

/** PostgREST "function not found" => v2 RPCs not deployed yet. */
function isMissingFunction(error: { message: string; code?: string } | null): boolean {
  return Boolean(error && (error.code === 'PGRST202' || /could not find the function/i.test(error.message)));
}

function isNetworkError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /fetch|network|timeout|offline|aborted/i.test(msg);
}

function payloadFor(chama: Chama, code: string, rev: number, fingerprint: string): Chama {
  // Role, linked member and board token belong to this device's signed-in user, not to the group.
  const { cloudRole: _r, cloudMemberRef: _m, cloudBoardToken: _b, ...rest } = chama;
  void _r;
  void _m;
  void _b;
  return {
    ...rest,
    cloudShareCode: code,
    cloudRev: rev,
    cloudSyncedAt: new Date().toISOString(),
    cloudSyncedFingerprint: fingerprint,
  };
}

/**
 * Push `chama` to the cloud. Safe to call again after any failure: retries
 * reuse the outbox entry (same push id / share code).
 */
export async function pushChama(chama: Chama, deps: PushDeps): Promise<PushResult> {
  try {
    return await pushChamaInner(chama, deps, 0);
  } catch (e) {
    return {
      ok: false,
      error: isNetworkError(e) ? 'Network problem: not synced yet. Try again when online.' : String(e),
      retryable: true,
    };
  }
}

async function pushChamaInner(chama: Chama, deps: PushDeps, depth: number): Promise<PushResult> {
  const { rpc, store } = deps;
  const fingerprint = chamaFingerprint(chama);
  const localRev = chama.cloudShareCode ? Number(chama.cloudRev) || 0 : 0;
  const localCode = chama.cloudShareCode ? chama.cloudShareCode.trim().toUpperCase() : '';

  // Reuse the pending entry when it is for the same base (a retry); otherwise start a new push.
  let entry = readOutbox(store, chama.id);
  const sameBase =
    entry &&
    entry.baseRev === localRev &&
    (localRev === 0 ? !localCode || entry.code === localCode : entry.code === localCode);
  if (!entry || !sameBase) {
    entry = {
      pushId: deps.newPushId(),
      code: localCode || deps.newShareCode(),
      baseRev: localRev,
      fingerprints: [],
    };
  }
  if (!entry.fingerprints.includes(fingerprint)) entry.fingerprints.push(fingerprint);
  // Persist BEFORE sending: if the response is lost, the retry finds it.
  writeOutbox(store, chama.id, entry);

  const nextRev = entry.baseRev + 1;
  const payload = payloadFor(chama, entry.code, nextRev, fingerprint);

  const v3 = deps.mode === 'v3';
  const board = deps.board ?? null;
  const v2 = v3
    ? entry.baseRev === 0
      ? await rpc('create_chama_v3', {
          p_code: entry.code,
          p_payload: payload,
          p_push_id: entry.pushId,
          p_board: board,
          p_display_name: deps.displayName ?? null,
        })
      : await rpc('put_chama_v3', {
          p_code: entry.code,
          p_expected_rev: entry.baseRev,
          p_payload: payload,
          p_push_id: entry.pushId,
          p_board: board,
        })
    : entry.baseRev === 0
      ? await rpc('create_chama_v2', { p_code: entry.code, p_payload: payload, p_push_id: entry.pushId })
      : await rpc('put_chama_v2', {
          p_code: entry.code,
          p_expected_rev: entry.baseRev,
          p_payload: payload,
          p_push_id: entry.pushId,
        });

  if (v3 && isMissingFunction(v2.error)) return pushChamaInner(chama, { ...deps, mode: 'v2' }, depth);
  if (isMissingFunction(v2.error)) return pushV1(chama, entry, payload, fingerprint, deps);
  if (v2.error) {
    // Database refused the content (ledger rule, role, history): not retryable as-is.
    const refused = v2.error.code === '23514' || v2.error.code === '42501';
    if (refused) clearOutbox(store, chama.id);
    return { ok: false, error: v2.error.message, retryable: !refused };
  }

  const row = firstRow<V2Row>(v2.data);
  if (row?.ok) {
    const rev = Number(row.rev) || nextRev;
    const replayed = Boolean(row.replay);
    clearOutbox(store, chama.id);
    // On a replay the server holds *some* payload sent with this push id. If
    // every payload sent with it was identical to the current one, we are in
    // sync; otherwise push the current content on top (once).
    if (replayed && (entry.fingerprints.length !== 1 || entry.fingerprints[0] !== fingerprint)) {
      if (depth > 0) return { ok: false, error: 'Sync did not settle, try again.', retryable: true };
      return pushChamaInner({ ...chama, cloudShareCode: entry.code, cloudRev: rev }, deps, depth + 1);
    }
    return { ok: true, shareCode: entry.code, rev, syncedFingerprint: fingerprint, replayed };
  }

  // Definitive refusal: drop the outbox entry so the next push starts fresh.
  clearOutbox(store, chama.id);
  if (entry.baseRev === 0) {
    return localCode
      ? { ok: false, error: 'That share code already exists in the cloud. Pull first, then push.', conflict: true }
      : { ok: false, error: 'Share code collision, try again.', retryable: true };
  }
  if (row?.rev == null) return { ok: false, error: 'No group found for this share code in the cloud.' };
  return {
    ok: false,
    error: `Remote changed (cloud rev ${row.rev}, this device rev ${entry.baseRev}). Pull first, then push.`,
    conflict: true,
  };
}

/** Legacy path (v2 RPCs not deployed): atomic CAS, not idempotent. */
async function pushV1(
  chama: Chama,
  entry: OutboxEntry,
  payload: Chama,
  fingerprint: string,
  deps: PushDeps,
): Promise<PushResult> {
  const { rpc, store } = deps;
  if (entry.baseRev === 0) {
    const { data, error } = await rpc('create_chama', { p_code: entry.code, p_payload: payload });
    if (error) return { ok: false, error: error.message, retryable: true };
    if (data != null) {
      clearOutbox(store, chama.id);
      return { ok: true, shareCode: entry.code, rev: Number(data) || 1, syncedFingerprint: fingerprint, replayed: false };
    }
    clearOutbox(store, chama.id);
    return chama.cloudShareCode
      ? { ok: false, error: 'That share code already exists in the cloud. Pull first, then push.', conflict: true }
      : { ok: false, error: 'Share code collision, try again.', retryable: true };
  }
  const { data, error } = await rpc('put_chama', {
    p_code: entry.code,
    p_expected_rev: entry.baseRev,
    p_payload: payload,
  });
  if (error) return { ok: false, error: error.message, retryable: true };
  const row = firstRow<V2Row>(data);
  clearOutbox(store, chama.id);
  if (row?.ok) {
    return {
      ok: true,
      shareCode: entry.code,
      rev: Number(row.rev) || entry.baseRev + 1,
      syncedFingerprint: fingerprint,
      replayed: false,
    };
  }
  if (row?.rev == null) return { ok: false, error: 'No group found for this share code in the cloud.' };
  return {
    ok: false,
    error: `Remote changed (cloud rev ${row.rev}, this device rev ${entry.baseRev}). Pull first, then push.`,
    conflict: true,
  };
}
