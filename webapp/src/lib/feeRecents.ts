/**
 * Students this phone has paid for, so the fees page can open on "Pay again
 * for Sanaya" instead of centre → search → form. Only the personal-link
 * token and a display name are kept; everything else is fetched fresh from
 * the link so a changed fee or batch is never shown stale.
 */

const KEY = 'bba_fees_recent_v1';
const MAX = 4;

export interface RecentPayer {
  token: string;
  name: string;
  centreName: string;
  savedAt: string;
}

export function loadRecentPayers(): RecentPayer[] {
  try {
    const raw = localStorage.getItem(KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list)
      ? list.filter((r) => r && typeof r.token === 'string' && typeof r.name === 'string').slice(0, MAX)
      : [];
  } catch {
    return [];
  }
}

export function rememberPayer(p: Omit<RecentPayer, 'savedAt'>): void {
  try {
    const rest = loadRecentPayers().filter((r) => r.token !== p.token
      && !(r.name === p.name && r.centreName === p.centreName));
    localStorage.setItem(KEY, JSON.stringify([{ ...p, savedAt: new Date().toISOString() }, ...rest].slice(0, MAX)));
  } catch { /* private mode — the page still works, just without the shortcut */ }
}

export function forgetPayer(token: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(loadRecentPayers().filter((r) => r.token !== token)));
  } catch { /* ignore */ }
}
