/**
 * Accounts and roles UI: sign in (email one-time code), protect a group,
 * invites, people and roles, safe board link, server-recorded history, and the
 * "accept invite" banner. Everything here is enforced again by the database.
 */
import { useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { KeyRound, LogOut, MessageCircle, RefreshCw, ShieldCheck, UserPlus } from 'lucide-react';
import type { Chama, Role } from './types';
import {
  acceptInvite,
  claimChama,
  cloudMeta,
  createInvite,
  displayNameOf,
  isCloudConfigured,
  listMemberships,
  type Membership,
  myChamas,
  pullChamaFromCloud,
  removeMembership,
  rotateBoardToken,
  safeBoardUrl,
  sendSignInCode,
  serverAuditLog,
  type ServerAuditRow,
  setRole,
  signOut,
  verifySignInCode,
} from './cloud';
import { money, whatsappUrl } from './lib';
import { fromCents } from './money';
import { Field } from './LedgerViews';
import { canInvite, ROLE_LABEL } from './roles';

type Updater = (id: string, fn: (c: Chama) => Chama) => void;

export function SignInForm({ setFlash, intro }: { setFlash: (s: string) => void; intro?: string }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <div className="settings-box">
      <p className="muted" style={{ marginTop: 0 }}>
        {intro || 'Sign in to protect your group: each person gets their own access, and the share code alone stops working.'}
      </p>
      {!sent ? (
        <div className="join-row">
          <Field label="Email">
            {(id) => <input id={id} type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />}
          </Field>
          <button
            type="button"
            className="btn btn-primary"
            style={{ alignSelf: 'flex-end', marginBottom: '0.7rem' }}
            disabled={busy || !email.trim()}
            onClick={async () => {
              setBusy(true);
              const r = await sendSignInCode(email);
              setBusy(false);
              if (!r.ok) return setFlash(r.error || 'Could not send the code');
              setSent(true);
              setFlash('Check your email for a 6-digit code (or tap the link in it on this phone).');
            }}
          >
            <KeyRound size={14} /> Send code
          </button>
        </div>
      ) : (
        <div className="join-row">
          <Field label={`Code sent to ${email}`}>
            {(id) => (
              <input id={id} inputMode="numeric" autoComplete="one-time-code" maxLength={10} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
            )}
          </Field>
          <button
            type="button"
            className="btn btn-primary"
            style={{ alignSelf: 'flex-end', marginBottom: '0.7rem' }}
            disabled={busy || code.length < 6}
            onClick={async () => {
              setBusy(true);
              const r = await verifySignInCode(email, code);
              setBusy(false);
              if (!r.ok) return setFlash(r.error || 'That code did not work');
              setFlash('Signed in.');
            }}
          >
            Verify
          </button>
          <button type="button" className="btn btn-secondary" style={{ alignSelf: 'flex-end', marginBottom: '0.7rem' }} onClick={() => setSent(false)}>
            Change email
          </button>
        </div>
      )}
    </div>
  );
}

const ROLES: Role[] = ['chair', 'treasurer', 'secretary', 'member'];

export function AccountPanel({
  chama,
  session,
  onUpdate,
  setFlash,
}: {
  chama: Chama;
  session: Session | null;
  onUpdate: Updater;
  setFlash: (s: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [people, setPeople] = useState<Membership[] | null>(null);
  const [inviteRole, setInviteRole] = useState<Role>('member');
  const [inviteMember, setInviteMember] = useState('');
  const [inviteLink, setInviteLink] = useState('');
  const code = chama.cloudShareCode;
  const role = chama.cloudRole;

  // Refresh this device's role / board token for protected groups.
  useEffect(() => {
    if (!session || !code) return;
    let alive = true;
    void cloudMeta(code).then((r) => {
      if (!alive || !r.ok) return;
      const meta = r.data;
      onUpdate(chama.id, (c) =>
        meta
          ? { ...c, cloudRole: meta.role, cloudMemberRef: meta.member_ref, cloudBoardToken: meta.board_token }
          : { ...c, cloudRole: undefined, cloudMemberRef: undefined, cloudBoardToken: undefined },
      );
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user?.id, code]);

  if (!isCloudConfigured()) return null;
  if (!session) return <SignInForm setFlash={setFlash} />;

  const who = displayNameOf(session);
  const loadPeople = async () => {
    if (!code) return;
    const r = await listMemberships(code);
    if (!r.ok) return setFlash(r.error);
    setPeople(r.data);
  };

  const protect = async () => {
    if (!code) return;
    if (!confirm('Protect this group? You become its chair. After this the share code alone no longer opens or edits the group: invite each person instead.')) return;
    setBusy(true);
    const r = await claimChama(code, who);
    setBusy(false);
    if (!r.ok) return setFlash(r.error);
    const meta = await cloudMeta(code);
    onUpdate(chama.id, (c) => ({
      ...c,
      cloudRole: r.data,
      cloudMemberRef: meta.ok ? (meta.data?.member_ref ?? null) : null,
      cloudBoardToken: meta.ok ? (meta.data?.board_token ?? null) : null,
    }));
    setFlash('Group protected. Invite your treasurer, secretary and members from here.');
  };

  const invite = async () => {
    if (!code) return;
    setBusy(true);
    const r = await createInvite(code, inviteRole, inviteRole === 'member' ? inviteMember || null : null);
    setBusy(false);
    if (!r.ok) return setFlash(r.error);
    setInviteLink(`${window.location.origin}${window.location.pathname}#/join/${r.data}`);
  };

  const invitedMember = chama.members.find((m) => m.id === inviteMember);

  return (
    <div className="settings-box" style={{ marginTop: '0.75rem' }}>
      <div className="row-between">
        <div>
          Signed in as <strong>{who}</strong>
          {role ? (
            <span className="badge badge-ok" style={{ marginLeft: 6 }}>
              <ShieldCheck size={12} /> {ROLE_LABEL[role]}
            </span>
          ) : null}
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void signOut()}>
          <LogOut size={14} /> Sign out
        </button>
      </div>

      {code && !role ? (
        <div className="claim-hint" style={{ marginTop: '0.6rem' }}>
          <strong>This group is not protected.</strong> Anyone with the share code {code} (including anyone given the old live board
          link) can read every member&apos;s phone and change the ledger.
          <div className="toolbar" style={{ marginTop: '0.5rem', marginBottom: 0 }}>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={protect}>
              <ShieldCheck size={14} /> Protect this group (become chair)
            </button>
          </div>
        </div>
      ) : null}

      {code && role && canInvite(role, 'member') ? (
        <div style={{ marginTop: '0.75rem' }}>
          <h4 style={{ margin: '0 0 0.4rem' }}>
            <UserPlus size={16} style={{ verticalAlign: 'middle' }} /> Invite someone
          </h4>
          <div className="grid-2">
            <Field label="Role">
              {(id) => (
                <select id={id} value={inviteRole} onChange={(e) => setInviteRole(e.target.value as Role)}>
                  {ROLES.filter((r) => canInvite(role, r)).map((r) => (
                    <option key={r} value={r}>
                      {ROLE_LABEL[r]}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {inviteRole === 'member' ? (
              <Field label="Which member is this? (shows them their own statement)">
                {(id) => (
                  <select id={id} value={inviteMember} onChange={(e) => setInviteMember(e.target.value)}>
                    <option value="">Not linked</option>
                    {chama.members
                      .filter((m) => !m.leftAt)
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                  </select>
                )}
              </Field>
            ) : null}
          </div>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={invite}>
            Create invite link (valid 3 days, one person)
          </button>
          {inviteLink ? (
            <div className="confirm-hint" style={{ marginTop: '0.5rem' }}>
              <div style={{ wordBreak: 'break-all', fontSize: '0.85rem' }}>{inviteLink}</div>
              <div className="toolbar" style={{ marginTop: '0.4rem', marginBottom: 0 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => navigator.clipboard?.writeText(inviteLink).then(() => setFlash('Invite link copied.'), () => prompt('Invite link:', inviteLink))}
                >
                  Copy
                </button>
                <a
                  className="btn btn-secondary btn-sm"
                  target="_blank"
                  rel="noreferrer"
                  href={whatsappUrl(
                    invitedMember?.phone || null,
                    `You are invited to *${chama.name}* on ChamaFlow as ${ROLE_LABEL[inviteRole].toLowerCase()}. Open this link and sign in with your email (it works once, for 3 days):\n${inviteLink}`,
                  )}
                >
                  <MessageCircle size={14} /> Send on WhatsApp
                </a>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {code && role ? (
        <div style={{ marginTop: '0.75rem' }}>
          <div className="toolbar" style={{ marginBottom: '0.4rem' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={loadPeople}>
              People and roles
            </button>
            {role === 'chair' || role === 'treasurer' ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={async () => {
                  if (!confirm('Make a new public board link? The old link stops working.')) return;
                  const r = await rotateBoardToken(code);
                  if (!r.ok) return setFlash(r.error);
                  onUpdate(chama.id, (c) => ({ ...c, cloudBoardToken: r.data }));
                  setFlash(`New board link: ${safeBoardUrl(r.data)}`);
                }}
              >
                <RefreshCw size={14} /> New board link
              </button>
            ) : null}
          </div>
          {people ? (
            <ul className="audit-list">
              {people.map((p) => (
                <li key={p.user_id} className="audit-item row-between">
                  <span>
                    <strong>{p.display_name || 'Account'}</strong>
                    {p.is_me ? ' (you)' : ''} · {ROLE_LABEL[p.role]}
                    {p.member_ref ? ` · ${chama.members.find((m) => m.id === p.member_ref)?.name || 'linked member'}` : ''}
                  </span>
                  {role === 'chair' ? (
                    <span className="toolbar" style={{ marginBottom: 0 }}>
                      <select
                        aria-label={`Role of ${p.display_name}`}
                        value={p.role}
                        onChange={async (e) => {
                          const r = await setRole(code, p.user_id, e.target.value as Role);
                          if (!r.ok) return setFlash(r.error);
                          void loadPeople();
                        }}
                      >
                        {ROLES.map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={async () => {
                          if (!confirm(`Remove ${p.display_name || 'this account'} from the group?`)) return;
                          const r = await removeMembership(code, p.user_id);
                          if (!r.ok) return setFlash(r.error);
                          void loadPeople();
                        }}
                      >
                        Remove
                      </button>
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Groups this account belongs to, for opening on a new phone. */
export function MyCloudGroups({
  session,
  localCodes,
  onImport,
  setFlash,
}: {
  session: Session | null;
  localCodes: Set<string>;
  onImport: (c: Chama) => void;
  setFlash: (s: string) => void;
}) {
  const [groups, setGroups] = useState<{ share_code: string; role: Role; name: string }[] | null>(null);
  useEffect(() => {
    if (!session) return setGroups(null);
    let alive = true;
    void myChamas().then((r) => alive && setGroups(r.ok ? r.data : []));
    return () => {
      alive = false;
    };
  }, [session]);
  const missing = (groups || []).filter((g) => !localCodes.has(g.share_code));
  if (!session || missing.length === 0) return null;
  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Your groups in the cloud</h3>
      <ul className="audit-list">
        {missing.map((g) => (
          <li key={g.share_code} className="audit-item row-between">
            <span>
              <strong>{g.name}</strong> · {ROLE_LABEL[g.role]}
            </span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={async () => {
                const r = await pullChamaFromCloud(g.share_code);
                if (!r.ok) return setFlash(r.error);
                onImport(r.chama);
                setFlash(`Opened ${r.chama.name} on this phone.`);
              }}
            >
              Open on this phone
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function InviteBanner({
  token,
  session,
  onImport,
  onDone,
  setFlash,
}: {
  token: string;
  session: Session | null;
  onImport: (c: Chama) => void;
  onDone: () => void;
  setFlash: (s: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="card claims-card">
      <h3 style={{ marginTop: 0 }}>You have been invited to a group</h3>
      {!session ? (
        <SignInForm setFlash={setFlash} intro="Sign in with your email to accept. The invite works once and expires after 3 days." />
      ) : (
        <div className="toolbar" style={{ marginBottom: 0 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const r = await acceptInvite(token, displayNameOf(session));
              if (!r.ok) {
                setBusy(false);
                setFlash(r.error);
                if (/already a member/i.test(r.error)) onDone();
                return;
              }
              const joined = r.data[0];
              const pulled = joined ? await pullChamaFromCloud(joined.share_code) : null;
              setBusy(false);
              onDone();
              if (!pulled?.ok) return setFlash(pulled?.error || 'Joined, but could not load the group yet. Try "Your groups in the cloud".');
              onImport(pulled.chama);
              setFlash(`Joined ${pulled.chama.name} as ${ROLE_LABEL[joined!.role].toLowerCase()}.`);
            }}
          >
            Accept invite
          </button>
          <button type="button" className="btn btn-secondary" onClick={onDone}>
            Not now
          </button>
        </div>
      )}
    </div>
  );
}

/** History as recorded by the server: who pushed each entry (signed-in account) and when it arrived. */
export function ServerHistory({ chama, setFlash }: { chama: Chama; setFlash: (s: string) => void }) {
  const [rows, setRows] = useState<ServerAuditRow[] | null>(null);
  if (!chama.cloudShareCode || !chama.cloudRole) return null;
  const local = new Map((chama.auditLog || []).map((e) => [e.seq, e.hash]));
  return (
    <div className="card">
      <div className="row-between">
        <div>
          <h3 style={{ margin: 0 }}>Cloud record</h3>
          <p className="muted" style={{ margin: '0.25rem 0 0' }}>
            The server keeps its own append-only copy with the signed-in account that sent each entry.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={async () => {
            const r = await serverAuditLog(chama.cloudShareCode!, null, 200);
            if (!r.ok) return setFlash(r.error);
            setRows(r.data);
          }}
        >
          Load cloud record
        </button>
      </div>
      {rows ? (
        <ol className="audit-list" style={{ marginTop: '0.5rem' }}>
          {rows.map((r) => {
            const mismatch = local.has(r.seq) && local.get(r.seq) !== r.entry_hash;
            return (
              <li key={r.seq} className="audit-item">
                <div className="audit-meta">
                  <span className="badge">#{r.seq}</span> received {new Date(r.received_at).toLocaleString('en-KE')} · from{' '}
                  <strong>{r.actor_label || 'unknown'}</strong>
                  {r.actor_role ? ` (${r.actor_role})` : ''}
                  {mismatch ? <span className="badge badge-warn">differs from this phone</span> : null}
                </div>
                <div>{r.summary}</div>
                {r.pot_delta_cents ? (
                  <div className={r.pot_delta_cents < 0 ? 'amt-out' : 'amt-in'} style={{ fontSize: '0.85rem' }}>
                    Pot {money(fromCents(r.pot_delta_cents), chama.currency)}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}
