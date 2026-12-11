/**
 * That a teacher's phone does not download the school office.
 *
 * WHY THIS NEEDS A TEST. The split is invisible in review. `src/office/` is
 * imported with `import()` in exactly one place, and the whole benefit — 414 KB
 * of staff lists and timetable grids off every teacher's device, and the
 * precached shell down from 988 to 590 KiB — survives only as long as that stays
 * true. One ordinary-looking `import { AdminScreen } from '../office/...'` added
 * for convenience pulls the entire console back into the main bundle, and
 * nothing fails: the app still works, the code still reads as split, the only
 * symptom is a slower install on a 2G connection in a village.
 *
 * TWO CHECKS, FOR A REASON. The source check runs always and catches the cause.
 * The build check runs only when `dist/client` exists and confirms the effect.
 * They are not redundant: the first can pass while a *transitive* import drags
 * the office in, and the second cannot run in `npm run verify`, where tests
 * execute before the build. CI runs this file a second time after its build.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');

/** Every .ts/.tsx file under a directory, recursively. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('the office is reached only through a dynamic import', () => {
  it('is statically imported by nothing outside src/office', () => {
    const offenders: string[] = [];

    for (const file of sourceFiles(join(root, 'src'))) {
      if (file.includes(`${join('src', 'office')}`)) continue;
      const text = readFileSync(file, 'utf8');
      /*
       * A STATIC import of the office directory. `import(...)` is deliberately
       * not matched: that is the one allowed form, and it is what keeps the
       * chunk separate.
       */
      for (const match of text.matchAll(/^\s*import\s[^(][^;]*?from\s+'([^']*office\/[^']*)'/gm)) {
        offenders.push(`${file.slice(root.length + 1)} -> ${match[1]}`);
      }
    }

    expect(
      offenders,
      'a static import of src/office puts the whole console back into every teacher’s bundle',
    ).toEqual([]);
  });

  it('is imported dynamically exactly once, from the door chooser', () => {
    // More than one dynamic entry point would mean two places deciding who may
    // open the office, which is how the two drift apart.
    const app = readFileSync(join(root, 'src/App.tsx'), 'utf8');
    const dynamic = [...app.matchAll(/import\('\.\/office\/[^']+'\)/g)];
    expect(dynamic).toHaveLength(1);
    expect(app).toContain('lazy(');
  });

  it('does not import a teacher screen that would drag the shell back', () => {
    /*
     * The reverse direction. The office legitimately reuses Settings and the UI
     * primitives — those are already in the main bundle, so sharing them costs
     * nothing. What it must not import is a TEACHER screen, which would put a
     * second copy of a lesson editor into the console's chunk.
     */
    const forbidden = [
      'Today',
      'Planner',
      'Assistant',
      'LessonEditor',
      'ClassMode',
      'Resources',
      'Review',
    ];
    for (const file of sourceFiles(join(root, 'src/office'))) {
      const text = readFileSync(file, 'utf8');
      for (const screen of forbidden) {
        expect(text, `${file} imports ${screen}`).not.toContain(`screens/${screen}.js`);
      }
    }
  });
});

describe('the built output, when there is one', () => {
  const dist = join(root, 'dist/client');
  const assets = join(dist, 'assets');
  // `npm run verify` runs the tests BEFORE the build, so on a clean checkout
  // there is nothing to look at. Skipped rather than failed, and the source
  // checks above hold regardless. CI sets REQUIRE_BUILD after building, so
  // there a missing build fails instead.
  const built = process.env.REQUIRE_BUILD === '1' || existsSync(assets);

  it.runIf(built)('emits the office as its own named chunk', () => {
    const chunks = readdirSync(assets);
    expect(chunks.filter((f) => /^office-.*\.js$/.test(f))).toHaveLength(1);
  });

  it.runIf(built)('has no STATIC edge from the entry chunk to the office chunk', () => {
    /*
     * The assertion that was missing, and the reason this file now has three
     * build checks instead of one.
     *
     * The first version of the chunking used `advancedChunks` to name the
     * office chunk. That reassigns module PLACEMENT, so React, the router and
     * the app state all moved into `office-<hash>.js`; the entry chunk then
     * statically imported it and index.html added a `modulepreload`. Because
     * the office chunk is deliberately not precached, an installed PWA opened
     * with no network rendered a WHITE SCREEN -- React was in the file that
     * failed to load, so no boundary, no error screen and no offline banner
     * could run. It hit teachers, not administrators.
     *
     * The old assertion -- "the entry does not contain the string `School
     * office`" -- passed throughout, because module placement was exactly what
     * the bad config got right. Placement is not the property that matters. The
     * EDGE is.
     */
    const entry = readdirSync(assets).filter((f) => /^index-.*\.js$/.test(f));
    expect(entry.length).toBeGreaterThan(0);
    for (const chunk of entry) {
      const text = readFileSync(join(assets, chunk), 'utf8');
      expect(
        text.includes('from"./office-') || text.includes("from'./office-"),
        `${chunk} statically imports the office chunk, which is not precached`,
      ).toBe(false);
    }

    const html = readFileSync(join(dist, 'index.html'), 'utf8');
    expect(
      /modulepreload[^>]*office-/.test(html),
      'index.html preloads the office chunk, so every teacher fetches it on first paint',
    ).toBe(false);
  });

  it.runIf(built)('precaches every chunk the precached entry cannot start without', () => {
    /*
     * The general form of the same defect, so that the next way of dropping a
     * required module out of the cache fails here rather than on a train.
     *
     * Reads the static imports out of each precached JavaScript file and
     * insists they are precached too. A shell that boots offline is the whole
     * promise of ADR-007; a shell missing one static import does not boot at
     * all, and shows nothing while failing.
     */
    const sw = readFileSync(join(dist, 'sw.js'), 'utf8');
    const precached = new Set([...sw.matchAll(/"url":"([^"]+)"/g)].map((m) => m[1]!));
    const precachedJs = [...precached].filter((url) => url.endsWith('.js'));
    expect(precachedJs.length).toBeGreaterThan(0);

    for (const url of precachedJs) {
      const text = readFileSync(join(dist, url), 'utf8');
      for (const match of text.matchAll(/from"\.\/([^"]+\.js)"/g)) {
        const dependency = `assets/${match[1]}`;
        expect(
          precached.has(dependency),
          `${url} statically imports ${dependency}, which is NOT precached: offline this boots to a blank page`,
        ).toBe(true);
      }
    }
  });

  it.runIf(built)('does not precache the office in the service worker', () => {
    /*
     * The precache that ships is the one scripts/build-sw.mjs writes, not the
     * one vite-plugin-pwa generates — an hour went into learning that, and the
     * comment in vite.config.ts says so. This asserts the shipped file.
     */
    const sw = join(dist, 'sw.js');
    expect(existsSync(sw)).toBe(true);
    expect(readFileSync(sw, 'utf8')).not.toMatch(/office-[A-Za-z0-9_-]+\.js/);
  });
});
