import { describe, it, expect } from 'vitest';
import { toCsv } from '@bba/shared';

describe('CSV for the CA pack', () => {
  it('opens cleanly in Excel: BOM, CRLF, quoting', () => {
    const out = toCsv(['Name', 'Amount (Rs)'], [['Shah, Aarav', 2000], ['Riya "R"', 5600.5]]);
    expect(out.startsWith('﻿')).toBe(true);
    expect(out).toBe('﻿Name,Amount (Rs)\r\n"Shah, Aarav",2000\r\n"Riya ""R""",5600.5\r\n');
  });
  it('never lets a cell run as a formula, but keeps negative numbers', () => {
    const out = toCsv(['x'], [['=HYPERLINK("evil")'], ['-250'], ['@sum']]);
    expect(out).toContain(`"'=HYPERLINK(""evil"")"`);
    expect(out).toContain('\r\n-250\r\n');
    expect(out).toContain("'@sum");
  });
  it('blank for missing values', () => {
    expect(toCsv(['a', 'b'], [[null, undefined]])).toBe('﻿a,b\r\n,\r\n');
  });
});
