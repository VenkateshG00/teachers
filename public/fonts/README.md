# Bundled fonts

## noto-sans-telugu-subset.woff2

Noto Sans Telugu, variable weight, subset to the Telugu block.

- **Source:** Google Fonts (`fonts.gstatic.com`), Noto Sans Telugu v30.
- **Licence:** SIL Open Font License 1.1 — the full text is in `OFL.txt`, which
  ships beside the font because the OFL requires the licence to travel with it.
- **Unicode range:** `U+0C00-0C7F` plus the Devanagari/Vedic marks and `U+200C`
  that Telugu text uses. Latin is deliberately NOT included: the interface
  renders Latin with the system stack, so bundling it again would add ~100 KB
  for glyphs every device already has.
- **Not modified.** "Noto" is a Reserved Font Name under the OFL, so a modified
  file would have to be renamed. This is Google's own subset, unaltered.

### Why it is bundled rather than linked

The app must work offline, and a third-party font origin would also fall outside
the `font-src 'self'` policy in `shared/security-headers.mjs` and outside the
generated `_headers`. Self-hosting keeps both true and sends no request to
Google when a teacher opens a lesson.

### Updating it

Request the CSS as a current browser (the User-Agent decides whether Google
serves woff2 or ttf), take the `@font-face` block whose `unicode-range` covers
`U+0C00-0C7F`, and download that URL:

```
curl -A "<a current Chrome UA>" \
  "https://fonts.googleapis.com/css2?family=Noto+Sans+Telugu:wght@400;600&display=swap"
```

Weight 400 and 600 resolve to the SAME file: it is a variable font, so one file
serves both and `font-weight: 400 600` in the `@font-face` is what makes the
browser use it for either.
