const FUNCTIONS_BASE = import.meta.env.VITE_FUNCTIONS_BASE_URL
  || `https://${import.meta.env.VITE_FUNCTIONS_REGION || 'asia-south1'}-${import.meta.env.VITE_FIREBASE_PROJECT_ID}.cloudfunctions.net`;

/**
 * Parse a fetch Response as JSON, but degrade gracefully when the server
 * returns a non-JSON body (e.g. a plain-text "Internal Server Error" 500 page).
 * Throws a readable error instead of "Unexpected token 'I'…".
 */
async function parseJsonResponse(res: Response, fallbackMsg: string): Promise<any> {
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    if (!res.ok) {
      throw new Error(
        `${fallbackMsg} (HTTP ${res.status}). The server returned: ${text.slice(0, 120)}`,
      );
    }
    throw new Error(`${fallbackMsg}: unexpected response from server.`);
  }
  if (!res.ok) throw new Error(data?.error || `${fallbackMsg} (HTTP ${res.status})`);
  return data;
}

export interface FeeSubmissionResult {
  paymentId: string;
  externalInvoiceNo: string;
  externalStudentId: string;
  studentName: string;
  /** The amount matched no plan price, so the payment awaits admin verification. */
  pendingVerification?: boolean;
  /** Why it was held: the parent was unsure, the amount matched no plan, or no screenshot came with it. */
  pendingReason?: 'PAYER_UNSURE' | 'AMOUNT_MISMATCH' | 'NO_PROOF' | null;
  /** Opens this student's own payment screen next time — kept on the phone. */
  feeLinkToken?: string | null;
  /** This month was already recorded for the student (a retry, or paid before). */
  alreadyRecorded?: boolean;
}

export interface CentreOption {
  id: string;
  name: string;
  city: string;
  centreCode: string | null;
}

export interface StudentSearchResult {
  studentId: string;
  name: string;
  maskedPhone: string;
  externalStudentId: string | null;
  batchName: string;
  monthlyFeeRupees: number;
  daysPerWeek: number;
  /** Available frequency plans from the student's batch (empty for new registrations). */
  frequencyPlans: Array<{ daysPerWeek: number; monthlyFeePaise: number }>;
  /** An email is on file, so the receipt has somewhere to go without asking. */
  hasEmail?: boolean;
  /** No usable mobile on file — the page asks for one, with an email. */
  needsPhone?: boolean;
  /** Last month already paid for (credits included). */
  coveredThrough?: string | null;
}

export interface RegisterStudentResult {
  studentId: string;
  name: string;
  maskedPhone: string;
  /** True when an existing matching student was reused rather than created. */
  reused?: boolean;
}

export interface ExistingPlayer {
  studentId: string;
  name: string;
  maskedPhone: string;
}

/** Discriminated result: either a student to use, or a set of players already on that phone. */
export type RegisterOutcome =
  | { kind: 'student'; student: RegisterStudentResult }
  | { kind: 'phoneHasPlayers'; existingPlayers: ExistingPlayer[] };

/** Active centres for the /fees page — plain HTTP GET (faster cold load than the Firestore SDK). */
export async function fetchActiveCentres(): Promise<CentreOption[]> {
  const res = await fetch(`${FUNCTIONS_BASE}/listCentres`);
  const data = await parseJsonResponse(res, 'Failed to load centres');
  return data.centres;
}

export interface StudentSearchResponse {
  /** Up to 8 ACTIVE / ON_HOLD students whose name contains the query (none for a query under 2 characters). */
  students: StudentSearchResult[];
  /** The centre's plan prices, one per days/week — offered to a newly registered student. */
  centrePlans: Array<{ daysPerWeek: number; monthlyFeePaise: number }>;
}

/**
 * Name search at a centre. The server filters and caps the results, so the
 * page never holds the whole roster. Pass an empty query to get only the
 * centre's plan prices.
 */
export async function searchStudentsByCentre(centreCode: string, query = ''): Promise<StudentSearchResponse> {
  const res = await fetch(
    `${FUNCTIONS_BASE}/searchStudents?centreCode=${encodeURIComponent(centreCode)}&q=${encodeURIComponent(query.trim())}`,
  );
  const data = await parseJsonResponse(res, 'Failed to load students');
  return { students: data.students ?? [], centrePlans: data.centrePlans ?? [] };
}

/**
 * Register a new student from the public page when their name isn't found.
 * Returns a discriminated outcome: either a usable student (created or an
 * existing exact match that was reused), or — when the phone already belongs to
 * other player(s) — the list of those players so the parent can pick themselves.
 * Pass `confirmNew: true` to create anyway (a genuine new sibling on that phone).
 */
export async function registerStudent(input: {
  centreCode: string;
  name: string;
  phone: string;
  email?: string;
  confirmNew?: boolean;
}): Promise<RegisterOutcome> {
  const res = await fetch(`${FUNCTIONS_BASE}/registerStudent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;

  if (res.status === 409 && data?.code === 'PHONE_HAS_PLAYERS') {
    return { kind: 'phoneHasPlayers', existingPlayers: data.existingPlayers ?? [] };
  }
  if (!res.ok) throw new Error(data?.error || `Registration failed (HTTP ${res.status})`);
  return { kind: 'student', student: data };
}

export async function submitFeePayment(input: {
  centreCode: string;
  studentId?: string;
  phone?: string;
  externalStudentId?: string;
  email?: string;
  month: string;
  amountRupees: number;
  method: 'UPI' | 'CASH' | 'BANK_TRANSFER';
  screenshotUrl?: string | null;
  notes?: string | null;
  /** For cash payments — the coach who received it. Backend writes it into the
   * payment note as "Paid to <coach>". */
  coachName?: string;
  /** Days/week selected on this payment — lets the backend auto-enrol a student
   * who has no batch link yet (e.g. just self-registered). Omit for Ruia, which
   * tracks attendance via slotBookings instead of batch enrollments. */
  daysPerWeek?: number;
  /** MONTHLY (default) or QUARTERLY. The backend derives the coverage window
   *  from this and rejects anything overlapping an existing payment. */
  billingCycle?: 'MONTHLY' | 'QUARTERLY';
  /** The Pay-button attempt this confirms. */
  intentId?: string | null;
  /** Money debited but the UPI app said failed/pending — held for an admin to check. */
  payerUnsure?: boolean;
  /** The payer's mobile, when the student has none on file. */
  payerPhone?: string;
  /** Ruia: the seat asked for, kept on the payment in case the booking fails. */
  slotRequest?: { planType: string; timeSlot: string; selectedDays: number[]; phone: string };
}): Promise<FeeSubmissionResult> {
  const res = await fetch(`${FUNCTIONS_BASE}/submitFeePayment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  // The same submission sent again (the first answer was lost on a weak
  // connection, or a second tap): it is already recorded, so this is done,
  // not an error.
  if (res.status === 409) {
    const data = await res.clone().json().catch(() => null);
    if (data?.sameMonth && data.existingPaymentId) {
      return {
        paymentId: data.existingPaymentId,
        externalInvoiceNo: data.externalInvoiceNo ?? '—',
        externalStudentId: data.externalStudentId ?? '',
        studentName: data.studentName ?? '',
        pendingVerification: !!data.pendingVerification,
        alreadyRecorded: true,
      };
    }
  }

  const data = await parseJsonResponse(res, 'Submission failed');
  return data;
}
