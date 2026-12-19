/**
 * PDF statements (jsPDF, already a dependency). Loaded on demand with
 * `await import('./pdf')` so jsPDF stays out of the main bundle.
 */
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { Chama } from './types';
import { money } from './lib';
import { fromCents } from './money';
import { type Lang, t } from './i18n';
import { groupSummary, type MemberStatement } from './statements';
import { safeFileName } from './exportData';
import { verifyAuditChain } from './audit';

const BRAND: [number, number, number] = [180, 83, 9];

function when(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });
}

function footer(doc: jsPDF, text: string) {
  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFontSize(7);
    doc.setTextColor(110);
    doc.text(doc.splitTextToSize(text, 180), 14, 287);
    doc.text(`${i}/${pages}`, 196, 287, { align: 'right' });
  }
}

export function groupStatementPdf(chama: Chama, lang: Lang = 'en'): void {
  const L = t(lang);
  const m = (c: number) => money(fromCents(c), chama.currency);
  const { rows, potCents } = groupSummary(chama);
  const chain = verifyAuditChain(chama.auditLog);
  const doc = new jsPDF();
  doc.setFontSize(16);
  doc.text(chama.name, 14, 18);
  doc.setFontSize(10);
  doc.text(`${L.groupStatement} · ${L.cycle} ${chama.currentCycle} · ${L.pot} ${m(potCents)}`, 14, 26);
  doc.text(`${L.generated} ${when(new Date().toISOString())} · history ${chain.ok ? `verified (${chain.length} entries)` : 'CHECK FAILED'}`, 14, 31);
  autoTable(doc, {
    startY: 36,
    head: [[L.member, L.contributed, L.pendingClaims, L.payouts, L.fines, L.loanBalance]],
    body: rows.map(({ member, totals: x }) => [
      member.leftAt ? `${member.name} (${L.left} ${member.leftAt})` : member.name,
      m(x.contributedCents),
      m(x.pendingClaimsCents),
      m(x.payoutsCents),
      m(x.finesCents),
      m(x.loanBalanceCents),
    ]),
    headStyles: { fillColor: BRAND },
    styles: { fontSize: 8 },
  });
  footer(doc, L.footer);
  doc.save(`${safeFileName(chama.name)}-statement-cycle-${chama.currentCycle}.pdf`);
}

export function memberStatementPdf(st: MemberStatement, lang: Lang = 'en'): void {
  const L = t(lang);
  const m = (c: number) => money(fromCents(c), st.currency);
  const x = st.totals;
  const doc = new jsPDF();
  doc.setFontSize(15);
  doc.text(`${L.statement}: ${st.member.name}`, 14, 18);
  doc.setFontSize(10);
  doc.text(`${st.chamaName} · ${L.generated} ${when(st.generatedAt)}`, 14, 25);
  doc.text(
    `${L.phone}: ${st.member.phone || '-'} · ${L.joined}: ${st.member.joinedAt}${st.member.leftAt ? ` · ${L.left}: ${st.member.leftAt}` : ''}`,
    14,
    30,
  );
  autoTable(doc, {
    startY: 35,
    body: [
      [L.contributed, m(x.contributedCents)],
      [L.pendingClaims, m(x.pendingClaimsCents)],
      [L.payouts, m(x.payoutsCents)],
      [L.fines, m(x.finesCents)],
      [L.loansTaken, m(x.loansTakenCents)],
      [L.interest, m(x.interestCents)],
      [L.repaid, m(x.repaidCents)],
      [L.loanBalance, m(x.loanBalanceCents)],
      [L.netSavings, m(x.netSavingsCents)],
    ],
    theme: 'plain',
    styles: { fontSize: 9 },
    columnStyles: { 1: { halign: 'right', fontStyle: 'bold' } },
  });
  const y = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 80;
  autoTable(doc, {
    startY: y + 6,
    head: [[L.date, L.type, L.cycle, L.amount, L.ref, L.note]],
    body: st.lines.length
      ? st.lines.map((r) => {
          const flag = L[`status_${r.status}`];
          return [r.date, `${L[`kind_${r.kind}`]}${flag ? ` (${flag})` : ''}`, r.cycle ?? '', m(r.amountCents), r.ref, r.note];
        })
      : [[L.noEntries, '', '', '', '', '']],
    headStyles: { fillColor: BRAND },
    styles: { fontSize: 8 },
  });
  footer(doc, L.footer);
  doc.save(`${safeFileName(st.chamaName)}-${safeFileName(st.member.name)}-statement.pdf`);
}
