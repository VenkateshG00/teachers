/**
 * Timetable import and report export.
 *
 * The import follows the design the Obsidian planner's spec sets out
 * (docs/REFERENCES.md §2), because it had already thought through the hard part:
 *
 *   - our own template, not a per-MIS parser,
 *   - preview then confirm; nothing is written until the teacher accepts rows,
 *   - a resolve-or-create chain in a fixed order (subject -> class -> slot),
 *   - a natural key per row so re-running the same file writes nothing.
 *
 * The preview is stored server-side and the commit names it by id. That matters:
 * the file is parsed once, and the rows the teacher approved are exactly the rows
 * that get written — a second upload cannot be swapped in between the two steps.
 */

import { ApiError } from '../../shared/errors.js';
import { ImportCommitSchema } from '../../shared/api.js';
import { LIMITS, WEEKDAYS } from '../../shared/constants.js';
import type { Weekday } from '../../shared/constants.js';
import { json, readJson, Router, parseQuery } from '../http.js';
import { DateRangeQuerySchema } from '../../shared/api.js';
import { userClient } from '../supabase.js';
import { enforceRateLimit } from '../ratelimit.js';
import { readXlsx, readCsv } from '../sheets/read.js';
import type { SheetTable } from '../sheets/read.js';
import { toXlsx, toCsv, XLSX_CONTENT_TYPE, attachmentDisposition } from '../sheets/write.js';
import type { AuthedContext } from '../context.js';
import { isLocalTime } from '../../shared/time.js';

/** The template's columns. `week` and `room` are optional. */
const TEMPLATE_COLUMNS = ['day', 'start', 'end', 'subject', 'grade', 'section', 'period', 'room'];

export interface PreviewRow {
  readonly row: number;
  readonly valid: boolean;
  readonly errors: string[];
  readonly data: {
    weekday: Weekday | null;
    startTime: string;
    endTime: string;
    subject: string;
    grade: string;
    section: string;
    periodLabel: string;
    room: string;
  };
  /** What committing this row would create, shown before anything is written. */
  readonly willCreate: string[];
  /** True when an identical slot already exists: a rerun is a no-op. */
  readonly duplicate: boolean;
}

const WEEKDAY_ALIASES: Record<string, Weekday> = {
  mon: 'monday', monday: 'monday',
  tue: 'tuesday', tues: 'tuesday', tuesday: 'tuesday',
  wed: 'wednesday', weds: 'wednesday', wednesday: 'wednesday',
  thu: 'thursday', thur: 'thursday', thurs: 'thursday', thursday: 'thursday',
  fri: 'friday', friday: 'friday',
  sat: 'saturday', saturday: 'saturday',
  sun: 'sunday', sunday: 'sunday',
};

function normaliseTime(value: string): string {
  const trimmed = value.trim();
  // Accept `9:05`, `09:05` and `09:05:00`; reject anything else.
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(trimmed);
  if (!match) return '';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return '';
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function columnIndexes(header: readonly string[]): Record<string, number> {
  const map: Record<string, number> = {};
  TEMPLATE_COLUMNS.forEach((name) => {
    const index = header.indexOf(name);
    if (index >= 0) map[name] = index;
  });
  return map;
}

interface ExistingContext {
  readonly subjectsByName: Map<string, string>;
  readonly classKeys: Set<string>;
  readonly slotKeys: Set<string>;
  /**
   * `subject|grade|section` -> class id, and the reverse name lookup.
   *
   * Both are here so the commit can resolve a class without a query. It used
   * to run a SELECT per distinct class, which is what made the commit's
   * subrequest count grow with the size of the file.
   */
  readonly classIdsByKey: Map<string, string>;
  readonly subjectNameById: Map<string, string>;
}

function validateRows(table: SheetTable, existing: ExistingContext): PreviewRow[] {
  const index = columnIndexes(table.header);
  const required = ['day', 'start', 'end', 'subject', 'grade'];
  const missing = required.filter((c) => index[c] === undefined);
  if (missing.length > 0) {
    throw new ApiError('validation_failed', {
      fields: { header: `The file is missing these columns: ${missing.join(', ')}.` },
    });
  }

  const cell = (row: readonly string[], name: string): string =>
    (index[name] !== undefined ? row[index[name]] ?? '' : '').trim();

  // Tracks duplicates WITHIN the file as well as against the database, so a file
  // listing the same period twice reports it rather than failing at insert time.
  const seenInFile = new Set<string>();

  return table.rows.slice(0, LIMITS.importRows).map((row, i) => {
    const errors: string[] = [];

    const dayRaw = cell(row, 'day').toLowerCase();
    const weekday = WEEKDAY_ALIASES[dayRaw] ?? null;
    if (!weekday) errors.push(`"${cell(row, 'day') || 'blank'}" is not a day of the week.`);

    const startTime = normaliseTime(cell(row, 'start'));
    const endTime = normaliseTime(cell(row, 'end'));
    if (!isLocalTime(startTime)) errors.push('Start time must look like 09:30.');
    if (!isLocalTime(endTime)) errors.push('End time must look like 10:10.');
    if (startTime && endTime && startTime >= endTime) {
      errors.push('The period ends before it starts.');
    }

    const subject = cell(row, 'subject');
    if (!subject) errors.push('Subject is required.');

    const grade = cell(row, 'grade');
    if (!grade) errors.push('Grade is required.');

    const section = cell(row, 'section');
    const periodLabel = cell(row, 'period');
    const room = cell(row, 'room');

    const classKey = `${subject.toLowerCase()}|${grade}|${section}`;
    const slotKey = `${weekday ?? ''}|${startTime}|${classKey}`;

    const duplicateInFile = seenInFile.has(slotKey);
    if (duplicateInFile) errors.push('This period appears earlier in the file.');
    seenInFile.add(slotKey);

    const duplicate = existing.slotKeys.has(slotKey) || duplicateInFile;

    const willCreate: string[] = [];
    if (subject && !existing.subjectsByName.has(subject.toLowerCase())) {
      willCreate.push(`a new subject "${subject}"`);
    }
    if (subject && grade && !existing.classKeys.has(classKey)) {
      willCreate.push(`a class for grade ${grade}${section ? ` ${section}` : ''}`);
    }
    if (!duplicate) willCreate.push('a timetable period');

    return {
      row: i + 2, // +2: row 1 is the header, and spreadsheets count from 1.
      valid: errors.length === 0 && !duplicate,
      errors,
      data: { weekday, startTime, endTime, subject, grade, section, periodLabel, room },
      willCreate,
      duplicate,
    };
  });
}

async function loadExistingContext(
  ctx: AuthedContext,
): Promise<ExistingContext> {
  const db = userClient(ctx.principal, ctx.env);
  const ws = ctx.principal.membership.workspaceId;

  const [subjects, classes, slots] = await Promise.all([
    db.select<{ id: string; name: string }>('subjects', {
      select: 'id,name',
      filters: [['workspace_id', 'eq', ws]],
      limit: 300,
    }),
    db.select<{ id: string; subject_id: string; grade: string; section: string }>('classes', {
      select: 'id,subject_id,grade,section',
      filters: [
        ['workspace_id', 'eq', ws],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 300,
    }),
    db.select<{ weekday: string; start_time: string; class_id: string }>('schedule_slots', {
      select: 'weekday,start_time,class_id',
      filters: [
        ['workspace_id', 'eq', ws],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 500,
    }),
  ]);

  const subjectsByName = new Map(subjects.map((s) => [s.name.toLowerCase(), s.id]));
  const subjectNameById = new Map(subjects.map((s) => [s.id, s.name.toLowerCase()]));

  const classKeys = new Set<string>();
  const classKeyById = new Map<string, string>();
  const classIdsByKey = new Map<string, string>();
  for (const cls of classes) {
    const key = `${subjectNameById.get(cls.subject_id) ?? ''}|${cls.grade}|${cls.section}`;
    classKeys.add(key);
    classKeyById.set(cls.id, key);
    classIdsByKey.set(key, cls.id);
  }

  const slotKeys = new Set<string>();
  for (const slot of slots) {
    const classKey = classKeyById.get(slot.class_id);
    if (!classKey) continue;
    slotKeys.add(`${slot.weekday}|${slot.start_time.slice(0, 5)}|${classKey}`);
  }

  return { subjectsByName, classKeys, slotKeys, classIdsByKey, subjectNameById };
}

export function registerImportRoutes(router: Router<AuthedContext>): void {
  /** The blank template, so a teacher starts from the right columns. */
  router.get('/api/imports/timetable/template', async (ctx) => {
    void ctx;
    const header = ['Day', 'Start', 'End', 'Subject', 'Grade', 'Section', 'Period', 'Room'];
    const examples = [
      ['Monday', '09:30', '10:10', 'Mathematics', '6', 'A', 'Period 1', 'Room 6A'],
      ['Monday', '10:15', '10:55', 'Telugu', '6', 'A', 'Period 2', 'Room 6A'],
      ['Tuesday', '11:30', '12:10', 'Science', '7', 'B', 'Period 4', 'Lab 1'],
    ];
    return new Response(toXlsx('Timetable', header, examples) as BodyInit, {
      headers: {
        'content-type': XLSX_CONTENT_TYPE,
        'content-disposition': attachmentDisposition('lessonwell-timetable-template.xlsx'),
      },
    });
  });

  /** Parse, validate and stage. Writes nothing to the timetable. */
  router.post('/api/imports/timetable/preview', async (ctx) => {
    await enforceRateLimit(ctx.env, ctx.log, 'upload', ctx.principal.user.userId);

    const contentType = ctx.request.headers.get('content-type') ?? '';
    const declared = Number(ctx.request.headers.get('content-length') ?? '0');
    if (declared > LIMITS.importFileBytes) throw new ApiError('payload_too_large');

    const bytes = new Uint8Array(await ctx.request.arrayBuffer());
    if (bytes.byteLength > LIMITS.importFileBytes) throw new ApiError('payload_too_large');

    let table: SheetTable;
    if (contentType.includes('text/csv')) {
      table = readCsv(new TextDecoder().decode(bytes));
    } else if (contentType.includes('spreadsheetml') || contentType.includes('octet-stream')) {
      table = readXlsx(bytes);
    } else {
      throw new ApiError('unsupported_media_type', { detail: contentType });
    }

    const existing = await loadExistingContext(ctx);
    const rows = validateRows(table, existing);

    const db = userClient(ctx.principal, ctx.env);
    const [preview] = await db.insert<{ id: string }>(
      'import_previews',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: ctx.principal.user.userId,
        kind: 'timetable',
        rows,
      },
      { select: 'id' },
    );

    return json({
      previewId: preview?.id ?? null,
      rows,
      summary: {
        total: rows.length,
        valid: rows.filter((r) => r.valid).length,
        duplicates: rows.filter((r) => r.duplicate).length,
        errors: rows.filter((r) => r.errors.length > 0).length,
      },
      expiresInSeconds: 3600,
    });
  });

  /** Write the approved rows. Idempotent: an already-present slot is skipped. */
  router.post('/api/imports/timetable/commit', async (ctx) => {
    const input = await readJson(ctx.request, ImportCommitSchema);
    const db = userClient(ctx.principal, ctx.env);
    const ws = ctx.principal.membership.workspaceId;
    const owner = ctx.principal.user.userId;

    const [preview] = await db.select<{ id: string; rows: PreviewRow[]; kind: string }>(
      'import_previews',
      {
        select: 'id,rows,kind',
        filters: [
          ['id', 'eq', input.previewId],
          ['workspace_id', 'eq', ws],
          ['owner_id', 'eq', owner],
        ],
        limit: 1,
      },
    );
    if (!preview) throw new ApiError('not_found', { detail: 'preview expired or not found' });
    if (preview.kind !== 'timetable') throw new ApiError('invalid_request');

    const accepted = new Set(input.acceptRows);

    /*
     * Re-read current state: the teacher may have added a subject manually
     * between previewing and committing, and the preview's view would be stale.
     */
    const existing = await loadExistingContext(ctx);
    const subjectIds = new Map(existing.subjectsByName);
    const classIds = new Map(existing.classIdsByKey);
    const slotKeys = new Set(existing.slotKeys);
    const subjectNames = new Map(existing.subjectNameById);

    let createdSubjects = 0;
    let createdClasses = 0;
    let createdSlots = 0;
    let skipped = 0;

    /*
     * THREE BATCHED PASSES, not a loop of writes.
     *
     * This used to resolve-or-create row by row: up to four subrequests per
     * row (insert the subject, select the class, insert the class, insert the
     * slot). The Workers free plan allows 50 subrequests per request, and an
     * ordinary week is around 40 periods across six subjects and a dozen
     * classes -- roughly 70 subrequests. So a teacher importing a full
     * timetable could already fail part way through, leaving subjects and
     * classes created without their periods and reporting a generic error.
     *
     * The passes below cost a constant ~8 subrequests whatever the file size,
     * and each is one statement, so each pass is atomic in itself. The order
     * is forced: a slot cannot be written before its class, nor a class before
     * its subject.
     */
    const toImport = preview.rows.filter((r) => accepted.has(r.row) && r.valid);

    /* ------------------------------------------- pass 1: missing subjects */
    const wantedSubjects = new Map<string, string>();
    for (const row of toImport) {
      const key = row.data.subject.toLowerCase();
      if (!subjectIds.has(key)) wantedSubjects.set(key, row.data.subject);
    }

    if (wantedSubjects.size > 0) {
      /*
       * Codes are de-duplicated BEFORE the insert. `subjects_code_unique` is
       * (workspace_id, code), and two different names can slugify to the same
       * code -- "Social Studies" and "social-studies" both give
       * `social-studies`. In a row-at-a-time loop that was one failed insert;
       * in one statement it would fail the whole batch and import nothing.
       */
      const usedCodes = new Set<string>();
      const payload = [...wantedSubjects.entries()].map(([key, name], index) => {
        const base = key.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
        let code = base || `subject-${index + 1}`;
        let suffix = 2;
        while (usedCodes.has(code)) code = `${base.slice(0, 36)}-${suffix++}`;
        usedCodes.add(code);
        return {
          workspace_id: ws,
          owner_id: owner,
          code,
          name,
          visibility: 'private',
        };
      });

      const created = await db.insert<{ id: string; name: string }>('subjects', payload, {
        select: 'id,name',
      });
      for (const subject of created) {
        const key = subject.name.toLowerCase();
        subjectIds.set(key, subject.id);
        subjectNames.set(subject.id, key);
      }
      createdSubjects = created.length;
    }

    /* -------------------------------------------- pass 2: missing classes */
    const wantedClasses = new Map<
      string,
      { subjectId: string; subject: string; grade: string; section: string }
    >();
    for (const row of toImport) {
      const subjectId = subjectIds.get(row.data.subject.toLowerCase());
      if (!subjectId) continue;
      const key = `${row.data.subject.toLowerCase()}|${row.data.grade}|${row.data.section}`;
      if (!classIds.has(key)) {
        wantedClasses.set(key, {
          subjectId,
          subject: row.data.subject,
          grade: row.data.grade,
          section: row.data.section,
        });
      }
    }

    if (wantedClasses.size > 0) {
      const payload = [...wantedClasses.values()].map((c) => ({
        workspace_id: ws,
        owner_id: owner,
        subject_id: c.subjectId,
        name: `Grade ${c.grade}${c.section ? ` ${c.section}` : ''} ${c.subject}`.slice(0, 80),
        grade: c.grade,
        section: c.section,
      }));

      const created = await db.insert<{
        id: string; subject_id: string; grade: string; section: string;
      }>('classes', payload, { select: 'id,subject_id,grade,section' });

      /*
       * Mapped back by (subject, grade, section) rather than by array position.
       * PostgREST does return rows in the order they were sent, but relying on
       * that would attach a period to the wrong class if it ever stopped being
       * true, and a period under the wrong class is invisible to the teacher.
       */
      for (const cls of created) {
        const name = subjectNames.get(cls.subject_id);
        if (!name) continue;
        classIds.set(`${name}|${cls.grade}|${cls.section}`, cls.id);
      }
      createdClasses = created.length;
    }

    /* ----------------------------------------------- pass 3: the periods */
    const slotPayload: Record<string, unknown>[] = [];
    for (const row of toImport) {
      const subjectKey = row.data.subject.toLowerCase();
      const subjectId = subjectIds.get(subjectKey);
      const classId = classIds.get(`${subjectKey}|${row.data.grade}|${row.data.section}`);
      if (!subjectId || !classId) {
        // Its subject or class could not be resolved, so the period has
        // nowhere to hang. Counted, not silently dropped.
        skipped += 1;
        continue;
      }

      /*
       * De-duplicated in memory against `slots_no_duplicate`
       * (workspace_id, owner_id, weekday, start_time, class_id) before the
       * insert, for the same reason as the subject codes: one duplicate row
       * would fail the whole statement.
       */
      const slotKey = `${row.data.weekday}|${row.data.startTime.slice(0, 5)}|${classId}`;
      if (slotKeys.has(slotKey)) {
        skipped += 1;
        continue;
      }
      slotKeys.add(slotKey);

      slotPayload.push({
        workspace_id: ws,
        owner_id: owner,
        class_id: classId,
        subject_id: subjectId,
        weekday: row.data.weekday,
        start_time: row.data.startTime,
        end_time: row.data.endTime,
        period_label: row.data.periodLabel,
        room: row.data.room || null,
      });
    }

    const CHUNK = 500;
    for (let at = 0; at < slotPayload.length; at += CHUNK) {
      const chunk = slotPayload.slice(at, at + CHUNK);
      try {
        await db.insert('schedule_slots', chunk);
        createdSlots += chunk.length;
      } catch (error) {
        /*
         * `slots_no_duplicate` remains the real idempotency guarantee: two
         * commits racing the same preview land here rather than doubling a
         * teacher's week. The statement is atomic, so none of the chunk was
         * written and every period in it is already present.
         */
        if (error instanceof ApiError && error.code === 'already_exists') {
          skipped += chunk.length;
          continue;
        }
        throw error;
      }
    }

    // The preview is single-use, so an accidental double-click cannot replay it.
    await db.delete('import_previews', { filters: [['id', 'eq', input.previewId]] });

    ctx.log.info({ code: 'import.timetable', count: createdSlots, skipped });

    return json({
      createdSubjects,
      createdClasses,
      createdSlots,
      skipped,
      requested: toImport.length,
    });
  });

  /* --------------------------------------------------------------- exports */

  router.get('/api/exports/timetable', async (ctx) => {
    const db = userClient(ctx.principal, ctx.env);
    const ws = ctx.principal.membership.workspaceId;
    /*
     * ONE teacher's timetable, not the school's.
     *
     * After 0019 an administrator could read every teacher's slots, so this
     * exported the merged school grid into a single sheet with no teacher
     * column — and the file says it can be imported straight back, while the
     * commit path owns every row to the importer. Re-importing the export
     * would have written forty teachers' periods onto the administrator's own
     * timetable.
     */
    const owner = ctx.principal.user.userId;

    const [slots, classes, subjects] = await Promise.all([
      db.select<{
        weekday: string;
        start_time: string;
        end_time: string;
        class_id: string;
        subject_id: string;
        period_label: string;
        room: string | null;
      }>('schedule_slots', {
        select: 'weekday,start_time,end_time,class_id,subject_id,period_label,room',
        filters: [['workspace_id', 'eq', ws], ['owner_id', 'eq', owner]],
        order: 'weekday.asc,start_time.asc',
        limit: 500,
      }),
      db.select<{ id: string; grade: string; section: string }>('classes', {
        select: 'id,grade,section',
        filters: [['workspace_id', 'eq', ws]],
        limit: 300,
      }),
      db.select<{ id: string; name: string }>('subjects', {
        select: 'id,name',
        filters: [['workspace_id', 'eq', ws]],
        limit: 300,
      }),
    ]);

    const classById = new Map(classes.map((c) => [c.id, c]));
    const subjectById = new Map(subjects.map((s) => [s.id, s.name]));

    // Column order matches the import template exactly, so an export can be
    // edited and imported straight back.
    const header = ['Day', 'Start', 'End', 'Subject', 'Grade', 'Section', 'Period', 'Room'];
    const rows = slots
      .sort((a, b) => WEEKDAYS.indexOf(a.weekday as Weekday) - WEEKDAYS.indexOf(b.weekday as Weekday))
      .map((slot) => {
        const cls = classById.get(slot.class_id);
        return [
          slot.weekday.charAt(0).toUpperCase() + slot.weekday.slice(1),
          slot.start_time.slice(0, 5),
          slot.end_time.slice(0, 5),
          subjectById.get(slot.subject_id) ?? '',
          cls?.grade ?? '',
          cls?.section ?? '',
          slot.period_label,
          slot.room ?? '',
        ];
      });

    return new Response(toXlsx('Timetable', header, rows) as BodyInit, {
      headers: {
        'content-type': XLSX_CONTENT_TYPE,
        'content-disposition': attachmentDisposition('lessonwell-timetable.xlsx'),
      },
    });
  });

  /** Class-level results for a date range, as CSV. */
  router.get('/api/exports/results', async (ctx) => {
    const range = parseQuery(ctx.url, DateRangeQuerySchema);
    const db = userClient(ctx.principal, ctx.env);
    const ws = ctx.principal.membership.workspaceId;

    const [results, quizzes, classes] = await Promise.all([
      db.select<{
        quiz_id: string;
        class_id: string;
        taken_on: string;
        present_count: number;
        average_percent: number | null;
        notes: string;
      }>('quiz_results', {
        select: 'quiz_id,class_id,taken_on,present_count,average_percent,notes',
        filters: [ws0(ws), ['taken_on', 'gte', range.from], ['taken_on', 'lte', range.to]],
        order: 'taken_on.asc',
        limit: 500,
      }),
      db.select<{ id: string; title: string }>('quizzes', {
        select: 'id,title',
        filters: [ws0(ws)],
        limit: 500,
      }),
      db.select<{ id: string; grade: string; section: string }>('classes', {
        select: 'id,grade,section',
        filters: [ws0(ws)],
        limit: 300,
      }),
    ]);

    const quizById = new Map(quizzes.map((q) => [q.id, q.title]));
    const classById = new Map(classes.map((c) => [c.id, c]));

    const header = ['Date', 'Quiz', 'Grade', 'Section', 'Pupils present', 'Class average %', 'Notes'];
    const rows = results.map((r) => {
      const cls = classById.get(r.class_id);
      return [
        r.taken_on,
        quizById.get(r.quiz_id) ?? '',
        cls?.grade ?? '',
        cls?.section ?? '',
        String(r.present_count),
        // Blank rather than 0 when no average was recorded: missing data stays
        // visibly missing (brief §"make missing data clear").
        r.average_percent === null ? '' : String(r.average_percent),
        r.notes,
      ];
    });

    return new Response(toCsv(header, rows), {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': attachmentDisposition(`results-${range.from}-to-${range.to}.csv`),
      },
    });
  });
}

function ws0(id: string): [string, string, string] {
  return ['workspace_id', 'eq', id];
}
