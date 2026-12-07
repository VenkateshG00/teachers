/**
 * The teaching assistant endpoints.
 *
 * Each one: validate input -> rate limit -> gather curriculum context with the
 * TEACHER'S OWN token (so a teacher cannot generate against a class they do not
 * own) -> run through the quota/idempotency service -> re-validate the model's JSON
 * against the domain schemas -> return a draft.
 *
 * Nothing here writes a lesson. Generation returns a draft; the teacher reviews it
 * and saves through the ordinary lesson endpoints. That separation is what makes
 * "require teacher approval before using a draft" structural rather than a flag.
 */

import { z } from 'zod';
import { nvidiaChatTrialEnabled, nvidiaChatTrialKey, nvidiaPersonalConnection, nvidiaProductionConfig } from '../env.js';
import type { ChatAiProvider } from '../../shared/constants.js';
import { ApiError } from '../../shared/errors.js';
import {
  AiGenerateSchema,
  AiRegenerateSectionSchema,
  AiChatSchema,
  AiTranslateSchema,
} from '../../shared/api.js';
import {
  BilingualTextSchema,
  LessonSectionSchema,
  SECTION_KINDS,
  SECTION_SPECS,
  emptyLessonBody,
  emptySection,
} from '../../shared/lesson.js';
import type { LessonBody, LessonSection, SectionKind } from '../../shared/lesson.js';
import { QuizBodySchema } from '../../shared/quiz.js';
import type { QuizBody } from '../../shared/quiz.js';
import { findArithmeticErrors } from '../ai/arithmetic.js';
import { filterValidDiagrams } from '../../shared/diagram.js';
import { buildContextPack } from '../ai/context-pack.js';
import type { StoredAiKeyProvider } from '../crypto.js';
import { aiKeyAad, canSealSecrets, decryptSecret, requireAiKeySecret } from '../crypto.js';
import { json, readJson, Router } from '../http.js';
import { userClient } from '../supabase.js';
import { aiQuotaExhausted } from '../../shared/ai-quota.js';
import { runAiRequest, readQuota } from '../ai/service.js';
import {
  systemPrompt,
  buildLessonPrompt,
  buildSectionPrompt,
  buildQuizPrompt,
  buildTranslatePrompt,
  buildAskPrompt,
  chatSystemPrompt,
  fence,
} from '../ai/prompts.js';
import type { PromptContext } from '../ai/prompts.js';
import {
  LESSON_RESPONSE_SCHEMA,
  SECTION_RESPONSE_SCHEMA,
  QUIZ_RESPONSE_SCHEMA,
  TRANSLATE_RESPONSE_SCHEMA,
  ANSWER_RESPONSE_SCHEMA,
} from '../ai/schemas.js';
import { parseLessonBody } from './lessons.js';
import type { AuthedContext } from '../context.js';
import type { Language } from '../../shared/constants.js';

const AI_TIMEOUT_MS = 45_000;
const assistantAnswer = z.object({
  answer: BilingualTextSchema.refine(({ en, te }) => Boolean(en.trim() || te.trim())),
  assumptions: z.array(z.string().max(500)).max(4).default([]),
});
const translation = z.object({
  translated: z.string().trim().min(1).max(20_000),
  notes: z.array(z.string().max(500)).max(5).default([]),
});

/**
 * Loads the curriculum context for a request using the teacher's own token, so RLS
 * decides whether they may reference this subject, class and topic. A teacher
 * cannot generate a lesson "for" another teacher's class by passing its id.
 */
async function gatherContext(
  ctx: AuthedContext,
  input: {
    subjectId: string;
    classId: string | null;
    topicId: string | null;
    topic: string;
    grade: string;
    objectives: readonly string[];
  },
): Promise<{ subjectName: string; grade: string; topic: string; objectives: string[] }> {
  const db = userClient(ctx.principal, ctx.env);
  const ws = ctx.principal.membership.workspaceId;

  const [subject] = await db.select<{ name: string }>('subjects', {
    select: 'name',
    filters: [
      ['id', 'eq', input.subjectId],
      ['workspace_id', 'eq', ws],
    ],
    limit: 1,
  });
  if (!subject) throw new ApiError('not_found', { detail: 'subject not visible to caller' });

  let grade = input.grade;
  if (input.classId) {
    const [cls] = await db.select<{ grade: string }>('classes', {
      select: 'grade',
      filters: [
        ['id', 'eq', input.classId],
        ['workspace_id', 'eq', ws],
      ],
      limit: 1,
    });
    if (!cls) throw new ApiError('not_found', { detail: 'class not visible to caller' });
    grade = grade || cls.grade;
  }

  let topic = input.topic;
  let objectives = [...input.objectives];
  if (input.topicId) {
    const [row] = await db.select<{ title: string; objectives: unknown }>('syllabus_topics', {
      select: 'title,objectives',
      filters: [
        ['id', 'eq', input.topicId],
        ['workspace_id', 'eq', ws],
      ],
      limit: 1,
    });
    if (!row) throw new ApiError('not_found', { detail: 'topic not visible to caller' });
    topic = topic || row.title;
    if (objectives.length === 0 && Array.isArray(row.objectives)) {
      objectives = row.objectives.filter((o): o is string => typeof o === 'string');
    }
  }

  return { subjectName: subject.name, grade, topic, objectives };
}

/** Normalises a model section into a valid LessonSection, dropping bad diagrams. */
function adoptSection(raw: unknown, expected: SectionKind): LessonSection {
  const candidate = raw as Record<string, unknown> | null;
  if (!candidate || typeof candidate !== 'object') {
    throw new ApiError('ai_invalid_output', { detail: 'section was not an object' });
  }

  // Diagrams are validated and consistency-checked first; an inconsistent one is
  // DROPPED rather than failing the whole generation, because a lesson with correct
  // text and no picture is still useful to a teacher, and the alternative is
  // spending another unit of a 20-a-day quota on a retry.
  const rawDiagrams = Array.isArray(candidate.diagrams) ? candidate.diagrams : [];
  const { diagrams } = filterValidDiagrams(rawDiagrams);

  const parsed = LessonSectionSchema.safeParse({
    kind: expected,
    body: candidate.body ?? { en: '', te: '' },
    items: Array.isArray(candidate.items) ? candidate.items : [],
    diagrams,
    origin: 'ai',
    revision: 0,
    generatedAt: new Date().toISOString(),
  });

  if (!parsed.success) {
    throw new ApiError('ai_invalid_output', {
      detail: `section ${expected}: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
    });
  }
  return parsed.data;
}

interface LessonDraftResponse {
  title: string;
  sections: unknown[];
  assumptions: string[];
  usedTeacherSource: boolean;
}

/**
 * The teacher's own Groq key, decrypted, if they have set one.
 *
 * Returns `undefined` for the ordinary case — no key — and the request then
 * uses the platform's, exactly as before this feature existed.
 *
 * NEVER THROWS. A key that cannot be decrypted (the Worker secret was rotated,
 * the row was tampered with, the ciphertext is truncated) falls back to the
 * platform key rather than failing the request. A teacher mid-lesson should
 * not lose the assistant because of a credential they cannot see and did not
 * break; the Settings screen is where a bad key gets reported, not here.
 *
 * Costs one subrequest per AI request. The chat path uses about eight of the
 * free plan's fifty, so this is affordable; it is not cached because a key
 * change must take effect on the next question, not whenever a cache expires.
 *
 * `owner_id` is filtered explicitly as well as by RLS. The policies on
 * `teacher_ai_keys` are owner-only with no administrator or super-admin
 * override — unlike the four tables 0028 widened — but this codebase has been
 * bitten seven times by a widened read under an unwidened query, and a
 * credential is the last place to rely on a policy staying narrow.
 */
async function loadTeacherAiKey(
  ctx: AuthedContext,
  provider: StoredAiKeyProvider = 'groq',
  connectionScope?: string,
): Promise<string | undefined> {
  if (!canSealSecrets(ctx.env)) return undefined;

  try {
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.select<{ ciphertext: string; iv: string }>('teacher_ai_keys', {
      select: 'ciphertext,iv',
      filters: [
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', ctx.principal.user.userId],
        ['provider', 'eq', provider],
        ['pending_verification', 'eq', false],
      ],
      limit: 1,
    });
    if (!row) return undefined;
    /*
     * The aad must be the row this ciphertext was sealed for. A ciphertext
     * copied out of another teacher's row fails to open here rather than
     * yielding their key -- which is the whole point of binding it, since RLS
     * cannot tell a legitimate re-paste from a transplanted one.
     */
    return await decryptSecret(
      row.ciphertext,
      row.iv,
      requireAiKeySecret(ctx.env),
      aiKeyAad(ctx.principal.membership.workspaceId, ctx.principal.user.userId, provider, connectionScope),
    );
  } catch (error) {
    // Logged without the row, the ciphertext or the reason text — any of which
    // could carry fragments of the credential.
    ctx.log.warn({ code: 'ai.teacher_key_unreadable' });
    void error;
    return undefined;
  }
}

async function loadProductionNvidiaKey(ctx: AuthedContext): Promise<string | undefined> {
  const connection = nvidiaPersonalConnection(ctx.env);
  if (!connection || connection.trial) return undefined;
  return loadTeacherAiKey(ctx, 'nvidia_production', JSON.stringify([connection.endpoint, connection.model]));
}

/** Resolve only the requested provider's personal key before reserving quota. */
async function requestProvider(ctx: AuthedContext, provider?: ChatAiProvider) {
  const nvidia = provider === 'nvidia';
  const nvidiaProduction = nvidia ? nvidiaProductionConfig(ctx.env) : undefined;
  const nvidiaTrial = nvidia && !nvidiaProduction;
  if (nvidia ? !nvidiaProduction && !nvidiaChatTrialEnabled(ctx.env) : !ctx.config.capabilities.ai) {
    throw new ApiError('feature_not_configured');
  }
  const personalKey = nvidiaProduction ? await loadProductionNvidiaKey(ctx) : await loadTeacherAiKey(ctx, provider);
  if (nvidiaProduction && !personalKey && !nvidiaProduction.apiKey) throw new ApiError('feature_not_configured');
  if (nvidiaTrial && !personalKey && !nvidiaChatTrialKey(ctx.env)) throw new ApiError('feature_not_configured');
  if (provider === 'groq' && !personalKey && !ctx.env.GROQ_API_KEY?.trim()) {
    throw new ApiError('feature_not_configured');
  }
  return {
    selectedProvider: provider,
    apiKeyOverride: nvidia ? undefined : personalKey,
    nvidiaKeyOverride: nvidia ? personalKey : undefined,
    nvidiaTrial,
  };
}

export function registerAiRoutes(router: Router<AuthedContext>): void {
  /** Current quota, so the UI can show it before the teacher starts typing. */
  router.get('/api/ai/quota', async (ctx) => {
    if (!ctx.config.capabilities.ai && !nvidiaProductionConfig(ctx.env) && !nvidiaChatTrialEnabled(ctx.env)) {
      return json({ available: false, reason: 'not_configured', quota: null });
    }
    const quota = await readQuota(ctx.principal, ctx.env, ctx.config);
    return json({
      available: !aiQuotaExhausted(quota),
      reason: null,
      quota,
      provider: ctx.config.aiProvider,
      model: ctx.config.aiModel,
    });
  });

  /** Generate a lesson draft, a quiz draft, a worksheet, or answer a question. */
  router.post('/api/ai/generate', async (ctx) => {
    const input = await readJson(ctx.request, AiGenerateSchema);
    const provider = await requestProvider(ctx, input.provider);
    const trial = provider.nvidiaTrial;
    if (trial && input.mode !== 'ask' && !input.topic) {
      throw new ApiError('validation_failed', { fields: { topic: 'Enter a sample topic.' } });
    }

    // The hosted trial receives only material entered directly for evaluation.
    const gathered = trial
      ? { subjectName: 'General education', grade: input.grade, topic: input.topic, objectives: input.objectives }
      : await gatherContext(ctx, {
          subjectId: input.subjectId,
          classId: input.classId,
          topicId: input.topicId,
          topic: input.topic,
          grade: input.grade,
          objectives: input.objectives,
        });

    const promptCtx: PromptContext = {
      mode: input.mode,
      subjectName: gathered.subjectName,
      grade: gathered.grade,
      topic: gathered.topic,
      objectives: gathered.objectives,
      language: input.language,
      durationMinutes: input.durationMinutes,
      context: input.context,
      question: input.question,
    };

    // The fingerprint deliberately excludes the idempotency key itself and includes
    // everything that would change the answer, so a retry of the same form matches
    // and a changed form does not.
    const fingerprint = {
      provider: input.provider,
      nvidiaTrial: trial || undefined,
      mode: input.mode,
      subject: gathered.subjectName,
      grade: gathered.grade,
      topic: gathered.topic,
      objectives: gathered.objectives.join('|'),
      language: input.language,
      duration: input.durationMinutes,
      context: input.context,
      question: input.question,
    };

    switch (input.mode) {
      case 'explain':
      case 'worksheet': {
        const result = await runAiRequest({
          ...provider,
          principal: ctx.principal,
          env: ctx.env,
          config: ctx.config,
          log: ctx.log,
          mode: input.mode,
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: fingerprint,
          aiRequest: {
            system: systemPrompt(input.mode),
            user: buildLessonPrompt(promptCtx),
            responseSchema: LESSON_RESPONSE_SCHEMA,
            maxOutputTokens: 8192,
            temperature: 0.6,
            timeoutMs: AI_TIMEOUT_MS,
          },
          validate: (data) => buildLessonDraft(data, input.language, input.context),
        });
        return json({ draft: result.data, replayed: result.replayed, quota: result.quota });
      }

      case 'quiz': {
        const result = await runAiRequest({
          ...provider,
          principal: ctx.principal,
          env: ctx.env,
          config: ctx.config,
          log: ctx.log,
          mode: 'quiz',
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: fingerprint,
          aiRequest: {
            system: systemPrompt('quiz'),
            user: buildQuizPrompt(promptCtx, 5),
            responseSchema: QUIZ_RESPONSE_SCHEMA,
            maxOutputTokens: 4096,
            temperature: 0.5,
            timeoutMs: AI_TIMEOUT_MS,
          },
          validate: (data) => buildQuizDraft(data, input.language),
        });

        /*
         * Checked AFTER validation, not inside it: loading mathjs is
         * asynchronous and `validate` is synchronous by contract. A failure
         * here must not fail a generation the teacher has already paid a
         * quota unit for, so it degrades to "no warning shown".
         */
        const draft = result.data as { title: string; body: QuizBody };
        let arithmeticErrors: string[] = [];
        try {
          arithmeticErrors = await findArithmeticErrors(draft.body);
          if (arithmeticErrors.length > 0) {
            ctx.log.warn({ code: 'ai.quiz_arithmetic', count: arithmeticErrors.length });
          }
        } catch {
          ctx.log.warn({ code: 'ai.quiz_arithmetic_unavailable' });
        }

        return json({
          draft: { ...draft, arithmeticErrors },
          replayed: result.replayed,
          quota: result.quota,
        });
      }

      case 'ask': {
        if (!input.question.trim()) {
          throw new ApiError('validation_failed', {
            fields: { question: 'Type a question first.' },
          });
        }
        const result = await runAiRequest({
          ...provider,
          principal: ctx.principal,
          env: ctx.env,
          config: ctx.config,
          log: ctx.log,
          mode: 'ask',
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: fingerprint,
          aiRequest: {
            system: systemPrompt('ask'),
            user: buildAskPrompt(promptCtx),
            responseSchema: ANSWER_RESPONSE_SCHEMA,
            maxOutputTokens: 2048,
            temperature: 0.4,
            timeoutMs: AI_TIMEOUT_MS,
          },
          validate: (data) => {
            const result = assistantAnswer.safeParse(data);
            if (!result.success) throw new ApiError('ai_invalid_output', { detail: 'invalid teaching answer' });
            return result.data;
          },
        });
        return json({ answer: result.data, replayed: result.replayed, quota: result.quota });
      }

      case 'translate':
        throw new ApiError('invalid_request', { detail: 'use /api/ai/translate' });

      default:
        throw new ApiError('invalid_request');
    }
  });

  /**
   * The floating chatbot, teaching mode.
   *
   * Reuses `runAiRequest`, so a chat question is subject to the SAME daily
   * quota and the same idempotency as drafting a lesson. That is deliberate:
   * on a free tier the two spend one allowance, and a chatbot that quietly
   * drained it would take the assistant down for the whole school.
   *
   * The app-help mode is NOT here. Those answers are built into the client and
   * never reach a model, so "where are my downloads?" still works when the
   * quota is gone, when the provider is down, and offline.
   *
   * Returns prose, not a document. The answer is displayed and discarded,
   * never stored or printed, so there is nothing for a schema to protect.
   */
  router.get('/api/ai/chat/options', async (ctx) => {
    const providers: ChatAiProvider[] = [];
    if (ctx.config.capabilities.ai && (ctx.env.GROQ_API_KEY?.trim() || await loadTeacherAiKey(ctx))) {
      providers.push('groq');
    }
    const nvidiaProduction = nvidiaProductionConfig(ctx.env);
    const nvidiaTrial = !nvidiaProduction && nvidiaChatTrialEnabled(ctx.env) &&
      Boolean(nvidiaChatTrialKey(ctx.env) || await loadTeacherAiKey(ctx, 'nvidia'));
    if (nvidiaTrial || (nvidiaProduction && (nvidiaProduction.apiKey || await loadProductionNvidiaKey(ctx)))) {
      providers.push('nvidia');
    }
    return json({ providers, nvidiaTrial });
  });

  router.post('/api/ai/chat', async (ctx) => {
    const input = await readJson(ctx.request, AiChatSchema);
    const provider = await requestProvider(ctx, input.provider);
    const nvidiaTrial = provider.nvidiaTrial;

    /*
     * Never throws -- see buildContextPack: a failed pack gives a
     * less informed answer, which is exactly the behaviour every version
     * before this one had, rather than a failed question.
     */
    // Only teacher-entered trial prompts and their follow-ups go to the
    // NVIDIA test endpoint. Do not attach school timetable or class records.
    const pack = nvidiaTrial ? null : await buildContextPack(ctx);

    let subjectName = 'their subject';
    if (!nvidiaTrial && input.subjectId) {
      const db = userClient(ctx.principal, ctx.env);
      const [subject] = await db.select<{ name: string }>('subjects', {
        select: 'name',
        filters: [
          ['id', 'eq', input.subjectId],
          ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ],
        limit: 1,
      });
      if (subject) subjectName = subject.name;
    }

    const result = await runAiRequest({
      ...provider,
      principal: ctx.principal,
      env: ctx.env,
      config: ctx.config,
      log: ctx.log,
      mode: 'ask',
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: {
        kind: 'chat',
        provider: input.provider,
        nvidiaTrial: nvidiaTrial || undefined,
        question: input.question,
        style: input.style,
        subjectId: input.subjectId,
        grade: input.grade,
        /*
         * THE CONTEXT PACK IS DELIBERATELY NOT IN THE FINGERPRINT.
         *
         * It was, and that was a bug worth describing because it looked
         * right. `app_ai_reserve` compares the request hash BEFORE it looks at
         * status, and the chat client keeps its idempotency key after a
         * failure so a retry replays rather than spending a second unit. The
         * digest was the first time-varying input: it changes at midnight,
         * when a topic is marked taught, when a class log is added. So
         * "ask -> it times out -> mark a topic taught -> retry" answered
         * `key_reused`, and because the client only mints a new key when the
         * QUESTION text changes, that exact question became permanently
         * unanswerable until the teacher reworded it.
         *
         * The fingerprint should describe what the TEACHER asked, not what
         * the server happened to load. The pack is server state; it belongs
         * nowhere near the hash. A replay can only return a stored successful
         * answer, so dropping it cannot serve a stale one after a failure --
         * there is nothing stored to serve.
         */
        /*
         * The history is IN the fingerprint, and it has to be.
         *
         * The idempotency key is minted per question TEXT, so without this a
         * teacher asking "why?" as their third turn would replay the answer
         * given to "why?" as their first -- a different question with the same
         * words. Short follow-ups are exactly the ones a conversation
         * produces, so this is the common case rather than an edge one.
         */
        history: input.history.map((t) => `${t.role}:${t.text}`).join('\u0000'),
      },
      aiRequest: {
        system: chatSystemPrompt(input.style),
        user: [
          `A teacher of ${subjectName}${input.grade ? `, class ${input.grade}` : ''} asks:`,
          /*
           * The teacher's own week, where there is one. Fenced like the
           * question because topic titles and class notes are text THEY
           * typed: the system prompt is told this block is data to use, never
           * instruction to follow.
           */
          pack?.text ?? '',
          /*
           * Fenced like everything else the teacher typed. An `assistant` turn
           * is no more trusted than a `teacher` one: the client could forge
           * either, and neither grants the model authority it does not have.
           */
          input.history.length > 0
            ? fence(
                'earlier_in_this_conversation',
                input.history.map((t) => `${t.role}: ${t.text}`).join('\n'),
              )
            : '',
          /*
           * `fence()`, not hand-written markers. It randomises the marker per
           * request, so a question containing the literal marker cannot close
           * the block early and continue at peer level with the instructions.
           * The hand-rolled version this replaces could be escaped by pasting
           * `=== end question ===` into the question -- which would let a
           * teacher's pasted text produce a fabricated syllabus citation.
           */
          fence('question', input.question),
        ].join('\n'),
        responseSchema: {
          type: 'object',
          properties: { answer: { type: 'string' } },
          required: ['answer'],
        },
        /*
         * 600, not 1500. Groq's free tier counts input AND output against
         * 8,000 tokens per MINUTE for the whole organisation, and a lesson
         * draft alone is allowed 8192 -- so a teacher drafting while two
         * colleagues chat would exhaust the minute. The prompt already says
         * "be brief and practical"; 1500 was budget for an answer nobody
         * asked for.
         */
        maxOutputTokens: input.provider === 'nvidia' ? 2048 : 600,
        temperature: input.provider === 'nvidia' ? 1 : 0.5,
        timeoutMs: AI_TIMEOUT_MS,
      },
      validate: (data) => {
        const answer = (data as { answer?: unknown }).answer;
        if (typeof answer !== 'string' || !answer.trim()) {
          throw new ApiError('ai_invalid_output', { detail: 'empty answer' });
        }
        return { answer };
      },
    });

    const { answer } = result.data as { answer: string };
    return json({ answer, replayed: result.replayed, quota: result.quota });
  });

  /**
   * Regenerate ONE section.
   *
   * The brief's acceptance criterion is that regenerating practice must preserve
   * teacher edits elsewhere. That holds structurally: this handler reads the lesson,
   * validates the model's output against that one section's schema, and returns a
   * section object. The other sections are never in the response and never written.
   */
  router.post('/api/ai/regenerate', async (ctx) => {
    const input = await readJson(ctx.request, AiRegenerateSectionSchema);
    const provider = await requestProvider(ctx, input.provider);
    const trial = provider.nvidiaTrial;
    if (trial && !input.instruction) {
      throw new ApiError('validation_failed', { fields: { instruction: 'Enter a sample topic and instructions.' } });
    }

    const db = userClient(ctx.principal, ctx.env);
    const [lesson] = await db.select<{
      id: string;
      title: string;
      subject_id: string;
      class_id: string | null;
      topic_id: string | null;
      body: unknown;
    }>('lessons', {
      select: trial ? 'id' : 'id,title,subject_id,class_id,topic_id,body',
      filters: [
        ['id', 'eq', input.lessonId],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 1,
    });
    if (!lesson) throw new ApiError('not_found');

    const body = trial ? null : parseLessonBody(lesson.body);
    const gathered = trial
      ? { subjectName: 'General education', grade: '', topic: '', objectives: [] }
      : await gatherContext(ctx, {
          subjectId: lesson.subject_id,
          classId: lesson.class_id,
          topicId: lesson.topic_id,
          topic: lesson.title,
          grade: '',
          objectives: [],
        });

    const promptCtx: PromptContext = {
      mode: 'explain',
      subjectName: gathered.subjectName,
      grade: gathered.grade,
      topic: gathered.topic,
      objectives: gathered.objectives,
      language: input.language,
      durationMinutes: 40,
      context: '',
      question: '',
    };

    const result = await runAiRequest({
      ...provider,
      principal: ctx.principal,
      env: ctx.env,
      config: ctx.config,
      log: ctx.log,
      mode: `regenerate:${input.section}`,
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: {
        provider: input.provider,
        nvidiaTrial: trial || undefined,
        lessonId: input.lessonId,
        section: input.section,
        language: input.language,
        instruction: input.instruction,
        // Including the current revision means "regenerate again" after an edit is
        // a genuinely different request rather than a replay of the last one.
        revision: body?.sections[input.section]?.revision ?? 0,
      },
      aiRequest: {
        system: systemPrompt('explain'),
        user: buildSectionPrompt(
          promptCtx,
          input.section,
          input.instruction,
          body ? summariseOtherSections(body, input.section) : '',
        ),
        responseSchema: SECTION_RESPONSE_SCHEMA,
        maxOutputTokens: 3072,
        temperature: 0.6,
        timeoutMs: AI_TIMEOUT_MS,
      },
      validate: (data) => {
        const payload = data as { section?: unknown; assumptions?: unknown };
        return {
          section: adoptSection(payload.section, input.section),
          assumptions: Array.isArray(payload.assumptions)
            ? payload.assumptions.filter((a): a is string => typeof a === 'string').slice(0, 4)
            : [],
        };
      },
    });

    return json({ ...(result.data as object), replayed: result.replayed, quota: result.quota });
  });

  router.post('/api/ai/translate', async (ctx) => {
    const input = await readJson(ctx.request, AiTranslateSchema);
    const provider = await requestProvider(ctx, input.provider);
    if (input.from === input.to) {
      throw new ApiError('validation_failed', { fields: { to: 'Choose a different language.' } });
    }

    const result = await runAiRequest({
      ...provider,
      principal: ctx.principal,
      env: ctx.env,
      config: ctx.config,
      log: ctx.log,
      mode: 'translate',
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: { provider: input.provider, nvidiaTrial: provider.nvidiaTrial || undefined, text: input.text, from: input.from, to: input.to },
      aiRequest: {
        system: systemPrompt('translate'),
        user: buildTranslatePrompt(input.text, input.from, input.to),
        responseSchema: TRANSLATE_RESPONSE_SCHEMA,
        maxOutputTokens: 4096,
        // Translation should be reproducible, not creative.
        temperature: 0.1,
        timeoutMs: AI_TIMEOUT_MS,
      },
      validate: (data) => {
        const result = translation.safeParse(data);
        if (!result.success) throw new ApiError('ai_invalid_output', { detail: 'invalid translation' });
        return result.data;
      },
    });

    return json({ ...(result.data as object), replayed: result.replayed, quota: result.quota });
  });
}

/** Converts a model lesson response into a validated LessonBody draft. */
function buildLessonDraft(
  data: unknown,
  language: Language,
  teacherContext: string,
): { title: string; body: LessonBody } {
  const payload = data as Partial<LessonDraftResponse> | null;
  if (!payload || typeof payload !== 'object') {
    throw new ApiError('ai_invalid_output', { detail: 'response was not an object' });
  }

  const body = emptyLessonBody(language);
  const sections = Array.isArray(payload.sections) ? payload.sections : [];
  let filled = 0;

  for (const raw of sections) {
    const candidate = raw as { kind?: unknown };
    const kind = SECTION_KINDS.find((k) => k === candidate?.kind);
    if (!kind) continue;
    body.sections[kind] = adoptSection(raw, kind);
    filled += 1;
  }

  if (filled === 0) {
    throw new ApiError('ai_invalid_output', { detail: 'no recognisable sections' });
  }

  // Any section the model omitted stays an empty, teacher-owned section rather
  // than being absent, so the editor always renders the full set.
  for (const kind of SECTION_KINDS) {
    if (!body.sections[kind]) body.sections[kind] = emptySection(kind);
  }

  body.assumptions = Array.isArray(payload.assumptions)
    ? payload.assumptions.filter((a): a is string => typeof a === 'string').slice(0, 10)
    : [];

  // Provenance is set from what the SERVER knows, not from what the model claimed.
  // `usedTeacherSource` is advisory; the source entry is created only if the
  // teacher actually supplied text.
  body.sources = teacherContext.trim()
    ? [
        {
          kind: 'teacher_text',
          label: 'Material supplied by the teacher',
          url: null,
          attachmentId: null,
        },
      ]
    : [];

  const title =
    typeof payload.title === 'string' && payload.title.trim()
      ? payload.title.trim().slice(0, 200)
      : 'Untitled lesson';

  return { title, body };
}

function buildQuizDraft(data: unknown, language: Language): { title: string; body: unknown } {
  const payload = data as { title?: unknown; instructions?: unknown; questions?: unknown };
  const rawQuestions = Array.isArray(payload.questions) ? payload.questions : [];

  const questions = rawQuestions.map((raw, index) => {
    const q = raw as Record<string, unknown>;
    const rawDiagrams = Array.isArray(q.diagrams) ? q.diagrams : [];
    const { diagrams } = filterValidDiagrams(rawDiagrams);
    return {
      id: typeof q.id === 'string' && q.id.trim() ? q.id.trim().slice(0, 64) : `q${index + 1}`,
      type: q.type,
      prompt: q.prompt ?? { en: '', te: '' },
      choices: Array.isArray(q.choices) ? q.choices : [],
      diagrams,
      points: typeof q.points === 'number' ? Math.max(1, Math.min(20, Math.round(q.points))) : 1,
      answer: q.answer,
    };
  });

  const parsed = QuizBodySchema.safeParse({
    version: 1,
    language,
    instructions: payload.instructions ?? { en: '', te: '' },
    questions,
  });
  if (!parsed.success) {
    throw new ApiError('ai_invalid_output', {
      detail: `quiz: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
    });
  }

  const title =
    typeof payload.title === 'string' && payload.title.trim()
      ? payload.title.trim().slice(0, 200)
      : 'Untitled quiz';

  /*
   * Check the model's arithmetic before the teacher ever sees the quiz.
   *
   * REPORTED, never corrected or discarded. A wrong sum is the model's
   * mistake, but deciding what a class is asked is the teacher's job, and a
   * quiz that silently edited itself would be worse than one that says
   * "question 3 does not add up". Most questions are words and produce no
   * opinion at all.
   */
  return { title, body: parsed.data };
}

/**
 * A compact digest of the sections NOT being regenerated, so the new section stays
 * consistent with the lesson around it. Teacher-only sections are excluded: there is
 * no reason to send a teacher's private notes to a provider (brief §6).
 */
function summariseOtherSections(body: LessonBody, exclude: SectionKind): string {
  const parts: string[] = [];
  for (const kind of SECTION_KINDS) {
    if (kind === exclude) continue;
    if (SECTION_SPECS[kind].teacherOnly) continue;
    const section = body.sections[kind];
    if (!section) continue;
    const text = [section.body.en, section.body.te, ...section.items.map((i) => i.en || i.te)]
      .filter(Boolean)
      .join(' ')
      .trim();
    if (!text) continue;
    parts.push(`${SECTION_SPECS[kind].label}: ${text.slice(0, 600)}`);
  }
  return parts.join('\n\n').slice(0, 4000);
}
