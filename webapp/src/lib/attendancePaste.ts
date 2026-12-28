/**
 * "Paste a list" attendance: turn a message like
 *
 *   Date 01/12/26
 *   Krti
 *   Praneet (new student)
 *   6 to 7 Batch
 *   Mayank
 *
 * into register marks. Pure, so it is tested without Firebase.
 */

export interface PastedName {
  raw: string;
  name: string;
  /** "(new student)" or similar was written next to it. */
  markedNew: boolean;
  /** Section hour from a header line like "6 to 7 Batch" (0–23 guess), or null. */
  slotHour: number | null;
}

export interface PastedList {
  /** YYYY-MM-DD if the paste carried a date line. */
  date: string | null;
  names: PastedName[];
}

const HEADER_WORDS = /\b(batch|slot|session|group|timing|time)\b/i;

function parseDate(line: string): string | null {
  const m = line.match(/(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/);
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  let y = Number(m[3]);
  if (y < 100) y += 2000;
  if (d < 1 || d > 31 || mo < 1 || mo > 12) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** "6 to 7 Batch", "6-7 pm", "18:00 batch", "6pm" → the start hour. Evening classes assume pm for 1–11. */
function parseSlotHour(line: string): number | null {
  const m = line.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return null;
  let h = Number(m[1]);
  const ampm = m[3]?.toLowerCase();
  if (ampm === 'pm' && h < 12) h += 12;
  else if (!ampm && h >= 1 && h <= 11 && !/\bam\b/i.test(line)) h += 12;
  return h >= 0 && h <= 23 ? h : null;
}

export function parsePastedList(text: string): PastedList {
  let date: string | null = null;
  let slotHour: number | null = null;
  const names: PastedName[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    // Strip bullets and list numbering ("1." / "1)"), not a bare leading number like "6 to 7".
    const line = rawLine.replace(/^\s*(?:[-–•*]+|\d+[.)])\s*/, '').trim();
    if (!line) continue;
    if (/^date\b/i.test(line) || (!/[a-z]{3,}/i.test(line.replace(/date/i, '')) && parseDate(line))) {
      date = parseDate(line) ?? date;
      continue;
    }
    if (HEADER_WORDS.test(line) && /\d/.test(line)) {
      slotHour = parseSlotHour(line);
      continue;
    }
    const markedNew = /\bnew\b/i.test(line);
    const name = line.replace(/\(.*?\)/g, '').replace(/\bnew( student)?\b/ig, '').replace(/[^A-Za-z\s.'-]/g, '').replace(/\s+/g, ' ').trim();
    if (!name) continue;
    names.push({ raw: rawLine.trim(), name, markedNew, slotHour });
  }
  return { date, names };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim();

/** Edit distance counting an adjacent swap ("Sherya"/"Shreya") as one edit. */
export function osaDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** Every letter of `short` appears in `long`, in order ("garv" in "gaurav"). */
function isSubsequence(short: string, long: string): boolean {
  let i = 0;
  for (const ch of long) if (ch === short[i]) i++;
  return i === short.length;
}

export interface Candidate {
  id: string;
  name: string;
  /** Lower is preferred: 0 = on today's register, 1 = enrolled but off the register, 2 = elsewhere at the centre. */
  tier: number;
}

export type MatchResult =
  | { kind: 'match'; candidate: Candidate; exact: boolean }
  | { kind: 'ambiguous'; options: Candidate[] }
  | { kind: 'none'; suggestions: Candidate[] };

/**
 * Exact full name, then exact first name, then a one-letter slip (or a swap)
 * on names of 4+ letters — preferring whoever is on today's register. Anything
 * looser is only offered as a suggestion, never chosen silently.
 */
export function matchPastedName(pasted: string, candidates: readonly Candidate[]): MatchResult {
  const p = norm(pasted);
  const pFirst = p.split(' ')[0];
  const first = (c: Candidate) => norm(c.name).split(' ')[0];

  const pick = (hits: Candidate[], exact: boolean): MatchResult | null => {
    if (!hits.length) return null;
    const best = Math.min(...hits.map((c) => c.tier));
    const top = hits.filter((c) => c.tier === best);
    const unique = Array.from(new Map(top.map((c) => [c.id, c])).values());
    return unique.length === 1 ? { kind: 'match', candidate: unique[0], exact } : { kind: 'ambiguous', options: unique };
  };

  const full = pick(candidates.filter((c) => norm(c.name) === p), true);
  if (full) return full;
  if (!p.includes(' ')) {
    const byFirst = pick(candidates.filter((c) => first(c) === pFirst), true);
    if (byFirst) return byFirst;
  }
  if (pFirst.length >= 4) {
    const near = pick(candidates.filter((c) => osaDistance(first(c), pFirst) <= 1), false);
    if (near) return near;
  }
  const suggestions = candidates
    .filter((c) => {
      const f = first(c);
      return (pFirst.length >= 3 && osaDistance(f, pFirst) <= 2)
        || (pFirst.length >= 3 && Math.abs(f.length - pFirst.length) <= 2 && (isSubsequence(pFirst, f) || isSubsequence(f, pFirst)));
    })
    .sort((a, b) => a.tier - b.tier || osaDistance(first(a), pFirst) - osaDistance(first(b), pFirst))
    .slice(0, 4);
  return { kind: 'none', suggestions };
}
