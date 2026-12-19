/**
 * Trust views: statements (group + member), the journal with corrections,
 * the audit history, and backup / restore.
 */
import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Download, FileText, History, MessageCircle, RotateCcw, ShieldAlert, ShieldCheck, Upload } from 'lucide-react';
import type { AppState, Chama } from './types';
import { money, potTotalCents, whatsappUrl } from './lib';
import { fromCents } from './money';
import { verifyAuditChain } from './audit';
import {
  type LedgerResult,
  reverseContribution,
  reverseFine,
  reverseLoan,
  reversePayout,
  reverseRepayment,
} from './ledger';
import { type JournalRow, groupSummary, journal, journalPotCents, memberStatement } from './statements';
import {
  auditCsv,
  downloadText,
  groupSummaryCsv,
  journalCsv,
  makeBackup,
  memberStatementCsv,
  memberStatementText,
  parseBackup,
  restoreAsCopy,
  safeFileName,
} from './exportData';
import { type Lang, t } from './i18n';

/** Run an audited ledger operation on the active chama; shows the error and returns false on failure. */
export type Apply = (fn: (c: Chama, actor: string) => LedgerResult, okMessage?: string) => boolean;

/** Label + control with a real <label for>, for screen readers. */
export function Field({ label, children, hint }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint ? <span className="muted" style={{ fontSize: '0.8rem' }}>{hint}</span> : null}
    </div>
  );
}

function LangToggle({ lang, setLang }: { lang: Lang; setLang: (l: Lang) => void }) {
  return (
    <div className="mode-toggle" role="group" aria-label="Statement language" style={{ marginBottom: 0 }}>
      <button type="button" className={`mode-btn ${lang === 'en' ? 'is-active' : ''}`} aria-pressed={lang === 'en'} onClick={() => setLang('en')}>
        English
      </button>
      <button type="button" className={`mode-btn ${lang === 'sw' ? 'is-active' : ''}`} aria-pressed={lang === 'sw'} onClick={() => setLang('sw')}>
        Kiswahili
      </button>
    </div>
  );
}

/* ─── Statements ─── */

export function StatementsView({ chama, initialMemberId }: { chama: Chama; initialMemberId?: string }) {
  const [lang, setLang] = useState<Lang>('en');
  const [memberId, setMemberId] = useState(initialMemberId || chama.members[0]?.id || '');
  const L = t(lang);
  const { rows, potCents } = useMemo(() => groupSummary(chama), [chama]);
  const st = useMemo(() => (memberId ? memberStatement(chama, memberId) : null), [chama, memberId]);
  const m = (c: number) => money(fromCents(c), chama.currency);
  const file = safeFileName(chama.name);

  return (
    <div>
      <div className="card">
        <div className="row-between">
          <div>
            <h2>{L.groupStatement}</h2>
            <p className="muted">
              {L.pot}: <strong>{m(potCents)}</strong> · {L.cycle} {chama.currentCycle}. Only confirmed money counts; open
              claims are shown separately.
            </p>
          </div>
          <LangToggle lang={lang} setLang={setLang} />
        </div>
        <div className="toolbar">
          <button type="button" className="btn btn-primary" onClick={async () => (await import('./pdf')).groupStatementPdf(chama, lang)}>
            <FileText size={16} /> PDF
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => downloadText(`${file}-summary.csv`, groupSummaryCsv(chama))}>
            <Download size={16} /> Summary CSV
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => downloadText(`${file}-ledger.csv`, journalCsv(chama))}>
            <Download size={16} /> Full ledger CSV
          </button>
        </div>
        <div className="table-wrap">
          <table>
            <caption className="sr-only">{L.groupStatement}</caption>
            <thead>
              <tr>
                <th scope="col">{L.member}</th>
                <th scope="col">{L.contributed}</th>
                <th scope="col">{L.pendingClaims}</th>
                <th scope="col">{L.payouts}</th>
                <th scope="col">{L.fines}</th>
                <th scope="col">{L.loanBalance}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ member, totals: x }) => (
                <tr key={member.id}>
                  <td>
                    <button type="button" className="link-btn" onClick={() => setMemberId(member.id)}>
                      {member.name}
                    </button>
                    {member.leftAt ? <span className="badge">{L.left}</span> : null}
                  </td>
                  <td>{m(x.contributedCents)}</td>
                  <td>{x.pendingClaimsCents ? m(x.pendingClaimsCents) : '-'}</td>
                  <td>{m(x.payoutsCents)}</td>
                  <td>{m(x.finesCents)}</td>
                  <td>{x.loanBalanceCents ? m(x.loanBalanceCents) : '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <div className="row-between">
          <h2 style={{ margin: 0 }}>{L.statement}</h2>
          <Field label={L.member}>
            {(id) => (
              <select id={id} value={memberId} onChange={(e) => setMemberId(e.target.value)}>
                {chama.members.map((mm) => (
                  <option key={mm.id} value={mm.id}>
                    {mm.name}
                    {mm.leftAt ? ` (${L.left})` : ''}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        {!st ? (
          <p className="muted">{L.noEntries}</p>
        ) : (
          <>
            <dl className="totals-grid">
              <div><dt>{L.contributed}</dt><dd>{m(st.totals.contributedCents)}</dd></div>
              <div><dt>{L.payouts}</dt><dd>{m(st.totals.payoutsCents)}</dd></div>
              <div><dt>{L.netSavings}</dt><dd>{m(st.totals.netSavingsCents)}</dd></div>
              <div><dt>{L.fines}</dt><dd>{m(st.totals.finesCents)}</dd></div>
              <div><dt>{L.loanBalance}</dt><dd>{m(st.totals.loanBalanceCents)}</dd></div>
              {st.totals.pendingClaimsCents ? (
                <div><dt>{L.pendingClaims}</dt><dd>{m(st.totals.pendingClaimsCents)}</dd></div>
              ) : null}
            </dl>
            <div className="toolbar">
              <button type="button" className="btn btn-primary btn-sm" onClick={async () => (await import('./pdf')).memberStatementPdf(st, lang)}>
                <FileText size={14} /> PDF
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => downloadText(`${file}-${safeFileName(st.member.name)}.csv`, memberStatementCsv(st, lang))}
              >
                <Download size={14} /> CSV
              </button>
              <a
                className="btn btn-secondary btn-sm"
                href={whatsappUrl(st.member.phone || null, memberStatementText(st, lang))}
                target="_blank"
                rel="noreferrer"
              >
                <MessageCircle size={14} /> Send on WhatsApp
              </a>
            </div>
            <JournalTable rows={st.lines} chama={chama} lang={lang} />
          </>
        )}
      </div>
    </div>
  );
}

function statusText(r: JournalRow, lang: Lang) {
  const s = t(lang)[`status_${r.status}`];
  return s ? <span className={`badge ${r.status === 'pending' ? 'badge-claim' : r.status === 'ok' ? '' : 'badge-warn'}`}>{s}</span> : null;
}

function JournalTable({
  rows,
  chama,
  lang = 'en',
  onCorrect,
}: {
  rows: JournalRow[];
  chama: Chama;
  lang?: Lang;
  onCorrect?: (r: JournalRow) => void;
}) {
  const L = t(lang);
  if (rows.length === 0) return <p className="muted">{L.noEntries}</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">{L.date}</th>
            <th scope="col">{L.type}</th>
            <th scope="col">{L.member}</th>
            <th scope="col">{L.amount}</th>
            <th scope="col">{L.ref}</th>
            <th scope="col">{L.note}</th>
            {onCorrect ? <th scope="col"><span className="sr-only">Actions</span></th> : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className={r.status === 'reversed' || r.status === 'rejected' ? 'row-muted' : undefined}>
              <td>{r.date}</td>
              <td>
                {L[`kind_${r.kind}`]} {statusText(r, lang)}
              </td>
              <td>{r.memberName}</td>
              <td className={r.potCents < 0 ? 'amt-out' : 'amt-in'}>{money(fromCents(r.amountCents), chama.currency)}</td>
              <td>{r.ref ? <code className="mpesa-code">{r.ref}</code> : ''}</td>
              <td style={{ maxWidth: 260 }}>{r.note}</td>
              {onCorrect ? (
                <td>
                  {r.status === 'ok' && r.kind !== 'claim' ? (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => onCorrect(r)} aria-label={`Correct ${r.kind} of ${r.memberName} on ${r.date}`}>
                      <RotateCcw size={14} /> Correct
                    </button>
                  ) : null}
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ─── Journal (all entries) with corrections ─── */

const REVERSERS = {
  contribution: reverseContribution,
  payout: reversePayout,
  fine: reverseFine,
  loan: reverseLoan,
  repayment: reverseRepayment,
} as const;

export function JournalView({ chama, apply, canEdit }: { chama: Chama; apply: Apply; canEdit: boolean }) {
  const rows = useMemo(() => journal(chama), [chama]);
  const [filter, setFilter] = useState<'all' | JournalRow['kind']>('all');
  const shown = filter === 'all' ? rows : rows.filter((r) => r.kind === filter);
  const balanced = journalPotCents(rows) === potTotalCents(chama);

  const correct = (r: JournalRow) => {
    if (r.kind === 'claim') return;
    const reason = prompt(
      `Correct this ${r.kind} (${money(fromCents(r.amountCents), chama.currency)}, ${r.memberName}, ${r.date}).\n\n` +
        'A reversing entry will be added; the original stays visible. If the amount was wrong, record the right amount again afterwards.\n\nReason (shown to members):',
      '',
    );
    if (reason === null) return;
    apply(
      (c, actor) => REVERSERS[r.kind as Exclude<JournalRow['kind'], 'claim'>](c, r.id, reason, actor),
      'Correction recorded. The original entry is kept and marked reversed.',
    );
  };

  return (
    <div className="card">
      <div className="row-between">
        <div>
          <h2>Ledger</h2>
          <p className="muted">
            Every money entry, newest first. Nothing is ever edited or deleted: mistakes are fixed with a correcting entry.
          </p>
        </div>
        <span className={`badge ${balanced ? 'badge-ok' : 'badge-warn'}`} role="status">
          {balanced ? 'Entries add up to the pot' : 'Entries do not add up to the pot'}
        </span>
      </div>
      <div className="toolbar">
        <Field label="Show">
          {(id) => (
            <select id={id} value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
              <option value="all">All entries</option>
              <option value="contribution">Contributions</option>
              <option value="claim">Claims</option>
              <option value="payout">Payouts</option>
              <option value="fine">Fines</option>
              <option value="loan">Loans</option>
              <option value="repayment">Repayments</option>
            </select>
          )}
        </Field>
        <button type="button" className="btn btn-secondary btn-sm" style={{ alignSelf: 'flex-end', marginBottom: '0.7rem' }} onClick={() => downloadText(`${safeFileName(chama.name)}-ledger.csv`, journalCsv(chama))}>
          <Download size={14} /> CSV
        </button>
      </div>
      <JournalTable rows={shown} chama={chama} onCorrect={canEdit ? correct : undefined} />
    </div>
  );
}

/* ─── Audit history ─── */

export function HistoryView({ chama }: { chama: Chama }) {
  const chain = useMemo(() => verifyAuditChain(chama.auditLog), [chama.auditLog]);
  const entries = useMemo(() => [...(chama.auditLog || [])].reverse(), [chama.auditLog]);
  const [limit, setLimit] = useState(50);
  return (
    <div className="card">
      <div className="row-between">
        <div>
          <h2>
            <History size={20} style={{ verticalAlign: 'middle' }} /> History
          </h2>
          <p className="muted">Who changed what, and when. Entries are chained by hash; removing or editing one is detected.</p>
        </div>
        <span className={`badge ${chain.ok ? 'badge-ok' : 'badge-warn'}`} role="status">
          {chain.ok ? (
            <>
              <ShieldCheck size={14} /> History intact ({chain.length})
            </>
          ) : (
            <>
              <ShieldAlert size={14} /> Check failed at #{chain.seq}: {chain.reason}
            </>
          )}
        </span>
      </div>
      <div className="toolbar">
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => downloadText(`${safeFileName(chama.name)}-history.csv`, auditCsv(chama))}>
          <Download size={14} /> History CSV
        </button>
      </div>
      <ol className="audit-list" reversed>
        {entries.slice(0, limit).map((e) => (
          <li key={e.id} className="audit-item">
            <div className="audit-meta">
              <span className="badge">#{e.seq}</span> <time dateTime={e.at}>{new Date(e.at).toLocaleString('en-KE')}</time> · {e.actor}
            </div>
            <div>{e.summary}</div>
            {e.potDeltaCents ? (
              <div className={e.potDeltaCents < 0 ? 'amt-out' : 'amt-in'} style={{ fontSize: '0.85rem' }}>
                Pot {e.potDeltaCents > 0 ? '+' : ''}
                {money(fromCents(e.potDeltaCents), chama.currency)}
              </div>
            ) : null}
          </li>
        ))}
      </ol>
      {entries.length > limit ? (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setLimit((n) => n + 100)}>
          Show older
        </button>
      ) : null}
    </div>
  );
}

/* ─── Backup / restore + who am I ─── */

export function BackupCard({
  state,
  onRestore,
  actorName,
  setActorName,
  setFlash,
}: {
  state: AppState;
  onRestore: (chamas: Chama[]) => void;
  actorName: string;
  setActorName: (s: string) => void;
  setFlash: (s: string) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [draftName, setDraftName] = useState(actorName);
  const [warnings, setWarnings] = useState<string[]>([]);

  const backup = () => {
    const b = makeBackup(state);
    downloadText(`chamaflow-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(b, null, 1), 'application/json');
    try {
      localStorage.setItem('chamaflow.lastBackupAt', b.exportedAt);
    } catch {
      /* */
    }
    setFlash('Backup downloaded. Keep it somewhere other than this phone (e.g. Google Drive or email it to yourself).');
  };

  const restore = async (file: File) => {
    if (file.size > 20 * 1024 * 1024) return setFlash('That file is too large to be a ChamaFlow backup.');
    const res = parseBackup(await file.text());
    if (!res.ok) return setFlash(res.error);
    setWarnings(res.warnings);
    const names = res.chamas.map((c) => c.name).join(', ');
    if (!confirm(`Restore ${res.chamas.length} group(s): ${names}?\n\nThey are added as new local copies. Nothing on this phone or in the cloud is overwritten.`)) return;
    onRestore(res.chamas.map((c) => restoreAsCopy(c, actorName, res.exportedAt)));
    setFlash(`Restored ${res.chamas.length} group(s) as local copies.`);
  };

  let last = '';
  try {
    last = localStorage.getItem('chamaflow.lastBackupAt') || '';
  } catch {
    /* */
  }

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Backup and device</h3>
      <p className="muted">
        Your groups live on this phone{state.chamas.some((c) => c.cloudShareCode) ? ' (and in the cloud for synced groups)' : ''}. If the phone is
        lost or the browser is cleared, a backup file is the only way back.
        {last ? ` Last backup: ${new Date(last).toLocaleString('en-KE')}.` : ' No backup yet.'}
      </p>
      <div className="toolbar">
        <button type="button" className="btn btn-primary btn-sm" onClick={backup}>
          <Download size={14} /> Download backup
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => fileRef.current?.click()}>
          <Upload size={14} /> Restore from backup
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          className="sr-only"
          aria-label="Choose backup file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void restore(f);
          }}
        />
      </div>
      {warnings.length ? (
        <div className="claim-hint" role="alert">
          {warnings.map((w) => (
            <div key={w}>{w}</div>
          ))}
        </div>
      ) : null}
      <div className="join-row">
        <Field label="Your name (recorded in the history for changes made on this phone)">
          {(id) => <input id={id} value={draftName} maxLength={60} onChange={(e) => setDraftName(e.target.value)} placeholder="e.g. Mary (Treasurer)" />}
        </Field>
        <button
          type="button"
          className="btn btn-secondary"
          style={{ alignSelf: 'flex-end', marginBottom: '0.7rem' }}
          disabled={!draftName.trim() || draftName.trim() === actorName}
          onClick={() => {
            setActorName(draftName.trim());
            setFlash('Name saved.');
          }}
        >
          Save name
        </button>
      </div>
    </div>
  );
}
