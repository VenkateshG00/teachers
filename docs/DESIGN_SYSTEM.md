# LessonWell — Design system

This document records the design system as implemented. Every value below is taken from
[src/styles/tokens.css](../src/styles/tokens.css), [src/styles/base.css](../src/styles/base.css),
[src/styles/app.css](../src/styles/app.css), [src/styles/office.css](../src/styles/office.css) and
[src/styles/print.css](../src/styles/print.css), and
every component behaviour from [src/components/ui.tsx](../src/components/ui.tsx) and
[src/components/Diagram.tsx](../src/components/Diagram.tsx). Where something is defined but not
yet used, it says so.

[src/main.tsx](../src/main.tsx) imports tokens, base styles, app styles, office overrides,
and print styles in that order.

---

## 1. Design direction and principles

**Plain CSS custom properties, not a utility framework.** The comment at the top of
`tokens.css` gives the reason: the app needs precise control over Telugu typography, print
output and projector sizing, and a small token file is easier to keep coherent than utility
classes scattered through markup. Every value a component uses comes from the token file.

The principles the code actually enforces:

1. **One component vocabulary.** Every screen is built from the set in
   [src/components/ui.tsx](../src/components/ui.tsx), so loading, empty, error and saved states
   look and behave the same everywhere. That is the stated point of having a design system.
2. **Semantic HTML underneath.** Each component is a thin wrapper over a real element with token
   classes applied; none of them hides a `<div>` behind a fake button. Tappable timetable rows
   are `<button type="button">`, cards are `<section>`, the navigation is `<nav>`, the dialog is
   `role="dialog"` on a focus-trapped container.
3. **No dead ends.** `EmptyState` makes `action` a required prop, so an empty state without a
   way forward cannot be built by forgetting it.
4. **Legibility before decoration.** A warm paper background rather than pure white, because a
   classroom is brightly lit and a pure white phone surface is tiring across a school day.
   Shadows are faint. The Today next-period card uses the shared primary green to
   make the classroom action easy to locate.
5. **The classroom is a different device.** Class Mode is not the phone layout scaled up; it
   redefines the type scale and the colours for a projector at the back of a room.
6. **Print is a product surface.** Two outputs matter — a lesson the teacher teaches from, and
   a worksheet a class receives — and the stylesheet is written for both.
7. **Accessibility is in the components, not in a later pass.** Focus is never removed, touch
   targets have a floor, inputs have a font-size floor, and status changes are announced
   politely.

---

## 2. Brand

The theme takes its cues from classroom materials. Warm paper and white cards support
reading and editing, and ruled panels identify entry points and the office overview.
Teacher green denotes teaching work. Slate blue denotes school administration. Both
workspaces share the same page width, typography, spacing and component styles.

- **Name.** Configurable. `VITE_APP_NAME` is baked into the PWA manifest at build time
  ([vite.config.ts](../vite.config.ts)), `APP_NAME` is a Worker var
  ([wrangler.jsonc](../wrangler.jsonc)), and the header and sign-in screen read the name from the
  public config with `LessonWell` as the fallback.
- **Mark.** A 32×32px rounded square (`--radius-md`) in `--c-primary` with the letter `L` in
  white at `--text-sm`, centred with `display: grid; place-items: center`. It is `aria-hidden`;
  the accessible name comes from the link's `aria-label` ("<app name> home"). There is no logo
  asset.
- **Icons.** `/icons/icon-192.png`, `/icons/icon-512.png` and
  `/icons/icon-maskable-512.png` in [public/icons/](../public/icons/), referenced by the manifest
  and by `<link rel="icon">` and `<link rel="apple-touch-icon">` in
  [index.html](../index.html).
- **Theme colour.** `#1f5f4f` in both the document meta and the manifest; the manifest
  background colour is `#faf9f7`, matching `--c-bg`.
- **Colour meaning.** Deep green was chosen as calm and distinct from the red and blue of most
  school software (comment in `tokens.css`).
- **Tone of voice.** British English, plain, concrete. Messages name what still works rather
  than only what failed: "Today's free AI allowance has been used. Planning, editing, Class Mode
  and every saved lesson still work; the allowance resets tomorrow." No exclamation marks, no
  emoji, no marketing language.
- **Discoverability.** Deliberately none: `<meta name="robots" content="noindex, nofollow">`,
  because it is a private school workspace.

---

## 3. Colour palette

Every value is a custom property on `:root` in
[src/styles/tokens.css](../src/styles/tokens.css). Contrast figures below use the listed colours against the surfaces where they appear.

### Surfaces

| Token | Value | Use |
|---|---|---|
| `--c-bg` | `#faf9f7` | Page background. A warm, low-glare paper tone, chosen because classrooms are brightly lit and a pure white surface on a phone is tiring to read from across a school day |
| `--c-surface` | `#ffffff` | Cards, header, tab bar, sidebar items, inputs |
| `--c-surface-sunken` | `#f3f1ed` | Section editor headers, secondary button hover, neutral badges, disabled inputs, the quota meter track, holiday day cells |
| `--c-surface-raised` | `#ffffff` | Defined; identical to `--c-surface` |

### Brand

| Token | Value | Use |
|---|---|---|
| `--c-primary` | `#1f5f4f` | Primary buttons, links, active navigation, the brand mark, focus ring, diagram accent |
| `--c-primary-hover` | `#19503f` | Primary button hover |
| `--c-primary-soft` | `#e7f0ec` | Active sidebar item background, pressed mode button, the in-progress timetable row, diagram fills |
| `--c-primary-contrast` | `#ffffff` | Text on primary |
| `--c-accent` | `#b4541f` | Defined; used as a token only — no component references it directly |
| `--c-accent-soft` | `#fbeee6` | Defined for warm accent surfaces |

### Text

| Token | Value | Noted contrast | Permitted use |
|---|---|---|---|
| `--c-text` | `#1c1a17` | **16.50:1 on `--c-bg`** | All body text |
| `--c-text-muted` | `#5c574f` | **6.81:1 on `--c-bg`** | Secondary text, hints, table headers, captions |
| `--c-text-faint` | `#6d675c` | **5.33:1 on `--c-bg`** | Column labels and sidebar group labels |
| `--c-text-inverse` | `#ffffff` | — | Text on primary, danger and toast surfaces |

### Lines and focus

| Token | Value | Use |
|---|---|---|
| `--c-border` | `#ddd8d0` | Card, row, table and header borders |
| `--c-border-strong` | `#8b8478` | Input and secondary action borders (3.70:1 on white), dashed empty-state border, spinner track |
| `--c-focus` | `#1f5f4f` | The focus ring colour |
| `--c-scrim` | `rgb(28 26 23 / 0.45)` | Modal dialog backdrop |

### Status

| Role | Solid | Soft | Used by |
|---|---|---|---|
| Success | `--c-success` `#246b45` | `--c-success-soft` `#e4f2ea` | `Badge success`, `Callout success`, `SaveStatus saved`, the answer reveal panel, `.toast-success` |
| Warning | `--c-warning` `#8a5a00` | `--c-warning-soft` `#fdf1da` | `Badge warning`, `Callout warning`, `SaveStatus unsaved`, the offline banner, the amber quota fill |
| Danger | `--c-danger` `#a32b1c` | `--c-danger-soft` `#fbe9e6` | `Badge danger`, `Callout danger`, `.btn-danger`, field errors, invalid input borders, the empty quota fill |
| Info | `--c-info` `#1f4f7a` | `--c-info-soft` `#e6eff7` | `Badge info`, `Callout info` |

Soft/solid pairs are used together — soft as the background, solid as the text and the left
border — in every badge and callout, so each status has one appearance throughout the app.

### Sign-in and workspace layouts

Both private entry pages share a sign-in layout with role-specific copy. The introduction
and the form sit side by side from 900px. Below that, a compact introduction sits above
the form. The password and sign-in-link buttons communicate the selected method with
`aria-pressed`. The invitation notice follows the form.

Page headings inherit `--text-page` in both workspaces. The school-office overview uses
the slate-blue hero to make the timetable and cover routes immediately visible. The
teacher sidebar and the office sidebar use the same active marker. On phones, the
active tab also gets a tinted icon background. Projector and print surfaces have their
own typography and presentation rules.

The staff roster aligns identity, role, status, allowance and actions in columns on
desktop. Below 900px, each member is a card with visible field labels. A member's
display name is the first line. The Owner edits an AI allowance in a labelled dialog
with an explicit Save action. Roster controls reflect the same roles as the office API.

### The Today dashboard

Today uses the teacher palette from [tokens.css](../src/styles/tokens.css). The page and cards
use the shared background and surface tokens. The next-period card uses `--c-primary`,
with an inset time panel in `--c-primary-hover`. The primary action uses the white surface
with green text. The board quote uses the sunken surface, and the lesson status badges
retain their shared ready and draft colours.

The system sans and bundled Telugu face keep Today consistent with the editor. The page title
scales from 30px to 42px, and the subject title scales from 28px to 36px. The header shows the
teaching date and scheduled period count. The lead separates start and end times from the
class and room details. Today fills the shared workspace. At the 900px navigation
breakpoint, the timetable and lead grow with the available space, while planning and
task cards share a column between 16rem and 32rem wide.
On narrower screens, the cards stack in keyboard order and action rows wrap as needed.
The next-period card puts its time panel beside the class details when its content fits
in two columns, and stacks them on narrower cards.
The shortcut card gives the recent draft a soft primary background. Planner uses
the same colour to mark the period selected from Today and places its next action
at the top of the week.
The assistant floats over the teaching workspace. Its 56px button starts in
the lower-right corner above the mobile tab bar. Teachers can drag the button or
move it with the arrow keys while it has focus. Home restores its starting
position. The browser remembers the position and scales it with the viewport.
The panel opens beside the button within the usable screen area and uses a
sheet on short screens. Opening it moves keyboard focus into the panel, and
closing it returns focus to the button.

### The school office's palette

The office at `/office` re-points the colour tokens under `[data-door='office']`
([src/styles/office.css](../src/styles/office.css)) — the same mechanism `.class-mode` uses for
a projector, so no component knows that two interfaces exist. Measured against the surfaces
actually used:

| Token | Value | On | Ratio |
| --- | --- | --- | --- |
| `--c-primary` | `#2c3e6b` | `#f7f8fb` background | 9.9:1 |
| `--c-primary` with white text | `#2c3e6b` | white on it | 10.5:1 |
| `--c-text` | `#191b22` | `#f7f8fb` | 16.2:1 |
| `--c-text-muted` | `#555a68` | `#f7f8fb` | 6.5:1 |
| `--c-accent` | `#8a4b16` | white surface | 6.8:1 |
| `--c-info` | `#2a6f9e` | `#f7f8fb` | 5.9:1 |
| `--c-text-faint` | `#626b7b` | `#f7f8fb` | 5.06:1 |
| `--c-border-strong` | `#788498` | White fields | 3.78:1 |

`--c-info` is re-pointed rather than inherited: the teacher app's `#1f4f7a` sits a few degrees
from the office primary, so an info callout became indistinguishable from a primary action in
the one interface whose premise is that colour tells you where you are.

**Colour is not the only signal.** The office writes "School office" into its header and onto
its sign-in page, because about one man in twelve has a colour vision deficiency and green
versus slate blue is the axis most affected.

## 4. Typography

### Stacks

```css
--font-sans:   ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto,
               "Helvetica Neue", Arial, sans-serif;
--font-telugu: "Noto Sans Telugu", "Gautami", "Nirmala UI", "Telugu Sangam MN",
               "Noto Sans", var(--font-sans);
--font-mono:   ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
```

### Why Telugu needs its own stack, size and leading

The reasons are recorded in the token and base comments:

1. **Coverage.** "Telugu needs a font with real Telugu coverage; the Latin default stacks have
   none, and the browser fallback is usually a poorly spaced system face." `Noto Sans Telugu` is
   named first, with system Telugu faces (`Gautami`, `Nirmala UI`, `Telugu Sangam MN`) behind it
   so the app stays readable before the font loads or if it fails.
2. **Line height.** `--leading-telugu: 1.85` against `--leading-normal: 1.55`, because "Telugu
   has tall ascenders and deep vowel signs; it needs more line height than Latin or the lines
   collide."
3. **Size.** `:lang(te)` adds `font-size: 1.05em`, because "Telugu conjuncts render slightly
   small against Latin at the same px size." The relative unit means the adjustment follows
   whatever scale it sits in, including Class Mode and print.

### Applied by language, not by class

```css
:lang(te) {
  font-family: var(--font-telugu);
  line-height: var(--leading-telugu);
  font-size: 1.05em;
}
```

The selector is `:lang(te)`, driven by the `lang` attribute rather than a CSS class, "so that
the correct font and line height follow the content wherever it appears, including inside a
bilingual pair, a print view and Class Mode." Every component that renders Telugu sets `lang`:
`TextField` and `TextArea` take a `lang` prop, the section editor passes `lang="te"` to the
Telugu textarea, and Class Mode, the worksheet and the assistant's draft preview mark each
Telugu paragraph, list item and span.

**Note on self-hosting.** The token comment says `Noto Sans Telugu` "is self-hosted (see
base.css)", but there is no `@font-face` rule in any stylesheet, no font file in `public/`, and
no font link in `index.html`. As the code stands, the stack falls through to whichever system
Telugu face the device has.

### Scale

| Token | Value | Default use |
|---|---|---|
| `--text-xs` | 0.75rem | Badges, tab bar labels, sidebar group labels, bilingual column labels |
| `--text-sm` | 0.875rem | Field labels, hints, table cells, muted secondary text, the brand mark |
| `--text-base` | 1rem | Body, sidebar items |
| `--text-lg` | 1.125rem | `h3`, card titles, empty-state titles, quote text, the large button size |
| `--text-xl` | 1.375rem | `h2` |
| `--text-2xl` | 1.75rem | `h1`, the next-period title, the Class Mode heading |
| `--text-3xl` | 2.25rem | Large display and next-period titles |
| `--text-page` | 1.875rem–2.625rem | Workspace page and onboarding titles |
| `--text-hero` | 1.875rem–3.5rem | Sign-in hero titles |

### Leading and weight

| Token | Value |
|---|---|
| `--leading-tight` | 1.25 — headings |
| `--leading-normal` | 1.55 — body and textareas |
| `--leading-telugu` | 1.85 — `:lang(te)` |
| `--weight-normal` | 400 |
| `--weight-medium` | 500 — buttons, field labels, timetable row titles, sidebar items |
| `--weight-semibold` | 600 — all headings, card titles, table headers, active tab |
| `--weight-bold` | 700 — the brand wordmark only |

### Element defaults

`h1`–`h4` have no margin, tight leading and semibold weight. `h1` is `--text-2xl`, `h2` is
`--text-xl`, `h3` is `--text-lg`. Paragraphs carry a `--space-3` bottom margin except the last
in their container. Lists are indented `--space-5` with `--space-1` between items. Links are
`--c-primary` with `text-decoration-thickness: 1px` and `text-underline-offset: 2px`.
`-webkit-font-smoothing: antialiased` and `text-rendering: optimizeLegibility` are set on
`body`. Tabular numerals (`font-variant-numeric: tabular-nums`) are used for period times and
the Class Mode progress counter so digits do not shift as they change.

---

## 5. Spacing scale

An eight-step scale, in rem:

| Token | rem | px at 16px |
|---|---|---|
| `--space-1` | 0.25 | 4 |
| `--space-2` | 0.5 | 8 |
| `--space-3` | 0.75 | 12 |
| `--space-4` | 1 | 16 |
| `--space-5` | 1.5 | 24 |
| `--space-6` | 2 | 32 |
| `--space-7` | 3 | 48 |
| `--space-8` | 4 | 64 |

`--space-8` is defined but not referenced by any rule.

**Layout helpers** in `base.css` apply the scale rather than leaving gaps to each screen:
`.stack` (column, `--space-4`), `.stack-sm` (column, `--space-2`), `.row` (centred row,
`--space-3`), `.row-between` (the same, space-between), `.row-wrap` (wrapping, `--space-2`) and
`.grow` (`flex: 1 1 auto; min-width: 0`, so long text truncates instead of forcing overflow).
Nearly every screen's root element is `.stack`.

**Layout tokens.** The workspace fills the viewport. On desktop the 14rem sidebar
starts at the left edge, and main fills the remaining width. The header, sidebar links
and main content use `--page-gutter` as internal padding. It scales from 12px to 24px
at the default font size and grows when a device safe area needs more room.
`--workspace-gap`, `--page-block-space` and `--card-padding` scale space between and
inside cards. Form-focused routes cap their content at 56rem. The header has a 56px
minimum height and the tab bar reserves 60px plus `--safe-bottom` for the home indicator.

**Stacking order:** `--z-sticky: 10`, `--z-header: 20` (header and tab bar), `--z-overlay: 40`
(Class Mode), `--z-dialog: 50`, `--z-toast: 60` (also used by the skip link, so it lands above
everything).

---

## 6. Border radius

| Token | Value | Use |
|---|---|---|
| `--radius-sm` | 4px | Skeleton bars and other small details |
| `--radius-md` | 10px | Brand mark, buttons, inputs, callouts, timetable rows, week day cells, skip link, toasts, sidebar items, mode buttons |
| `--radius-lg` | 16px | Cards, empty states, section editors and the answer reveal panel |
| `--radius-xl` | 20px | Dashboard hero cards and dialogs |
| `--radius-2xl` | 24px | Sign-in panels |
| `--radius-pill` | 999px | Badges, the quota meter and its fill, the onboarding step dots |

The progression is deliberate: the larger the surface, the larger the radius, so the dialog and
the hero card read as distinct layers rather than as bigger cards.

---

## 7. Shadows

```css
--shadow-sm: 0 1px 2px  rgba(28, 26, 23, 0.06);
--shadow-md: 0 2px 8px  rgba(28, 26, 23, 0.08);
--shadow-lg: 0 8px 24px rgba(28, 26, 23, 0.12);
```

The shadows use warm ink. Cards use `--shadow-sm`; the optional raised card uses
`--shadow-md`. Sign-in, dialogs and toasts use `--shadow-lg`. Print cards use borders
for separation.

---

## 8. Buttons

[src/components/ui.tsx](../src/components/ui.tsx) `Button` composes
`btn btn-<variant> [btn-<size>] [btn-block]`.

### The base

```css
.btn {
  display: inline-flex; align-items: center; justify-content: center;
  gap: var(--space-2);
  min-height: 44px;                 /* see below */
  padding: var(--space-2) var(--space-4);
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  font: inherit; font-weight: var(--weight-medium);
  cursor: pointer; text-decoration: none;
  transition: background var(--duration-fast) var(--ease),
              border-color var(--duration-fast) var(--ease);
}
```

**The 44px minimum, and why.** The comment in `base.css` states it: "44px minimum: a teacher
taps this with a thumb, often in a hurry." That is the floor recommended for touch targets, and
the context is the real reason — a teacher using the app in the corridor between periods, on a
phone, one-handed, is not aiming carefully. `font: inherit` keeps a button on the same type
scale as its surroundings instead of inheriting browser chrome, and the 1px transparent border
means a variant can add a border without the button changing size.

### Variants

| Variant | Background | Text | Border | Hover |
|---|---|---|---|---|
| `primary` | `--c-primary` | `--c-primary-contrast` | transparent | `--c-primary-hover` |
| `secondary` (default) | `--c-surface` | `--c-text` | `--c-border-strong` | `--c-surface-sunken` |
| `ghost` | transparent | `--c-primary` | transparent | `--c-primary-soft` |
| `danger` | `--c-danger` | `--c-text-inverse` | transparent | A mix of danger and ink |

Hover rules are all `:hover:not(:disabled)`, so a disabled control does not react to the
pointer. `secondary` is the component's default variant, which keeps primary emphasis scarce:
most screens have exactly one primary action.

The Today next-period card pairs a white primary button with green text. Its secondary
edit link uses the soft primary colour for its outline. Both links use a white keyboard focus ring.

### Sizes

| Size | Min height | Padding | Font |
|---|---|---|---|
| `sm` | 36px | `--space-1` / `--space-3` | `--text-sm` |
| `md` (default) | 44px | `--space-2` / `--space-4` | inherited |
| `lg` | 52px | `--space-3` / `--space-5` | `--text-lg` |

`sm` sits below the 44px floor and is used only for dense, secondary controls — toolbar buttons,
table row actions, dialog footers — never for a screen's primary action. `lg` is reserved for
the moments that matter: `Open Class Mode`, `Plan this lesson`, `Create a draft`, `Reveal
answer`. `block` makes a button full width and is used on the sign-in form.

### States

- **Disabled.** `opacity: 0.55; cursor: not-allowed`. Applied by the browser from the
  `disabled` attribute, not by a class, so the control is genuinely unfocusable and
  unclickable.
- **Loading.** `loading` renders the spinner before the label, sets `aria-busy` ("tells
  assistive technology the control is working, not broken") and **keeps the button disabled**,
  "so a second tap cannot double-submit". This is the single most-used state in the app: every
  write path uses it.
- **Toggle.** `aria-pressed` is passed through for the assistant's mode picker and the
  Administration panel buttons.
- **Icon-only.** `aria-label` is passed through — the dialog close button is `✕` with
  `aria-label="Close"`, and the point-removal buttons are `✕` with `aria-label="Remove point
  N"`.

**Anchors styled as buttons.** Several screens render `Link` with `className="btn btn-primary"`
for navigation that should look like an action. This is correct — a navigation is a link — and
`.btn` sets `text-decoration: none` for it. Such links are not subject to the `disabled`
mechanics.

---

## 9. Inputs

One rule covers all three control types:

```css
.input, .select, .textarea {
  width: 100%;
  min-height: 44px;
  padding: var(--space-2) var(--space-3);
  background: var(--c-surface);
  color: var(--c-text);
  border: 1px solid var(--c-border-strong);
  border-radius: var(--radius-md);
  font: inherit;
  font-size: max(var(--text-base), 16px);
}
```

**The 16px minimum, and why.** The comment states it: "16px minimum on mobile stops iOS zooming
the viewport on focus." Mobile Safari zooms the page when a focused input's text is below 16px,
which on a form-heavy screen leaves the teacher zoomed in and scrolling sideways. `max()` keeps
the floor while still letting the token grow — which matters in Class Mode, where `--text-base`
becomes 1.5rem. Combined with the 44px minimum height, a field is comfortably thumb-sized.

**Textarea.** `min-height: 110px`, `resize: vertical` (never horizontal, which would break the
bilingual two-column layout), and explicit `line-height: var(--leading-normal)`.

**Disabled.** `background: var(--c-surface-sunken); color: var(--c-text-muted)` — a disabled
field reads as inert rather than merely greyed.

**Invalid.** `[aria-invalid='true']` turns the border `--c-danger`. The attribute is the source
of truth, set by the component when an `error` prop is present, so the visual state and the
accessible state cannot diverge.

### The field wrapper

```
.field          block, margin-bottom: --space-4
.field-label    block, --text-sm, medium weight, --c-text
.field-hint     --text-sm, --c-text-muted
.field-error    --text-sm, --c-danger
```

`TextField`, `TextArea` and `SelectField` each generate an id with `useId()` and wire it to the
label's `htmlFor`. A required field appends an `aria-hidden` asterisk (the `required` attribute
carries the meaning). `TextField` lists both the hint and the error in `aria-describedby` "so a
field with a hint AND an error announces both"; the error paragraph carries `role="alert"`.
`TextArea` with a `maxLength` renders a live `value.length / maxLength` counter in an
`aria-live="polite"` region.

`SelectField` is a real `<select>` with an optional placeholder `<option value="">`. There is no
custom dropdown anywhere in the app — native pickers behave better on a phone and need no
keyboard work.

Two raw inputs exist outside the components, both deliberate: the file input in the import
dialog (styled `.input`, inside a `<label>` with `.field-label` and `.field-hint`) and the
checkboxes in Tasks and the Administration teaching-days fieldset, which are unstyled native
controls inside `<label>` elements, with the teaching-day group wrapped in a `<fieldset>` and a
`<legend className="field-label">`.

---

## 10. Cards

```css
.card {
  background: var(--c-surface);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-lg);
  padding: var(--space-4);
}
.card-header { flex row, align-items: baseline, space-between, gap --space-3,
                margin-bottom: --space-3 }
.card-title  { --text-lg, semibold }
```

The `Card` component renders a `<section>`; when a `title` is given it renders a `<header>` with
the title as an `<h2>` and an optional `action` node on the right. When only an action is
supplied, an empty `<span />` holds the left side so the space-between layout still works.
`align-items: baseline` is what keeps a small button's text aligned with the title's baseline
rather than its box.

Cards are the default container for a group of related content, and are used for: the filter
row on Resources, every Administration panel, the sections of Settings, the add-task form,
Today's timetable and quote groupings, and as the loading container for `SkeletonLines`.

Specialised card-like surfaces, all in `app.css`:

| Class | What it is |
|---|---|
| `.today-lead-period` | Today’s next-period card. Shared primary green and a 20px radius, with an inset time panel and a white primary action |
| `.period-row` | A tappable `<button>` as a three-column grid `76px 1fr auto` (time, title, badge). `.period-row-now` adds a 4px primary left border and a tinted background; `.period-row-cancelled` drops to 0.65 opacity and strikes the title through |
| `.week-day` | A planner day cell; `.week-day-holiday` sits on the sunken surface |
| `.today-quote` | The shared sunken surface with a card border |
| `.section-editor` | A bordered, `overflow: hidden` block whose header sits on the sunken surface and whose body sits on the surface — the only two-tone container in the app |
| `.empty-state` | A **dashed** `--c-border-strong` border, which distinguishes "nothing here yet" from "content" at a glance. Left-aligned, `--space-6` vertical padding, body capped at `52ch` |
| `.answer-reveal` | The Class Mode reveal: `--c-success-soft` with a 2px `--c-success` border |
| `.mode-button` | The assistant's mode tiles; `[aria-pressed='true']` turns the border and text primary with a soft background |

---

## 11. Navigation

### Phones — a bottom tab bar

```css
.tabbar {
  position: fixed; left: 0; right: 0; bottom: 0;
  z-index: var(--z-header);
  display: grid; grid-template-columns: repeat(5, 1fr);
  height: calc(var(--tabbar-height) + var(--safe-bottom));
  padding-bottom: var(--safe-bottom);
  background: var(--c-surface);
  border-top: 1px solid var(--c-border);
}
```

The stated reason: "the brief asks for reachable controls and the top of a 6-inch screen is not
reachable one-handed." Five equal columns for the five primary destinations. Each item is a
column of icon over label at `--text-xs`, muted by default, and `[aria-current='page']` turns it
primary and semibold — colour is not the only cue, weight changes too. `--safe-bottom` is added
to both the height and the bottom padding, so the bar clears a home indicator without the
labels sitting under it. `.app-main` reserves
`calc(var(--tabbar-height) + var(--safe-bottom) + var(--space-5))` of bottom padding so content
is never trapped behind the bar.

### Desktop — a sidebar

`.app-sidebar` is `display: none` by default and appears at `min-width: 900px` as a
13rem grid column with a right border, at which point the tab bar is hidden. It holds the
same five primary items, then a `Your work` group (Tasks, Downloads). The `School` group that
used to follow it — four administration links, Super Admin only — is gone: because the sidebar
only renders at 900px and up, those links left the administration area **unreachable on a
phone** for the person whose whole job it is. They are now the school office at `/office`, which
has its own sidebar and its own five-column tab bar, so the office works on a phone like
anything else. `.sidebar-item` is a 44px-tall row of icon and label;
hover is the sunken surface and `[aria-current='page']` is a soft primary background with
primary text. `.sidebar-group-label` is uppercase `--text-xs` with `0.04em` letter-spacing in
`--c-text-faint`.

### The breakpoint

**900px** switches the workspace from the tab bar to the desktop sidebar. Planner starts
using as many day columns as fit at a readable width, and the toast region moves off the tab bar.

### The header

The sticky header uses the shared surface and a minimum height of 56px. It identifies
the current workspace next to the LessonWell mark and puts account settings on
the right. On desktops, the header links align with the shared content width.

### Body layout

The teacher app and office share one centred grid. The header and body use the
same outer edges, with a single gutter between the sidebar and content on desktop.
Phones use one content column and reserve space for the bottom tabs. Screen print
previews use a narrower reading measure while paper margins come from the print
stylesheet. Class Mode uses the page gutter and keeps its own reading measure.

### Full-screen routes

Class Mode (`/class/:lessonId`) and the printable worksheet
(`/print/worksheet/:lessonId`) are returned before the shell is constructed, so they have no
header, no sidebar, no tab bar and no offline banner.

---

## 12. States

All states come from the shared components, which is what makes them consistent.

| State | Implementation |
|---|---|
| **Loading, inline** | `Loading` — `.spinner` plus "<label>…" in a `role="status" aria-live="polite"` row. `.spinner` is an 18px circle, 2px `--c-border-strong` ring with a `--c-primary` top edge, rotating in 0.7s |
| **Loading, content shape** | `SkeletonLines` — bars of 16px height and decreasing width (`90%`, `78%`, `66%`…) with a 1.4s linear `shimmer` sweeping a lighter stop across `--c-surface-sunken`. The whole block is `aria-hidden`, so a screen reader hears the surrounding `role="status"` rather than a placeholder |
| **Loading, a control** | `Button loading` — spinner before the label, `aria-busy`, and disabled |
| **Empty** | `EmptyState` — a dashed-border card with a `--text-lg` semibold title, a muted body capped at `52ch`, and a **required** action |
| **Error, blocking** | `ErrorState` — a danger callout with `role="alert"`, the message, and an optional small `Try again` |
| **Error, field-level** | `.field-error` in `--c-danger` with `role="alert"`, wired through `aria-describedby`, with `aria-invalid="true"` on the control |
| **Notice** | `Callout` — `.callout` with `--space-3`/`--space-4` padding, `--radius-md` and a **3px left border**: info, warning, danger, success, each a soft background with the solid colour as the border. `tone="danger"` adds `role="alert"` |
| **Success** | Usually `Callout success`, occasionally a `Badge success`. There is no transient toast in use |
| **Disabled** | The native `disabled` attribute plus `opacity: 0.55; cursor: not-allowed` on buttons and the sunken surface on inputs |
| **Offline, global** | `.offline-banner` — amber, `--text-sm`, under the header, `role="status"`, with a `⦸` glyph |
| **Offline, per screen** | A `Callout` naming what that screen can and cannot do, plus specific disabled controls (`Rewrite`, `Create a draft`, `Save for offline`) |
| **Saved / unsaved** | `SaveStatus` — `unsaved` amber "Unsaved changes", `saving` muted with a spinner, `saved` green with `✓`, `error` red with `!` and the specific message. `role="status" aria-live="polite"` so a save is announced "without stealing focus" |
| **Status labels** | `Badge` — a pill at `--text-xs` with `white-space: nowrap`, in six tones |
| **Modal** | `Dialog` — see §15 |

**Defined but unused.** `.toast-region` and `.toast` (with `.toast-error` and `.toast-success`)
are fully styled and have a reserved `--z-toast` layer, but no component renders them; screens
use `Callout` instead. `.online-only` (0.55 opacity, intended for marking controls that need a
connection) is also unused — screens disable the control and give it a `title` instead.

---

## 13. Icons

There is **no icon font and no icon component**. Icons are Unicode glyphs written inline, each
wrapped in `aria-hidden="true"` so it is never announced:

| Glyph | Meaning |
|---|---|
| `◉` `▦` `✎` `▤` `◪` | Today, Planner, Assistant, Resources, Review (the primary navigation) |
| `☑` `⬇` `⚙` | Tasks, Downloads, Administration (the sidebar groups) |
| `⦸` | Offline |
| `✕` | Close, remove |
| `✓` `!` | Saved, not saved |
| `‹` `›` | Previous, next — in Class Mode and in the week and review navigation |
| `L` | The brand mark |

The trade-off is deliberate: no icon payload, no icon-font failure mode, and nothing to keep in
sync — at the cost of the glyphs rendering slightly differently per platform. In the tab bar
they are sized by `.tabbar-icon` (1.25rem, `line-height: 1`); elsewhere they inherit.

**Diagrams** are the one piece of real vector work.
[src/components/Diagram.tsx](../src/components/Diagram.tsx) renders eight validated diagram kinds —
`groups`, `array`, `number_line`, `fraction_bar`, `bar_chart`, `labeled_diagram`, `timeline`,
`comparison` — as inline SVG from bounded numeric data. There is no
`dangerouslySetInnerHTML` anywhere, so markup from a model cannot reach the DOM. The components
draw with three token-derived constants — `INK = var(--c-text)`, `ACCENT = var(--c-primary)`,
`SOFT = var(--c-primary-soft)` — which is why a diagram inverts correctly in Class Mode and
prints in black. Sizing uses a `viewBox` with no fixed width, so "the same diagram is legible on
a phone and on a projector without a second code path". `.diagram svg` is
`max-width: 100%; height: auto; display: block`, and `.diagram-caption` is a centred muted
`--text-sm` `<figcaption>` that grows to `--text-base` in `--c-text` under `.class-mode`.

---

## 14. Responsive design

The navigation switches at 900px. Bilingual text columns have their own 760px breakpoint.

### 900px — the layout switch

```css
@media (min-width: 900px) {
  .tabbar { display: none; }
  .app-body { grid-template-columns: var(--sidebar-width) minmax(0, 1fr); … }
  .app-sidebar { display: block; … }
  .week-grid { grid-template-columns: repeat(auto-fit, minmax(8.5rem, 1fr)); }
  .toast-region { bottom: var(--space-5); }
}
```

The teacher Planner shows one selected day on phones and reserves space for the
tab bar. On desktop, the grid shows as many day columns as fit, with all seven
in one row on wider screens. Empty day panels stay compact.

Period cards use the colour chosen in Classes & subjects. The border mixes
that colour with the text token so it remains visible even when the catalogue
colour is very light. The card surface uses a light tint of the same accent.
Subject and lesson status stay visible as text.

### 760px — bilingual pairs

```css
@media (min-width: 760px) {
  .bilingual-pair { grid-template-columns: 1fr 1fr; }
}
```

Below it the English and Telugu editors stack; above it they sit side by side with `English`
and `తెలుగు` column labels. The lower breakpoint is correct here: two text columns need less
width than a sidebar plus several day columns, and the pairing is the point of bilingual output, so
it should appear as early as it fits.

### Intrinsic responsiveness everywhere else

Most of the app does not need a media query:

- `.mode-picker` is `repeat(auto-fit, minmax(140px, 1fr))`, so the assistant's modes reflow by
  themselves.
- `.row-wrap` wraps toolbars at any width.
- `.grow` is `flex: 1 1 auto; min-width: 0`, so long titles shrink instead of overflowing.
- `.table-scroll` gives wide tables `overflow-x: auto` with
  `-webkit-overflow-scrolling: touch` — the roster, the audit log, the import preview and the
  diagrams all use it.
- `.class-mode-content` is `max-width: 60ch`, a measure rather than a pixel width.
- `.dialog` is `width: min(560px, 100%)` with `max-height: 85vh` and its own scroll;
  `.auth-card` is `width: min(420px, 100%)`; `.toast-region` is
  `width: min(460px, calc(100vw - 2 * var(--space-4)))`.
- `.onboarding` is `max-width: 620px`, centred.
- The viewport meta includes `viewport-fit=cover`, which is what makes
  `env(safe-area-inset-bottom)` meaningful.

---

## 15. Accessibility

Only what is implemented is listed.

### Focus visibility

```css
:focus-visible {
  outline: 3px solid var(--c-focus);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
:focus:not(:focus-visible) { outline: none; }
```

"A visible ring on every interactive element, never removed. `:focus-visible` keeps it out of
the way for mouse users while keyboard users always see it." The ring is 3px with a 2px offset,
so it is visible against both the surface and the sunken surface, and it is never suppressed —
there is no bare `outline: none` anywhere in the stylesheets.

### Skip link

```css
.skip-link { position: absolute; top/left: --space-2; z-index: var(--z-toast);
             background: var(--c-primary); color: var(--c-primary-contrast);
             transform: translateY(-200%); transition: transform …; }
.skip-link:focus { transform: translateY(0); }
```

Rendered as the first element in the shell in [src/App.tsx](../src/App.tsx), reading "Skip to
content" and targeting `#main`, which is the `id` on `<main className="app-main">`. It is moved
off-screen with a transform rather than `display: none`, so it is still in the tab order, and it
sits at the toast layer so nothing can cover it when focused.

### Reduced motion

```css
@media (prefers-reduced-motion: reduce) {
  :root { --duration-fast: 1ms; --duration-normal: 1ms; }
  *, *::before, *::after {
    animation-duration: 1ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 1ms !important;
    scroll-behavior: auto !important;
  }
}
```

The comment explains the choice of 1ms over zero: "Transitions are reduced to near zero rather
than removed, so focus and state changes are still perceptible." It also caps
`animation-iteration-count`, which stops the spinner and the skeleton shimmer looping
indefinitely for someone who asked for less motion. Both duration tokens are overridden as well
as the blanket rule, so any component reading a token also respects the preference.

### Semantic HTML

- `<header>`, `<nav aria-label="Main">` (both the sidebar and the tab bar), `<main id="main">`,
  `<section>` for cards, `<figure>`/`<figcaption>` for diagrams, `<fieldset>`/`<legend>` for the
  teaching-days group, `<form>` for sign-in, `<table>` with `<th scope="col">` on every header
  cell in every table.
- Tappable timetable and planner rows are `<button type="button">`, not clickable divs.
- Choices in a Class Mode question are an `<ol type="A">`, so the lettering is structural.
- `Link` renders a real `<a href>`, so middle-click, modified clicks and "open in new tab" all
  work; only a plain left click is intercepted.
- Heading order follows the document: `h1` per screen, `h2` for card titles, `h3` for section
  groupings.

### Contrast

On teacher paper, body text measures 16.50:1, muted text 6.81:1 and label text 5.33:1.
The ruled sign-in panels use shared tokens. At the brightest point of the rules, their soft
labels measure 5.41:1 in the teacher workspace and 7.21:1 in the office. Status colours are always used as a solid foreground on their own soft
background. Class Mode goes further — pure black on pure white — because a projector at the back
of a room loses contrast. In print, text becomes `#000000` and borders `#999999`.

### Keyboard navigation

- **Class Mode:** `→` / `PageDown` / `Space` advance, `←` / `PageUp` go back, `Escape` exits to
  the lesson editor. The navigation keys call `preventDefault()`, so `Space` does not scroll as
  well as advance. Arrow and page keys are what a presenter remote sends. `Back` and `Next` are
  genuinely `disabled` at the ends rather than merely inert.
- **Dialog:** `Tab`/`Shift+Tab` are trapped and wrap at both ends, over a live query of
  `button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])` filtered to
  non-disabled elements; `Escape` closes; the first focusable element receives focus on open and
  focus returns to the opener on close; `document.body.style.overflow` is set to `hidden` while
  the dialog is up and restored afterwards; a backdrop click closes only when the click target
  is the backdrop itself.
- **Forms:** real `<form>` elements submit on `Enter` and allow browser autofill
  (`autoComplete="username"` and `"current-password"` on sign-in).
- Nothing in the app uses a positive `tabindex`, and no interactive element is reached by
  anything other than its native focusability.

### Screen-reader considerations

- `SaveStatus` is `role="status" aria-live="polite"`, which is the single most important
  announcement in the app: "it is announced politely so a screen reader reports a save without
  stealing focus."
- `Loading` is `role="status" aria-live="polite"`; `SkeletonLines` is `aria-hidden` so
  placeholders are not read out.
- `Button loading` sets `aria-busy`, "tells assistive technology the control is working, not
  broken", and the spinner itself is `aria-hidden`.
- `Callout tone="danger"` and `ErrorState` carry `role="alert"`, as does every `.field-error`.
- `aria-describedby` on `TextField` lists both the hint and the error ids so both are announced;
  `aria-invalid` marks the control.
- `TextArea`'s character counter is in an `aria-live="polite"` region.
- The offline banner is `role="status"`, so going offline is announced once without interrupting.
- `Dialog` is `role="dialog" aria-modal="true"` and labelled by its own `useId()`-generated
  title id.
- Navigation marks the current page with `aria-current="page"` and distinguishes it by weight as
  well as colour.
- The assistant's mode picker is a `role="group"` with `aria-label="Assistant mode"` whose
  buttons carry `aria-pressed`; the Administration panel switcher is a `role="tablist"` whose
  buttons also carry `aria-pressed`.
- The quota meter, which is otherwise purely visual, is `role="img"` with an `aria-label` of the
  remaining count.
- Icon-only controls carry `aria-label`: `Close`, `Previous`, `Next`, `Leave Class Mode`,
  `Remove point N`, and the task checkboxes' `Mark "<title>" as done`.
- Every decorative glyph is `aria-hidden`, including the onboarding step dots, whose meaning is
  carried in the adjacent text "Step N of 4: <label>".
- A `.sr-only` utility exists (clipped, 1px, still focusable) but is not currently used by any
  component.
- `<noscript>` in [index.html](../index.html) explains that JavaScript is required.

---

## 16. Class Mode — the projector overrides

```css
.class-mode {
  --text-base: 1.5rem;
  --text-lg:   1.875rem;
  --text-xl:   2.5rem;
  --text-2xl:  3.25rem;
  --text-3xl:  4rem;
  --c-bg:    #ffffff;
  --c-text:  #000000;
  --c-text-muted: #333333;
}
```

The reason, from the comment: "A projector at the back of a classroom needs much larger type and
higher contrast than a phone held at arm's length."

This is a **token override, not a separate stylesheet**. Because every component reads the
tokens, the same markup becomes a projector view: body text goes from 16px to 24px, headings
from 28px to 52px, the warm paper background becomes pure white and the warm near-black becomes
pure black. Crucially, `font-size: max(var(--text-base), 16px)` on inputs and the `1.05em` on
`:lang(te)` are both relative, so they scale with the override rather than being left behind.

Layout, from `app.css`:

- `.class-mode` is `position: fixed; inset: 0` at `--z-overlay`, a column flex on `--c-bg`.
- `.class-mode-stage` takes the remaining height, scrolls vertically, is padded
  `--space-6 --space-7`, and centres its content vertically — one short section fills the screen
  rather than clinging to the top.
- `.class-mode-content` is `max-width: 60ch`, centred: a readable measure at any projector
  resolution.
- `.class-mode-heading` is `--text-2xl` (52px under the override) with `--space-5` beneath.
- `.class-mode-body` is `--text-lg` with a deliberately tighter `line-height: 1.5`, **except**
  that `.class-mode-body :lang(te)` restores `--leading-telugu` — Telugu still needs its leading
  at projector size, where collisions are more visible, not less.
- `.class-mode-list` is `--text-lg` with `--space-3` between items, which at projector size is
  what makes a bullet list readable from the back row.
- `.class-mode-bar` is the bottom control strip on `--c-surface` with a top border, and
  `.class-mode-progress` uses tabular numerals so the `n / total` counter does not jitter.
- `.answer-reveal` is the only strongly coloured surface in Class Mode: `--c-success-soft` with
  a 2px `--c-success` border at `--text-lg`, so a revealed answer is unmistakable from a
  distance.
- `.class-mode .diagram-caption` grows from `--text-sm`/muted to `--text-base`/`--c-text`.

What Class Mode deliberately does **not** do is hide anything with CSS. The payload it renders
is built from an allowlist in [shared/present.ts](../shared/present.ts) and contains no teacher
notes, no assessment guidance and no answers. The styling is about legibility; the privacy is
structural.

`.class-mode-bar` is hidden in print, so a Class Mode screen that is printed loses its controls.

---

## 17. Print

[src/styles/print.css](../src/styles/print.css), entirely inside `@media print` apart from the
single `.print-only { display: none }` default.

### Why it exists

The file's own comment: two outputs matter — "a lesson a teacher prints to teach from, and a
worksheet a class receives. The second must never carry the answer key, which is enforced by
giving the student worksheet its own route that renders the PRESENTATION payload — the one with
no answers in it. The rules below are about legibility, not secrecy; secrecy is handled in
shared/present.ts."

### Colour and page

```css
:root { --c-bg: #ffffff; --c-surface: #ffffff; --c-text: #000000;
        --c-text-muted: #333333; --c-border: #999999; }
@page { margin: 16mm 14mm; }
body { background: #fff; font-size: 11.5pt; line-height: 1.45; }
* { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
```

The token override means components print correctly without print-specific markup. The
`print-color-adjust: exact` rule is there because "Chrome drops background colours by default,
which would make badges and callouts unreadable rather than merely plain" — a badge whose
meaning is carried by its background would otherwise print as dark text on dark grey.

### Telugu in print

```css
:lang(te) { line-height: 1.9; font-size: 1.08em; }
```

More than on screen (1.9 against 1.85, and 1.08em against 1.05em), because "at 11.5pt the vowel
signs of adjacent lines otherwise touch". Physical point sizes are smaller than comfortable
screen sizes, so the leading has to grow to compensate.

### What is hidden

```css
.app-header, .app-sidebar, .tabbar, .toast-region,
.no-print, .btn, .class-mode-bar { display: none !important; }
```

Everything that cannot be used on paper: the chrome, every button (`.btn` as a blanket rule, so
no screen has to remember), the toast layer, the Class Mode control bar, and anything a screen
explicitly marks `.no-print` — which the planner toolbar, the review toolbar, the editor action
row, the Class Mode bar and the worksheet's own print button all do.

`.app-main` loses its padding and the `@page` margin supplies the print spacing.

### Breaking

```css
.card, .section-editor { border: 1px solid var(--c-border);
                         break-inside: avoid; page-break-inside: avoid; }
h1, h2, h3 { break-after: avoid; page-break-after: avoid; }
.page-break { break-before: page; page-break-before: always; }
```

A card or a lesson section is not split across a page boundary, and a heading never ends a page
with its content on the next one. Both the modern and the legacy property are declared, since
print support lags. `.page-break` is the rule intended to put "a page break between the
worksheet and its separate answer key" — it is defined and ready but no screen currently applies
it.

### The worksheet answer space

```css
.answer-space {
  display: block;
  min-height: 28pt;
  border-bottom: 1px solid #aaa;
  margin: 6pt 0 12pt;
}
```

"Generous enough to actually write in." 28pt is roughly 10mm of clear height with a ruled line
beneath it, and the asymmetric margin (6pt above, 12pt below) separates one question's answer
space from the next question's text.
[src/screens/WorksheetPrint.tsx](../src/screens/WorksheetPrint.tsx) emits one
`<span className="answer-space print-only" aria-hidden="true" />` per practice item — so it is
invisible on screen, present on paper, and never announced to a screen reader.

### Print-only furniture

`.print-only` is `display: none` by default and `display: block !important` in print. The
worksheet uses it for:

- `.print-header` — a flex row with the lesson title on the left and
  "Name: ____ Date: ____" on the right, with a 2px black bottom rule, 6pt of padding and 12pt
  below, at 10pt.
- `.print-footer` — 9pt in `#444`, with a 1pt top rule, 16pt above, carrying "<title> —
  worksheet".

### Two more rules

```css
a[href]::after { content: ''; }   /* URLs after links are noise on a worksheet. */
.diagram svg { max-width: 70%; }
```

The first suppresses the common "print the href after the link" pattern. The second caps
diagrams at 70% of the measure, so a diagram sized for a projector does not take a whole page.

---

## 18. Motion

| Token | Value | Used by |
|---|---|---|
| `--duration-fast` | 120ms | Button background and border transitions, the skip link reveal |
| `--duration-normal` | 200ms | Defined; no rule currently uses it |
| `--ease` | `cubic-bezier(0.2, 0, 0.2, 1)` | Both of the above |

Two keyframe animations exist: `shimmer` (1.4s, infinite, linear) on `.skeleton`, and `spin`
(0.7s, infinite, linear) on `.spinner`. Both are capped to a single iteration under
`prefers-reduced-motion`. There are no entrance animations, no page transitions and no
decorative movement anywhere — a teacher moving between periods does not need them, which is the
reason the reduced-motion block gives.

---

## 19. Known gaps in the system

Recorded so they are not mistaken for intentional minimalism:

1. **No `@font-face` for Noto Sans Telugu**, although `tokens.css` says the font is
   self-hosted. No font file ships in `public/` and no font link exists in `index.html`.
2. **The toast system is styled but unbuilt.** `.toast-region`, `.toast`, `.toast-error`,
   `.toast-success` and `--z-toast` all exist; no component renders them.
3. **`.online-only` is unused.** Screens disable the control and set a `title` instead.
4. **`.card-raised` is unused.** Standard cards use a subtle shadow.
5. **`.sr-only` is unused**, although it is correctly implemented.
6. **`.page-break` is unused**, so the separate printed answer key the worksheet screen refers
   to has styling but no screen.
7. **`--c-accent` and `--space-8` are defined but unreferenced**, and `--text-3xl` is reached
   only through the Class Mode override.
8. Some specialised screens still define local colour values.
9. **No dark theme**, by declaration rather than omission: `color-scheme: light`.
