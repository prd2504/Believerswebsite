/**
 * A student's personal fee link (/fees?k=…): copy it, send it on WhatsApp,
 * or reset it so an old copy stops working. For a whole centre at once, see
 * CentreFeeLinksDialog below.
 */

import { useEffect, useState } from 'react';
import { Check, Copy, Link2, Loader2, MessageCircle, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import { feeLinkShareMessage, normaliseIndianPhone, whatsappUrl } from '@bba/shared';
import {
  getCentreFeeLinks, getStudentFeeLink, resetStudentFeeLink, type CentreFeeLink,
} from '@/services/feePayService';

async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
  }
}

function waLink(phone: string | null | undefined, text: string): string | null {
  const e164 = phone ? normaliseIndianPhone(phone) : null;
  return e164 ? whatsappUrl(e164, text) : null;
}

export function FeeLinkDialog({ studentId, studentName, phone, onClose }: {
  studentId: string;
  studentName: string;
  phone: string | null;
  onClose: () => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    getStudentFeeLink(studentId).then(setUrl).catch((e) => setError(e instanceof Error ? e.message : 'Could not load the link'));
  }, [studentId]);

  async function reset() {
    if (!window.confirm(`Make a new link for ${studentName}? The old one stops working straight away.`)) return;
    setBusy(true);
    try {
      setUrl(await resetStudentFeeLink(studentId));
      toast.success('New link made. Send it to the parent again.');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not reset the link');
    } finally {
      setBusy(false);
    }
  }

  const message = url ? feeLinkShareMessage(studentName, url) : '';
  const wa = url ? waLink(phone, message) : null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center sm:p-4">
      <div className="w-full max-w-md rounded-t-2xl bg-white shadow-xl sm:rounded-2xl">
        <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-brand-secondary">
            <Link2 size={16} /> Fee link · {studentName}
          </h3>
          <button onClick={onClose} className="btn-ghost p-1.5"><X size={16} /></button>
        </div>
        <div className="space-y-3 p-4">
          <p className="text-xs text-gray-500">
            Opens this student&apos;s payment with everything filled in. It stays the same every month, and is
            also in every receipt email.
          </p>
          {error && <p className="rounded-lg bg-red-50 p-2.5 text-xs text-red-700">{error}</p>}
          {!url && !error && <div className="flex justify-center py-4"><Loader2 className="animate-spin text-gray-400" /></div>}
          {url && (
            <>
              <p className="break-all rounded-lg bg-gray-50 p-2.5 font-mono text-xs text-gray-700">{url}</p>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" className="btn-secondary justify-center text-xs"
                  onClick={async () => { await copyText(message); setCopied(true); setTimeout(() => setCopied(false), 2000); }}>
                  {copied ? <><Check size={14} /> Copied</> : <><Copy size={14} /> Copy message</>}
                </button>
                {wa ? (
                  <a href={wa} target="_blank" rel="noopener noreferrer"
                    className="flex items-center justify-center gap-1.5 rounded-lg bg-[#25D366] px-3 py-2 text-xs font-semibold text-[#06301a]">
                    <MessageCircle size={14} /> WhatsApp parent
                  </a>
                ) : (
                  <span className="flex items-center justify-center rounded-lg bg-gray-100 px-3 py-2 text-center text-[11px] text-gray-500">
                    No valid phone on file
                  </span>
                )}
              </div>
              <button type="button" onClick={reset} disabled={busy}
                className="flex w-full items-center justify-center gap-1.5 py-1 text-xs text-gray-500 hover:text-red-600 disabled:opacity-50">
                <RefreshCw size={12} /> Reset link (old one stops working)
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function CentreFeeLinksDialog({ centreCode, centreName, onClose }: {
  centreCode: string;
  centreName: string;
  onClose: () => void;
}) {
  const [links, setLinks] = useState<CentreFeeLink[] | null>(null);
  const [error, setError] = useState('');
  const [copiedAll, setCopiedAll] = useState(false);

  useEffect(() => {
    getCentreFeeLinks(centreCode).then(setLinks).catch((e) => setError(e instanceof Error ? e.message : 'Could not load the links'));
  }, [centreCode]);

  const allText = (links ?? []).map((l) => `${l.name}\n${l.url}`).join('\n\n');

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center sm:p-4">
      <div className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-t-2xl bg-white shadow-xl sm:rounded-2xl">
        <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-brand-secondary">
            <Link2 size={16} /> Fee links · {centreName}
          </h3>
          <button onClick={onClose} className="btn-ghost p-1.5"><X size={16} /></button>
        </div>
        <div className="space-y-3 overflow-y-auto p-4">
          {error && <p className="rounded-lg bg-red-50 p-2.5 text-xs text-red-700">{error}</p>}
          {!links && !error && <div className="flex justify-center py-6"><Loader2 className="animate-spin text-gray-400" /></div>}
          {links && (
            <>
              <p className="text-xs text-gray-500">
                {links.length} active student{links.length === 1 ? '' : 's'}. Send each family their own link once;
                it works every month.
              </p>
              <button type="button" className="btn-secondary w-full justify-center text-xs"
                onClick={async () => { await copyText(allText); setCopiedAll(true); setTimeout(() => setCopiedAll(false), 2000); }}>
                {copiedAll ? <><Check size={14} /> Copied all</> : <><Copy size={14} /> Copy all (name and link)</>}
              </button>
              <div className="divide-y divide-gray-100 rounded-lg border border-gray-100">
                {links.map((l) => {
                  const wa = waLink(l.phone, feeLinkShareMessage(l.name, l.url));
                  return (
                    <div key={l.studentId} className="flex items-center gap-2 px-3 py-2">
                      <span className="min-w-0 flex-1 truncate text-sm text-brand-secondary">{l.name}</span>
                      <button type="button" className="btn-ghost p-1.5" aria-label={`Copy ${l.name}'s link`}
                        onClick={async () => { await copyText(feeLinkShareMessage(l.name, l.url)); toast.success(`Copied ${l.name}'s message`); }}>
                        <Copy size={14} />
                      </button>
                      {wa ? (
                        <a href={wa} target="_blank" rel="noopener noreferrer" aria-label={`WhatsApp ${l.name}`}
                          className="rounded-lg p-1.5 text-[#128C7E] hover:bg-green-50">
                          <MessageCircle size={16} />
                        </a>
                      ) : <span className="w-7" />}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
