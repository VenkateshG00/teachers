/**
 * Maths notation in lesson text.
 *
 * A teacher (or the AI) writes `$x^2 + 3x - 4$` and a pupil sees it set
 * properly on the projector instead of as literal dollar signs. For classes 1
 * to 10 this is mostly fractions, powers, roots and simple equations — which
 * are exactly the things that read badly as plain text.
 *
 * KaTeX (MIT) rather than our own renderer: setting maths is a typography
 * problem with decades of accumulated rules, and it is the clearest case in
 * this codebase AGAINST rule 8. We are not saving a small amount of code.
 *
 * WHAT IT COSTS, measured rather than assumed: 273 KB of JavaScript and 160 KB
 * of woff2 for the eight faces school maths actually uses. That is more than
 * the whole app bundle, so it is **loaded on demand** — a page with no maths on
 * it downloads none of it. A teacher on a rural connection opening a Telugu
 * reading lesson pays nothing for a feature they are not using.
 *
 * SAFETY. KaTeX output is HTML, so this is one of the few places the app uses
 * `dangerouslySetInnerHTML`, and the input can come from a model. Two things
 * make that defensible, and both are set explicitly below rather than relied on
 * as defaults:
 *
 *   - `trust: false` disables `\href`, `\url` and `\includegraphics`, which are
 *     the commands that could emit a link or fetch a resource;
 *   - `strict: 'ignore'` and `throwOnError: false` mean malformed input renders
 *     as visible red text rather than throwing inside a lesson a teacher is
 *     mid-way through projecting.
 *
 * Everything outside the `$...$` delimiters is rendered as ordinary React text,
 * so it is escaped by React and never passes through KaTeX at all.
 */

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

/** Loaded once, on the first piece of maths anyone renders. */
let katexModule: typeof import('katex') | null = null;
let katexLoading: Promise<typeof import('katex')> | null = null;

async function loadKatex(): Promise<typeof import('katex')> {
  if (katexModule) return katexModule;
  if (!katexLoading) {
    /*
     * The GENERATED stylesheet, not katex/dist/katex.min.css. KaTeX's own sheet
     * references 59 font files in three formats, and Vite emits all of them
     * into the service-worker precache -- so every teacher downloads 1.1 MB
     * whether or not they ever open a maths lesson. See
     * scripts/build-katex-css.mjs.
     */
    katexLoading = Promise.all([import('katex'), import('../styles/katex.generated.css')]).then(
      ([module]) => {
        katexModule = module;
        return module;
      },
    );
  }
  return katexLoading;
}

/**
 * Splits text into plain and maths runs on single `$`.
 *
 * `$$` is treated as an escaped dollar rather than display maths: a teacher
 * writing about money ("the book costs $$5") must not have the rest of the
 * paragraph swallowed as an equation, and display maths is not something a
 * class 1–10 lesson needs.
 */
export function splitMaths(text: string): { maths: boolean; value: string }[] {
  const parts: { maths: boolean; value: string }[] = [];
  let buffer = '';
  let inMaths = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '$' && text[i + 1] === '$') {
      buffer += '$';
      i += 1;
      continue;
    }
    if (char === '$') {
      // An unclosed `$` at the end of the text stays literal rather than
      // eating the remainder of the paragraph.
      if (!inMaths && !text.slice(i + 1).includes('$')) {
        buffer += '$';
        continue;
      }
      if (buffer) parts.push({ maths: inMaths, value: buffer });
      buffer = '';
      inMaths = !inMaths;
      continue;
    }
    buffer += char;
  }
  if (buffer) parts.push({ maths: inMaths, value: buffer });
  return parts;
}

export function hasMaths(text: string): boolean {
  return splitMaths(text).some((part) => part.maths && part.value.trim().length > 0);
}

export function Maths({ text }: { readonly text: string }): ReactNode {
  const parts = splitMaths(text);
  const needsKatex = parts.some((part) => part.maths);
  const [katex, setKatex] = useState<typeof import('katex') | null>(katexModule);

  useEffect(() => {
    if (!needsKatex || katex) return;
    let live = true;
    void loadKatex().then((module) => {
      if (live) setKatex(module);
    });
    return () => {
      live = false;
    };
  }, [needsKatex, katex]);

  if (!needsKatex) return text;

  return (
    <>
      {parts.map((part, index) =>
        part.maths ? (
          katex ? (
            <span
              key={index}
              /* KaTeX output, with trust:false so it cannot emit a link or
                 fetch a resource. The only use of this in the codebase; see
                 the file comment for why it is defensible here. */
              dangerouslySetInnerHTML={{
                __html: katex.default.renderToString(part.value, {
                  throwOnError: false,
                  strict: 'ignore',
                  trust: false,
                  output: 'html',
                }),
              }}
            />
          ) : (
            // Before KaTeX arrives the source is shown as written, so the
            // meaning is never missing — only the typesetting.
            <span key={index} className="maths-pending">
              {part.value}
            </span>
          )
        ) : (
          <span key={index}>{part.value}</span>
        ),
      )}
    </>
  );
}
