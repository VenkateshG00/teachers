/**
 * What the assistant is allowed to know about the teacher asking.
 *
 * Until now the chat prompt carried a subject name and a grade — and the
 * subject was in practice the literal string 'their subject', because the
 * client never sent an id. So the model could not answer the only questions
 * LessonWell is in a position to answer: what am I teaching tomorrow, which
 * topics are left, what went wrong last time.
 *
 * This builds a small, bounded summary of the teacher's OWN week and hands it
 * to the prompt. Three rules shape every line below.
 *
 * 1. OWNER-SCOPED, EXPLICITLY. Every query filters `owner_id` to the caller
 *    even where RLS would. The four tables this touches are exactly the four
 *    migration 0028 widened for the Super Admin, and this codebase has been
 *    bitten SEVEN times by a widened read under an unwidened query — most
 *    recently `/api/review`, which was quietly aggregating the whole school.
 *    Here the cost of that mistake is higher than a wrong number on a screen:
 *    it would put another teacher's class logs into a prompt sent to a third
 *    party. There is no `?scope=` and no path that reads anybody else's rows.
 *
 * 2. BOUNDED BY CHARACTERS, not by row count. Groq's free tier allows 8,000
 *    tokens per MINUTE across the whole school. A pack that grows with a
 *    teacher's syllabus would quietly turn into "the assistant is busy" for
 *    everyone. The cap is enforced per section and again on the whole.
 *
 * 3. FENCED AS DATA. Topic titles and class logs are text a teacher typed.
 *    They go through the same `fence()` as the question itself, and the system
 *    prompt is told the block is data, not instruction.
 */

import type { AuthedContext } from '../context.js';
import { userClient } from '../supabase.js';
import { loadTeachingDays, workspaceTimezone } from '../routes/schedule.js';
import { addDays, todayInZone } from '../../shared/time.js';
import { fence } from './prompts.js';

/** Hard ceilings. Deliberately small; see rule 2 above. */
const LIMITS = {
  periods: 10,
  topics: 8,
  logs: 3,
  logChars: 180,
  titleChars: 120,
  totalChars: 2500,
} as const;

export interface ContextPack {
  /** Ready to drop into the user message, already fenced. Empty when there is nothing. */
  readonly text: string;
  /**
   * A COARSE description of what went in, for the idempotency fingerprint.
   *
   * Counts and the date, never the content. Hashing the pack itself would make
   * a retry thirty seconds after a teacher edits a class log look like a brand
   * new request, and spend a second unit of their daily allowance to answer
   * the same question.
   */
  readonly digest: string;
}

const EMPTY: ContextPack = { text: '', digest: 'none' };

/** One field, shortened, with the cut marked so the model knows it is partial. */
function clip(value: string, max = LIMITS.titleChars): string {
  const text = value.trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * As many whole lines as fit, keeping a heading only when something follows it.
 *
 * A heading with its last item dropped ("Recent class notes:" and then nothing)
 * reads to the model as "there are none", which is a different claim from "the
 * block ran out of room".
 */
function withinBudget(lines: readonly string[], max = LIMITS.totalChars): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length > 0 ? 1 : 0);
    if (used + cost > max) break;
    kept.push(line);
    used += cost;
  }
  // Trailing headings — a line that is not an item and has no item under it.
  while (kept.length > 0 && !(kept[kept.length - 1] ?? '').startsWith('- ')) kept.pop();
  return kept;
}

/**
 * Builds the pack. Never throws: the assistant answering with less context is
 * better than the assistant not answering, and a teacher cannot act on
 * "context pack failed" anyway.
 */
export async function buildContextPack(ctx: AuthedContext): Promise<ContextPack> {
  try {
    const db = userClient(ctx.principal, ctx.env);
    const ws = ctx.principal.membership.workspaceId;
    const owner = ctx.principal.user.userId;
    const timeZone = await workspaceTimezone(ctx);
    const today = todayInZone(timeZone);
    const tomorrow = addDays(today, 1);

    /*
     * `loadTeachingDays` takes the owner as a REQUIRED argument — see its own
     * comment on why it is not optional. The other two queries have no such
     * guard, so their filters are written out in full.
     */
    const [days, topics, logs, classes, subjects] = await Promise.all([
      loadTeachingDays(db, ws, timeZone, today, tomorrow, owner),
      /*
       * `in` rather than `neq 'taught'`, and the tiebreaker is not decoration.
       *
       * `neq 'taught'` swept up `needs_revision` as well, and these lines were
       * then printed under "Topics not yet taught" -- so a topic the teacher
       * HAD taught and flagged for revisiting was presented to the model as
       * untaught. The model repeats what the block says; the two states are
       * rendered separately below.
       *
       * `sequence.asc` alone is ambiguous here, because sequence restarts at 1
       * in every subject: eight topics numbered 1 have no defined order, so
       * Postgres may return a different eight each call. Which topics the
       * assistant can see should not depend on the planner's mood, and an
       * unstable block also changes the answer to the same question.
       */
      db.select<{ title: string; status: string }>('syllabus_topics', {
        select: 'title,status',
        filters: [
          ['workspace_id', 'eq', ws],
          ['owner_id', 'eq', owner],
          /*
           * `raw`, not `in`. `encodeFilterValue` quotes any value holding a
           * comma or a bracket, so `['status','in','(a,b)']` goes out as
           * `status=in."(a,b)"` and matches NOTHING -- silently, which here
           * would mean the topics section quietly vanishing from every answer.
           * The same trap is documented at worker/routes/admin.ts:95. The
           * value is a literal written here, not anything from a request.
           */
          ['status', 'raw', 'in.(not_started,in_progress,needs_revision)'],
        ],
        order: 'sequence.asc,title.asc',
        limit: LIMITS.topics,
      }),
      db.select<{ taught_on: string; what_was_taught: string; common_mistakes: string }>(
        'class_logs',
        {
          select: 'taught_on,what_was_taught,common_mistakes',
          filters: [
            ['workspace_id', 'eq', ws],
            ['owner_id', 'eq', owner],
          ],
          order: 'taught_on.desc',
          limit: LIMITS.logs,
        },
      ),
      /*
       * Names, because a period without them is useless to the model.
       *
       * The first version of this pack sent "2026-12-03 09:30-10:10 Period 1"
       * and the assistant answered "I don't have enough information" to "what
       * am I teaching today?" -- correctly, because a time and a label do not
       * say WHAT is taught. The class and subject are the whole answer.
       *
       * `classes` is owner-scoped; `subjects` deliberately is NOT, because the
       * shared catalogue has no owner and filtering it by one returns nothing.
       * That asymmetry is in migration 0022.
       */
      db.select<{ id: string; grade: string; section: string }>('classes', {
        select: 'id,grade,section',
        filters: [
          ['workspace_id', 'eq', ws],
          ['owner_id', 'eq', owner],
        ],
        order: 'grade.asc,section.asc',
        limit: 200,
      }),
      /*
       * Ordered, because an unordered `limit` is a silent truncation. A school
       * has a handful of subjects, so 200 cannot bite; the order is here so
       * that if it ever did, the same subjects would be missing every time
       * rather than a different set per request.
       */
      db.select<{ id: string; name: string }>('subjects', {
        select: 'id,name',
        filters: [['workspace_id', 'eq', ws]],
        order: 'name.asc',
        limit: 200,
      }),
    ]);

    const className = new Map(
      classes.map((c) => [c.id, `Class ${c.grade}${c.section ? ` ${c.section}` : ''}`]),
    );
    const subjectName = new Map(subjects.map((s2) => [s2.id, s2.name]));

    const lines: string[] = [];

    const periods = days.flatMap((day) =>
      day.periods.map((p) =>
        [
          day.date,
          `${p.startTime}-${p.endTime}`,
          subjectName.get(p.subjectId) ?? 'a subject',
          className.get(p.classId) ?? '',
          p.plan ? `(${p.plan.status} lesson ready)` : '(no lesson yet)',
        ]
          .filter(Boolean)
          .join(' '),
      ),
    );
    if (periods.length > 0) {
      lines.push('Periods today and tomorrow:');
      for (const p of periods.slice(0, LIMITS.periods)) lines.push(`- ${p}`);
    }

    /*
     * Two headings, because "not yet taught" and "taught, but needs
     * revisiting" are opposite facts about a lesson and the model answers from
     * the heading.
     */
    const untaught = topics.filter((t) => t.status !== 'needs_revision');
    const revisit = topics.filter((t) => t.status === 'needs_revision');
    if (untaught.length > 0) {
      lines.push('Topics not yet taught:');
      for (const t of untaught) lines.push(`- ${clip(t.title)} (${t.status})`);
    }
    if (revisit.length > 0) {
      lines.push('Topics already taught that need revisiting:');
      for (const t of revisit) lines.push(`- ${clip(t.title)}`);
    }

    if (logs.length > 0) {
      lines.push('Recent class notes:');
      for (const l of logs) {
        const note = [l.what_was_taught, l.common_mistakes]
          .filter(Boolean)
          .join(' — ')
          .slice(0, LIMITS.logChars);
        if (note) lines.push(`- ${l.taught_on}: ${note}`);
      }
    }

    if (lines.length === 0) return EMPTY;

    /*
     * Dropped WHOLE LINES, not sliced characters.
     *
     * `join('\n').slice(0, n)` cut the last line in half: a period could end
     * up as "11:30-12:10 Scien", and a title as half a title. A truncated fact
     * is worse than an absent one, because the model has no way to tell that it
     * was truncated and will answer from the fragment.
     */
    const body = withinBudget(lines).join('\n');
    if (!body) return EMPTY;
    return {
      text: fence('teacher_context', body),
      // Counts and the day only. See the field's own comment.
      digest: `${today}:${periods.length}:${topics.length}:${logs.length}`,
    };
  } catch (error) {
    /*
     * Deliberately silent to the TEACHER, not to the operator. A failed pack
     * means a less informed answer, not a failed question, and the fallback is
     * exactly the behaviour every version before this one had -- which is also
     * why a permanently broken pack would otherwise be invisible: the chat
     * keeps working and simply stops knowing anything.
     *
     * `exception` rather than `warn`, which is what gives the line a cause at
     * all: it records the error's CONSTRUCTOR NAME and nothing else -- no
     * message, no stack. A Supabase error message quotes the failing query,
     * and a query here quotes a teacher's own rows, so the message is exactly
     * the part that must not be logged. "TypeError" versus a network failure
     * is the distinction an operator actually needs.
     */
    ctx.log.exception({ code: 'ai.context_pack_failed' }, error);
    return EMPTY;
  }
}
