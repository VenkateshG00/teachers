/**
 * Spreadsheet export.
 *
 * "Make spreadsheet exports safe to open" in the brief is about formula injection:
 * a cell beginning `=`, `+`, `-`, `@`, tab or carriage return is executed as a
 * formula by Excel, LibreOffice and Sheets when the file is opened. A teacher's
 * lesson title containing `=HYPERLINK(...)` would then run on their machine.
 *
 * `escapeForSpreadsheet` prefixes any such value with a single quote, which every
 * major spreadsheet treats as "this is text". It is applied in BOTH the CSV and the
 * XLSX writer, because the risk is identical in each.
 */

import { zipSync, strToU8 } from 'fflate';

const FORMULA_TRIGGERS = /^[=+\-@\t\r]/;

/** Neutralises a value that a spreadsheet would otherwise treat as a formula. */
export function escapeForSpreadsheet(value: string): string {
  if (FORMULA_TRIGGERS.test(value)) return `'${value}`;
  return value;
}

export function toCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const cell = (value: string): string => {
    const safe = escapeForSpreadsheet(value ?? '');
    // Quote whenever the value could otherwise break the row structure.
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [header.map(cell).join(',')];
  for (const row of rows) lines.push(row.map(cell).join(','));
  // A BOM so Excel opens UTF-8 Telugu correctly rather than as mojibake.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // Control characters are illegal in XML 1.0 and would corrupt the file, so
    // matching them here is the whole point of this expression.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function columnName(index: number): string {
  let name = '';
  let n = index + 1;
  while (n > 0) {
    const remainder = (n - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/**
 * Writes a minimal but valid single-sheet .xlsx.
 *
 * Every cell is written as an inline string. That keeps the writer small and means
 * a value that looks numeric is never silently reinterpreted — a class code like
 * `007` stays `007` rather than becoming `7`, which matters for a timetable export
 * that may be edited and re-imported.
 */
export function toXlsx(
  sheetName: string,
  header: readonly string[],
  rows: readonly (readonly string[])[],
): Uint8Array {
  const allRows = [header, ...rows];

  const sheetRows = allRows
    .map((row, rowIndex) => {
      const cells = row
        .map((value, columnIndex) => {
          const safe = escapeXml(escapeForSpreadsheet(String(value ?? '')));
          const ref = `${columnName(columnIndex)}${rowIndex + 1}`;
          return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${safe}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    })
    .join('');

  const safeSheetName = escapeXml(sheetName).slice(0, 31) || 'Sheet1';

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `</Types>`,
    ),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
    ),
    'xl/workbook.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets><sheet name="${safeSheetName}" sheetId="1" r:id="rId1"/></sheets>` +
        `</workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
        `</Relationships>`,
    ),
    'xl/worksheets/sheet1.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<sheetData>${sheetRows}</sheetData>` +
        `</worksheet>`,
    ),
  };

  return zipSync(files, { level: 6 });
}

export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * A Content-Disposition value whose filename cannot carry a header injection or a
 * path. Built from an allowlist of characters rather than by escaping.
 */
export function attachmentDisposition(filename: string): string {
  const safe = filename.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) || 'export';
  return `attachment; filename="${safe}"`;
}
