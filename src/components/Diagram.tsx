/**
 * Renders a validated diagram as inline SVG.
 *
 * Everything drawn here comes from numbers that Zod bounded and
 * `checkDiagramConsistency` proved self-consistent. The component never receives
 * markup — there is no `dangerouslySetInnerHTML` anywhere in this file or in the
 * app — so a model that tried to emit a <script> could not reach the DOM
 * (security check 19).
 *
 * The brief's worked example is the `groups` case: "3 groups of 4 pencils" must
 * show three groups of four and match 3 x 4 = 12. It does, because `groups` and
 * `perGroup` drive the loops directly and the caption was checked against them
 * before the diagram was ever stored.
 *
 * Sizing uses a viewBox with no fixed width, so the same diagram is legible on a
 * phone and on a projector without a second code path.
 */

import type { ReactNode } from 'react';
import type { Diagram } from '../../shared/diagram.js';

export function DiagramView({ diagram }: { diagram: Diagram }): ReactNode {
  return (
    <figure className="diagram">
      {renderDiagram(diagram)}
      {diagram.caption ? (
        <figcaption className="diagram-caption">{diagram.caption}</figcaption>
      ) : null}
    </figure>
  );
}

function renderDiagram(diagram: Diagram): ReactNode {
  switch (diagram.kind) {
    case 'groups':
      return <GroupsDiagram diagram={diagram} />;
    case 'array':
      return <ArrayDiagram diagram={diagram} />;
    case 'number_line':
      return <NumberLineDiagram diagram={diagram} />;
    case 'fraction_bar':
      return <FractionBarDiagram diagram={diagram} />;
    case 'bar_chart':
      return <BarChartDiagram diagram={diagram} />;
    case 'labeled_diagram':
      return <LabeledDiagram diagram={diagram} />;
    case 'timeline':
      return <TimelineDiagram diagram={diagram} />;
    case 'comparison':
      return <ComparisonDiagram diagram={diagram} />;
    default:
      return null;
  }
}

const INK = 'var(--c-text)';
const ACCENT = 'var(--c-primary)';
const SOFT = 'var(--c-primary-soft)';

/* --------------------------------------------------------------- groups */

function GroupsDiagram({ diagram }: { diagram: Extract<Diagram, { kind: 'groups' }> }): ReactNode {
  const { groups, perGroup, total, itemLabel } = diagram;

  const dot = 14;
  const gap = 8;
  const perRow = Math.min(perGroup, 4);
  const rows = Math.ceil(perGroup / perRow);
  const groupWidth = perRow * (dot + gap) + gap;
  const groupHeight = rows * (dot + gap) + gap;
  const groupGap = 18;
  const width = groups * groupWidth + (groups - 1) * groupGap;
  const height = groupHeight + 26;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${groups} groups of ${perGroup} ${itemLabel}, ${total} in total`}
    >
      {Array.from({ length: groups }, (_, g) => {
        const originX = g * (groupWidth + groupGap);
        return (
          <g key={g}>
            {/* The ring makes each group countable at a glance from the back row. */}
            <rect
              x={originX}
              y={0}
              width={groupWidth}
              height={groupHeight}
              rx={10}
              fill={SOFT}
              stroke={ACCENT}
              strokeWidth={1.5}
            />
            {Array.from({ length: perGroup }, (_, i) => {
              const row = Math.floor(i / perRow);
              const column = i % perRow;
              return (
                <circle
                  key={i}
                  cx={originX + gap + column * (dot + gap) + dot / 2}
                  cy={gap + row * (dot + gap) + dot / 2}
                  r={dot / 2}
                  fill={ACCENT}
                />
              );
            })}
            <text
              x={originX + groupWidth / 2}
              y={groupHeight + 18}
              textAnchor="middle"
              fontSize={12}
              fill={INK}
            >
              {perGroup}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/* ---------------------------------------------------------------- array */

function ArrayDiagram({ diagram }: { diagram: Extract<Diagram, { kind: 'array' }> }): ReactNode {
  const { rows, columns, product, itemLabel } = diagram;
  const cell = 24;
  const pad = 26;
  const width = columns * cell + pad;
  const height = rows * cell + pad;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`An array of ${rows} rows by ${columns} columns of ${itemLabel}, ${product} in total`}
    >
      {Array.from({ length: rows }, (_, r) =>
        Array.from({ length: columns }, (_, c) => (
          <circle
            key={`${r}-${c}`}
            cx={pad + c * cell}
            cy={pad / 2 + r * cell}
            r={7}
            fill={ACCENT}
          />
        )),
      )}
      {/* Row and column counts, so the multiplication is readable from the picture. */}
      <text x={8} y={pad / 2 + ((rows - 1) * cell) / 2 + 4} fontSize={12} fill={INK}>
        {rows}
      </text>
      <text
        x={pad + ((columns - 1) * cell) / 2}
        y={height - 4}
        textAnchor="middle"
        fontSize={12}
        fill={INK}
      >
        {columns}
      </text>
    </svg>
  );
}

/* ---------------------------------------------------------- number line */

function NumberLineDiagram({
  diagram,
}: {
  diagram: Extract<Diagram, { kind: 'number_line' }>;
}): ReactNode {
  const { min, max, step, marks } = diagram;
  const width = 480;
  const height = 72;
  const padding = 24;
  const span = max - min || 1;
  const x = (value: number): number => padding + ((value - min) / span) * (width - 2 * padding);

  const ticks: number[] = [];
  for (let v = min; v <= max; v += step) ticks.push(v);

  return (
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`A number line from ${min} to ${max}`}>
      <line x1={padding} y1={34} x2={width - padding} y2={34} stroke={INK} strokeWidth={2} />
      {ticks.map((value) => (
        <g key={value}>
          <line x1={x(value)} y1={28} x2={x(value)} y2={40} stroke={INK} strokeWidth={1.5} />
          <text x={x(value)} y={56} textAnchor="middle" fontSize={11} fill={INK}>
            {value}
          </text>
        </g>
      ))}
      {marks.map((mark, i) => (
        <g key={i}>
          <circle cx={x(mark.value)} cy={34} r={7} fill={ACCENT} />
          {mark.label ? (
            <text x={x(mark.value)} y={18} textAnchor="middle" fontSize={11} fill={ACCENT}>
              {mark.label}
            </text>
          ) : null}
        </g>
      ))}
    </svg>
  );
}

/* --------------------------------------------------------- fraction bar */

function FractionBarDiagram({
  diagram,
}: {
  diagram: Extract<Diagram, { kind: 'fraction_bar' }>;
}): ReactNode {
  const { parts, shaded } = diagram;
  const width = 400;
  const height = 60;
  const partWidth = width / parts;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`A bar split into ${parts} equal parts with ${shaded} shaded`}
    >
      {Array.from({ length: parts }, (_, i) => (
        <rect
          key={i}
          x={i * partWidth}
          y={10}
          width={partWidth}
          height={40}
          fill={i < shaded ? ACCENT : SOFT}
          stroke={INK}
          strokeWidth={1}
        />
      ))}
    </svg>
  );
}

/* ------------------------------------------------------------ bar chart */

function BarChartDiagram({
  diagram,
}: {
  diagram: Extract<Diagram, { kind: 'bar_chart' }>;
}): ReactNode {
  const { bars, axisLabel } = diagram;
  const width = 460;
  const height = 230;
  const padding = { top: 16, right: 12, bottom: 52, left: 44 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const maxValue = Math.max(...bars.map((b) => b.value), 1);
  const barWidth = Math.min(56, (plotWidth / bars.length) * 0.7);
  const slot = plotWidth / bars.length;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={axisLabel || 'A bar chart'}>
      <line
        x1={padding.left}
        y1={padding.top}
        x2={padding.left}
        y2={padding.top + plotHeight}
        stroke={INK}
      />
      <line
        x1={padding.left}
        y1={padding.top + plotHeight}
        x2={width - padding.right}
        y2={padding.top + plotHeight}
        stroke={INK}
      />
      {bars.map((bar, i) => {
        const barHeight = (bar.value / maxValue) * plotHeight;
        const x = padding.left + i * slot + (slot - barWidth) / 2;
        const y = padding.top + plotHeight - barHeight;
        return (
          <g key={i}>
            <rect x={x} y={y} width={barWidth} height={barHeight} fill={ACCENT} />
            <text x={x + barWidth / 2} y={y - 4} textAnchor="middle" fontSize={11} fill={INK}>
              {bar.value}
            </text>
            <text
              x={x + barWidth / 2}
              y={padding.top + plotHeight + 18}
              textAnchor="middle"
              fontSize={11}
              fill={INK}
            >
              {bar.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/* ------------------------------------------------------- labeled diagram */

function LabeledDiagram({
  diagram,
}: {
  diagram: Extract<Diagram, { kind: 'labeled_diagram' }>;
}): ReactNode {
  const { subject, labels } = diagram;
  const width = 460;
  const height = 300;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`A labelled diagram of ${subject}`}>
      <rect
        x={110}
        y={30}
        width={240}
        height={200}
        rx={12}
        fill={SOFT}
        stroke={ACCENT}
        strokeWidth={1.5}
      />
      <text x={230} y={252} textAnchor="middle" fontSize={13} fill={INK}>
        {subject}
      </text>
      {labels.map((label, i) => {
        // Positions arrive as 0..1 fractions, so the renderer owns the geometry
        // and a label can never be placed outside the drawing.
        const x = 110 + label.x * 240;
        const y = 30 + label.y * 200;
        const toLeft = label.x < 0.5;
        const anchorX = toLeft ? 12 : width - 12;
        return (
          <g key={i}>
            <line x1={anchorX} y1={y} x2={x} y2={y} stroke={INK} strokeDasharray="3 3" />
            <circle cx={x} cy={y} r={4} fill={ACCENT} />
            <text
              x={anchorX}
              y={y - 6}
              textAnchor={toLeft ? 'start' : 'end'}
              fontSize={12}
              fill={INK}
            >
              {label.text}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/* -------------------------------------------------------------- timeline */

function TimelineDiagram({
  diagram,
}: {
  diagram: Extract<Diagram, { kind: 'timeline' }>;
}): ReactNode {
  const { events } = diagram;
  // A vertical timeline: horizontal ones become unreadable on a phone, and this
  // reads the same on a projector.
  const rowHeight = 56;
  const height = events.length * rowHeight + 20;
  const width = 460;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="A timeline of events">
      <line x1={70} y1={10} x2={70} y2={height - 10} stroke={INK} strokeWidth={2} />
      {events.map((event, i) => {
        const y = 24 + i * rowHeight;
        return (
          <g key={i}>
            <circle cx={70} cy={y} r={6} fill={ACCENT} />
            <text x={58} y={y + 4} textAnchor="end" fontSize={12} fontWeight="600" fill={INK}>
              {event.when}
            </text>
            <text x={86} y={y + 4} fontSize={12} fill={INK}>
              {event.what.length > 46 ? `${event.what.slice(0, 45)}…` : event.what}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/* ------------------------------------------------------------ comparison */

function ComparisonDiagram({
  diagram,
}: {
  diagram: Extract<Diagram, { kind: 'comparison' }>;
}): ReactNode {
  // A real table, not an SVG: it reflows on a phone, is selectable, and is
  // announced correctly by a screen reader.
  return (
    <div className="table-scroll">
      <table className="table">
        <thead>
          <tr>
            <th scope="col" />
            {diagram.columns.map((column, i) => (
              <th key={i} scope="col">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {diagram.rows.map((row, i) => (
            <tr key={i}>
              <th scope="row">{row.attribute}</th>
              {row.values.map((value, j) => (
                <td key={j}>{value}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
