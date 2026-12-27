import { z } from 'zod';

export const submitFeePaymentSchema = z.object({
  centreCode: z.string().min(2).max(5).transform((s) => s.trim().toUpperCase()),
  studentId: z.string().optional(),
  studentName: z.string().min(1).optional(),
  externalStudentId: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().email().optional().nullable(),
  month: z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM format'),
  amountRupees: z.number().positive('Amount must be positive'),
  method: z.enum(['UPI', 'CASH', 'BANK_TRANSFER']),
  screenshotUrl: z.string().url().optional().nullable(),
  coachName: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  // Lets the backend auto-enrol a student with no batch link yet (e.g. just
  // self-registered) into whichever batch at the centre offers this many
  // days/week — see onFeePaymentCreated.ts.
  daysPerWeek: z.number().int().min(1).max(7).optional(),
  // Monthly (default) or quarterly. Absent means monthly, so every existing
  // caller — including the legacy Apps Script form — keeps working untouched.
  billingCycle: z.enum(['MONTHLY', 'QUARTERLY']).optional(),
  // The fees-page attempt this payment completes (see feeIntent.ts).
  intentId: z.string().max(64).optional().nullable(),
  // The parent says money left their account but the UPI app showed failed
  // or pending. Recorded, but held for an admin to check the bank first.
  payerUnsure: z.boolean().optional(),
  // A mobile number from the payer when the student has none on file.
  payerPhone: z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number').optional(),
  // Ruia: the seat the parent asked for, kept on the payment so a booking
  // that fails after payment can be made by hand.
  slotRequest: z.object({
    planType: z.string().max(30),
    timeSlot: z.string().max(30),
    selectedDays: z.array(z.number().int().min(0).max(6)).max(7),
    phone: z.string().max(15),
  }).optional(),
}).refine(
  (d) => d.studentId || d.studentName || d.externalStudentId || d.phone,
  { message: 'At least one of studentId, studentName, externalStudentId, or phone is required' },
);

export type SubmitFeePaymentInput = z.infer<typeof submitFeePaymentSchema>;

export const searchStudentsSchema = z.object({
  centreCode: z.string().min(2).max(5).transform((s) => s.trim().toUpperCase()),
  // The name typed so far. Under 2 characters (or absent) returns no
  // students, only the centre's plan prices.
  q: z.string().max(60).optional(),
});

export type SearchStudentsInput = z.infer<typeof searchStudentsSchema>;

export const registerStudentSchema = z.object({
  centreCode: z.string().min(2).max(5).transform((s) => s.trim().toUpperCase()),
  name: z.string().min(2, 'Name is required').max(80).transform((s) => s.trim()),
  phone: z.string().regex(/^\d{10}$/, 'Phone must be 10 digits'),
  email: z.string().email('Invalid email').optional(),
  // Set true to bypass the "phone already has a player" guard when the parent
  // has confirmed this really is a new player (e.g. a sibling on the same number).
  confirmNew: z.boolean().optional(),
});

export type RegisterStudentInput = z.infer<typeof registerStudentSchema>;
