/**
 * Monthly accounts pack for the CA — emailed to the owner on the 1st.
 *
 * Everything the app already knows about last month's money, as spreadsheets
 * (CSV, opens in Excel) attached to one email:
 *   1_Fee_Receipts.csv     every fee received (sales), incl. refunds marked
 *   2_Court_Bookings.csv   confirmed court hire (sales)
 *   3_Salaries.csv         coach payroll for the month
 *   4_Expenses.csv         approved centre expenses
 * The email body has the totals. The owner forwards it to the CA with the
 * bank statement, which only the bank has.
 *
 * Also callable on demand (any month, optionally straight to the CA).
 */

import { onSchedule } from 'firebase-functions/v2/scheduler';
import { onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { db } from '../admin.js';
import { sendMail } from '../fees/mailer.js';
import { requireAdminLike } from '../http/requireAdmin.js';
import { addMonths, formatMonthLabel, istNow, toCsv, COMPANY } from '@bba/shared';
import { esc } from './opsDay.js';

const REGION = 'asia-south1';
const OWNER = 'prdeshpande2504@gmail.com';

const rupees = (paise: unknown) => Math.round(Number(paise ?? 0)) / 100;
const istDate = (iso: string | null | undefined) => (iso ? istNow(new Date(iso)).date : '');

export async function buildCaPack(month: string) {
  const [y, m] = month.split('-').map(Number);
  const start = `${month}-01`;
  const end = `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  // paidAt is stored in UTC; widen by a day each side and filter in IST.
  const fromIso = new Date(Date.parse(`${start}T00:00:00+05:30`) - 86_400_000).toISOString();
  const toIso = new Date(Date.parse(`${end}T23:59:59+05:30`) + 86_400_000).toISOString();

  const [centresSnap, payments, court, expenses, payroll] = await Promise.all([
    db.collection('centres').get(),
    db.collection('payments').where('paidAt', '>=', fromIso).where('paidAt', '<=', toIso).get(),
    db.collection('courtBookings').where('date', '>=', start).where('date', '<=', end).get(),
    db.collection('centreExpenses').where('yearMonth', '==', month).get(),
    db.collection('payrollRuns').where('month', '==', month).get(),
  ]);
  const centreName = new Map(centresSnap.docs.map((d) => [d.id, (d.data().name as string) ?? d.id]));

  const studentIds = Array.from(new Set(payments.docs.map((d) => d.data().studentId as string).filter(Boolean)));
  const studentName = new Map<string, { name: string; ext: string }>();
  for (let i = 0; i < studentIds.length; i += 30) {
    const snap = await db.collection('students').where('__name__', 'in', studentIds.slice(i, i + 30)).get();
    snap.docs.forEach((d) => studentName.set(d.id, { name: (d.data().name as string) ?? '', ext: (d.data().externalStudentId as string) ?? '' }));
  }

  // ── Fee receipts ──
  const feeRows = payments.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .filter((p) => istDate(p.paidAt).slice(0, 7) === month && (p.status === 'PAID' || p.status === 'REFUNDED'))
    .sort((a, b) => String(a.paidAt).localeCompare(String(b.paidAt)));
  const feesPaid = feeRows.filter((p) => p.status === 'PAID').reduce((t, p) => t + rupees(p.totalAmountPaise), 0);
  const feesRefunded = feeRows.filter((p) => p.status === 'REFUNDED').reduce((t, p) => t + rupees(p.totalAmountPaise), 0);
  const feeCsv = toCsv(
    ['Date received', 'Invoice no', 'Student', 'Student ID', 'Centre', 'For month', 'Covers until', 'Billing', 'Amount (Rs)', 'Mode', 'Status', 'Recorded via'],
    feeRows.map((p) => [
      istDate(p.paidAt), p.externalInvoiceNo ?? '', studentName.get(p.studentId)?.name ?? '', studentName.get(p.studentId)?.ext ?? '',
      centreName.get(p.centreId) ?? p.centreId, p.month, p.coverageEndMonth ?? p.month, p.billingCycle ?? 'MONTHLY',
      rupees(p.totalAmountPaise), p.method ?? '', p.status, p.paymentSource ?? 'ADMIN',
    ]),
  );

  // ── Court hire ──
  const courtRows = court.docs.map((d) => d.data()).filter((b) => b.status === 'CONFIRMED')
    .sort((a, b) => `${a.date}${a.startHour}`.localeCompare(`${b.date}${b.startHour}`));
  const courtTotal = courtRows.reduce((t, b) => t + rupees(b.amountPaise), 0);
  const courtCsv = toCsv(
    ['Date', 'Start', 'Hours', 'Booked by', 'Phone', 'Centre', 'Court (Rs)', 'Add-ons (Rs)', 'Guests (Rs)', 'Total (Rs)', 'Monthly plan'],
    courtRows.map((b) => [
      b.date, b.startHour, b.hours, b.bookerName, b.bookerPhone, centreName.get(b.centreId) ?? b.centreId,
      rupees(b.courtPaise), rupees(b.addOnsPaise), rupees(b.guestPaise), rupees(b.amountPaise), b.planId ? 'Yes' : '',
    ]),
  );

  // ── Salaries ──
  const payRows = payroll.docs.map((d) => d.data()).sort((a, b) => String(a.staffName).localeCompare(String(b.staffName)));
  const salaryNet = payRows.reduce((t, r) => t + rupees(r.netPayPaise), 0);
  const salaryUnpaid = payRows.filter((r) => r.status !== 'PAID').length;
  const salaryCsv = toCsv(
    ['Coach', 'Type', 'Sessions', 'Basic (Rs)', 'Per-session pay (Rs)', 'Allowances (Rs)', 'Gross (Rs)', 'Prof. tax (Rs)', 'TDS (Rs)', 'Advance recovery (Rs)', 'Other deductions (Rs)', 'Net pay (Rs)', 'Status', 'Paid on', 'UTR / Ref'],
    payRows.map((r) => [
      r.staffName, r.employmentType, r.sessionsCount, rupees(r.basicPaise), rupees(r.perSessionPayPaise), rupees(r.allowancesPaise),
      rupees(r.grossPayPaise), rupees(r.professionalTaxPaise), rupees(r.tdsPaise), rupees(r.advanceRecoveryPaise),
      rupees(r.otherDeductionsPaise), rupees(r.netPayPaise), r.status, istDate(r.paidAt), r.paymentRef ?? '',
    ]),
  );

  // ── Expenses ── (rows from before approval existed have no status: approved)
  const expRows = expenses.docs.map((d) => d.data()).filter((e) => (e.status ?? 'APPROVED') === 'APPROVED')
    .sort((a, b) => String(a.expenseDate).localeCompare(String(b.expenseDate)));
  const pendingExpenses = expenses.docs.filter((d) => d.data().status === 'PENDING').length;
  const expTotal = expRows.reduce((t, e) => t + rupees(e.amountPaise), 0);
  const expCsv = toCsv(
    ['Date', 'Centre', 'Category', 'Description', 'Amount (Rs)', 'Receipt attached in app'],
    expRows.map((e) => [e.expenseDate, centreName.get(e.centreId) ?? e.centreId, e.category, e.description, rupees(e.amountPaise), e.receiptPath ? 'Yes' : 'No']),
  );

  const label = formatMonthLabel(month);
  const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  const warnings = [
    salaryUnpaid ? `${salaryUnpaid} payroll entr${salaryUnpaid === 1 ? 'y is' : 'ies are'} not marked PAID yet — approve and pay in Admin → Payroll, then re-send this pack.` : '',
    pendingExpenses ? `${pendingExpenses} expense${pendingExpenses === 1 ? ' is' : 's are'} still pending approval and not included.` : '',
    feesRefunded ? `${inr(feesRefunded)} of refunds are listed (status REFUNDED) and not counted in fee receipts.` : '',
  ].filter(Boolean);

  const tr = (k: string, v: string) => `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee">${k}</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;font-weight:600">${v}</td></tr>`;
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:620px;color:#1f2937">
  <h2 style="margin:0 0 4px;color:#0D1B2A">${esc(COMPANY.legalName)} — accounts for ${esc(label)}</h2>
  <p style="margin:0 0 14px;color:#64748b;font-size:13px">Generated from the BBA app on ${esc(istNow().date)}. Spreadsheets attached.</p>
  <table style="border-collapse:collapse;font-size:14px;width:100%">
    ${tr(`Fee receipts (${feeRows.filter((p) => p.status === 'PAID').length})`, inr(feesPaid))}
    ${tr(`Court hire (${courtRows.length} bookings)`, inr(courtTotal))}
    ${tr('<strong>Total income recorded in the app</strong>', inr(feesPaid + courtTotal))}
    ${tr(`Salaries — net (${payRows.length} coaches)`, inr(salaryNet))}
    ${tr(`Expenses (${expRows.length})`, inr(expTotal))}
  </table>
  ${warnings.length ? `<div style="margin-top:14px;padding:10px 12px;background:#fff7ed;border-radius:8px;font-size:13px">${warnings.map((w) => `• ${esc(w)}`).join('<br>')}</div>` : ''}
  <p style="margin-top:16px;font-size:13px"><strong>Before forwarding to the CA, attach:</strong> the Union Bank statement for ${esc(label)} (Excel), and any purchase bills or invoices not recorded in the app.</p>
  <p style="font-size:12px;color:#94a3b8">Fees paid directly to Bandra Gymkhana are not in the app and are not included. Expenses in the "Coach salary" category, if any, may overlap with the payroll sheet.</p>
</div>`;

  const files = [
    { filename: `1_Fee_Receipts_${month}.csv`, content: feeCsv, contentType: 'text/csv' },
    { filename: `2_Court_Bookings_${month}.csv`, content: courtCsv, contentType: 'text/csv' },
    { filename: `3_Salaries_${month}.csv`, content: salaryCsv, contentType: 'text/csv' },
    { filename: `4_Expenses_${month}.csv`, content: expCsv, contentType: 'text/csv' },
  ];
  return {
    subject: `${COMPANY.legalName} — CA pack for ${label}`,
    html,
    files,
    totals: { feesPaid, feesRefunded, courtTotal, salaryNet, expTotal, warnings: warnings.length },
  };
}

/** 1st of each month, 9 AM IST: last month's pack to the owner. */
export const monthlyCaPack = onSchedule(
  { schedule: '0 9 1 * *', timeZone: 'Asia/Kolkata', region: REGION, timeoutSeconds: 300 },
  async () => {
    const month = addMonths(istNow().date.slice(0, 7), -1);
    const pack = await buildCaPack(month);
    await sendMail({ to: OWNER, subject: pack.subject, html: pack.html, files: pack.files });
    logger.info('[caPack] sent', { month, ...pack.totals });
  },
);

/**
 * POST { month?: 'YYYY-MM' (default last month), to?: 'ca@example.com' }
 * Re-sends a pack — e.g. after approving payroll — to the owner, or straight to the CA.
 */
export const sendCaPack = onRequest(
  { region: REGION, cors: true, timeoutSeconds: 300 },
  async (req, res): Promise<void> => {
    if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
    if (!(await requireAdminLike(req, res, { superAdminOnly: true }))) return;
    const month = String(req.body?.month ?? addMonths(istNow().date.slice(0, 7), -1));
    const to = String(req.body?.to ?? OWNER).trim();
    if (!/^\d{4}-\d{2}$/.test(month)) { res.status(400).json({ ok: false, error: 'month must be YYYY-MM' }); return; }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { res.status(400).json({ ok: false, error: 'to must be an email address' }); return; }
    try {
      const pack = await buildCaPack(month);
      await sendMail({ to, cc: to === OWNER ? undefined : OWNER, subject: pack.subject, html: pack.html, files: pack.files });
      res.json({ ok: true, month, to, ...pack.totals });
    } catch (err) {
      logger.error('[sendCaPack] failed', { err });
      res.status(500).json({ ok: false, error: (err as Error)?.message ?? 'Internal error' });
    }
  },
);
