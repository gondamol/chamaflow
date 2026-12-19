export interface Member {
  id: string;
  name: string;
  phone: string;
  joinedAt: string;
  /** Set when the member left the group. Members are never deleted (history stays readable). */
  leftAt?: string;
}

/** confirmed = treasurer verified (counts in pot). claimed = "Nililipa!" awaiting check. */
export type ContributionStatus = 'confirmed' | 'claimed' | 'rejected';

export interface Contribution {
  id: string;
  memberId: string;
  amount: number;
  date: string;
  note: string;
  cycle: number;
  /** Defaults to confirmed for legacy records. */
  status: ContributionStatus;
  /** M-Pesa confirmation code when available */
  mpesaCode: string;
  /** When a claim was confirmed or rejected */
  resolvedAt?: string;
  resolveNote?: string;
  /** Set on a correcting entry: id of the entry it reverses (amount is the negation). */
  reversalOf?: string;
}

export interface Payout {
  id: string;
  memberId: string;
  amount: number;
  date: string;
  cycle: number;
  note: string;
  reversalOf?: string;
}

export interface Fine {
  id: string;
  memberId: string;
  amount: number;
  date: string;
  reason: string;
  paid: boolean;
  reversalOf?: string;
}

/** How often the group meets / advances the merry-go-round. */
export type CycleFrequency = 'weekly' | 'biweekly' | 'monthly';

/** Group operating mode — hybrid is most Kenyan chamas. */
export type ChamaMode = 'mgr' | 'table' | 'hybrid' | 'welfare';

/** reversed = disbursement cancelled by a reversing entry (see Loan.reversalOf). */
export type LoanStatus = 'active' | 'repaid' | 'defaulted' | 'reversed';

export interface Loan {
  id: string;
  memberId: string;
  principal: number;
  /** Interest as percent of principal (e.g. 10 = 10%) */
  interestRate: number;
  interestAmount: number;
  totalDue: number;
  repaid: number;
  issuedAt: string;
  dueDate: string;
  guarantorIds: string[];
  note: string;
  status: LoanStatus;
  cycle: number;
  reversalOf?: string;
}

export interface LoanRepayment {
  id: string;
  loanId: string;
  memberId: string;
  amount: number;
  date: string;
  mpesaCode: string;
  note: string;
  reversalOf?: string;
}

/** Payment rail preference — bank-agnostic progressive formalisation. */
export type PaymentPartner = 'manual' | 'mpesa_stk' | 'bank_label';

export interface Chama {
  id: string;
  name: string;
  description: string;
  contributionAmount: number;
  currency: 'KES' | 'USD';
  cycleDay: number; // day of month expected (monthly mode)
  /** Meeting cadence for the MGR calendar */
  cycleFrequency: CycleFrequency;
  /** Next contribution / payout meeting (YYYY-MM-DD) */
  nextMeetingDate: string;
  currentCycle: number;
  /** Buy Goods Till (or Till label) */
  mpesaTill: string;
  /** Optional Paybill number */
  mpesaPaybill: string;
  /** Account / chama ref for Paybill */
  mpesaAccountRef: string;
  paymentPartner: PaymentPartner;
  mode: ChamaMode;
  adminName: string;
  adminPhone: string;
  members: Member[];
  contributions: Contribution[];
  payouts: Payout[];
  fines: Fine[];
  loans: Loan[];
  loanRepayments: LoanRepayment[];
  payoutOrder: string[]; // member ids in merry-go-round order
  createdAt: string;
  /** Cloud multi-device share code (Supabase). Null = local only. */
  cloudShareCode: string | null;
  cloudSyncedAt: string | null;
  /** Optimistic concurrency for cloud push */
  cloudRev: number;
  /** Fingerprint of the ledger content last acknowledged by / pulled from the cloud */
  cloudSyncedFingerprint?: string;
  /** This device's signed-in role in a protected cloud group (absent = unprotected / local) */
  cloudRole?: Role;
  /** Member record linked to the signed-in account (for "my statement", own-phone STK) */
  cloudMemberRef?: string | null;
  /** Random token for the public board link of a protected group (not a credential) */
  cloudBoardToken?: string | null;
  /**
   * Append-only, hash-chained history of every change (see audit.ts). Entries are
   * never edited or removed; mistakes are fixed with reversing entries.
   */
  auditLog: AuditEntry[];
}

export type Role = 'chair' | 'treasurer' | 'secretary' | 'member';

export type AuditAction =
  | 'ledger.genesis'
  | 'chama.create'
  | 'settings.update'
  | 'member.add'
  | 'member.update'
  | 'member.leave'
  | 'contribution.record'
  | 'contribution.claim'
  | 'contribution.confirm'
  | 'contribution.reject'
  | 'contribution.reverse'
  | 'payout.record'
  | 'payout.reverse'
  | 'fine.record'
  | 'fine.reverse'
  | 'loan.issue'
  | 'loan.repay'
  | 'loan.default'
  | 'loan.reverse'
  | 'repayment.reverse'
  | 'cycle.advance'
  | 'order.change'
  | 'backup.restore';

export interface AuditEntry {
  id: string;
  /** 1-based position in the chain */
  seq: number;
  /** ISO time on the recording device */
  at: string;
  /** Who made the change (device user label; server adds the signed-in identity) */
  actor: string;
  action: AuditAction;
  /** id of the record changed, when there is one */
  target?: string;
  /** Human-readable one-liner, e.g. "Confirmed KES 2,000.00 from Amina (QH12ABC)" */
  summary: string;
  /** Signed amount in integer cents moved into (+) or out of (-) the pot, when relevant */
  potDeltaCents?: number;
  /** Before/after values for settings and member edits */
  data?: Record<string, unknown>;
  /** hash of the previous entry ('' for the first) */
  prevHash: string;
  /** sha256 over the canonical entry without `hash` */
  hash: string;
}

/** One row on the merry-go-round calendar. */
export interface CalendarSlot {
  index: number;
  memberId: string;
  memberName: string;
  expectedDate: string;
  status: 'received' | 'next' | 'upcoming';
  label: string;
}

export interface AppState {
  chamas: Chama[];
  activeChamaId: string | null;
  /** Name recorded as the actor in the audit log for changes made on this device */
  actorName?: string;
}

/** Read-only snapshot encoded into a share link (no backend). */
export interface PublicBoardSnapshot {
  v: 1;
  name: string;
  cycle: number;
  amount: number;
  currency: string;
  till: string;
  nextName: string | null;
  nextOrder: number | null;
  /** Compact upcoming payouts for the share link */
  upcoming?: { name: string; date: string; isNext: boolean }[];
  members: PublicBoardMember[];
  updatedAt: string;
  /** Optional live cloud code if group uses multi-device */
  liveCode?: string | null;
}

export type BoardMemberStatus = 'paid' | 'claimed' | 'pending';

export interface PublicBoardMember {
  name: string;
  paid: number;
  status: BoardMemberStatus;
  order: number;
  isNext: boolean;
}
