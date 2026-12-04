/**
 * The lesson document, and the guarantee that regenerating one section cannot
 * disturb another.
 *
 * This is the brief's Phase 1 / Aila acceptance criterion: "Regenerating the
 * practice section must preserve teacher edits in the explanation, activity, and
 * other sections."
 */

import { describe, it, expect } from 'vitest';
import {
  LessonBodySchema, SECTION_KINDS, SECTION_ORDER, SECTION_SPECS,
  emptyLessonBody, emptySection, replaceSection, markEdited, sectionHasContent, fillableSide,
  sectionSchemas,
} from '../../shared/lesson.js';
import type { LessonSection } from '../../shared/lesson.js';

const teacherWritten = (kind: (typeof SECTION_KINDS)[number], text: string): LessonSection => ({
  kind,
  body: { en: text, te: '' },
  items: [],
  diagrams: [],
  origin: 'teacher',
  revision: 3,
  generatedAt: null,
});

describe('sectional regeneration', () => {
  it('replaces only the named section', () => {
    const body = emptyLessonBody('en');
    body.sections.explanation = teacherWritten('explanation', 'My careful explanation.');
    body.sections.activity = teacherWritten('activity', 'My activity, refined over years.');
    body.sections.practice = teacherWritten('practice', 'Old practice.');

    const regenerated: LessonSection = {
      kind: 'practice',
      body: { en: 'Freshly generated practice.', te: '' },
      items: [],
      diagrams: [],
      origin: 'ai',
      revision: 0,
      generatedAt: new Date().toISOString(),
    };

    const next = replaceSection(body, 'practice', regenerated);

    // The target changed...
    expect(next.sections.practice?.body.en).toBe('Freshly generated practice.');
    expect(next.sections.practice?.origin).toBe('ai');

    // ...and nothing else did. Byte for byte.
    expect(next.sections.explanation?.body.en).toBe('My careful explanation.');
    expect(next.sections.activity?.body.en).toBe('My activity, refined over years.');
    expect(next.sections.explanation).toBe(body.sections.explanation);
    expect(next.sections.activity).toBe(body.sections.activity);
  });

  it('bumps only the replaced section revision', () => {
    const body = emptyLessonBody('en');
    body.sections.practice = teacherWritten('practice', 'Old.');
    body.sections.explanation = teacherWritten('explanation', 'Keep.');

    const next = replaceSection(body, 'practice', emptySection('practice'));
    expect(next.sections.practice?.revision).toBe(4);
    expect(next.sections.explanation?.revision).toBe(3);
  });

  it('forces the section kind, so a mislabelled response cannot land elsewhere', () => {
    const body = emptyLessonBody('en');
    // A model returns a section claiming to be `explanation` while we asked for
    // `practice`. The write pins the kind to the one that was requested.
    const mislabelled = { ...emptySection('explanation'), kind: 'explanation' as const };
    const next = replaceSection(body, 'practice', mislabelled);
    expect(next.sections.practice?.kind).toBe('practice');
    expect(next.sections.explanation?.kind).toBe('explanation');
  });

  it('leaves sources and assumptions alone', () => {
    const body = emptyLessonBody('en');
    body.sources = [
      { kind: 'teacher_text', label: 'My notes', url: null, attachmentId: null },
    ];
    body.assumptions = ['Assumed the class has met addition.'];

    const next = replaceSection(body, 'practice', emptySection('practice'));
    expect(next.sources).toEqual(body.sources);
    expect(next.assumptions).toEqual(body.assumptions);
  });
});

describe('per-section schemas', () => {
  it('exist for every section and reject the wrong kind', () => {
    for (const kind of SECTION_KINDS) {
      const schema = sectionSchemas[kind];
      expect(schema.safeParse(emptySection(kind)).success).toBe(true);

      const wrong = SECTION_KINDS.find((k) => k !== kind)!;
      expect(schema.safeParse(emptySection(wrong)).success).toBe(false);
    }
  });
});

describe('provenance', () => {
  it('marks an AI section as edited once the teacher touches it', () => {
    const ai: LessonSection = { ...emptySection('explanation'), origin: 'ai' };
    expect(markEdited(ai).origin).toBe('ai_edited');
  });

  it('leaves a teacher-written section alone', () => {
    const own: LessonSection = { ...emptySection('explanation'), origin: 'teacher' };
    expect(markEdited(own).origin).toBe('teacher');
  });

  it('does not downgrade an already-edited section', () => {
    const edited: LessonSection = { ...emptySection('explanation'), origin: 'ai_edited' };
    expect(markEdited(edited).origin).toBe('ai_edited');
  });
});

describe('content detection', () => {
  it('sees prose, list items and diagrams as content', () => {
    expect(sectionHasContent(emptySection('explanation'))).toBe(false);
    expect(
      sectionHasContent({ ...emptySection('explanation'), body: { en: 'text', te: '' } }),
    ).toBe(true);
    expect(
      sectionHasContent({ ...emptySection('objectives'), items: [{ en: 'x', te: '' }] }),
    ).toBe(true);
    expect(
      sectionHasContent({ ...emptySection('explanation'), body: { en: '   ', te: '' } }),
    ).toBe(false);
  });
});

describe('the document schema', () => {
  it('accepts a complete empty lesson', () => {
    expect(LessonBodySchema.safeParse(emptyLessonBody('both')).success).toBe(true);
  });

  it('rejects an unknown top-level key, so nothing can be smuggled in', () => {
    const body = { ...emptyLessonBody('en'), injected: 'value' };
    expect(LessonBodySchema.safeParse(body).success).toBe(false);
  });

  it('rejects an unknown language', () => {
    const body = { ...emptyLessonBody('en'), language: 'fr' };
    expect(LessonBodySchema.safeParse(body).success).toBe(false);
  });

  it('bounds the section body length', () => {
    const body = emptyLessonBody('en');
    body.sections.explanation = {
      ...emptySection('explanation'),
      body: { en: 'x'.repeat(50_000), te: '' },
    };
    expect(LessonBodySchema.safeParse(body).success).toBe(false);
  });
});

describe('section ordering and specs', () => {
  it('has a spec for every section, and the order matches the kinds', () => {
    expect(SECTION_ORDER).toEqual([...SECTION_KINDS]);
    for (const kind of SECTION_KINDS) {
      expect(SECTION_SPECS[kind]).toBeDefined();
      expect(SECTION_SPECS[kind].guidance.length).toBeGreaterThan(20);
    }
  });

  it('marks exactly the two teacher-only sections', () => {
    const teacherOnly = SECTION_KINDS.filter((k) => SECTION_SPECS[k].teacherOnly);
    expect(teacherOnly).toEqual(['assessment', 'teacher_notes']);
  });
});

describe('which side can be filled in from the other', () => {
  /*
   * The safety rule behind the editor's "Fill in Telugu" / "Fill in English"
   * control. `POST /api/ai/translate` had been built, rate-limited and
   * quota-counted since the first version with no caller at all, so the
   * bilingual work this product exists to halve was doubling instead. Wiring it
   * up is only safe while this function is right: a machine translation must
   * never land on top of words a teacher wrote herself.
   */
  const side = (en: string, te: string): LessonSection => ({
    kind: 'explanation',
    body: { en, te },
    items: [],
    diagrams: [],
    origin: 'teacher',
    revision: 1,
    generatedAt: null,
  });

  it('offers Telugu when only the English is written', () => {
    expect(fillableSide(side('Multiplication is repeated addition.', ''))).toBe('te');
  });

  it('offers English when only the Telugu is written', () => {
    expect(fillableSide(side('', 'గుణకారం అంటే పునరావృత కూడిక.'))).toBe('en');
  });

  it('offers NOTHING when both sides are written', () => {
    /*
     * The assertion the whole feature rests on. If this returned a side, the
     * control would appear on a finished bilingual section and one press would
     * replace a teacher's own Telugu with a translation of her English. That is
     * worse than the problem it set out to solve, and silent.
     */
    expect(fillableSide(side('Multiplication is repeated addition.', 'గుణకారం.'))).toBeNull();
  });

  it('offers nothing when neither side is written', () => {
    // Nothing to translate from. The control would be a button that cannot work.
    expect(fillableSide(side('', ''))).toBeNull();
  });

  it('treats whitespace as unwritten, in either direction', () => {
    /*
     * A stray newline in the Telugu box would otherwise count as "written" and
     * hide the control for the rest of that lesson's life -- the kind of
     * failure a teacher cannot diagnose and would not report.
     */
    expect(fillableSide(side('Some English.', '   \n  '))).toBe('te');
    expect(fillableSide(side('\t\n', 'కొంత తెలుగు.'))).toBe('en');
    expect(fillableSide(side('  ', '\n'))).toBeNull();
  });
});
