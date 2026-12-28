/**
 * The whole UPI payment on one card: pay, come back, say whether it worked.
 *
 *   choose  → one big Pay button (records the attempt, opens the UPI app),
 *             with QR and UPI ID one tap away for when the button fails.
 *   confirm → shown on return from the UPI app: "Did it go through?"
 *   trouble → what went wrong, the ways around it, and a ready-written
 *             WhatsApp message to the owner.
 *
 * The phase is owned by the page so it survives the UPI app reloading it.
 */

import { useState, type ReactNode } from 'react';
import {
  Check, CheckCircle2, ChevronLeft, Copy, Loader2, QrCode, RotateCcw, XCircle, AlertCircle, MessageCircle,
} from 'lucide-react';
import {
  FEE_HELP_CONTACT, UPI_ISSUES, formatINR, upiIssueMessage, whatsappUrl,
} from '@bba/shared';
import { cn } from '@/lib/cn';
import { UpiQrCode } from '@/components/common/UpiQrCode';
import { reportUpiIssue, startFeeIntent } from '@/services/feePayService';

export type PayPhase = 'choose' | 'confirm' | 'trouble';

interface Props {
  phase: PayPhase;
  setPhase: (p: PayPhase) => void;
  amountRupees: number;
  upiId: string;
  upiUrl: string;
  studentId: string;
  studentName: string;
  centreCode: string;
  centreName: string;
  month: string;
  monthLabel: string;
  billingCycle: 'MONTHLY' | 'QUARTERLY';
  intentId: string | null;
  setIntentId: (id: string | null) => void;
  submitting: boolean;
  submitError: string;
  /** Why "Yes, paid" can't be pressed yet (Ruia slot details missing), or null. */
  blockedReason: string | null;
  onConfirmPaid: (opts: { payerUnsure?: boolean }) => void;
  /** Screenshot picker, shown on the confirm step. */
  screenshotSlot?: ReactNode;
  /** A screenshot is attached: the payment is confirmed at once, with its receipt. */
  hasScreenshot?: boolean;
  /**
   * Checked before the UPI app opens (Ruia: already booked this plan?).
   * Returns a message to stop the payment, or null to go ahead. Money must
   * never move for a booking that will then be refused.
   */
  beforePay?: () => Promise<string | null>;
}

async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
  }
}

/** QR + UPI ID, the two routes that work when the app button doesn't. */
function OtherWays({ upiUrl, upiId, open: openInit = null }: { upiUrl: string; upiId: string; open?: 'qr' | null }) {
  const [open, setOpen] = useState<'qr' | null>(openInit);
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => setOpen(open === 'qr' ? null : 'qr')}
          className={cn(
            'flex items-center justify-center gap-1.5 rounded-xl border py-2.5 text-sm font-medium transition',
            open === 'qr' ? 'border-brand-primary bg-brand-primary/10 text-white' : 'border-gray-700 bg-gray-800/60 text-gray-300 hover:text-white',
          )}
        >
          <QrCode size={16} /> {open === 'qr' ? 'Hide QR' : 'Scan QR'}
        </button>
        <button
          type="button"
          onClick={async () => { await copyText(upiId); setCopied(true); setTimeout(() => setCopied(false), 2500); }}
          className={cn(
            'flex items-center justify-center gap-1.5 rounded-xl border py-2.5 text-sm font-medium transition',
            copied ? 'border-green-500 bg-green-600/20 text-green-300' : 'border-gray-700 bg-gray-800/60 text-gray-300 hover:text-white',
          )}
        >
          {copied ? <><Check size={16} /> Copied</> : <><Copy size={16} /> Copy UPI ID</>}
        </button>
      </div>
      {copied && (
        <p className="mt-2 text-center text-xs text-gray-400">
          Paste <span className="font-mono text-gray-200">{upiId}</span> in your UPI app under &ldquo;Pay to UPI ID&rdquo;.
        </p>
      )}
      {open === 'qr' && (
        <div className="mt-3 rounded-xl border border-gray-700 bg-gray-800/40 p-4">
          <UpiQrCode upiUrl={upiUrl} />
          <p className="mt-2 text-center text-xs text-gray-400">
            On another phone, open GPay / PhonePe / Paytm and scan. On this phone, take a screenshot and
            use &ldquo;Scan from gallery&rdquo;.
          </p>
        </div>
      )}
    </div>
  );
}

export function UpiPayPanel(p: Props) {
  const [issue, setIssue] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [payError, setPayError] = useState('');
  const amount = formatINR(p.amountRupees * 100, { withDecimals: false });

  const intentInput = {
    centreCode: p.centreCode,
    studentId: p.studentId,
    month: p.month,
    amountRupees: p.amountRupees,
    billingCycle: p.billingCycle,
  };

  async function handlePay() {
    setPayError('');
    if (p.beforePay) {
      setChecking(true);
      const stop = await p.beforePay().catch(() => null);
      setChecking(false);
      if (stop) { setPayError(stop); return; }
    }
    // Phase first: if the UPI app reloads this page on the way back, it
    // should reopen on "Did it go through?", not on a fresh Pay button.
    p.setPhase('confirm');
    startFeeIntent(intentInput).then((id) => { if (id) p.setIntentId(id); });
    window.location.href = p.upiUrl;
  }

  const message = upiIssueMessage({
    studentName: p.studentName,
    centreName: p.centreName,
    monthLabel: p.monthLabel,
    amountRupees: p.amountRupees,
    issueCode: issue ?? 'OTHER',
  });

  const errorBox = p.submitError ? (
    <div className="flex items-start gap-2 rounded-lg bg-red-900/30 p-3 text-sm text-red-300">
      <AlertCircle size={16} className="mt-0.5 shrink-0" /> <span>{p.submitError}</span>
    </div>
  ) : null;

  // ── choose ──────────────────────────────────────────────────────────────
  if (p.phase === 'choose') {
    return (
      <div className="space-y-4">
        <div className="rounded-2xl border border-brand-primary/30 bg-gradient-to-b from-brand-primary/15 to-transparent p-5 text-center">
          <p className="text-sm text-gray-300">Amount</p>
          <p className="mt-0.5 text-4xl font-extrabold tracking-tight text-white">{amount}</p>
          {p.blockedReason ? (
            <p className="mt-4 rounded-xl bg-amber-500/15 p-3 text-sm text-amber-200">{p.blockedReason}</p>
          ) : (
            <>
              <button
                type="button"
                onClick={handlePay}
                disabled={checking}
                className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-green-600 py-4 text-lg font-bold text-white shadow-lg shadow-green-900/40 transition hover:bg-green-500 active:scale-[0.98] disabled:opacity-60"
              >
                {checking ? <Loader2 size={20} className="animate-spin" /> : null}
                {checking ? 'Checking…' : `Pay ${amount}`}
              </button>
              <p className="mt-2 text-xs text-gray-400">Opens GPay, PhonePe, Paytm or your bank app</p>
            </>
          )}
          {payError && <p className="mt-3 rounded-lg bg-red-900/30 p-2.5 text-sm text-red-300">{payError}</p>}
        </div>

        {!p.blockedReason && (
          <div>
            <p className="mb-2 text-center text-xs text-gray-500">Button not working? Use one of these</p>
            <OtherWays upiUrl={p.upiUrl} upiId={p.upiId} />
          </div>
        )}

        <div className="space-y-2 border-t border-gray-800 pt-4">
          <button
            type="button"
            onClick={() => p.setPhase('confirm')}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-gray-600 bg-gray-800/60 py-3 text-sm font-semibold text-white transition hover:border-gray-500"
          >
            <CheckCircle2 size={16} className="text-green-400" /> I&apos;ve already paid
          </button>
          <button
            type="button"
            onClick={() => p.setPhase('trouble')}
            className="w-full py-1 text-center text-xs text-gray-400 underline-offset-2 hover:text-white hover:underline"
          >
            Payment not going through? Tell {FEE_HELP_CONTACT.name} sir
          </button>
        </div>
      </div>
    );
  }

  // ── confirm ─────────────────────────────────────────────────────────────
  if (p.phase === 'confirm') {
    return (
      <div className="space-y-4">
        <div className="rounded-2xl border border-gray-700 bg-gray-800/50 p-5 text-center">
          <p className="text-lg font-bold text-white">Did the payment go through?</p>
          <p className="mt-1 text-sm text-gray-400">
            Your UPI app shows <strong className="text-gray-200">Success</strong> or{' '}
            <strong className="text-gray-200">Completed</strong> when it has.
          </p>
        </div>

        {p.blockedReason && <p className="text-center text-xs text-amber-400">{p.blockedReason}</p>}

        {/* The screenshot is what lets the payment be confirmed at once (with
            its receipt and gate pass). Without one it is held for the office
            to check the bank, so it is asked for here, not hidden. */}
        {p.screenshotSlot}

        {errorBox}

        <button
          type="button"
          onClick={() => p.onConfirmPaid({})}
          disabled={p.submitting || !!p.blockedReason}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-green-600 py-4 text-base font-bold text-white shadow-lg shadow-green-900/40 transition hover:bg-green-500 disabled:opacity-50"
        >
          {p.submitting ? <Loader2 size={20} className="animate-spin" /> : <CheckCircle2 size={20} />}
          {p.submitting ? 'Saving…' : `Yes, ${amount} paid`}
        </button>


        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => p.setPhase('trouble')}
            disabled={p.submitting}
            className="flex items-center justify-center gap-1.5 rounded-xl border border-red-500/40 bg-red-900/15 py-3 text-sm font-semibold text-red-200 transition hover:bg-red-900/25"
          >
            <XCircle size={16} /> No, it failed
          </button>
          <button
            type="button"
            onClick={() => p.setPhase('choose')}
            disabled={p.submitting}
            className="flex items-center justify-center gap-1.5 rounded-xl border border-gray-700 bg-gray-800/60 py-3 text-sm font-semibold text-gray-200 transition hover:text-white"
          >
            <RotateCcw size={16} /> Pay again
          </button>
        </div>
        <p className="text-center text-xs text-gray-500">
          Only tap <strong>Yes</strong> after the money has left your account. If it shows pending, wait a minute first.
        </p>
      </div>
    );
  }

  // ── trouble ─────────────────────────────────────────────────────────────
  const tip = issue === 'RECEIVER'
    ? 'This usually goes away if you pay to the UPI ID directly or scan the QR, instead of the Pay button.'
    : issue === 'FAILED'
      ? 'No money was taken. Try the UPI ID or the QR below, or try again in a few minutes.'
      : issue === 'DEBITED'
        ? "Please don't pay again. Banks usually complete or return such payments within a few hours. Record it below and we will check it against our bank account."
        : null;

  return (
    <div className="space-y-4">
      <button type="button" onClick={() => { setIssue(null); p.setPhase('choose'); }}
        className="flex items-center gap-1 text-sm text-gray-400 hover:text-white">
        <ChevronLeft size={16} /> Back to payment
      </button>

      <div>
        <p className="mb-2 text-base font-semibold text-white">What happened?</p>
        <div className="space-y-2">
          {UPI_ISSUES.map((i) => (
            <button
              key={i.code}
              type="button"
              onClick={() => setIssue(i.code)}
              className={cn(
                'flex w-full items-center justify-between rounded-xl border px-4 py-3 text-left text-sm transition',
                issue === i.code ? 'border-brand-primary bg-brand-primary/10 text-white' : 'border-gray-700 bg-gray-800/50 text-gray-300 hover:border-gray-600',
              )}
            >
              {i.label}
              {issue === i.code && <Check size={16} className="shrink-0 text-brand-primary" />}
            </button>
          ))}
        </div>
      </div>

      {issue && (
        <>
          {tip && <p className="rounded-xl border border-sky-400/30 bg-sky-400/10 p-3 text-sm text-sky-100">{tip}</p>}

          {issue === 'DEBITED' ? (
            <>
              {errorBox}
              <button
                type="button"
                onClick={() => p.onConfirmPaid({ payerUnsure: true })}
                disabled={p.submitting || !!p.blockedReason}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-brand-primary py-3.5 text-sm font-bold text-white transition hover:bg-brand-primary/90 disabled:opacity-50"
              >
                {p.submitting ? <Loader2 size={18} className="animate-spin" /> : <CheckCircle2 size={18} />}
                Record my payment, please check it
              </button>
            </>
          ) : issue !== 'OTHER' && (
            <OtherWays upiUrl={p.upiUrl} upiId={p.upiId} />
          )}

          <div className="rounded-xl border border-gray-700 bg-gray-800/40 p-4">
            <p className="text-sm font-semibold text-white">Still stuck? Message {FEE_HELP_CONTACT.name} sir</p>
            <p className="mt-0.5 text-xs text-gray-400">The message is written for you. Just press Send in WhatsApp.</p>
            <pre className="mt-3 whitespace-pre-wrap rounded-lg bg-gray-900/70 p-3 font-sans text-xs leading-relaxed text-gray-300">{message}</pre>
            <a
              href={whatsappUrl(FEE_HELP_CONTACT.whatsapp, message)}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => { reportUpiIssue({ ...intentInput, issueCode: issue, intentId: p.intentId }); }}
              className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl bg-[#25D366] py-3 text-sm font-bold text-[#06301a] transition hover:brightness-105"
            >
              <MessageCircle size={18} /> Send on WhatsApp
            </a>
            <p className="mt-2 text-center text-[11px] text-gray-500">
              No WhatsApp? Call {FEE_HELP_CONTACT.display}.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
