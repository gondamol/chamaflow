import { useEffect, useMemo, useState } from 'react';
import {
  Users,
  Plus,
  Wallet,
  ArrowDownCircle,
  ArrowUpCircle,
  Home,
  FileText,
  Share2,
  MessageCircle,
  Check,
  ChevronUp,
  ChevronDown,
  SkipForward,
  Link2,
  AlertCircle,
  ShieldCheck,
  X,
  Calendar,
  Smartphone,
  BookOpen,
  Sparkles,
  HandCoins,
  Landmark,
  Cloud,
  BookOpenCheck,
  History,
  UserMinus,
  Pencil,
} from 'lucide-react';
import type { Chama, CycleFrequency, PublicBoardSnapshot } from './types';
import type { Session } from '@supabase/supabase-js';
import {
  load,
  save,
  uid,
  today,
  money,
  migrateState,
  activeMembers,
  memberPaidInCycle,
  memberClaimedInCycle,
  memberCycleStatus,
  potTotal,
  nextPayoutMember,
  unpaidMembers,
  pendingClaims,
  paymentReminderMessage,
  groupReminderMessage,
  claimFollowUpMessage,
  whatsappUrl,
  buildPublicBoard,
  publicBoardUrl,
  parseHashRoute,
  decodeBoard,
  membersInPayoutOrder,
  hasReceivedThisRound,
  buildPayoutCalendar,
  receivedThisRoundSlots,
  formatMeetingDate,
  frequencyLabel,
  treasurerCtaUrl,
  emptyChamaDefaults,
} from './lib';
import { accessToken, getPublicBoard, pullChamaFromCloud } from './cloud';
import { InviteBanner, MyCloudGroups, ServerHistory } from './AccountPanel';
import { PENDING_INVITE_KEY, useSession } from './session';
import { canRecord, explainRefusal, isReadOnly, ROLE_LABEL, SECRETARY_LOCKED_SETTINGS } from './roles';
import { requestStkPush } from './mpesa';
import { loanSummary } from './loans';
import { CloudSyncPanel, LoansView, PartnersView } from './panels';
import { parseAmountInput } from './money';
import { appendAudit, DEFAULT_ACTOR } from './audit';
import {
  type LedgerResult,
  addMember,
  advanceCycle,
  changeOrder,
  confirmClaim,
  memberLeaves,
  recordContribution,
  recordFine,
  recordPayout,
  rejectContributionClaim,
  updateMember,
  updateSettings,
} from './ledger';
import { type Apply, BackupCard, Field, HistoryView, JournalView, StatementsView } from './LedgerViews';

type View =
  | 'home'
  | 'chama'
  | 'members'
  | 'contribute'
  | 'payout'
  | 'statement'
  | 'ledger'
  | 'history'
  | 'loans'
  | 'partners';

export default function App() {
  const [route, setRoute] = useState(parseHashRoute);

  useEffect(() => {
    const onHash = () => setRoute(parseHashRoute());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  if (route.type === 'board') {
    return <PublicBoardPage token={route.token} />;
  }
  if (route.type === 'live') {
    return <LiveBoardPage code={route.code} />;
  }
  if (route.type === 'safeBoard') {
    return <SafeBoardPage token={route.token} />;
  }
  if (route.type === 'join') {
    // Keep the invite through the sign-in round trip, then continue in the app.
    try {
      sessionStorage.setItem(PENDING_INVITE_KEY, route.token);
    } catch {
      /* */
    }
    window.location.replace(`${window.location.pathname}#/`);
    return null;
  }
  return <TreasurerApp />;
}

function SafeBoardPage({ token }: { token: string }) {
  const [board, setBoard] = useState<PublicBoardSnapshot | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    void getPublicBoard(token).then((r) => {
      if (cancelled) return;
      if (r.ok) setBoard(r.board);
      else setError(r.error);
    });
    return () => {
      cancelled = true;
    };
  }, [token]);
  if (!board) {
    return (
      <div className="shell board-shell">
        <div className="card empty" role="status">
          {error ? (
            <>
              <h2>Board unavailable</h2>
              <p className="muted">{error}</p>
            </>
          ) : (
            'Loading board…'
          )}
        </div>
      </div>
    );
  }
  return <PublicBoardView board={board} live />;
}

function LiveBoardPage({ code }: { code: string }) {
  const [board, setBoard] = useState<PublicBoardSnapshot | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      const res = await pullChamaFromCloud(code);
      if (cancelled) return;
      setLoading(false);
      if (!res.ok) {
        setError(res.error);
        setBoard(null);
        return;
      }
      setBoard(buildPublicBoard(res.chama));
      setError('');
    })();
    return () => {
      cancelled = true;
    };
  }, [code]);

  if (loading) {
    return (
      <div className="shell board-shell">
        <div className="card empty">Loading live board…</div>
      </div>
    );
  }
  if (error || !board) {
    return (
      <div className="shell board-shell">
        <div className="card empty">
          <h2>Live board unavailable</h2>
          <p className="muted">{error || 'Unknown error'}</p>
          <a className="btn btn-primary" href="#/">
            Open ChamaFlow
          </a>
        </div>
      </div>
    );
  }
  return <PublicBoardView board={board} live />;
}

/* ═══════════════════════════════════════════════════════════
   Public cycle board — read-only share link for members
   ═══════════════════════════════════════════════════════════ */

function PublicBoardPage({ token }: { token: string }) {
  const board = useMemo(() => decodeBoard(token), [token]);

  if (!board) {
    return (
      <div className="shell board-shell">
        <header className="topbar">
          <div className="brand">
            <span className="mark">C</span>
            ChamaFlow
          </div>
        </header>
        <div className="card empty">
          <h2>Link invalid or expired</h2>
          <p className="muted">Ask your treasurer to share a fresh cycle board link.</p>
          <a className="btn btn-primary" href="#/">
            Open ChamaFlow
          </a>
        </div>
      </div>
    );
  }

  return <PublicBoardView board={board} />;
}

function statusBadgeClass(status: string) {
  if (status === 'paid') return 'badge-ok';
  if (status === 'claimed') return 'badge-claim';
  return 'badge-warn';
}

function statusLabel(status: string) {
  if (status === 'paid') return 'Paid ✓';
  if (status === 'claimed') return 'Claims paid';
  return 'Pending';
}

function PublicBoardView({ board, live }: { board: PublicBoardSnapshot; live?: boolean }) {
  const paidCount = board.members.filter((m) => m.status === 'paid').length;
  const claimedCount = board.members.filter((m) => m.status === 'claimed').length;
  const pending = board.members.filter((m) => m.status === 'pending');
  const updated = new Date(board.updatedAt);
  const updatedLabel = Number.isNaN(updated.getTime())
    ? board.updatedAt
    : updated.toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });

  const statusRank = (s: string) => (s === 'pending' ? 0 : s === 'claimed' ? 1 : 2);

  return (
    <div className="shell board-shell">
      <header className="topbar">
        <div className="brand">
          <span className="mark">C</span>
          ChamaFlow
        </div>
        <span className="badge">{live ? 'Live cloud board · read only' : 'Public board · read only'}</span>
      </header>

      <section className="card board-hero">
        <p className="board-kicker">{live ? 'Live cycle board' : 'Cycle trust board'}</p>
        <h1 style={{ fontSize: '1.55rem' }}>{board.name}</h1>
        <p className="muted" style={{ marginBottom: 0 }}>
          Cycle <strong>{board.cycle}</strong> · Contribution{' '}
          <strong>{money(board.amount, board.currency)}</strong>
          {board.till ? (
            <>
              {' '}
              · Till <strong className="till-pill">{board.till}</strong>
            </>
          ) : null}
        </p>
        <div className="grid-3" style={{ marginTop: '0.9rem' }}>
          <div className="stat">
            <div className="stat-label">Paid (confirmed)</div>
            <div className="stat-value">
              {paidCount}/{board.members.length}
            </div>
          </div>
          <div className="stat stat-next">
            <div className="stat-label">Next payout</div>
            <div className="stat-value" style={{ fontSize: '1.05rem' }}>
              {board.nextName || '—'}
              {board.nextOrder ? (
                <span className="muted" style={{ fontWeight: 600, fontSize: '0.85rem' }}>
                  {' '}
                  (#{board.nextOrder})
                </span>
              ) : null}
            </div>
          </div>
          <div className="stat">
            <div className="stat-label">Pending / claims</div>
            <div className="stat-value" style={{ fontSize: '1.05rem' }}>
              {pending.length}
              {claimedCount > 0 ? (
                <span className="muted" style={{ fontWeight: 600, fontSize: '0.85rem' }}>
                  {' '}
                  · {claimedCount} claim{claimedCount === 1 ? '' : 's'}
                </span>
              ) : null}
            </div>
          </div>
        </div>
        {board.till ? (
          <p className="pay-hint">
            Lipa na M-Pesa → Buy Goods / Paybill as agreed → Till <strong>{board.till}</strong> ·{' '}
            {money(board.amount, board.currency)}. Send your M-Pesa code to the treasurer.
          </p>
        ) : (
          <p className="pay-hint">Pay cash or M-Pesa as agreed. Treasurer confirms with M-Pesa code.</p>
        )}
        <p className="muted" style={{ fontSize: '0.8rem', marginBottom: 0 }}>
          Updated {updatedLabel} · Soft ledger (no bank wallet required)
        </p>
      </section>

      <section className="card">
        <h2 style={{ fontSize: '1.1rem' }}>Who has paid?</h2>
        <p className="muted">
          Paid = treasurer confirmed. Claims paid = member says they paid, awaiting check. No notebook fights.
        </p>
        <ul className="board-list">
          {[...board.members]
            .sort((a, b) => {
              if (a.isNext !== b.isNext) return a.isNext ? -1 : 1;
              if (a.status !== b.status) return statusRank(a.status) - statusRank(b.status);
              return (a.order || 99) - (b.order || 99);
            })
            .map((m) => (
              <li
                key={`${m.name}-${m.order}`}
                className={`board-row is-${m.status} ${m.isNext ? 'is-next' : ''}`}
              >
                <div className="board-row-main">
                  <span className="board-order">{m.order || '—'}</span>
                  <div>
                    <div className="board-name">
                      {m.name}
                      {m.isNext ? <span className="badge badge-next">Next payout</span> : null}
                    </div>
                    <div className="muted" style={{ fontSize: '0.85rem' }}>
                      {money(m.paid, board.currency)} of {money(board.amount, board.currency)}
                      {m.status === 'claimed' ? ' · awaiting confirm' : ''}
                    </div>
                  </div>
                </div>
                <span className={`badge ${statusBadgeClass(m.status)}`}>{statusLabel(m.status)}</span>
              </li>
            ))}
        </ul>
      </section>

      {board.upcoming && board.upcoming.length > 0 ? (
        <section className="card">
          <h2 style={{ fontSize: '1.1rem' }}>
            <Calendar size={18} style={{ verticalAlign: 'middle' }} /> Upcoming payouts
          </h2>
          <p className="muted">Merry-go-round schedule from the treasurer&apos;s calendar.</p>
          <ul className="cal-list">
            {board.upcoming.map((u, i) => (
              <li key={`${u.name}-${u.date}-${i}`} className={`cal-row ${u.isNext ? 'is-next' : ''}`}>
                <div>
                  <strong>{u.name}</strong>
                  {u.isNext ? <span className="badge badge-next">Next</span> : null}
                </div>
                <span className="muted">{formatMeetingDate(u.date)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <p className="board-footer muted">
        Powered by ChamaFlow — WhatsApp-native group trust. Not a bank.
      </p>
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════
   Treasurer app (local soft ledger)
   ═══════════════════════════════════════════════════════════ */

function TreasurerApp() {
  const [state, setState] = useState(() => load());
  const [view, setView] = useState<View>('home');
  const [flash, setFlashRaw] = useState('');
  const [error, setError] = useState('');
  const setFlash = (msg: string) => {
    setError('');
    setFlashRaw(msg);
  };

  useEffect(() => {
    save(state);
  }, [state]);

  useEffect(() => {
    // Ask the browser not to evict this origin's storage under pressure: the ledger lives there.
    void navigator.storage?.persist?.().catch(() => undefined);
  }, []);

  const chama = state.chamas.find((c) => c.id === state.activeChamaId) || state.chamas[0];
  const session = useSession();
  const role = chama?.cloudRole;
  const readOnly = isReadOnly(role);
  // Signed-in identity is recorded server-side; locally prefer the account name.
  const actor = state.actorName?.trim() || session?.user?.email || DEFAULT_ACTOR;
  const [pendingInvite, setPendingInvite] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem(PENDING_INVITE_KEY);
    } catch {
      return null;
    }
  });
  const clearInvite = () => {
    try {
      sessionStorage.removeItem(PENDING_INVITE_KEY);
    } catch {
      /* */
    }
    setPendingInvite(null);
  };

  const openChama = (id: string) => {
    setState((s) => ({ ...s, activeChamaId: id }));
    setView('chama');
  };

  const updateChama = (id: string, fn: (c: Chama) => Chama) => {
    setState((s) => ({
      ...s,
      chamas: s.chamas.map((c) => (c.id === id ? fn(c) : c)),
    }));
  };

  /**
   * Run an audited ledger operation on the active group. Validation runs on the
   * state the user is looking at; the error (if any) is shown and nothing changes.
   */
  const apply: Apply = (fn, okMessage) => {
    if (!chama) return false;
    const res: LedgerResult = fn(chama, actor);
    if (!res.error && role) {
      // Mirror of the database role rules (the database enforces them again on push).
      for (const e of res.chama.auditLog.slice(chama.auditLog.length)) {
        const lockedSetting =
          role === 'secretary' && e.action === 'settings.update' && Object.keys(e.data || {}).some((k) => SECRETARY_LOCKED_SETTINGS.includes(k));
        if (!canRecord(role, e.action) || lockedSetting) {
          res.error = lockedSetting ? 'Only the treasurer or chair can change the contribution amount or payment details.' : explainRefusal(role, e.action);
          break;
        }
      }
    }
    if (res.error) {
      setFlashRaw('');
      setError(res.error);
      return false;
    }
    updateChama(chama.id, (c) => (c === chama ? res.chama : fn(c, actor).chama));
    if (okMessage) setFlash(okMessage);
    else setError('');
    return true;
  };

  const createChama = () => {
    const name = prompt('Chama name', 'New Chama');
    if (!name?.trim()) return;
    const c: Chama = appendAudit(
      {
        id: uid('ch'),
        ...emptyChamaDefaults(name),
        createdAt: new Date().toISOString(),
      },
      { actor, action: 'chama.create', summary: `Created group ${name.trim()}` },
    );
    setState((s) => ({ ...s, chamas: [c, ...s.chamas], activeChamaId: c.id }));
    setView('chama');
  };

  const restoreChamas = (restored: Chama[]) => {
    setState((s) => ({ ...s, chamas: [...restored, ...s.chamas], activeChamaId: restored[0]?.id ?? s.activeChamaId }));
  };

  const importCloudChama = (pulled: Chama) => {
    const meta = { cloudRole: pulled.cloudRole, cloudMemberRef: pulled.cloudMemberRef, cloudBoardToken: pulled.cloudBoardToken };
    const remote = { ...migrateState({ chamas: [pulled], activeChamaId: null }).chamas[0]!, ...meta };
    const c: Chama = { ...remote, id: remote.id || uid('ch') };
    setState((s) => {
      const exists = s.chamas.find(
        (x) => x.cloudShareCode && x.cloudShareCode === c.cloudShareCode,
      );
      if (exists) {
        return {
          ...s,
          chamas: s.chamas.map((x) => (x.id === exists.id ? { ...c, id: exists.id } : x)),
          activeChamaId: exists.id,
        };
      }
      return { ...s, chamas: [c, ...s.chamas], activeChamaId: c.id };
    });
    setView('chama');
  };

  return (
    <div className="shell">
      <header className="topbar">
        <button type="button" className="brand" onClick={() => setView('home')}>
          <span className="mark">C</span>
          ChamaFlow
        </button>
        <nav className="nav">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('home')}>
            <Home size={14} /> Groups
          </button>
          {chama && (
            <>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('chama')}>
                Dashboard
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('members')}>
                <Users size={14} /> Members
              </button>
              {!readOnly ? (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('contribute')}>
                  <ArrowDownCircle size={14} /> Contribute
                </button>
              ) : null}
              {!readOnly && role !== 'secretary' ? (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('payout')}>
                  <ArrowUpCircle size={14} /> Payout
                </button>
              ) : null}
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('statement')}>
                <FileText size={14} /> Statements
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('ledger')}>
                <BookOpenCheck size={14} /> Ledger
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('history')}>
                <History size={14} /> History
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('loans')}>
                <HandCoins size={14} /> Loans
              </button>
              {!readOnly ? (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('partners')}>
                  <Landmark size={14} /> Pay
                </button>
              ) : null}
            </>
          )}
          <button type="button" className="btn btn-primary btn-sm" onClick={createChama}>
            <Plus size={14} /> New chama
          </button>
        </nav>
      </header>

      {pendingInvite ? (
        <InviteBanner token={pendingInvite} session={session} onImport={importCloudChama} onDone={clearInvite} setFlash={setFlash} />
      ) : null}
      {view !== 'home' && chama && role ? (
        <p className="muted" style={{ margin: '0 0 0.5rem' }}>
          {chama.name}: you are <strong>{ROLE_LABEL[role]}</strong>
          {readOnly ? '. You can see the ledger, history and your statement, but not change them.' : '.'}
        </p>
      ) : null}
      <div aria-live="polite" role="status">
        {flash && (
          <div className="card flash-ok">
            {flash}
            <button type="button" className="btn btn-sm btn-secondary" style={{ marginLeft: 8 }} onClick={() => setFlash('')}>
              OK
            </button>
          </div>
        )}
      </div>
      <div aria-live="assertive" role="alert">
        {error && (
          <div className="card flash-error">
            {error}
            <button type="button" className="btn btn-sm btn-secondary" style={{ marginLeft: 8 }} onClick={() => setError('')}>
              OK
            </button>
          </div>
        )}
      </div>

      {view === 'home' && (
        <HomeView
          chamas={state.chamas}
          onOpen={openChama}
          onCreate={createChama}
          onJoinCloud={importCloudChama}
          setFlash={setFlash}
        />
      )}
      {view === 'home' && (
        <MyCloudGroups
          session={session}
          localCodes={new Set(state.chamas.map((c) => c.cloudShareCode || '').filter(Boolean))}
          onImport={importCloudChama}
          setFlash={setFlash}
        />
      )}
      {view === 'home' && (
        <BackupCard
          state={state}
          onRestore={restoreChamas}
          actorName={state.actorName || ''}
          setActorName={(name) => setState((s) => ({ ...s, actorName: name }))}
          setFlash={setFlash}
        />
      )}
      {view !== 'home' && chama && (
        <>
          {view === 'chama' && (
            <ChamaDash
              chama={chama}
              session={session}
              onUpdate={updateChama}
              apply={apply}
              setFlash={setFlash}
              onImportChama={importCloudChama}
            />
          )}
          {view === 'members' && <MembersView chama={chama} apply={apply} />}
          {view === 'contribute' && (
            <ContributeView
              chama={chama}
              apply={apply}
              onDone={(kind) => {
                setFlash(
                  kind === 'claim'
                    ? 'Claim logged — confirm when you verify the M-Pesa code.'
                    : 'Payment confirmed and added to pot.',
                );
                setView('chama');
              }}
            />
          )}
          {view === 'payout' && (
            <PayoutView
              chama={chama}
              apply={apply}
              onDone={() => {
                setFlash('Payout recorded.');
                setView('chama');
              }}
            />
          )}
          {view === 'statement' && <StatementsView chama={chama} initialMemberId={chama.cloudMemberRef || undefined} />}
          {view === 'ledger' && <JournalView chama={chama} apply={apply} canEdit={!role || role === 'chair' || role === 'treasurer'} />}
          {view === 'history' && (
            <>
              <HistoryView chama={chama} />
              <ServerHistory chama={chama} setFlash={setFlash} />
            </>
          )}
          {view === 'loans' && <LoansView chama={chama} apply={apply} />}
          {view === 'partners' && <PartnersView chama={chama} apply={apply} setFlash={setFlash} />}
        </>
      )}
    </div>
  );
}

function HomeView({
  chamas,
  onOpen,
  onCreate,
  onJoinCloud,
  setFlash,
}: {
  chamas: Chama[];
  onOpen: (id: string) => void;
  onCreate: () => void;
  onJoinCloud: (c: Chama) => void;
  setFlash: (s: string) => void;
}) {
  const [joinCode, setJoinCode] = useState('');
  const [joining, setJoining] = useState(false);

  const scrollToGroups = () => {
    document.getElementById('your-groups')?.scrollIntoView({ behavior: 'smooth' });
  };

  const joinCloud = async () => {
    if (!joinCode.trim()) return;
    setJoining(true);
    const res = await pullChamaFromCloud(joinCode);
    setJoining(false);
    if (!res.ok) {
      setFlash(res.error);
      return;
    }
    onJoinCloud(res.chama);
    setFlash(`Joined ${res.chama.name}`);
  };

  return (
    <div className="landing">
      <section className="hero card hero-landing">
        <p className="board-kicker">For Kenyan &amp; African chamas</p>
        <h1>Banks digitize money. We digitize the meeting.</h1>
        <p className="hero-lead">
          WhatsApp-native group trust for merry-go-rounds and table banking. Soft ledger first — no KYC,
          no bank wallet required.
        </p>
        <p className="hero-swahili">
          <em>Rekodi za chama bila daftari. Board ya cycle + vikumbusho vya WhatsApp.</em>
        </p>
        <div className="toolbar" style={{ marginBottom: 0 }}>
          <button type="button" className="btn btn-primary" onClick={onCreate}>
            <Plus size={16} /> Create chama — 60 seconds
          </button>
          <a className="btn btn-secondary" href={treasurerCtaUrl('en')} target="_blank" rel="noreferrer">
            <MessageCircle size={16} /> WhatsApp us
          </a>
          {chamas.length > 0 ? (
            <button type="button" className="btn btn-secondary" onClick={scrollToGroups}>
              Your groups
            </button>
          ) : null}
        </div>
      </section>

      <section className="grid-3 feature-grid">
        <div className="card feature-card">
          <Share2 size={22} className="feature-icon" />
          <h3>Public cycle board</h3>
          <p className="muted">Share a link: who paid, who claims, who&apos;s next, Till. Kills notebook fights.</p>
        </div>
        <div className="card feature-card">
          <MessageCircle size={22} className="feature-icon" />
          <h3>WhatsApp reminders</h3>
          <p className="muted">One-tap nudge with amount + Till. Chat stays on WhatsApp — we don&apos;t rebuild it.</p>
        </div>
        <div className="card feature-card">
          <Calendar size={22} className="feature-icon" />
          <h3>Merry-go-round calendar</h3>
          <p className="muted">Order, next highlighted, skip/swap, and who gets paid on which meeting date.</p>
        </div>
        <div className="card feature-card">
          <ShieldCheck size={22} className="feature-icon" />
          <h3>Payment confirm</h3>
          <p className="muted">M-Pesa code + “Nililipa” claims. Only confirmed money enters the pot.</p>
        </div>
        <div className="card feature-card">
          <BookOpen size={22} className="feature-icon" />
          <h3>Meeting statements</h3>
          <p className="muted">PDF for the next meeting. Soft ledger truth without a bank app.</p>
        </div>
        <div className="card feature-card">
          <Smartphone size={22} className="feature-icon" />
          <h3>Phone-first</h3>
          <p className="muted">Built for mid-range phones. KES. Clear English — Swahili where it helps.</p>
        </div>
      </section>

      <section className="card vs-card">
        <h2 style={{ fontSize: '1.15rem' }}>Not a mini-bank app</h2>
        <div className="vs-grid">
          <div>
            <div className="stat-label">Bank chama apps</div>
            <ul className="vs-list">
              <li>KYC + selfie first</li>
              <li>Wallet / custody first</li>
              <li>Best for formalising</li>
            </ul>
          </div>
          <div>
            <div className="stat-label">ChamaFlow</div>
            <ul className="vs-list vs-list-us">
              <li>Group + rules in 60s</li>
              <li>M-Pesa / cash soft ledger</li>
              <li>Informal WhatsApp groups</li>
            </ul>
          </div>
        </div>
      </section>

      <section className="card" id="pricing">
        <h2 style={{ fontSize: '1.15rem' }}>
          <Sparkles size={18} style={{ verticalAlign: 'middle' }} /> Pricing
        </h2>
        <p className="muted">Free for informal groups. Pro when you grow — not a tax on trust.</p>
        <div className="grid-2 pricing-grid">
          <div className="price-tier">
            <h3>Free</h3>
            <p className="price-amount">KSh 0</p>
            <ul className="price-features">
              <li>Soft ledger + public board</li>
              <li>Merry-go-round + loans (basic)</li>
              <li>WhatsApp + claims</li>
              <li>STK demo mode</li>
              <li>Local device (cloud optional)</li>
            </ul>
            <button type="button" className="btn btn-primary" onClick={onCreate}>
              Start free
            </button>
          </div>
          <div className="price-tier price-tier-pro">
            <h3>Pro</h3>
            <p className="price-amount">
              KSh 299–499<span className="muted">/group/mo</span>
            </p>
            <ul className="price-features">
              <li>Multi-admin cloud sync</li>
              <li>Table banking loans</li>
              <li>M-Pesa STK when configured</li>
              <li>Long history + bulk tools</li>
              <li>Setup training available</li>
            </ul>
            <a className="btn btn-secondary" href={treasurerCtaUrl('en')} target="_blank" rel="noreferrer">
              <MessageCircle size={16} /> Ask on WhatsApp
            </a>
          </div>
        </div>
        <p className="muted" style={{ marginBottom: 0, marginTop: '0.75rem', fontSize: '0.88rem' }}>
          Setup / treasurer training: cash fee (like a short workshop) — ask on WhatsApp.
        </p>
      </section>

      <section className="card cta-swahili">
        <h2 style={{ fontSize: '1.1rem' }}>Kwa mweka hazina (treasurers)</h2>
        <p className="muted">
          Anza bure. Share link ya cycle board kwenye WhatsApp group. Hakuna ID selfie.
        </p>
        <div className="toolbar" style={{ marginBottom: 0 }}>
          <button type="button" className="btn btn-primary" onClick={onCreate}>
            Unda chama
          </button>
          <a className="btn btn-secondary" href={treasurerCtaUrl('sw')} target="_blank" rel="noreferrer">
            <MessageCircle size={16} /> WhatsApp (Kiswahili)
          </a>
        </div>
      </section>

      <section className="card">
        <h3 style={{ margin: 0 }}>
          <Cloud size={18} style={{ verticalAlign: 'middle' }} /> Join chama on this phone
        </h3>
        <p className="muted">Secretary / co-admin: enter the cloud share code from the treasurer.</p>
        <div className="join-row">
          <div className="field" style={{ marginBottom: 0, flex: 1 }}>
            <label>Share code</label>
            <input
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
              placeholder="e.g. AB3K7M2P"
              maxLength={12}
            />
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ alignSelf: 'flex-end' }}
            disabled={joining || !joinCode.trim()}
            onClick={joinCloud}
          >
            {joining ? 'Joining…' : 'Join group'}
          </button>
        </div>
      </section>

      <h2 id="your-groups" style={{ margin: '1.25rem 0 0.6rem' }}>
        Your groups
      </h2>
      {chamas.length === 0 ? (
        <div className="empty card">No chamas yet. Create your first group in under a minute.</div>
      ) : (
        chamas.map((c) => (
          <button
            key={c.id}
            type="button"
            className="card"
            style={{ width: '100%', textAlign: 'left', cursor: 'pointer' }}
            onClick={() => onOpen(c.id)}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div>
                <h3 style={{ margin: 0 }}>{c.name}</h3>
                <p className="muted" style={{ margin: '0.25rem 0 0' }}>
                  {c.members.length} members · Cycle {c.currentCycle} ·{' '}
                  {frequencyLabel(c.cycleFrequency || 'weekly')} · Pot {money(potTotal(c), c.currency)}
                </p>
              </div>
              <span className="badge">Open</span>
            </div>
          </button>
        ))
      )}
    </div>
  );
}

function ChamaDash({
  chama,
  session,
  onUpdate,
  apply,
  setFlash,
  onImportChama,
}: {
  chama: Chama;
  session: Session | null;
  onUpdate: (id: string, fn: (c: Chama) => Chama) => void;
  apply: Apply;
  setFlash: (s: string) => void;
  onImportChama: (c: Chama) => void;
}) {
  const pot = potTotal(chama);
  const next = nextPayoutMember(chama);
  const loans = loanSummary(chama);
  const members = activeMembers(chama);
  const paidCount = members.filter((m) => memberCycleStatus(chama, m.id) === 'paid').length;
  const unpaid = unpaidMembers(chama);
  const [copied, setCopied] = useState(false);

  const nextCycle = () => {
    const open = unpaid.length;
    if (
      !confirm(
        `Start cycle ${chama.currentCycle + 1}?` +
          (open ? `\n\n${open} member(s) have not been confirmed for cycle ${chama.currentCycle}. Their unpaid amounts stay visible on their statements.` : ''),
      )
    )
      return;
    apply(advanceCycle, `Cycle ${chama.currentCycle + 1} started. Share a fresh board link with members.`);
  };

  const shareBoard = async () => {
    const url = publicBoardUrl(buildPublicBoard(chama));
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setFlash('Cycle board link copied — paste into WhatsApp group.');
      setTimeout(() => setCopied(false), 2500);
    } catch {
      prompt('Copy this cycle board link:', url);
    }
  };

  const openShareBoard = () => {
    const url = publicBoardUrl(buildPublicBoard(chama));
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  return (
    <div>
      <div className="card">
        <h1 style={{ fontSize: '1.5rem' }}>{chama.name}</h1>
        <p className="muted">
          Target contribution: <strong>{money(chama.contributionAmount, chama.currency)}</strong> · Cycle{' '}
          <strong>{chama.currentCycle}</strong>
          {chama.mpesaTill ? ` · Till ${chama.mpesaTill}` : ''}
        </p>
        <div className="grid-3" style={{ marginTop: '0.75rem' }}>
          <div className="stat">
            <div className="stat-label">Pot balance</div>
            <div className="stat-value">{money(pot, chama.currency)}</div>
          </div>
          <div className="stat">
            <div className="stat-label">Paid this cycle</div>
            <div className="stat-value">
              {paidCount}/{members.length}
            </div>
          </div>
          <div className="stat stat-next">
            <div className="stat-label">Next payout</div>
            <div className="stat-value" style={{ fontSize: '1.05rem' }}>{next?.name || '—'}</div>
          </div>
        </div>
        {pot < 0 ? (
          <p className="claim-hint" role="alert">
            The pot is short by {money(-pot, chama.currency)}: a correction removed money that had already been paid out
            or lent. Agree at the meeting how it will be recovered, then record it as a contribution or fine.
          </p>
        ) : null}
        {loans.activeCount > 0 || loans.outstanding > 0 ? (
          <p className="muted" style={{ margin: '0.65rem 0 0', fontSize: '0.9rem' }}>
            <HandCoins size={14} style={{ verticalAlign: 'middle' }} /> Loans out:{' '}
            <strong>{money(loans.outstanding, chama.currency)}</strong> ({loans.activeCount} active)
            {chama.cloudShareCode ? (
              <>
                {' '}
                · <Cloud size={14} style={{ verticalAlign: 'middle' }} /> synced
              </>
            ) : null}
          </p>
        ) : null}

        <div className="share-strip">
          <div>
            <strong>Public cycle board</strong>
            <p className="muted" style={{ margin: '0.15rem 0 0', fontSize: '0.88rem' }}>
              Members open the link → see paid / pending / next / Till. Kills notebook fights.
            </p>
          </div>
          <div className="toolbar" style={{ marginBottom: 0 }}>
            <button type="button" className="btn btn-primary btn-sm" onClick={shareBoard}>
              {copied ? <Check size={14} /> : <Share2 size={14} />}
              {copied ? 'Copied!' : 'Copy share link'}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={openShareBoard}>
              <Link2 size={14} /> Preview board
            </button>
          </div>
        </div>

        <div className="toolbar" style={{ marginTop: '0.85rem', marginBottom: 0 }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={nextCycle}>
            Advance cycle
          </button>
        </div>
        <GroupSettings chama={chama} apply={apply} />
      </div>

      <MyPaymentCard chama={chama} setFlash={setFlash} />

      <CloudSyncPanel
        chama={chama}
        session={session}
        onUpdate={onUpdate}
        onImportChama={onImportChama}
        setFlash={setFlash}
      />

      <ClaimsQueueCard chama={chama} apply={apply} />

      <MerryGoRoundCard chama={chama} apply={apply} />

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div>
            <h3 style={{ margin: 0 }}>This cycle contributions</h3>
            <p className="muted" style={{ margin: '0.25rem 0 0' }}>
              {unpaid.length === 0
                ? 'Everyone confirmed — ready for payout meeting.'
                : `${unpaid.length} not yet confirmed. Nudge or log a claim.`}
            </p>
          </div>
          {unpaid.length > 0 && (
            <a
              className="btn btn-secondary btn-sm"
              href={whatsappUrl(null, groupReminderMessage(chama, unpaid))}
              target="_blank"
              rel="noreferrer"
            >
              <MessageCircle size={14} /> Bulk remind (WA)
            </a>
          )}
        </div>
        <div className="table-wrap" style={{ border: 'none', marginTop: '0.6rem' }}>
          <table>
            <thead>
              <tr>
                <th>Member</th>
                <th>Confirmed</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {members.map((m) => {
                const paid = memberPaidInCycle(chama, m.id, chama.currentCycle);
                const claimed = memberClaimedInCycle(chama, m.id, chama.currentCycle);
                const status = memberCycleStatus(chama, m.id);
                const isNext = next?.id === m.id;
                return (
                  <tr key={m.id} className={isNext ? 'row-next' : undefined}>
                    <td>
                      {m.name}
                      {isNext ? <span className="badge badge-next">Next</span> : null}
                    </td>
                    <td>
                      {money(paid, chama.currency)}
                      {claimed > 0 ? (
                        <div className="muted" style={{ fontSize: '0.78rem' }}>
                          +{money(claimed, chama.currency)} claimed
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <span className={`badge ${statusBadgeClass(status)}`}>{statusLabel(status)}</span>
                    </td>
                    <td>
                      <div className="toolbar" style={{ marginBottom: 0, gap: 4 }}>
                        {status !== 'paid' ? (
                          <>
                            <a
                              className="btn btn-secondary btn-sm"
                              href={whatsappUrl(m.phone, paymentReminderMessage(chama, m.name))}
                              target="_blank"
                              rel="noreferrer"
                              title={m.phone ? `WhatsApp ${m.phone}` : 'Open WhatsApp'}
                            >
                              <MessageCircle size={14} /> WA
                            </a>
                            {status === 'pending' ? (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                title="Log Nililipa claim"
                                onClick={() => {
                                  const code = prompt(
                                    `${m.name} claims paid — paste M-Pesa code (optional)`,
                                    '',
                                  );
                                  if (code === null) return;
                                  apply(
                                    (ch, actor) =>
                                      recordContribution(
                                        ch,
                                        {
                                          memberId: m.id,
                                          amount: ch.contributionAmount,
                                          mpesaCode: code,
                                          note: 'Member claims paid (Nililipa)',
                                          status: 'claimed',
                                        },
                                        actor,
                                      ),
                                    `Claim logged for ${m.name}. Confirm when you verify the M-Pesa code.`,
                                  );
                                }}
                              >
                                <AlertCircle size={14} /> Claims
                              </button>
                            ) : null}
                          </>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function ClaimsQueueCard({ chama, apply }: { chama: Chama; apply: Apply }) {
  const claims = pendingClaims(chama);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [codeDraft, setCodeDraft] = useState('');

  if (claims.length === 0) return null;

  return (
    <div className="card claims-card">
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div>
          <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
            <AlertCircle size={18} /> Payment claims to verify
          </h3>
          <p className="muted" style={{ margin: '0.25rem 0 0' }}>
            Members said &quot;Nililipa!&quot; — confirm with M-Pesa code or reject. Claims do not enter the pot until
            confirmed.
          </p>
        </div>
        <span className="badge badge-claim">{claims.length} open</span>
      </div>
      <ul className="claims-list">
        {claims.map((c) => {
          const member = chama.members.find((m) => m.id === c.memberId);
          const name = member?.name || 'Member';
          const isEditing = editingId === c.id;
          return (
            <li key={c.id} className="claim-item">
              <div className="claim-main">
                <strong>{name}</strong>
                <span className="muted">
                  {money(c.amount, chama.currency)} · {c.date}
                  {c.mpesaCode ? (
                    <>
                      {' '}
                      · Code <code className="mpesa-code">{c.mpesaCode}</code>
                    </>
                  ) : (
                    ' · no code yet'
                  )}
                </span>
                {c.note ? <div className="muted" style={{ fontSize: '0.85rem' }}>{c.note}</div> : null}
                {isEditing ? (
                  <div className="field" style={{ marginTop: '0.5rem', marginBottom: 0 }}>
                    <label htmlFor={`code-${c.id}`}>M-Pesa code</label>
                    <input
                      id={`code-${c.id}`}
                      value={codeDraft}
                      onChange={(e) => setCodeDraft(e.target.value.toUpperCase())}
                      placeholder="e.g. QH12ABCDE3"
                      autoFocus
                    />
                  </div>
                ) : null}
              </div>
              <div className="claim-actions">
                {isEditing ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => {
                        const ok = apply(
                          (ch, actor) => confirmClaim(ch, c.id, codeDraft || c.mpesaCode, actor),
                          `${name} confirmed — pot updated.`,
                        );
                        if (ok) setEditingId(null);
                      }}
                    >
                      <ShieldCheck size={14} /> Confirm
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setEditingId(null)}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => {
                        setEditingId(c.id);
                        setCodeDraft(c.mpesaCode || '');
                      }}
                    >
                      <ShieldCheck size={14} /> Confirm
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => {
                        const reason = prompt('Reject reason (optional)', 'Could not verify M-Pesa code');
                        if (reason === null) return;
                        apply(
                          (ch, actor) => rejectContributionClaim(ch, c.id, reason || 'Rejected', actor),
                          `Claim for ${name} rejected.`,
                        );
                      }}
                    >
                      <X size={14} /> Reject
                    </button>
                    {member?.phone ? (
                      <a
                        className="btn btn-secondary btn-sm"
                        href={whatsappUrl(
                          member.phone,
                          claimFollowUpMessage(chama, name, c.mpesaCode),
                        )}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <MessageCircle size={14} /> WA
                      </a>
                    ) : null}
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function MerryGoRoundCard({ chama, apply }: { chama: Chama; apply: Apply }) {
  const ordered = membersInPayoutOrder(chama);
  const next = nextPayoutMember(chama);
  const calendar = buildPayoutCalendar(chama, Math.max(ordered.length, 6));
  const receivedSlots = receivedThisRoundSlots(chama);
  const freq = (chama.cycleFrequency || 'weekly') as CycleFrequency;

  if (ordered.length === 0) {
    return (
      <div className="card">
        <h3>Merry-go-round order</h3>
        <p className="muted">Add members first, then set who gets the pot and when.</p>
      </div>
    );
  }

  return (
    <div className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div>
          <h3 style={{ margin: 0 }}>Merry-go-round order</h3>
          <p className="muted" style={{ margin: '0.25rem 0 0' }}>
            Next in line:{' '}
            <strong className="next-name">{next?.name || '—'}</strong>
            {next ? ' · highlighted below' : ''}
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!next}
          onClick={() => {
            if (!next) return;
            if (!confirm(`Skip ${next.name} this turn? They move after others still waiting.`)) return;
            apply((c, actor) => changeOrder(c, { kind: 'skip' }, actor), `${next.name} skipped — next person updated.`);
          }}
        >
          <SkipForward size={14} /> Skip next
        </button>
      </div>

      <ol className="mgr-list">
        {ordered.map((m, i) => {
          const received = hasReceivedThisRound(chama, m.id);
          const isNext = next?.id === m.id;
          return (
            <li key={m.id} className={`mgr-item ${isNext ? 'is-next' : ''} ${received ? 'is-done' : ''}`}>
              <div className="mgr-left">
                <span className="mgr-pos">{i + 1}</span>
                <div>
                  <div className="mgr-name">
                    {m.name}
                    {isNext ? <span className="badge badge-next">NEXT</span> : null}
                    {received && !isNext ? <span className="badge badge-ok">Received</span> : null}
                    {!received && !isNext ? <span className="badge">Waiting</span> : null}
                  </div>
                  <div className="muted" style={{ fontSize: '0.82rem' }}>{m.phone || 'No phone'}</div>
                </div>
              </div>
              <div className="mgr-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm icon-btn"
                  disabled={i === 0}
                  aria-label={`Move ${m.name} up`}
                  onClick={() => apply((c, actor) => changeOrder(c, { kind: 'move', memberId: m.id, dir: -1 }, actor))}
                >
                  <ChevronUp size={16} />
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm icon-btn"
                  disabled={i === ordered.length - 1}
                  aria-label={`Move ${m.name} down`}
                  onClick={() => apply((c, actor) => changeOrder(c, { kind: 'move', memberId: m.id, dir: 1 }, actor))}
                >
                  <ChevronDown size={16} />
                </button>
              </div>
            </li>
          );
        })}
      </ol>

      <div className="cal-section">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
            <Calendar size={18} /> Cycle calendar
          </h3>
          <span className="badge">{frequencyLabel(freq)}</span>
        </div>
        <p className="muted" style={{ margin: '0.35rem 0 0.65rem' }}>
          Who gets the pot on which meeting — share via the public board after you set dates.
        </p>
        <div className="grid-2" style={{ marginBottom: '0.75rem' }}>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="mgr-freq">Meeting frequency</label>
            <select
              id="mgr-freq"
              value={freq}
              onChange={(e) =>
                apply((c, actor) => updateSettings(c, { cycleFrequency: e.target.value as CycleFrequency }, actor))
              }
            >
              <option value="weekly">Weekly</option>
              <option value="biweekly">Every 2 weeks</option>
              <option value="monthly">Monthly</option>
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="mgr-date">Next meeting date</label>
            <input
              id="mgr-date"
              type="date"
              value={(chama.nextMeetingDate || today()).slice(0, 10)}
              onChange={(e) => {
                if (e.target.value) apply((c, actor) => updateSettings(c, { nextMeetingDate: e.target.value }, actor));
              }}
            />
          </div>
        </div>

        {receivedSlots.length > 0 ? (
          <div style={{ marginBottom: '0.5rem' }}>
            <div className="stat-label" style={{ marginBottom: 4 }}>Received this round</div>
            <ul className="cal-list">
              {receivedSlots.map((s) => (
                <li key={`r-${s.memberId}`} className="cal-row is-received">
                  <div>
                    <strong>{s.memberName}</strong>
                    <span className="badge badge-ok">Received</span>
                  </div>
                  <span className="muted">{s.expectedDate ? formatMeetingDate(s.expectedDate) : '—'}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="stat-label" style={{ marginBottom: 4 }}>Upcoming turns</div>
        <ul className="cal-list">
          {calendar.map((s) => (
            <li key={`${s.memberId}-${s.index}`} className={`cal-row ${s.status === 'next' ? 'is-next' : ''}`}>
              <div>
                <strong>{s.memberName}</strong>
                {s.status === 'next' ? <span className="badge badge-next">Next</span> : (
                  <span className="badge">{s.label}</span>
                )}
              </div>
              <span className="muted">{formatMeetingDate(s.expectedDate)}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** Member's own "pay my contribution" STK prompt (protected groups, linked member, STK enabled). */
function MyPaymentCard({ chama, setFlash }: { chama: Chama; setFlash: (s: string) => void }) {
  const [busy, setBusy] = useState(false);
  const me = chama.members.find((m) => m.id === chama.cloudMemberRef);
  if (chama.cloudRole !== 'member' || !me || chama.paymentPartner !== 'mpesa_stk') return null;
  const status = memberCycleStatus(chama, me.id);
  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>My contribution, cycle {chama.currentCycle}</h3>
      <p className="muted">
        {statusLabel(status)} · {money(memberPaidInCycle(chama, me.id, chama.currentCycle), chama.currency)} of{' '}
        {money(chama.contributionAmount, chama.currency)}
      </p>
      {status !== 'paid' ? (
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !me.phone}
          onClick={async () => {
            if (!confirm(`Send an M-Pesa prompt for ${money(chama.contributionAmount, chama.currency)} to ${me.phone}?`)) return;
            setBusy(true);
            const r = await requestStkPush({
              phone: me.phone,
              amount: chama.contributionAmount,
              accountRef: chama.mpesaAccountRef || chama.name.slice(0, 12),
              description: 'Chama contribution',
              shareCode: chama.cloudShareCode,
              authToken: await accessToken(),
            });
            setBusy(false);
            setFlash(r.ok ? `${r.customerMessage || 'Check your phone.'} The treasurer confirms it once M-Pesa reports the payment.` : r.error || 'Could not send the prompt');
          }}
        >
          Pay with M-Pesa
        </button>
      ) : null}
    </div>
  );
}

function GroupSettings({ chama, apply }: { chama: Chama; apply: Apply }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(chama.name);
  const [amount, setAmount] = useState(String(chama.contributionAmount));
  const [till, setTill] = useState(chama.mpesaTill);
  const [adminName, setAdminName] = useState(chama.adminName);
  const [adminPhone, setAdminPhone] = useState(chama.adminPhone);

  useEffect(() => {
    setName(chama.name);
    setAmount(String(chama.contributionAmount));
    setTill(chama.mpesaTill);
    setAdminName(chama.adminName);
    setAdminPhone(chama.adminPhone);
  }, [chama.name, chama.contributionAmount, chama.mpesaTill, chama.adminName, chama.adminPhone]);

  if (!open) {
    return (
      <button type="button" className="btn btn-secondary btn-sm" style={{ marginTop: '0.6rem' }} onClick={() => setOpen(true)} aria-expanded={false}>
        <Pencil size={14} /> Group settings
      </button>
    );
  }
  return (
    <div className="settings-box" style={{ marginTop: '0.75rem' }}>
      <div className="grid-2">
        <Field label="Group name">{(id) => <input id={id} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label={`Contribution per cycle (${chama.currency})`}>
          {(id) => <input id={id} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}
        </Field>
        <Field label="M-Pesa Till (Buy Goods)">{(id) => <input id={id} inputMode="numeric" value={till} onChange={(e) => setTill(e.target.value)} />}</Field>
        <Field label="Treasurer / admin name">{(id) => <input id={id} value={adminName} onChange={(e) => setAdminName(e.target.value)} />}</Field>
        <Field label="Treasurer / admin phone">{(id) => <input id={id} inputMode="tel" value={adminPhone} onChange={(e) => setAdminPhone(e.target.value)} />}</Field>
      </div>
      <p className="muted" style={{ fontSize: '0.85rem' }}>Changes are recorded in the group history with the old and new values.</p>
      <div className="toolbar" style={{ marginBottom: 0 }}>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => {
            const ok = apply(
              (c, actor) =>
                updateSettings(
                  c,
                  { name, contributionAmount: parseAmountInput(amount), mpesaTill: till, adminName, adminPhone },
                  actor,
                ),
              'Settings saved.',
            );
            if (ok) setOpen(false);
          }}
        >
          Save settings
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function MembersView({ chama, apply }: { chama: Chama; apply: Apply }) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const next = nextPayoutMember(chama);
  const ordered = membersInPayoutOrder(chama);
  const former = chama.members.filter((m) => m.leftAt);

  const add = () => {
    const ok = apply((c, actor) => addMember(c, { name, phone }, actor), `${name.trim()} added.`);
    if (ok) {
      setName('');
      setPhone('');
    }
  };

  return (
    <div className="card">
      <h2>Members</h2>
      <p className="muted">Phone is used for one-tap WhatsApp payment reminders and statements.</p>
      <div className="grid-2">
        <Field label="Name">
          {(id) => <input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Amina Wanjiku" autoComplete="off" />}
        </Field>
        <Field label="Phone (WhatsApp)">
          {(id) => <input id={id} inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="07xx xxx xxx" autoComplete="off" />}
        </Field>
      </div>
      <button type="button" className="btn btn-primary" onClick={add} disabled={!name.trim()}>
        <Plus size={16} /> Add member
      </button>
      <div className="table-wrap" style={{ marginTop: '1rem' }}>
        <table>
          <thead>
            <tr>
              <th scope="col">Payout order</th>
              <th scope="col">Name</th>
              <th scope="col">Phone</th>
              <th scope="col"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {ordered.map((m, i) =>
              editing === m.id ? (
                <tr key={m.id}>
                  <td>{i + 1}</td>
                  <td>
                    <input aria-label="Name" value={editName} onChange={(e) => setEditName(e.target.value)} />
                  </td>
                  <td>
                    <input aria-label="Phone" inputMode="tel" value={editPhone} onChange={(e) => setEditPhone(e.target.value)} />
                  </td>
                  <td>
                    <div className="toolbar" style={{ marginBottom: 0, gap: 4 }}>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => {
                          if (apply((c, actor) => updateMember(c, m.id, { name: editName, phone: editPhone }, actor), 'Member updated.')) setEditing(null);
                        }}
                      >
                        Save
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(null)}>
                        Cancel
                      </button>
                    </div>
                  </td>
                </tr>
              ) : (
                <tr key={m.id} className={next?.id === m.id ? 'row-next' : undefined}>
                  <td>{i + 1}</td>
                  <td>
                    {m.name}
                    {next?.id === m.id ? <span className="badge badge-next">Next</span> : null}
                  </td>
                  <td>{m.phone || '—'}</td>
                  <td>
                    <div className="toolbar" style={{ marginBottom: 0, gap: 4 }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        aria-label={`Edit ${m.name}`}
                        onClick={() => {
                          setEditing(m.id);
                          setEditName(m.name);
                          setEditPhone(m.phone);
                        }}
                      >
                        <Pencil size={14} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        aria-label={`${m.name} leaves the group`}
                        onClick={() => {
                          const reason = prompt(
                            `${m.name} leaves the group?\n\nTheir history stays on statements; they leave the payout order. Reason (optional):`,
                            '',
                          );
                          if (reason === null) return;
                          apply((c, actor) => memberLeaves(c, m.id, reason, actor), `${m.name} marked as left.`);
                        }}
                      >
                        <UserMinus size={14} />
                      </button>
                    </div>
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      {former.length ? (
        <p className="muted" style={{ marginTop: '0.75rem' }}>
          Former members: {former.map((m) => `${m.name} (left ${m.leftAt})`).join(', ')}
        </p>
      ) : null}
      <p className="muted" style={{ marginTop: '0.75rem', marginBottom: 0 }}>
        Reorder on the Dashboard merry-go-round card (↑ ↓ / Skip next).
      </p>
    </div>
  );
}

function ContributeView({
  chama,
  apply,
  onDone,
}: {
  chama: Chama;
  apply: Apply;
  onDone: (kind: 'confirm' | 'claim') => void;
}) {
  const unpaid = unpaidMembers(chama);
  const members = activeMembers(chama);
  const [mode, setMode] = useState<'confirm' | 'claim'>('confirm');
  const [memberId, setMemberId] = useState(unpaid[0]?.id || members[0]?.id || '');
  const [amount, setAmount] = useState(String(chama.contributionAmount));
  const [mpesaCode, setMpesaCode] = useState('');
  const [note, setNote] = useState('');

  const saveContrib = () => {
    if (!memberId) return;
    const code = mpesaCode.trim().toUpperCase();
    if (mode === 'confirm' && !code && !confirm('No M-Pesa code — confirm payment anyway (e.g. cash at the meeting)?')) return;
    const ok = apply((c, actor) =>
      recordContribution(
        c,
        {
          memberId,
          amount: parseAmountInput(amount),
          mpesaCode: code,
          note:
            note ||
            (mode === 'claim' ? 'Member claims paid (Nililipa)' : code ? `M-Pesa ${code}` : 'Cash / confirmed'),
          status: mode === 'claim' ? 'claimed' : 'confirmed',
        },
        actor,
      ),
    );
    if (ok) onDone(mode);
  };

  if (members.length === 0) {
    return (
      <div className="card">
        <h2>Record contribution</h2>
        <p className="muted">Add members first.</p>
      </div>
    );
  }

  return (
    <div className="card">
      <h2>
        <Wallet size={20} style={{ verticalAlign: 'middle' }} /> Record contribution
      </h2>
      <p className="muted">
        Soft ledger — money stays M-Pesa/cash. Confirm when you verified; log a claim when they say
        &quot;Nililipa!&quot;
      </p>

      <div className="mode-toggle" role="tablist" aria-label="Contribution mode">
        <button
          type="button"
          role="tab"
          className={`mode-btn ${mode === 'confirm' ? 'is-active' : ''}`}
          aria-selected={mode === 'confirm'}
          onClick={() => setMode('confirm')}
        >
          <ShieldCheck size={16} /> Confirm payment
        </button>
        <button
          type="button"
          role="tab"
          className={`mode-btn ${mode === 'claim' ? 'is-active' : ''}`}
          aria-selected={mode === 'claim'}
          onClick={() => setMode('claim')}
        >
          <AlertCircle size={16} /> Member claims paid
        </button>
      </div>

      {mode === 'claim' ? (
        <p className="claim-hint">
          Does not add to the pot until you confirm. Use when someone says they paid but you have not checked
          M-Pesa yet.
        </p>
      ) : (
        <p className="confirm-hint">
          Counts in the pot immediately. Paste the M-Pesa code for the group record.
        </p>
      )}

      <Field label="Member">
        {(id) => (
          <select id={id} value={memberId} onChange={(e) => setMemberId(e.target.value)}>
            {members.map((m) => {
              const status = memberCycleStatus(chama, m.id);
              const paid = memberPaidInCycle(chama, m.id, chama.currentCycle);
              return (
                <option key={m.id} value={m.id}>
                  {m.name} — {statusLabel(status)}
                  {paid > 0 ? ` (${money(paid, chama.currency)})` : ''}
                </option>
              );
            })}
          </select>
        )}
      </Field>
      <Field label={`Amount (${chama.currency})`}>
        {(id) => <input id={id} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}
      </Field>
      <Field label={`M-Pesa confirmation code ${mode === 'confirm' ? '(recommended)' : '(if they sent one)'}`}>
        {(id) => (
          <input
            id={id}
            value={mpesaCode}
            onChange={(e) => setMpesaCode(e.target.value.toUpperCase())}
            placeholder="e.g. QH12ABCDE3"
            autoCapitalize="characters"
          />
        )}
      </Field>
      <Field label="Note (optional)">
        {(id) => (
          <input
            id={id}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={mode === 'claim' ? 'e.g. Sent screenshot on WhatsApp' : 'e.g. Cash at meeting'}
          />
        )}
      </Field>
      <button type="button" className="btn btn-primary" onClick={saveContrib}>
        {mode === 'claim' ? 'Log claim' : 'Confirm & save'}
      </button>
    </div>
  );
}

function PayoutView({ chama, apply, onDone }: { chama: Chama; apply: Apply; onDone: () => void }) {
  const suggested = nextPayoutMember(chama);
  const ordered = membersInPayoutOrder(chama);
  const [memberId, setMemberId] = useState(suggested?.id || ordered[0]?.id || '');
  const [amount, setAmount] = useState(String(potTotal(chama)));
  const [note, setNote] = useState('Merry-go-round payout');

  const savePayout = () => {
    if (!memberId) return;
    const name = chama.members.find((m) => m.id === memberId)?.name || 'member';
    if (!confirm(`Pay out ${money(parseAmountInput(amount), chama.currency)} to ${name}? This is recorded permanently.`)) return;
    if (apply((c, actor) => recordPayout(c, { memberId, amount: parseAmountInput(amount), note }, actor))) onDone();
  };

  return (
    <div className="card">
      <h2>Record payout</h2>
      <div className="next-banner">
        <div>
          <div className="stat-label">Suggested next (merry-go-round)</div>
          <div style={{ fontWeight: 800, fontSize: '1.15rem' }}>{suggested?.name || '—'}</div>
        </div>
        <div className="muted">
          Pot {money(potTotal(chama), chama.currency)}
        </div>
      </div>
      <Field label="Member">
        {(id) => (
          <select id={id} value={memberId} onChange={(e) => setMemberId(e.target.value)}>
            {ordered.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
                {suggested?.id === m.id ? ' ← next' : ''}
                {hasReceivedThisRound(chama, m.id) ? ' (received this round)' : ''}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label={`Amount (${chama.currency})`}>
        {(id) => <input id={id} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}
      </Field>
      <Field label="Note">{(id) => <input id={id} value={note} onChange={(e) => setNote(e.target.value)} />}</Field>
      <button type="button" className="btn btn-primary" onClick={savePayout}>
        Save payout
      </button>

      <div style={{ marginTop: '1.25rem' }}>
        <h3>Add fine</h3>
        <FineForm chama={chama} apply={apply} />
      </div>
    </div>
  );
}

function FineForm({ chama, apply }: { chama: Chama; apply: Apply }) {
  const members = activeMembers(chama);
  const [memberId, setMemberId] = useState(members[0]?.id || '');
  const [amount, setAmount] = useState('200');
  const [reason, setReason] = useState('Late contribution');

  return (
    <div className="grid-2">
      <Field label="Member">
        {(id) => (
          <select id={id} value={memberId} onChange={(e) => setMemberId(e.target.value)}>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label={`Amount (${chama.currency})`}>
        {(id) => <input id={id} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}
      </Field>
      <div style={{ gridColumn: '1 / -1' }}>
        <Field label="Reason">{(id) => <input id={id} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </div>
      <button
        type="button"
        className="btn btn-secondary"
        onClick={() => {
          if (!memberId) return;
          apply(
            (c, actor) => recordFine(c, { memberId, amount: parseAmountInput(amount), reason }, actor),
            'Fine recorded (counted as paid into the pot).',
          );
        }}
      >
        Record fine
      </button>
    </div>
  );
}
