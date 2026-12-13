/**
 * Fee payment helpers shared by the /fees page, the coach register and the
 * Cloud Functions: personal fee links, the UPI payment string, the "UPI
 * problem" message a parent sends to the owner, and cash-held totals.
 */

/** Who a parent contacts when a UPI payment won't go through. */
export const FEE_HELP_CONTACT = {
  name: 'Prathamesh',
  /** International format, no + or spaces — what wa.me expects. */
  whatsapp: '919022102921',
  display: '90221 02921',
} as const;

/** The query parameter a personal fee link carries: /fees?k=<token>. */
export const FEE_LINK_PARAM = 'k';

/** Tokens are 32 hex characters (a UUID without dashes). */
export function isFeeLinkToken(s: string | null | undefined): s is string {
  return !!s && /^[a-f0-9]{32}$/.test(s);
}

export function feeLinkUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/fees?${FEE_LINK_PARAM}=${token}`;
}

/** The upi://pay string for the QR code and the "open UPI app" button. */
export function upiPayUrl(input: {
  upiId: string;
  payeeName: string;
  amountRupees: number;
  note: string;
}): string {
  const q = [
    `pa=${encodeURIComponent(input.upiId)}`,
    `pn=${encodeURIComponent(input.payeeName)}`,
    `am=${Math.round(input.amountRupees)}`,
    'cu=INR',
    // UPI notes are cut short by most apps and some reject unusual characters.
    `tn=${encodeURIComponent(input.note.replace(/[^A-Za-z0-9 .-]/g, '').slice(0, 40).trim() || 'BBA Fee')}`,
  ];
  return `upi://pay?${q.join('&')}`;
}

/**
 * What went wrong, in the parent's words. `text` is the line that goes into
 * the message to the owner.
 */
export const UPI_ISSUES = [
  {
    code: 'RECEIVER',
    label: 'App says receiver or bank problem',
    text: 'GPay / PhonePe is showing a problem with the receiver or the bank.',
  },
  {
    code: 'FAILED',
    label: 'Payment failed, no money debited',
    text: 'The payment failed and no money was debited.',
  },
  {
    code: 'DEBITED',
    label: 'Money debited but app shows failed or pending',
    text: 'The money was debited from my account but the app shows failed or pending.',
  },
  {
    code: 'OTHER',
    label: 'Something else',
    text: 'I am not able to complete the payment.',
  },
] as const;
export type UpiIssueCode = (typeof UPI_ISSUES)[number]['code'];

export function upiIssueText(code: string): string {
  return UPI_ISSUES.find((i) => i.code === code)?.text ?? UPI_ISSUES[UPI_ISSUES.length - 1].text;
}

/**
 * The WhatsApp message a parent sends when UPI fails. Plain lines with blank
 * lines between blocks, no bullets or symbols, so it reads like a person wrote it.
 */
export function upiIssueMessage(input: {
  studentName: string;
  centreName: string;
  monthLabel: string;
  amountRupees: number;
  issueCode: string;
}): string {
  const amount = `Rs ${Math.round(input.amountRupees).toLocaleString('en-IN')}`;
  return [
    `${FEE_HELP_CONTACT.name} sir,`,
    '',
    'There is a UPI issue while paying the fees.',
    '',
    `Student: ${input.studentName}`,
    `Centre: ${input.centreName}`,
    `Month: ${input.monthLabel}`,
    `Amount: ${amount}`,
    '',
    upiIssueText(input.issueCode),
    '',
    'Please help.',
    'Thank you',
  ].join('\n');
}

export function whatsappUrl(phoneIntl: string, text: string): string {
  return `https://wa.me/${phoneIntl.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
}

/**
 * Which month a returning payer most likely wants to pay: the current fee
 * month, or the month after their cover ends when they are already paid up.
 */
export function suggestFeeMonth(
  currentFeeMonth: string,
  coveredThrough: string | null | undefined,
): { month: string; paidUpThrough: string | null } {
  if (!coveredThrough || coveredThrough < currentFeeMonth) {
    return { month: currentFeeMonth, paidUpThrough: null };
  }
  const [y, m] = coveredThrough.split('-').map(Number);
  const d = new Date(y, m, 1); // month after coveredThrough
  const next = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  return { month: next, paidUpThrough: coveredThrough };
}

export interface CashHeldPayment {
  id: string;
  totalAmountPaise: number;
  status: string;
  cashStatus?: string | null;
  cashCollectedBy?: { uid: string; name: string } | null;
}

export interface CashHeldSummary {
  uid: string;
  name: string;
  totalPaise: number;
  count: number;
  paymentIds: string[];
}

/** Cash still with each collector, largest first. Refunded/waived payments don't count. */
export function summariseCashHeld(payments: CashHeldPayment[]): CashHeldSummary[] {
  const by = new Map<string, CashHeldSummary>();
  for (const p of payments) {
    if (p.cashStatus !== 'WITH_COLLECTOR' || !p.cashCollectedBy) continue;
    if (p.status !== 'PAID' && p.status !== 'PENDING') continue;
    const k = p.cashCollectedBy.uid;
    const cur = by.get(k) ?? { uid: k, name: p.cashCollectedBy.name, totalPaise: 0, count: 0, paymentIds: [] };
    cur.totalPaise += p.totalAmountPaise || 0;
    cur.count += 1;
    cur.paymentIds.push(p.id);
    by.set(k, cur);
  }
  return [...by.values()].sort((a, b) => b.totalPaise - a.totalPaise);
}

/** The WhatsApp message the office sends a parent with their personal link. */
export function feeLinkShareMessage(studentName: string, url: string): string {
  return [
    'Hi,',
    '',
    `This is the fee payment link for ${studentName} at BBA Sports Academy.`,
    '',
    url,
    '',
    'Open it any month to pay the fees in a couple of taps. Please save this message.',
    '',
    'Thank you',
    'BBA Sports Academy',
  ].join('\n');
}
