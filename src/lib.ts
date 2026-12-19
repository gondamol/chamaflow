import type {
  AppState,
  BoardMemberStatus,
  CalendarSlot,
  Chama,
  Contribution,
  ContributionStatus,
  CycleFrequency,
  Member,
  PublicBoardSnapshot,
} from './types';
import { type Cents, formatCents, fromCents, sumAmounts, toCents } from './money';
import { appendAudit, genesisInput } from './audit';

const KEY = 'chamaflow_v1';

/** Product WhatsApp CTA for treasurers. Set to 2547… when you have a live line. */
export const CHAMAFLOW_SUPPORT_WA = '';

export function uid(p = 'id') {
  return `${p}_${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36).slice(-3)}`;
}

export function today() {
  return new Date().toISOString().slice(0, 10);
}

export function nowIso() {
  return new Date().toISOString();
}

/** Format a major-unit amount via integer cents. */
export function money(n: number, currency = 'KES') {
  return formatCents(toCents(Number.isFinite(n) ? n : 0), currency);
}

export function load(): AppState {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = migrateState(JSON.parse(raw) as AppState);
      save(parsed);
      return parsed;
    }
  } catch {
    /* */
  }
  const seeded = seed();
  save(seeded);
  return seeded;
}

export function save(state: AppState) {
  localStorage.setItem(KEY, JSON.stringify(state));
}

/** Backfill contribution status / M-Pesa fields / calendar for older localStorage data. */
export function migrateState(state: AppState): AppState {
  return {
    ...state,
    chamas: (state.chamas || []).map((c) => ensureAuditGenesis(normalizeChama(c))),
  };
}

function normalizeChama(c: Chama): Chama {
  const freq = normalizeFrequency(c.cycleFrequency);
  const mode = c.mode === 'mgr' || c.mode === 'table' || c.mode === 'hybrid' || c.mode === 'welfare'
    ? c.mode
    : 'hybrid';
  const partner =
    c.paymentPartner === 'mpesa_stk' || c.paymentPartner === 'bank_label' || c.paymentPartner === 'manual'
      ? c.paymentPartner
      : 'manual';
  return {
    ...c,
    cycleFrequency: freq,
    nextMeetingDate: c.nextMeetingDate || today(),
    mpesaTill: c.mpesaTill || '',
    mpesaPaybill: c.mpesaPaybill || '',
    mpesaAccountRef: c.mpesaAccountRef || '',
    paymentPartner: partner,
    mode,
    loans: c.loans || [],
    loanRepayments: c.loanRepayments || [],
    cloudShareCode: c.cloudShareCode ?? null,
    cloudSyncedAt: c.cloudSyncedAt ?? null,
    cloudRev: c.cloudRev || 0,
    contributions: (c.contributions || []).map((contrib) => normalizeContribution(contrib)),
    payouts: c.payouts || [],
    fines: c.fines || [],
    members: c.members || [],
    payoutOrder: c.payoutOrder || [],
    auditLog: Array.isArray(c.auditLog) ? c.auditLog : [],
  };
}

/**
 * Groups saved before the audit trail existed get one genesis entry recording
 * the state at that moment. Runs once per group (only when the log is empty).
 */
export function ensureAuditGenesis(c: Chama): Chama {
  if (c.auditLog && c.auditLog.length > 0) return c;
  return appendAudit({ ...c, auditLog: [] }, genesisInput(c, potTotalCents(c)));
}

function normalizeFrequency(f: unknown): CycleFrequency {
  if (f === 'weekly' || f === 'biweekly' || f === 'monthly') return f;
  return 'weekly';
}

function normalizeContribution(c: Partial<Contribution> & Pick<Contribution, 'id' | 'memberId' | 'amount' | 'date' | 'note' | 'cycle'>): Contribution {
  const status = (c.status as ContributionStatus | undefined) || 'confirmed';
  return {
    id: c.id,
    memberId: c.memberId,
    amount: c.amount,
    date: c.date,
    note: c.note || '',
    cycle: c.cycle,
    status: status === 'claimed' || status === 'rejected' || status === 'confirmed' ? status : 'confirmed',
    mpesaCode: c.mpesaCode || '',
    resolvedAt: c.resolvedAt,
    resolveNote: c.resolveNote,
    ...(c.reversalOf ? { reversalOf: c.reversalOf } : {}),
  };
}

function seed(): AppState {
  const m1: Member = { id: uid('m'), name: 'Amina Wanjiku', phone: '0712000001', joinedAt: today() };
  const m2: Member = { id: uid('m'), name: 'James Otieno', phone: '0712000002', joinedAt: today() };
  const m3: Member = { id: uid('m'), name: 'Grace Njeri', phone: '0712000003', joinedAt: today() };
  const members = [m1, m2, m3];
  const contributions: Contribution[] = [
    {
      id: uid('c'),
      memberId: m1.id,
      amount: 2000,
      date: today(),
      note: 'Cycle 1',
      cycle: 1,
      status: 'confirmed',
      mpesaCode: 'QWE1DEMO01',
    },
    {
      id: uid('c'),
      memberId: m2.id,
      amount: 2000,
      date: today(),
      note: 'Cycle 1',
      cycle: 1,
      status: 'confirmed',
      mpesaCode: 'QWE1DEMO02',
    },
    // Demo claim: Grace says she paid — treasurer must confirm (Nililipa dispute path)
    {
      id: uid('c'),
      memberId: m3.id,
      amount: 2000,
      date: today(),
      note: 'Member claims paid via M-Pesa',
      cycle: 1,
      status: 'claimed',
      mpesaCode: 'CLAIMDEMO3',
    },
  ];
  const chama: Chama = {
    id: uid('ch'),
    name: 'Umoja Sisters Chama',
    description: 'Weekly merry-go-round + table banking demo',
    contributionAmount: 2000,
    currency: 'KES',
    cycleDay: 5,
    cycleFrequency: 'weekly',
    nextMeetingDate: today(),
    currentCycle: 1,
    mpesaTill: '123456',
    mpesaPaybill: '',
    mpesaAccountRef: 'UMOJA',
    paymentPartner: 'manual',
    mode: 'hybrid',
    adminName: 'Demo Admin',
    adminPhone: '0700000000',
    members,
    contributions,
    payouts: [],
    fines: [],
    loans: [],
    loanRepayments: [],
    payoutOrder: members.map((m) => m.id),
    createdAt: new Date().toISOString(),
    cloudShareCode: null,
    cloudSyncedAt: null,
    cloudRev: 0,
    auditLog: [],
  };
  return { chamas: [ensureAuditGenesis(chama)], activeChamaId: chama.id };
}

// ─── Merry-go-round calendar ───

export function frequencyLabel(f: CycleFrequency): string {
  if (f === 'weekly') return 'Weekly';
  if (f === 'biweekly') return 'Every 2 weeks';
  return 'Monthly';
}

export function frequencyDays(f: CycleFrequency): number {
  if (f === 'weekly') return 7;
  if (f === 'biweekly') return 14;
  return 30;
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate.slice(0, 10)}T12:00:00`);
  if (Number.isNaN(d.getTime())) {
    const fallback = new Date();
    fallback.setDate(fallback.getDate() + days);
    return fallback.toISOString().slice(0, 10);
  }
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

export function formatMeetingDate(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-KE', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * Upcoming merry-go-round slots from next meeting date + frequency.
 * Includes remaining recipients this round, then continues into the next full round.
 */
export function buildPayoutCalendar(chama: Chama, steps = 8): CalendarSlot[] {
  const order = membersInPayoutOrder(chama);
  if (order.length === 0) return [];

  const next = nextPayoutMember(chama);
  const nextIdx = next ? order.findIndex((m) => m.id === next.id) : 0;
  const safeNext = nextIdx >= 0 ? nextIdx : 0;

  // Remaining this round from next, then wrap into following rounds
  const sequence: Member[] = [];
  for (let i = safeNext; i < order.length; i++) sequence.push(order[i]);
  let guard = 0;
  while (sequence.length < steps && guard < steps * 3) {
    for (const m of order) {
      sequence.push(m);
      if (sequence.length >= steps) break;
    }
    guard += 1;
  }

  const start = chama.nextMeetingDate || today();
  const interval = frequencyDays(chama.cycleFrequency || 'weekly');
  const slots: CalendarSlot[] = [];

  for (let i = 0; i < Math.min(steps, sequence.length); i++) {
    const m = sequence[i];
    slots.push({
      index: i,
      memberId: m.id,
      memberName: m.name,
      expectedDate: addDays(start, i * interval),
      status: i === 0 ? 'next' : 'upcoming',
      label: i === 0 ? 'Next payout' : `Turn ${i + 1}`,
    });
  }
  return slots;
}

/** Received this round (for calendar context above upcoming). */
export function receivedThisRoundSlots(chama: Chama): CalendarSlot[] {
  const order = membersInPayoutOrder(chama);
  const paidOut = payoutReceivedSet(chama);
  const chronological = [...chama.payouts].reverse();
  return order
    .filter((m) => paidOut.has(m.id))
    .map((m, i) => {
      const payout = chronological.find((p) => p.memberId === m.id);
      return {
        index: i,
        memberId: m.id,
        memberName: m.name,
        expectedDate: payout?.date || '',
        status: 'received' as const,
        label: 'Received',
      };
    });
}

export function treasurerCtaMessage(lang: 'en' | 'sw' = 'en'): string {
  if (lang === 'sw') {
    return (
      'Habari! Nataka *ChamaFlow* kwa chama yangu — public board, merry-go-round, na WhatsApp reminders. ' +
      'Niambie jinsi ya kuanza (free).'
    );
  }
  return (
    'Hi! I want *ChamaFlow* for my chama — public cycle board, merry-go-round calendar, and WhatsApp reminders. ' +
    'How do I start? (free for small groups)'
  );
}

export function treasurerCtaUrl(lang: 'en' | 'sw' = 'en'): string {
  return whatsappUrl(CHAMAFLOW_SUPPORT_WA || null, treasurerCtaMessage(lang));
}

export function isConfirmed(c: Contribution): boolean {
  return (c.status || 'confirmed') === 'confirmed';
}

export function isClaimed(c: Contribution): boolean {
  return c.status === 'claimed';
}

/** Confirmed contributions only — soft ledger truth for pot / paid counts. */
export function memberPaidInCycle(chama: Chama, memberId: string, cycle: number) {
  return fromCents(
    sumAmounts(
      chama.contributions.filter((c) => c.memberId === memberId && c.cycle === cycle && isConfirmed(c)),
      (c) => c.amount,
    ),
  );
}

/** Amount in open "claims paid" for this cycle (not yet confirmed). */
export function memberClaimedInCycle(chama: Chama, memberId: string, cycle: number) {
  return fromCents(
    sumAmounts(
      chama.contributions.filter((c) => c.memberId === memberId && c.cycle === cycle && isClaimed(c)),
      (c) => c.amount,
    ),
  );
}

export function memberCycleStatus(chama: Chama, memberId: string): BoardMemberStatus {
  const paid = memberPaidInCycle(chama, memberId, chama.currentCycle);
  if (toCents(paid) >= toCents(chama.contributionAmount)) return 'paid';
  if (memberClaimedInCycle(chama, memberId, chama.currentCycle) > 0) return 'claimed';
  return 'pending';
}

export function pendingClaims(chama: Chama, cycle = chama.currentCycle): Contribution[] {
  return chama.contributions.filter((c) => c.cycle === cycle && isClaimed(c));
}

/** Soft ledger pot: contributions + fines + loan repayments − MGR payouts − loan disbursements. */
export function potTotalCents(chama: Chama): Cents {
  const inAmt = sumAmounts(chama.contributions.filter(isConfirmed), (c) => c.amount);
  const repay = sumAmounts(chama.loanRepayments || [], (r) => r.amount);
  const fines = sumAmounts((chama.fines || []).filter((f) => f.paid), (f) => f.amount);
  const outAmt = sumAmounts(chama.payouts || [], (p) => p.amount);
  const loanOut = sumAmounts(chama.loans || [], (l) => l.principal);
  return inAmt + fines + repay - outAmt - loanOut;
}

export function potTotal(chama: Chama) {
  return fromCents(potTotalCents(chama));
}

export function confirmContribution(
  chama: Chama,
  contributionId: string,
  opts?: { mpesaCode?: string; note?: string },
): Chama {
  return {
    ...chama,
    contributions: chama.contributions.map((c) => {
      if (c.id !== contributionId || c.status !== 'claimed') return c;
      return {
        ...c,
        status: 'confirmed' as const,
        mpesaCode: opts?.mpesaCode !== undefined ? opts.mpesaCode.trim() : c.mpesaCode,
        note: opts?.note !== undefined ? opts.note : c.note,
        resolvedAt: nowIso(),
        resolveNote: 'Confirmed by treasurer',
      };
    }),
  };
}

export function rejectClaim(
  chama: Chama,
  contributionId: string,
  reason = 'Could not verify payment',
): Chama {
  return {
    ...chama,
    contributions: chama.contributions.map((c) => {
      if (c.id !== contributionId || c.status !== 'claimed') return c;
      return {
        ...c,
        status: 'rejected' as const,
        resolvedAt: nowIso(),
        resolveNote: reason,
      };
    }),
  };
}

export function makeContribution(input: {
  memberId: string;
  amount: number;
  cycle: number;
  note?: string;
  mpesaCode?: string;
  status: ContributionStatus;
}): Contribution {
  return {
    id: uid('c'),
    memberId: input.memberId,
    amount: input.amount,
    date: today(),
    note: input.note || '',
    cycle: input.cycle,
    status: input.status,
    mpesaCode: (input.mpesaCode || '').trim().toUpperCase(),
  };
}

/** Members who have not left the group. */
export function activeMembers(chama: Chama): Member[] {
  return chama.members.filter((m) => !m.leftAt);
}

/** Payout order as member list (falls back to join order). Excludes members who left. */
export function membersInPayoutOrder(chama: Chama): Member[] {
  const active = activeMembers(chama);
  const order = chama.payoutOrder.length ? chama.payoutOrder : active.map((m) => m.id);
  return order
    .map((id) => active.find((m) => m.id === id))
    .filter((m): m is Member => Boolean(m));
}

/** Members who already received a merry-go-round payout in the current order round. */
export function payoutReceivedSet(chama: Chama): Set<string> {
  const n = membersInPayoutOrder(chama).length;
  if (n === 0) return new Set();
  // payouts are stored newest-first; chronological = oldest first
  const chronological = [...chama.payouts].reverse();
  const fullRounds = Math.floor(chronological.length / n);
  const thisRound = chronological.slice(fullRounds * n);
  return new Set(thisRound.map((p) => p.memberId));
}

export function nextPayoutMember(chama: Chama): Member | undefined {
  const paidOut = payoutReceivedSet(chama);
  const order = membersInPayoutOrder(chama);
  if (order.length === 0) return undefined;
  const next = order.find((m) => !paidOut.has(m.id));
  return next ?? order[0];
}

export function hasReceivedThisRound(chama: Chama, memberId: string): boolean {
  return payoutReceivedSet(chama).has(memberId);
}

export function movePayoutOrder(chama: Chama, memberId: string, dir: -1 | 1): Chama {
  const order = membersInPayoutOrder(chama).map((m) => m.id);
  const idx = order.indexOf(memberId);
  const j = idx + dir;
  if (idx < 0 || j < 0 || j >= order.length) return chama;
  const next = [...order];
  [next[idx], next[j]] = [next[j], next[idx]];
  return { ...chama, payoutOrder: next };
}

/** Skip current next person — move them after everyone still waiting. */
export function skipNextPayout(chama: Chama): Chama {
  const next = nextPayoutMember(chama);
  if (!next) return chama;
  const paidOut = payoutReceivedSet(chama);
  const order = membersInPayoutOrder(chama).map((m) => m.id);
  const waiting = order.filter((id) => !paidOut.has(id) && id !== next.id);
  const done = order.filter((id) => paidOut.has(id));
  const newOrder = [...done, ...waiting, next.id];
  for (const id of order) {
    if (!newOrder.includes(id)) newOrder.push(id);
  }
  return { ...chama, payoutOrder: newOrder };
}

export function swapPayoutOrder(chama: Chama, aId: string, bId: string): Chama {
  const order = membersInPayoutOrder(chama).map((m) => m.id);
  const i = order.indexOf(aId);
  const j = order.indexOf(bId);
  if (i < 0 || j < 0) return chama;
  const next = [...order];
  [next[i], next[j]] = [next[j], next[i]];
  return { ...chama, payoutOrder: next };
}

/** Not fully confirmed for this cycle (claims still count as unpaid for pot). */
export function unpaidMembers(chama: Chama): Member[] {
  return activeMembers(chama).filter(
    (m) => toCents(memberPaidInCycle(chama, m.id, chama.currentCycle)) < toCents(chama.contributionAmount),
  );
}

/** Normalize KE-style phones to international digits for wa.me */
export function normalizePhoneForWhatsApp(phone: string): string | null {
  let digits = phone.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('0') && digits.length >= 9) {
    digits = `254${digits.slice(1)}`;
  } else if (digits.startsWith('7') && digits.length === 9) {
    digits = `254${digits}`;
  } else if (digits.startsWith('1') && digits.length === 9) {
    digits = `254${digits}`;
  }
  return digits;
}

export function paymentReminderMessage(chama: Chama, memberName: string): string {
  const amount = money(chama.contributionAmount, chama.currency);
  const tillLine = chama.mpesaTill
    ? `\nLipa na M-Pesa Till: *${chama.mpesaTill}*`
    : '\n(Pay via cash / M-Pesa as agreed)';
  return (
    `Habari ${memberName} 👋\n\n` +
    `Reminder from *${chama.name}*:\n` +
    `Please pay *${amount}* for *Cycle ${chama.currentCycle}*.` +
    `${tillLine}\n\n` +
    `After paying, send your M-Pesa code so the treasurer can confirm.\n\n` +
    `Asante! — via ChamaFlow`
  );
}

export function groupReminderMessage(chama: Chama, unpaid: Member[]): string {
  const amount = money(chama.contributionAmount, chama.currency);
  const names = unpaid.map((m) => `• ${m.name}`).join('\n');
  const tillLine = chama.mpesaTill ? `\nTill: *${chama.mpesaTill}*` : '';
  return (
    `*${chama.name}* — Cycle ${chama.currentCycle}\n\n` +
    `Pending contribution (*${amount}*):` +
    `\n${names || '• (none)'}` +
    `${tillLine}\n\n` +
    `Please pay and share your M-Pesa code. Asante 🙏`
  );
}

export function claimFollowUpMessage(chama: Chama, memberName: string, mpesaCode: string): string {
  return (
    `Habari ${memberName},\n\n` +
    `We received your claim for *${chama.name}* Cycle ${chama.currentCycle}` +
    (mpesaCode ? ` (code *${mpesaCode}*).` : '.') +
    `\nTreasurer is verifying — you'll see *Paid* on the cycle board once confirmed.\n\nAsante!`
  );
}

export function whatsappUrl(phone: string | null | undefined, message: string): string {
  const text = encodeURIComponent(message);
  if (phone) {
    const n = normalizePhoneForWhatsApp(phone);
    if (n) return `https://wa.me/${n}?text=${text}`;
  }
  return `https://wa.me/?text=${text}`;
}

// ─── Public cycle board (URL-encoded snapshot, no backend) ───

export function buildPublicBoard(chama: Chama): PublicBoardSnapshot {
  const next = nextPayoutMember(chama);
  const ordered = membersInPayoutOrder(chama);
  const orderIds = ordered.map((m) => m.id);
  const rest = activeMembers(chama).filter((m) => !orderIds.includes(m.id));
  const all = [...ordered, ...rest];
  const cal = buildPayoutCalendar(chama, 4);

  return {
    v: 1,
    name: chama.name,
    cycle: chama.currentCycle,
    amount: chama.contributionAmount,
    currency: chama.currency,
    till: chama.mpesaTill || '',
    nextName: next?.name ?? null,
    nextOrder: next ? orderIds.indexOf(next.id) + 1 : null,
    upcoming: cal.map((s) => ({
      name: s.memberName,
      date: s.expectedDate,
      isNext: s.status === 'next',
    })),
    // Never put the share code in a public link: for unprotected groups it is the write credential.
    liveCode: null,
    members: all.map((m) => {
      const paid = memberPaidInCycle(chama, m.id, chama.currentCycle);
      const status = memberCycleStatus(chama, m.id);
      const order = orderIds.indexOf(m.id);
      return {
        name: m.name,
        paid,
        status,
        order: order >= 0 ? order + 1 : 0,
        isNext: next?.id === m.id,
      };
    }),
    updatedAt: new Date().toISOString(),
  };
}

export function encodeBoard(snapshot: PublicBoardSnapshot): string {
  const json = JSON.stringify(snapshot);
  const b64 = btoa(unescape(encodeURIComponent(json)));
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeBoard(token: string): PublicBoardSnapshot | null {
  try {
    let b64 = token.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const json = decodeURIComponent(escape(atob(b64)));
    const data = JSON.parse(json) as PublicBoardSnapshot;
    if (!data || data.v !== 1 || !data.name || !Array.isArray(data.members)) return null;
    return data;
  } catch {
    return null;
  }
}

export function publicBoardUrl(snapshot: PublicBoardSnapshot, origin = window.location.origin): string {
  const token = encodeBoard(snapshot);
  return `${origin}${window.location.pathname}#/board/${token}`;
}

export function parseHashRoute():
  | { type: 'app' }
  | { type: 'board'; token: string }
  | { type: 'live'; code: string }
  | { type: 'safeBoard'; token: string }
  | { type: 'join'; token: string } {
  const h = window.location.hash.replace(/^#/, '');
  const safe = h.match(/^\/?b\/([0-9a-f]{32})$/);
  if (safe?.[1]) return { type: 'safeBoard', token: safe[1] };
  const join = h.match(/^\/?join\/([0-9a-f]{64})$/);
  if (join?.[1]) return { type: 'join', token: join[1] };
  const live = h.match(/^\/?live\/([A-Za-z0-9]+)$/);
  if (live?.[1]) return { type: 'live', code: live[1].toUpperCase() };
  const m = h.match(/^\/?board\/(.+)$/);
  if (m?.[1]) return { type: 'board', token: decodeURIComponent(m[1]) };
  return { type: 'app' };
}

export function emptyChamaDefaults(name: string): Omit<Chama, 'id' | 'createdAt'> {
  return {
    name: name.trim(),
    description: '',
    contributionAmount: 1000,
    currency: 'KES',
    cycleDay: 1,
    cycleFrequency: 'weekly',
    nextMeetingDate: today(),
    currentCycle: 1,
    mpesaTill: '',
    mpesaPaybill: '',
    mpesaAccountRef: '',
    paymentPartner: 'manual',
    mode: 'hybrid',
    adminName: '',
    adminPhone: '',
    members: [],
    contributions: [],
    payouts: [],
    fines: [],
    loans: [],
    loanRepayments: [],
    payoutOrder: [],
    cloudShareCode: null,
    cloudSyncedAt: null,
    cloudRev: 0,
    auditLog: [],
  };
}
