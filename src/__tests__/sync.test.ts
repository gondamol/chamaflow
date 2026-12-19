import { beforeEach, describe, expect, it } from 'vitest';
import {
  chamaFingerprint,
  hasUnpushedChanges,
  pushChama,
  readOutbox,
  shouldAutoApplyRemote,
  type KeyValueStore,
  type PushDeps,
  type RpcResult,
} from '../syncOutbox';
import type { Chama } from '../types';
import { contribution, makeChama } from './fixtures';

/**
 * In-memory stand-in for the Supabase RPCs, mirroring the SQL in
 * supabase/migrations/20261218000000_lock_cloud_chamas.sql (v1) and
 * 20261219000000_idempotent_chama_push.sql (v2). The SQL itself is exercised
 * against real Postgres by scripts/test-db.sh.
 */
class FakeCloud {
  rows = new Map<string, { payload: Chama; rev: number; lastPushId: string | null }>();
  v2 = true;
  v3 = true;
  /** v3 writes are refused with this database error (e.g. a ledger rule) */
  refuseV3: { code: string; message: string } | null = null;
  boards = new Map<string, unknown>();
  /** apply the next N calls, then fail as if the response was lost */
  dropResponses = 0;
  calls: string[] = [];

  rpc = async (fn: string, a: Record<string, unknown>): Promise<RpcResult> => {
    this.calls.push(fn);
    if ((!this.v2 && fn.endsWith('_v2')) || (!this.v3 && fn.endsWith('_v3'))) {
      return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fn}` } };
    }
    if (this.refuseV3 && fn.endsWith('_v3')) return { data: null, error: this.refuseV3 };
    if (fn.endsWith('_v3')) {
      this.boards.set(a.p_code as string, a.p_board);
      const v2fn = fn.replace('_v3', '_v2');
      this.calls.push(`(as ${v2fn})`);
      return this.rpc(v2fn, a);
    }
    const result = this.exec(fn, a);
    if (this.dropResponses > 0) {
      this.dropResponses--;
      throw new TypeError('Failed to fetch'); // server applied it, client never heard back
    }
    return { data: result, error: null };
  };

  private exec(fn: string, a: Record<string, unknown>): unknown {
    const code = a.p_code as string;
    const row = this.rows.get(code);
    switch (fn) {
      case 'create_chama':
        if (row) return null;
        this.rows.set(code, { payload: a.p_payload as Chama, rev: 1, lastPushId: null });
        return 1;
      case 'put_chama':
        if (row && row.rev === a.p_expected_rev) {
          row.rev++;
          row.payload = a.p_payload as Chama;
          return [{ ok: true, rev: row.rev }];
        }
        return [{ ok: false, rev: row?.rev ?? null }];
      case 'create_chama_v2':
        if (!row) {
          this.rows.set(code, { payload: a.p_payload as Chama, rev: 1, lastPushId: a.p_push_id as string });
          return [{ ok: true, rev: 1, replay: false }];
        }
        if (row.lastPushId === a.p_push_id && row.rev === 1) return [{ ok: true, rev: 1, replay: true }];
        return [{ ok: false, rev: row.rev, replay: false }];
      case 'put_chama_v2': {
        const expected = a.p_expected_rev as number;
        if (row && row.rev === expected) {
          row.rev++;
          row.payload = a.p_payload as Chama;
          row.lastPushId = a.p_push_id as string;
          return [{ ok: true, rev: row.rev, replay: false }];
        }
        if (row && row.lastPushId === a.p_push_id && row.rev === expected + 1) {
          return [{ ok: true, rev: row.rev, replay: true }];
        }
        return [{ ok: false, rev: row?.rev ?? null, replay: false }];
      }
      default:
        throw new Error(`unknown rpc ${fn}`);
    }
  }
}

function memStore(): KeyValueStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

let seq = 0;
function deps(cloud: FakeCloud, store = memStore()): PushDeps & { store: ReturnType<typeof memStore> } {
  const codes = ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC', 'DDDDDDDD'];
  let c = 0;
  return {
    rpc: cloud.rpc,
    store,
    newPushId: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    newShareCode: () => codes[c++ % codes.length]!,
  };
}

/** What the UI does with a successful push result. */
function applyAck(chama: Chama, res: Awaited<ReturnType<typeof pushChama>>): Chama {
  if (!res.ok) return chama;
  return { ...chama, cloudShareCode: res.shareCode, cloudRev: res.rev, cloudSyncedFingerprint: res.syncedFingerprint };
}

describe('cloud push outbox', () => {
  let cloud: FakeCloud;
  beforeEach(() => {
    cloud = new FakeCloud();
  });

  it('first push creates the group at rev 1 and clears the outbox', async () => {
    const d = deps(cloud);
    const res = await pushChama(makeChama(), d);
    expect(res).toMatchObject({ ok: true, shareCode: 'AAAAAAAA', rev: 1, replayed: false });
    expect(readOutbox(d.store, 'ch1')).toBeNull();
    expect(cloud.rows.size).toBe(1);
  });

  it('lost ack on create: retry reuses the code and push id, no orphan group', async () => {
    const d = deps(cloud);
    const local = makeChama();
    cloud.dropResponses = 1;
    const first = await pushChama(local, d);
    expect(first).toMatchObject({ ok: false, retryable: true });
    expect(readOutbox(d.store, 'ch1')).not.toBeNull(); // pending, survives reloads

    const retry = await pushChama(local, d);
    expect(retry).toMatchObject({ ok: true, shareCode: 'AAAAAAAA', rev: 1, replayed: true });
    expect([...cloud.rows.keys()]).toEqual(['AAAAAAAA']);
  });

  it('lost ack on update: retry is acknowledged, not reported as a conflict', async () => {
    const d = deps(cloud);
    let local = applyAck(makeChama(), await pushChama(makeChama(), d));
    local = { ...local, contributions: [contribution('c1', 2000)] };

    cloud.dropResponses = 1;
    expect(await pushChama(local, d)).toMatchObject({ ok: false, retryable: true });
    expect(cloud.rows.get('AAAAAAAA')!.rev).toBe(2); // the server did apply it

    const retry = await pushChama(local, d);
    expect(retry).toMatchObject({ ok: true, rev: 2, replayed: true });
    expect(cloud.rows.get('AAAAAAAA')!.rev).toBe(2); // no extra write
    local = applyAck(local, retry);
    expect(hasUnpushedChanges(local)).toBe(false);
  });

  it('lost ack, then more local edits: replay is followed by one push of the newer content', async () => {
    const d = deps(cloud);
    let local = applyAck(makeChama(), await pushChama(makeChama(), d));
    local = { ...local, contributions: [contribution('c1', 2000)] };
    cloud.dropResponses = 1;
    await pushChama(local, d);

    local = { ...local, contributions: [...local.contributions, contribution('c2', 1500)] };
    const retry = await pushChama(local, d);
    expect(retry).toMatchObject({ ok: true, rev: 3 });
    expect(cloud.rows.get('AAAAAAAA')!.payload.contributions).toHaveLength(2);
    expect(hasUnpushedChanges(applyAck(local, retry))).toBe(false);
  });

  it('concurrent devices: the stale writer gets a conflict and nothing is overwritten', async () => {
    const dA = deps(cloud);
    const dB = deps(cloud);
    const base = applyAck(makeChama(), await pushChama(makeChama(), dA));
    const b = applyAck(
      { ...base, contributions: [contribution('b1', 100)] },
      await pushChama({ ...base, contributions: [contribution('b1', 100)] }, dB),
    );
    expect(b.cloudRev).toBe(2);

    const resA = await pushChama({ ...base, contributions: [contribution('a1', 999)] }, dA);
    expect(resA).toMatchObject({ ok: false, conflict: true });
    expect(cloud.rows.get('AAAAAAAA')!.payload.contributions[0]!.id).toBe('b1');
    expect(readOutbox(dA.store, 'ch1')).toBeNull(); // next attempt starts fresh after a pull
  });

  it('a retry after a later write by another device is a conflict, not a replay', async () => {
    const dA = deps(cloud);
    const base = applyAck(makeChama(), await pushChama(makeChama(), dA));
    const a = { ...base, contributions: [contribution('a1', 1)] };
    cloud.dropResponses = 1;
    await pushChama(a, dA); // landed as rev 2, ack lost
    // Device B (already at rev 2) writes rev 3.
    await cloud.rpc('put_chama_v2', {
      p_code: 'AAAAAAAA',
      p_expected_rev: 2,
      p_payload: { ...a, contributions: [] },
      p_push_id: 'bbbbbbbb-0000-4000-8000-000000000000',
    });
    expect(await pushChama(a, dA)).toMatchObject({ ok: false, conflict: true });
  });

  it('same, when the later write came from a legacy v1 client (last_push_id untouched)', async () => {
    const dA = deps(cloud);
    const base = applyAck(makeChama(), await pushChama(makeChama(), dA));
    const a = { ...base, contributions: [contribution('a1', 1)] };
    cloud.dropResponses = 1;
    await pushChama(a, dA);
    await cloud.rpc('put_chama', { p_code: 'AAAAAAAA', p_expected_rev: 2, p_payload: { ...a, contributions: [] } });
    expect(cloud.rows.get('AAAAAAAA')!.lastPushId).not.toBeNull();
    expect(await pushChama(a, dA)).toMatchObject({ ok: false, conflict: true });
  });

  it('marks synced with the fingerprint of the pushed snapshot only', async () => {
    const d = deps(cloud);
    const snapshot = makeChama();
    const res = await pushChama(snapshot, d);
    const editedMeanwhile = { ...snapshot, name: 'Renamed while pushing' };
    const after = applyAck(editedMeanwhile, res);
    expect(hasUnpushedChanges(after)).toBe(true);
  });

  it('falls back to the v1 RPCs when the v2 migration is not applied', async () => {
    cloud.v2 = false;
    const d = deps(cloud);
    const created = await pushChama(makeChama(), d);
    expect(created).toMatchObject({ ok: true, rev: 1 });
    const local = applyAck({ ...makeChama(), name: 'v1 edit' }, created);
    expect(await pushChama(local, d)).toMatchObject({ ok: true, rev: 2 });
    expect(cloud.calls).toEqual(['create_chama_v2', 'create_chama', 'put_chama_v2', 'put_chama']);
  });
});

describe('signed-in (v3) pushes', () => {
  it('uses the v3 RPCs, sends the public board, and never uploads device-only fields', async () => {
    const cloud = new FakeCloud();
    const d = { ...deps(cloud), mode: 'v3' as const, board: { v: 1, name: 'Test Chama' }, displayName: 'Mary' };
    const local = { ...makeChama(), cloudRole: 'treasurer' as const, cloudMemberRef: 'm', cloudBoardToken: 'b'.repeat(32) };
    const first = await pushChama({ ...local, cloudRole: undefined, cloudMemberRef: undefined, cloudBoardToken: undefined }, d);
    expect(first).toMatchObject({ ok: true, rev: 1 });
    const res = await pushChama(applyAck({ ...local, name: 'edit' }, first), d);
    expect(res).toMatchObject({ ok: true, rev: 2 });
    expect(cloud.calls.filter((c) => c.endsWith('_v3'))).toEqual(['create_chama_v3', 'put_chama_v3']);
    expect(cloud.boards.get('AAAAAAAA')).toEqual({ v: 1, name: 'Test Chama' });
    const stored = cloud.rows.get('AAAAAAAA')!.payload as unknown as Record<string, unknown>;
    expect(stored.cloudRole).toBeUndefined();
    expect(stored.cloudMemberRef).toBeUndefined();
    expect(stored.cloudBoardToken).toBeUndefined();
  });

  it('role fields do not count as unpushed changes', () => {
    const synced = makeChama({ cloudShareCode: 'AAAAAAAA', cloudRev: 2 });
    const clean = { ...synced, cloudSyncedFingerprint: chamaFingerprint(synced) };
    expect(hasUnpushedChanges({ ...clean, cloudRole: 'chair', cloudBoardToken: 'x' })).toBe(false);
  });

  it('a database refusal (ledger rule / role) is final: not retryable, outbox cleared', async () => {
    const cloud = new FakeCloud();
    const d = { ...deps(cloud), mode: 'v3' as const };
    const first = await pushChama(makeChama(), d);
    cloud.refuseV3 = { code: '23514', message: 'contributions entry c1 was changed or removed. Corrections must be new reversing entries.' };
    const res = await pushChama(applyAck({ ...makeChama(), name: 'x' }, first), d);
    expect(res).toMatchObject({ ok: false, retryable: false, error: expect.stringMatching(/reversing entries/) });
    expect(readOutbox(d.store, 'ch1')).toBeNull();
  });

  it('falls back to v2 when the accounts migration is not applied', async () => {
    const cloud = new FakeCloud();
    cloud.v3 = false;
    const d = { ...deps(cloud), mode: 'v3' as const };
    expect(await pushChama(makeChama(), d)).toMatchObject({ ok: true, rev: 1 });
    expect(cloud.calls).toEqual(['create_chama_v3', 'create_chama_v2']);
  });
});

describe('poll safety', () => {
  it('never auto-applies a remote version over unpushed local edits', () => {
    const synced = makeChama({ cloudShareCode: 'AAAAAAAA', cloudRev: 2 });
    const clean = { ...synced, cloudSyncedFingerprint: chamaFingerprint(synced) };
    expect(shouldAutoApplyRemote(clean, 3)).toBe(true);
    expect(shouldAutoApplyRemote(clean, 2)).toBe(false);

    const dirty = { ...clean, contributions: [contribution('local', 2000)] };
    expect(hasUnpushedChanges(dirty)).toBe(true);
    expect(shouldAutoApplyRemote(dirty, 3)).toBe(false);
  });

  it('fingerprint ignores cloud metadata and key order', () => {
    const a = makeChama();
    const b = { ...a, cloudRev: 9, cloudSyncedAt: 'x', cloudShareCode: 'ZZZZZZZZ', id: 'other-device-id' };
    expect(chamaFingerprint(a)).toBe(chamaFingerprint(b));
    const reordered = Object.fromEntries(Object.entries(a).reverse()) as Chama;
    expect(chamaFingerprint(reordered)).toBe(chamaFingerprint(a));
  });
});
