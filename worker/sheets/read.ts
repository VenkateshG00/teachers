/**
 * A deliberately small .xlsx reader.
 *
 * Why this exists rather than a library (ADR-009): the timetable import must parse
 * files a user supplies, which is the most dangerous input the app accepts. The
 * popular pure-JS reader has a history of advisories and its npm distribution has
 * lagged its fixes. Rather than take that on, this reads exactly the subset the
 * import template needs — one sheet, shared strings, inline strings, numbers and
 * dates — over `fflate`, which is a focused, well-maintained inflate implementation.
 *
 * Defences against a hostile file (security checks 16, 21, 53):
 *   - the compressed file is capped before inflation,
 *   - the entry COUNT is capped, so a zip with a million members is refused,
 *   - each entry's decompressed size is capped, and so is the total,
 *   - only the three entries we need are read; everything else is ignored, so an
 *     embedded macro, image or external link is never touched,
 *   - the XML is scanned with bounded regular expressions over a bounded string,
 *     not parsed into a DOM, and no external entity or reference is resolved.
 */

import { unzipSync } from 'fflate';
import { ApiError } from '../../shared/errors.js';
import { LIMITS } from '../../shared/constants.js';

const MAX_ENTRIES = 64;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_CELLS = LIMITS.importRows * 32;

export interface SheetTable {
  /** The first row, lowercased and trimmed, used for column mapping. */
  readonly header: readonly string[];
  /** Data rows, each padded to the header's width. */
  readonly rows: readonly (readonly string[])[];
}

/** Reads the first worksheet of an .xlsx file into a table of strings. */
export function readXlsx(data: Uint8Array): SheetTable {
  if (data.byteLength > LIMITS.importFileBytes) {
    throw new ApiError('payload_too_large', { detail: 'spreadsheet exceeds the size limit' });
  }

  let files: Record<string, Uint8Array>;
  try {
    let entryCount = 0;
    let totalBytes = 0;
    files = unzipSync(data, {
      filter: (file) => {
        entryCount += 1;
        if (entryCount > MAX_ENTRIES) {
          throw new ApiError('invalid_request', { detail: 'too many entries in the file' });
        }
        if (file.originalSize > MAX_ENTRY_BYTES) {
          throw new ApiError('payload_too_large', { detail: 'an entry is too large' });
        }
        totalBytes += file.originalSize;
        if (totalBytes > MAX_TOTAL_BYTES) {
          throw new ApiError('payload_too_large', { detail: 'decompressed size too large' });
        }
        // Only these are ever inflated. Macros, media and embedded objects are not.
        return (
          file.name === 'xl/sharedStrings.xml' ||
          file.name === 'xl/workbook.xml' ||
          /^xl\/worksheets\/sheet1\.xml$/.test(file.name)
        );
      },
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('invalid_request', { detail: 'file is not a readable spreadsheet' });
  }

  const sheetBytes = files['xl/worksheets/sheet1.xml'];
  if (!sheetBytes) {
    throw new ApiError('invalid_request', { detail: 'no first worksheet found' });
  }

  const sharedStrings = files['xl/sharedStrings.xml']
    ? parseSharedStrings(new TextDecoder().decode(files['xl/sharedStrings.xml']))
    : [];

  return parseSheet(new TextDecoder().decode(sheetBytes), sharedStrings);
}

/** `<si>` entries, each possibly split across several `<t>` runs. */
function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const siPattern = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let match: RegExpExecArray | null;
  while ((match = siPattern.exec(xml)) !== null) {
    if (out.length > 200_000) break;
    const inner = match[1] ?? '';
    const runs = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1] ?? '');
    out.push(decodeXmlText(runs.join('')));
  }
  return out;
}

function parseSheet(xml: string, sharedStrings: readonly string[]): SheetTable {
  const grid = new Map<number, Map<number, string>>();
  let maxColumn = 0;
  let cellCount = 0;

  const cellPattern = /<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g;
  let match: RegExpExecArray | null;

  while ((match = cellPattern.exec(xml)) !== null) {
    cellCount += 1;
    if (cellCount > MAX_CELLS) {
      throw new ApiError('payload_too_large', { detail: 'too many cells' });
    }

    const attrs = match[1] ?? match[3] ?? '';
    const inner = match[2] ?? '';

    const ref = /\br="([A-Z]+)(\d+)"/.exec(attrs);
    if (!ref) continue;
    const column = columnToIndex(ref[1]!);
    const row = Number(ref[2]);
    if (row > LIMITS.importRows + 1) continue;

    const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? 'n';
    const value = readCellValue(type, inner, sharedStrings);
    if (value === '') continue;

    if (!grid.has(row)) grid.set(row, new Map());
    grid.get(row)!.set(column, value);
    if (column > maxColumn) maxColumn = column;
  }

  const rowNumbers = [...grid.keys()].sort((a, b) => a - b);
  if (rowNumbers.length === 0) return { header: [], rows: [] };

  const width = maxColumn + 1;
  const toArray = (rowNumber: number): string[] => {
    const cells = grid.get(rowNumber) ?? new Map<number, string>();
    return Array.from({ length: width }, (_, i) => cells.get(i) ?? '');
  };

  const headerRow = toArray(rowNumbers[0]!);
  const rows = rowNumbers.slice(1).map(toArray);

  return {
    header: headerRow.map((h) => h.trim().toLowerCase()),
    rows,
  };
}

function readCellValue(type: string, inner: string, sharedStrings: readonly string[]): string {
  if (type === 's') {
    const index = Number(/<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? '');
    return sharedStrings[index] ?? '';
  }
  if (type === 'inlineStr') {
    const runs = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1] ?? '');
    return decodeXmlText(runs.join(''));
  }
  // `str` is a formula result; `b` a boolean; `n` a number. All read as text and
  // interpreted by the importer, which knows what each column should contain.
  const raw = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? '';
  return decodeXmlText(raw);
}

function columnToIndex(letters: string): number {
  let index = 0;
  for (const char of letters) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

/**
 * Resolves the five predefined XML entities and numeric character references.
 * No DTD, no external entity and no custom entity is honoured, which is what
 * keeps an XXE-style payload inert (security check 53).
 */
function decodeXmlText(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(hex, 16))),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(dec, 10))),
    )
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** CSV fallback, for a teacher who exports from a different spreadsheet tool. */
export function readCsv(text: string): SheetTable {
  if (text.length > LIMITS.importFileBytes) throw new ApiError('payload_too_large');

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (rows.length > LIMITS.importRows + 1) break;
    } else if (char !== '\r') field += char;
  }
  if (field || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const header = (rows[0] ?? []).map((h) => h.trim().toLowerCase());
  return { header, rows: rows.slice(1) };
}
