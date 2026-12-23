/**
 * CSV for people who open it in Excel: UTF-8 with a BOM (so ₹ and names
 * render), CRLF line ends, quoting where needed, and text that starts with
 * = + - @ prefixed with ' so a cell can never run as a formula.
 */

function cell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: readonly string[], rows: readonly (readonly unknown[])[]): string {
  return '﻿' + [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
