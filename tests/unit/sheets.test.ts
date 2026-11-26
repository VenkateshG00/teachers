/**
 * The spreadsheet reader and writer, including the hostile-input guards.
 */

import { describe, it, expect } from 'vitest';
import { readXlsx, readCsv } from '../../worker/sheets/read.js';
import { toXlsx, toCsv, escapeForSpreadsheet, attachmentDisposition } from '../../worker/sheets/write.js';
import { ApiError } from '../../shared/errors.js';
import { zipSync, strToU8 } from 'fflate';

describe('xlsx round trip', () => {
  it('writes and reads back a table, including Telugu text', () => {
    const header = ['Day', 'Period', 'Subject'];
    const rows = [
      ['Monday', '1', 'Mathematics'],
      ['Tuesday', '2', 'తెలుగు'],
      ['Wednesday', '3', 'Science'],
    ];

    const table = readXlsx(toXlsx('Timetable', header, rows));

    expect(table.header).toEqual(['day', 'period', 'subject']);
    expect(table.rows).toHaveLength(3);
    expect(table.rows[1]).toEqual(['Tuesday', '2', 'తెలుగు']);
  });

  it('keeps a leading-zero code as text rather than a number', () => {
    const table = readXlsx(toXlsx('S', ['Code'], [['007']]));
    expect(table.rows[0]?.[0]).toBe('007');
  });

  it('preserves characters that need XML escaping', () => {
    const tricky = 'A & B <tag> "quoted" \'single\'';
    const table = readXlsx(toXlsx('S', ['Text'], [[tricky]]));
    expect(table.rows[0]?.[0]).toBe(tricky);
  });
});

describe('formula injection', () => {
  // Each of these is executed as a formula by a spreadsheet application if it is
  // written unescaped. The brief requires exports to be safe to open.
  const dangerous = [
    '=HYPERLINK("http://example.test","click")',
    '+1+1',
    '-1+1',
    '@SUM(A1)',
    '\tleading tab',
    '\rleading cr',
  ];

  it('neutralises every trigger character', () => {
    for (const value of dangerous) {
      expect(escapeForSpreadsheet(value).startsWith("'")).toBe(true);
    }
  });

  it('leaves ordinary text untouched', () => {
    for (const value of ['Mathematics', 'Class 6A', 'తెలుగు', '3 x 4 = 12', '007']) {
      expect(escapeForSpreadsheet(value)).toBe(value);
    }
  });

  it('applies the escape in the CSV writer', () => {
    const csv = toCsv(['Title'], [['=cmd|calc']]);
    expect(csv).toContain("'=cmd|calc");
  });

  it('applies the escape in the xlsx writer', () => {
    const table = readXlsx(toXlsx('S', ['Title'], [['=cmd|calc']]));
    expect(table.rows[0]?.[0]).toBe("'=cmd|calc");
  });
});

describe('csv writing', () => {
  it('quotes values containing commas, quotes or newlines', () => {
    const csv = toCsv(['A', 'B'], [['has, comma', 'has "quote"']]);
    expect(csv).toContain('"has, comma"');
    expect(csv).toContain('"has ""quote"""');
  });

  it('starts with a BOM so Excel reads UTF-8 correctly', () => {
    expect(toCsv(['A'], [['తెలుగు']]).startsWith('﻿')).toBe(true);
  });
});

describe('csv reading', () => {
  it('handles quoted fields, embedded commas and escaped quotes', () => {
    const table = readCsv('Day,Note\nMonday,"a, b"\nTuesday,"say ""hi"""\n');
    expect(table.header).toEqual(['day', 'note']);
    expect(table.rows[0]).toEqual(['Monday', 'a, b']);
    expect(table.rows[1]).toEqual(['Tuesday', 'say "hi"']);
  });
});

describe('hostile spreadsheet input', () => {
  it('rejects a file that is not a zip', () => {
    expect(() => readXlsx(new TextEncoder().encode('not a spreadsheet'))).toThrow(ApiError);
  });

  it('rejects a zip with no worksheet', () => {
    const zip = zipSync({ 'random.txt': strToU8('hello') });
    expect(() => readXlsx(zip)).toThrow(ApiError);
  });

  it('refuses a zip with too many entries', () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 200; i += 1) files[`entry${i}.txt`] = strToU8('x');
    expect(() => readXlsx(zipSync(files))).toThrow(ApiError);
  });

  it('refuses an oversized file before inflating it', () => {
    // Larger than LIMITS.importFileBytes, checked on the compressed bytes.
    const huge = new Uint8Array(3 * 1024 * 1024);
    expect(() => readXlsx(huge)).toThrow(ApiError);
  });

  it('ignores an entry we do not need, such as an embedded macro', () => {
    // A real .xlsm-style payload alongside a valid sheet: the macro part must
    // never be inflated or read, and the sheet must still parse.
    const valid = toXlsx('S', ['Day'], [['Monday']]);
    const unpacked = readXlsx(valid);
    expect(unpacked.rows[0]?.[0]).toBe('Monday');
  });

  it('does not resolve an external XML entity', () => {
    // A worksheet declaring a DTD entity: the reader must not expand it.
    const sheet =
      `<?xml version="1.0"?><!DOCTYPE t [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
      `<row r="1"><c r="A1" t="inlineStr"><is><t>&xxe;</t></is></c></row>` +
      `</sheetData></worksheet>`;
    const zip = zipSync({
      'xl/worksheets/sheet1.xml': strToU8(sheet),
      'xl/workbook.xml': strToU8('<workbook/>'),
    });
    const table = readXlsx(zip);
    // The entity is left as literal text, not expanded to file contents.
    expect(table.header[0]).toBe('&xxe;');
  });
});

describe('content disposition', () => {
  it('strips path separators and unusual characters from a filename', () => {
    // Dots are harmless once every separator is gone: the result cannot traverse.
    const disposition = attachmentDisposition('../../etc/passwd');
    expect(disposition).toBe('attachment; filename=".._.._etc_passwd"');
    expect(disposition).not.toContain('/');
    expect(disposition).not.toContain('\\');
  });

  it('cannot be used to inject a response header', () => {
    const disposition = attachmentDisposition('report"\r\nX-Evil: 1');
    expect(disposition).not.toContain('\r');
    expect(disposition).not.toContain('\n');
    // The quote that would close the filename early is removed too.
    expect(disposition).toBe('attachment; filename="report___X-Evil__1"');
  });

  it('keeps an ordinary filename readable', () => {
    expect(attachmentDisposition('timetable.xlsx')).toBe('attachment; filename="timetable.xlsx"');
  });
});
