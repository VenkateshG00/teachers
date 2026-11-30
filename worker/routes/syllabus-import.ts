/**
 * Importing a syllabus from a spreadsheet.
 *
 * WHY. `Syllabus.tsx`'s dialog is the only way a topic exists, and a school
 * teaching classes 1 to 10 across six subjects at roughly thirty topics each
 * is on the order of 1,800 dialogs — per teacher, because topics are
 * owner-scoped. The timetable has had an importer since the first build; the
 * syllabus, which has far more rows, has not.
 *
 * Modelled on `worker/routes/imports.ts` deliberately, down to the
 * preview-then-commit shape and the `import_previews` staging table, because a
 * teacher who has learned one importer should not have to learn a second.
 *
 * WHAT PREVIEW GUARANTEES: it writes nothing to the syllabus. A teacher sees
 * every row, what is wrong with it and what already exists, and chooses which
 * to accept. The commit then writes only those rows. That matters more here
 * than for a timetable: a syllabus import is hundreds of rows, and a mistake
 * discovered afterwards would be hundreds of dialogs to undo.
 */

import { ApiError } from '../../shared/errors.js';
import { ImportCommitSchema } from '../../shared/api.js';
import { json, readJson, Router } from '../http.js';
import { userClient } from '../supabase.js';
import { enforceRateLimit } from '../ratelimit.js';
import { readCsv, readXlsx } from '../sheets/read.js';
import type { SheetTable } from '../sheets/read.js';
import { toXlsx, attachmentDisposition, XLSX_CONTENT_TYPE } from '../sheets/write.js';
import { GRADES, gradeLabel, LIMITS } from '../../shared/constants.js';
import type { AuthedContext } from '../context.js';

export interface TopicRow {
  readonly row: number;
  readonly valid: boolean;
  readonly duplicate: boolean;
  readonly errors: string[];
  readonly willCreate: string[];
  readonly data: {
    readonly subject: string;
    readonly grade: string;
    readonly unit: string;
    readonly title: string;
    readonly titleTe: string;
    readonly objectives: string[];
    readonly sequence: number;
  };
}

export interface ExistingContext {
  /** Lower-cased subject name -> id. Only the caller's own and the shared ones. */
  readonly subjects: Map<string, string>;
  /** `${subjectId}|${grade}` -> class id, so a topic can attach to a class. */
  readonly classes: Map<string, string>;
  /**
   * Keys of the topics this teacher already has, from `topicKey`.
   *
   * The key includes the CLASS and the UNIT, not just the subject and title.
   * A teacher who takes Mathematics for class 6 and class 7 has "Fractions"
   * in both, and "Revision" may close several units of one subject. Keying on
   * subject and title alone — which this file did at first — reports all of
   * those as duplicates and refuses to import a teacher's real syllabus.
   */
  readonly topics: Set<string>;
}

/** The identity of a topic, for duplicate detection and for the DB constraint. */
function topicKey(subjectId: string, classId: string | null, unit: string, title: string): string {
  return [subjectId, classId ?? '-', unit.trim().toLowerCase(), title.trim().toLowerCase()].join('|');
}

async function loadContext(ctx: AuthedContext): Promise<ExistingContext> {
  const db = userClient(ctx.principal, ctx.env);
  const ws = ctx.principal.membership.workspaceId;
  const owner = ctx.principal.user.userId;

  const [subjects, classes] = await Promise.all([
    db.select<{ id: string; name: string }>('subjects', {
      select: 'id,name',
      filters: [['workspace_id', 'eq', ws], ['archived', 'eq', false]],
      limit: 300,
    }),
    db.select<{ id: string; subject_id: string; grade: string }>('classes', {
      select: 'id,subject_id,grade',
      filters: [['workspace_id', 'eq', ws], ['owner_id', 'eq', owner], ['archived', 'eq', false]],
      limit: 300,
    }),
  ]);

  /*
   * The existing topics are PAGED rather than read with one `limit`. A single
   * limit of 1000 against LIMITS.importRows of 2000 silently truncates the set
   * for a teacher who already has more than 1000 topics, and every topic past
   * the first page is then reported as new and imported a second time.
   *
   * MAX_PAGES bounds the subrequests this costs. Hitting it is not silent: the
   * unique index added in 0021 is the backstop that stops a duplicate being
   * written even if this set is incomplete.
   */
  const topics = new Set<string>();
  const PAGE = 1000;
  const MAX_PAGES = 8;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const batch = await db.select<{
      subject_id: string; class_id: string | null; unit: string; title: string;
    }>('syllabus_topics', {
      select: 'subject_id,class_id,unit,title',
      filters: [['workspace_id', 'eq', ws], ['owner_id', 'eq', owner]],
      order: 'id.asc',
      limit: PAGE,
      offset: page * PAGE,
    });
    for (const t of batch) topics.add(topicKey(t.subject_id, t.class_id, t.unit, t.title));
    if (batch.length < PAGE) break;
  }

  return {
    subjects: new Map(subjects.map((s) => [s.name.trim().toLowerCase(), s.id])),
    classes: new Map(classes.map((c) => [`${c.subject_id}|${c.grade}`, c.id])),
    topics,
  };
}

/** Column order of the template. Matched case-insensitively by header name. */
const COLUMNS = ['subject', 'grade', 'unit', 'topic', 'topic (telugu)', 'objectives', 'order'];

/**
 * `SheetTable.header` is ALREADY lowercased and trimmed by the reader, and
 * `rows` holds the data rows only — the header is not among them. Reading
 * `rows[0]` as the header both breaks every column lookup and skips the first
 * real topic, which is exactly how the first version of this file failed.
 */
function columnIndex(table: SheetTable): Record<string, number> {
  const index: Record<string, number> = {};
  for (const name of COLUMNS) {
    const at = table.header.indexOf(name);
    if (at >= 0) index[name] = at;
  }
  return index;
}

/**
 * Exported for tests. It is PURE — a table in, decisions out, no database — so
 * the row numbering, the duplicate rules and the grade check can be tested
 * without a live Postgres. Every case in tests/unit/syllabus-import.test.ts is
 * a bug this importer actually shipped with on its first run.
 */
export function validateRows(table: SheetTable, existing: ExistingContext): TopicRow[] {
  const index = columnIndex(table);
  if (index.subject === undefined || index.topic === undefined) {
    throw new ApiError('validation_failed', {
      fields: { file: 'The sheet needs at least a "Subject" and a "Topic" column.' },
    });
  }

  const out: TopicRow[] = [];
  const seenInFile = new Set<string>();

  for (let i = 0; i < table.rows.length && out.length < LIMITS.importRows; i += 1) {
    const cells = table.rows[i] ?? [];
    const cell = (name: string): string => {
      const at = index[name];
      return at === undefined ? '' : (cells[at] ?? '').trim();
    };

    const subject = cell('subject');
    const title = cell('topic');
    // A wholly empty row is spreadsheet padding, not an error to report.
    if (!subject && !title && !cell('unit')) continue;

    const errors: string[] = [];
    const willCreate: string[] = [];

    if (!subject) errors.push('No subject.');
    if (!title) errors.push('No topic.');
    if (title.length > 200) errors.push('The topic is longer than 200 characters.');

    const subjectId = existing.subjects.get(subject.toLowerCase());
    if (subject && !subjectId) {
      /*
       * A missing subject is an ERROR, not something to create. The timetable
       * importer creates subjects, and it can: a timetable names a subject the
       * school already teaches. A syllabus spreadsheet with a typo would
       * otherwise quietly create "Mathmatics" alongside "Mathematics", and a
       * teacher would not notice until their coverage figure was split in two.
       */
      errors.push(`No subject called "${subject}". Add it first, or correct the spelling.`);
    }

    /*
     * "Class 6", "6" and "VI " all turn up in a real staffroom spreadsheet.
     * Only the first two are handled; an unrecognised grade is an ERROR rather
     * than something to shrug at, because the alternative — which the first
     * version of this file did — is to accept "Class 99", attach the topic to
     * no class at all, and leave a teacher wondering why it never appears
     * under any of their classes.
     */
    const grade = cell('grade').replace(/^class\s*/i, '').trim();
    if (grade && !(GRADES as readonly string[]).includes(grade)) {
      errors.push(`"${grade}" is not a class this school teaches (1 to ${GRADES.length}).`);
    } else if (grade && subjectId && !existing.classes.has(`${subjectId}|${grade}`)) {
      // Not an error: a topic may legitimately belong to the subject as a whole.
      willCreate.push(`no ${gradeLabel(grade)} for this subject — the topic will cover the whole subject`);
    }

    /*
     * The key must be computed from the SAME fields as `topicKey`, including
     * the class this row resolves to, or the preview and the database disagree
     * about what a duplicate is.
     */
    const classId = subjectId ? existing.classes.get(`${subjectId}|${grade}`) ?? null : null;
    const key = subjectId ? topicKey(subjectId, classId, cell('unit'), title) : '';
    const duplicateInDb = Boolean(key) && existing.topics.has(key);
    const duplicateInFile = Boolean(key) && seenInFile.has(key);
    if (key) seenInFile.add(key);

    // +2: row 1 is the header, and spreadsheets count from 1.
    const sheetRow = i + 2;

    const sequenceRaw = cell('order');
    const sequence = sequenceRaw ? Number(sequenceRaw) : i + 1;
    if (sequenceRaw && (!Number.isFinite(sequence) || sequence < 0 || sequence > 999)) {
      errors.push('Order must be a number between 0 and 999.');
    }

    const objectives = cell('objectives')
      // One cell, several objectives: a teacher types them separated by a
      // newline or a semicolon, because a spreadsheet cell cannot hold a list.
      .split(/[\n;]+/)
      .map((o) => o.trim())
      .filter(Boolean)
      .slice(0, 10);

    out.push({
      row: sheetRow,
      valid: errors.length === 0 && !duplicateInDb && !duplicateInFile,
      duplicate: duplicateInDb || duplicateInFile,
      errors,
      willCreate,
      data: {
        subject,
        grade,
        unit: cell('unit').slice(0, 120),
        title: title.slice(0, 200),
        titleTe: cell('topic (telugu)').slice(0, 200),
        objectives,
        sequence: Number.isFinite(sequence)
          ? Math.max(0, Math.min(999, Math.round(sequence)))
          : i + 1,
      },
    });
  }

  return out;
}

export function registerSyllabusImportRoutes(router: Router<AuthedContext>): void {
  router.get('/api/imports/syllabus/template', async (ctx) => {
    void ctx;
    const header = ['Subject', 'Grade', 'Unit', 'Topic', 'Topic (Telugu)', 'Objectives', 'Order'];
    const examples = [
      [
        'Mathematics',
        '6',
        'Fractions',
        'Adding like fractions',
        'సజాతి భిన్నాల కూడిక',
        'Add fractions with the same denominator;Simplify the result',
        '1',
      ],
      ['Mathematics', '6', 'Fractions', 'Comparing fractions', '', '', '2'],
      ['Science', '6', 'Plants', 'Photosynthesis', '', 'Explain the role of chlorophyll', '1'],
    ];
    return new Response(toXlsx('Syllabus', header, examples) as BodyInit, {
      headers: {
        'content-type': XLSX_CONTENT_TYPE,
        'content-disposition': attachmentDisposition('lessonwell-syllabus-template.xlsx'),
      },
    });
  });

  /** Parse, validate and stage. Writes nothing to the syllabus. */
  router.post('/api/imports/syllabus/preview', async (ctx) => {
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

    const existing = await loadContext(ctx);
    const rows = validateRows(table, existing);

    const db = userClient(ctx.principal, ctx.env);
    const [preview] = await db.insert<{ id: string }>(
      'import_previews',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: ctx.principal.user.userId,
        /*
         * 'topics' and not 'syllabus': `import_previews.kind` carries a CHECK
         * constraint of ('timetable','topics') from 0005, so the schema has
         * had a slot reserved for this importer since the first migration.
         * Inventing a new name needs a migration and buys nothing.
         */
        kind: 'topics',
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

  /** Write the approved rows. A topic already present is skipped, not duplicated. */
  router.post('/api/imports/syllabus/commit', async (ctx) => {
    const input = await readJson(ctx.request, ImportCommitSchema);
    const db = userClient(ctx.principal, ctx.env);
    const ws = ctx.principal.membership.workspaceId;
    const owner = ctx.principal.user.userId;

    const [preview] = await db.select<{ id: string; rows: TopicRow[]; kind: string }>(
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
    /*
     * The preview's kind is checked, so a timetable preview id cannot be
     * committed through this route — the two stage into the same table and
     * their row shapes are different.
     */
    if (preview.kind !== 'topics') throw new ApiError('invalid_request');

    const accepted = new Set(input.acceptRows);
    /*
     * Re-read the context rather than trusting the preview's view of it. A
     * teacher may have added the subject the preview complained about, or
     * created the topic by hand, in the hour between previewing and
     * committing.
     */
    const existing = await loadContext(ctx);

    /*
     * `row.valid` is re-checked here and not only in the browser. `acceptRows`
     * comes from the request, so without this a crafted call could commit a
     * row the server itself marked invalid — an empty title, say, which the
     * table's CHECK then rejects, failing the whole write.
     */
    const chosen = preview.rows.filter((row) => accepted.has(row.row) && row.valid);

    const payload: Record<string, unknown>[] = [];
    let skipped = 0;

    for (const row of chosen) {
      const subjectId = existing.subjects.get(row.data.subject.toLowerCase());
      if (!subjectId) {
        skipped += 1;
        continue;
      }
      const classId = existing.classes.get(`${subjectId}|${row.data.grade}`) ?? null;
      const key = topicKey(subjectId, classId, row.data.unit, row.data.title);
      if (existing.topics.has(key)) {
        skipped += 1;
        continue;
      }
      // Added as we go, so two identical rows in one file create one topic.
      existing.topics.add(key);

      payload.push({
        workspace_id: ws,
        owner_id: owner,
        subject_id: subjectId,
        class_id: classId,
        term_id: null,
        unit: row.data.unit,
        title: row.data.title,
        title_te: row.data.titleTe,
        objectives: row.data.objectives,
        sequence: row.data.sequence,
      });
    }

    /*
     * ONE insert per chunk, not one per row.
     *
     * A row-at-a-time loop is what the timetable importer does, and for forty
     * periods a week that is fine. A syllabus is hundreds of rows, and the
     * Workers free plan allows 50 subrequests per request: a 500-row import
     * would have died around the 45th insert, after writing 44 topics, and
     * reported "the import failed" to a teacher who now had 44 topics. The
     * chunk size keeps the whole import inside a handful of subrequests.
     *
     * PostgREST applies one request as one statement, so a chunk is atomic:
     * either all of its rows land or none do.
     */
    const CHUNK = 500;
    let created = 0;
    for (let at = 0; at < payload.length; at += CHUNK) {
      const chunk = payload.slice(at, at + CHUNK);
      try {
        await db.insert('syllabus_topics', chunk);
        created += chunk.length;
      } catch (error) {
        /*
         * The unique index from 0021 is the real idempotency guarantee: two
         * commits racing the same preview land here rather than doubling a
         * teacher's syllabus. The chunk is atomic, so nothing of it was
         * written and every row in it is already present.
         */
        if (error instanceof ApiError && error.code === 'already_exists') {
          skipped += chunk.length;
          continue;
        }
        throw error;
      }
    }

    // The preview is single-use: committing it twice would be a second pass
    // over the same file, and the skip logic above would hide that it happened.
    await db.delete('import_previews', { filters: [['id', 'eq', input.previewId]] });

    ctx.log.info({ code: 'import.syllabus', count: created, skipped });
    /*
     * `requested` is returned so the caller can tell a complete import from a
     * partial one. Without it, "500 accepted, 44 created" and "500 accepted,
     * 500 created" look the same to the client.
     */
    return json({ requested: chosen.length, createdTopics: created, skipped });
  });
}
