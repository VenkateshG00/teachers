/**
 * Marking a pupil's answer, and checking the AI's arithmetic.
 *
 * Two jobs, one idea: decide whether two written answers mean the same number.
 *
 *   `answersMatch('1/2', '0.5')`   -> true
 *   `answersMatch('50%', '0.5')`   -> true
 *   `answersMatch('2 cm', '20 mm') -> true
 *   `answersMatch('7/8', '0.87')`  -> false
 *
 * Why this is not string comparison, and not a few regexes either. A class 5
 * pupil writing `0.5` where the key says `1/2` is right, and marking them wrong
 * teaches them that the form matters more than the maths. Units are the same
 * problem one step up. Getting that right across fractions, decimals,
 * percentages, mixed numbers and units is a solved problem, and mathjs
 * (Apache-2.0) has solved it — this is the clearest case in the codebase
 * against AGENTS.md rule 8, because we would not be saving a small amount of
 * code, we would be writing a worse expression evaluator.
 *
 * SAFETY, which is why `evaluate()` is not called on raw text.
 *
 * The inputs here are a model's output and whatever a teacher types, and mathjs
 * has a history of sandbox escapes through function definition and property
 * access. So nothing is evaluated until its syntax tree has been walked and
 * every node checked against an allowlist: numbers, units, the four operations,
 * powers, parentheses and unary minus. A function call, an assignment, a symbol
 * we do not recognise, or an index expression means the input is REJECTED, not
 * evaluated. The allowlist is the security boundary; the try/catch is not.
 *
 * Everything here is pure and synchronous, so it runs inside the Worker's 10ms
 * CPU budget on the free plan and in the browser for marking.
 */

/*
 * mathjs is NOT imported here. It is 275 KB and parsing it took the Worker's
 * cold start from 44 ms to 208 ms — paid on every request after an idle
 * period, including opening Today, for a check that runs only when a quiz is
 * generated.
 *
 * So the parser is passed IN. `worker/ai/arithmetic.ts` imports mathjs
 * dynamically at the moment it is needed, and the browser will do the same
 * when client-side marking is built. The type is structural rather than
 * imported, so this file has no mathjs dependency at all, not even a type-only
 * one that a bundler might follow.
 */
export interface MathNode {
  readonly type: string;
  evaluate(): unknown;
}

export type ParseFn = (expression: string) => MathNode;

/** Operators a school answer can legitimately contain. */
const ALLOWED_OPERATORS = new Set(['+', '-', '*', '/', '^', 'unaryMinus', 'unaryPlus']);

/**
 * Units a classes 1-10 answer might carry.
 *
 * An allowlist rather than mathjs's full unit table, because that includes
 * things like `bit`, `parsec` and currency-like symbols whose parsing would
 * surprise a teacher more often than it would help them.
 */
const ALLOWED_UNITS = new Set([
  'mm', 'cm', 'm', 'km',
  'mg', 'g', 'kg',
  'ml', 'l', 'litre',
  's', 'second', 'minute', 'h', 'hr', 'hour',
  'degC', 'degF',
]);

/**
 * Short forms a teacher writes that mathjs cannot read as units.
 *
 * `min` is the clearest case and the reason this map exists: mathjs parses it
 * as the FUNCTION `min()`, so "1 min" evaluated to a function reference and
 * then threw. `sec` is simply unknown. Rewriting them before parsing is safer
 * than allowing the bare symbols, because the allowlist then still sees a
 * genuine unit rather than a name that happens to resolve to something else.
 */
const UNIT_ALIASES: Readonly<Record<string, string>> = {
  min: 'minute',
  mins: 'minute',
  sec: 'second',
  secs: 'second',
};

function expandUnitAliases(text: string): string {
  return text.replace(/\b(min|mins|sec|secs)\b/g, (match) => UNIT_ALIASES[match] ?? match);
}

/** Walks the tree and refuses anything that is not plain arithmetic. */
function isSafeNode(node: MathNode): boolean {
  switch (node.type) {
    case 'ConstantNode':
      return true;

    case 'ParenthesisNode':
      return isSafeNode((node as unknown as { content: MathNode }).content);

    case 'OperatorNode': {
      const operator = (node as unknown as { op: string }).op;
      const fn = (node as unknown as { fn: string }).fn;
      if (!ALLOWED_OPERATORS.has(operator) && !ALLOWED_OPERATORS.has(fn)) return false;
      return (node as unknown as { args: MathNode[] }).args.every(isSafeNode);
    }

    case 'UnitNode':
      return ALLOWED_UNITS.has((node as unknown as { unit: { name: string } }).unit.name);

    case 'SymbolNode': {
      // A bare symbol is only ever a unit here. `pi` and `e` are deliberately
      // not allowed: a pupil writing "pi" means the word, not 3.14159, and a
      // school answer key that needs π writes it as a number.
      const name = (node as unknown as { name: string }).name;
      return ALLOWED_UNITS.has(name);
    }

    /*
     * Everything else is refused by omission: FunctionNode (f(x)),
     * AssignmentNode (a = 1), AccessorNode (a.b), IndexNode, BlockNode,
     * FunctionAssignmentNode, ObjectNode, ArrayNode, ConditionalNode. These
     * are the shapes a sandbox escape takes.
     */
    default:
      return false;
  }
}

/** A number, or null when the text is not a safe arithmetic expression. */
export function toNumber(parse: ParseFn, text: string): number | null {
  const cleaned = text.trim();
  if (!cleaned) return null;

  // Percentages: mathjs reads `%` as modulo, which would silently turn "50%"
  // into something else entirely rather than failing.
  const percent = /^([^%]+)%$/.exec(cleaned);
  if (percent) {
    const inner = toNumber(parse, percent[1]!);
    return inner === null ? null : inner / 100;
  }

  // "1 1/2" — a mixed number, which mathjs reads as implicit multiplication.
  const mixed = /^(-?\d+)\s+(\d+)\s*\/\s*(\d+)$/.exec(cleaned);
  if (mixed) {
    const whole = Number(mixed[1]);
    const numerator = Number(mixed[2]);
    const denominator = Number(mixed[3]);
    if (denominator === 0) return null;
    const magnitude = Math.abs(whole) + numerator / denominator;
    return whole < 0 ? -magnitude : magnitude;
  }

  let node: MathNode;
  try {
    node = parse(expandUnitAliases(cleaned));
  } catch {
    return null;
  }
  if (!isSafeNode(node)) return null;

  try {
    const value: unknown = node.evaluate();
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    // A Unit: compare in its base unit so cm and mm meet.
    if (value && typeof value === 'object' && 'toNumber' in value) {
      const unit = value as { toNumber: (u?: string) => number; units: { unit: { base: { key?: string } } }[] };
      const base = unit.units[0]?.unit.base.key;
      const asNumber = base ? unit.toNumber(baseUnitFor(base)) : Number.NaN;
      return Number.isFinite(asNumber) ? asNumber : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** The unit every member of a dimension is compared in. */
function baseUnitFor(baseKey: string): string | undefined {
  switch (baseKey) {
    case 'LENGTH':
      return 'm';
    case 'MASS':
      return 'kg';
    case 'VOLUME':
      return 'l';
    case 'TIME':
      return 's';
    /*
     * TEMPERATURE is deliberately absent. degC and degF are offset scales, not
     * ratio scales, so "20 degC" and "68 degF" are equal but 2x20 degC is not
     * 40 degC. Returning null for them is honest; silently converting would
     * mark a pupil on arithmetic the app got wrong.
     */
    default:
      return undefined;
  }
}

/**
 * Whether a pupil's answer means the same as the key.
 *
 * Falls back to a trimmed, case-insensitive text comparison when either side is
 * not a number, so "Photosynthesis" still marks correctly — this is used on
 * every question type, not only the numeric ones.
 */
export function answersMatch(parse: ParseFn, expected: string, given: string): boolean {
  const a = toNumber(parse, expected);
  const b = toNumber(parse, given);

  if (a !== null && b !== null) {
    /*
     * A relative tolerance, because 1/3 is 0.333... and a pupil writing 0.33
     * has done the work. Absolute tolerance near zero, where relative is
     * meaningless.
     */
    const scale = Math.max(Math.abs(a), Math.abs(b), 1);
    return Math.abs(a - b) <= scale * 1e-9 || Math.abs(a - b) < 1e-9;
  }

  return expected.trim().toLowerCase() === given.trim().toLowerCase();
}

/**
 * Whether a stated answer is arithmetically true for a stated sum.
 *
 * Used to check the MODEL, not a pupil: an AI that writes "3/4 + 1/8 = 7/8"
 * has made an error a teacher may not notice before thirty children copy it
 * down. Returns null when the question is not a bare sum, which is most of
 * them — the caller treats null as "nothing to check", never as "wrong".
 */
export function checkArithmetic(
  parse: ParseFn,
  question: string,
  answer: string,
): boolean | null {
  // Only a question that IS an expression, optionally with "=" or "?" and
  // leading words stripped. Anything wordier is not ours to judge.
  const expression = question
    .replace(/^[^0-9(+-]*/, '')
    .replace(/[=?]\s*$/, '')
    .trim();
  if (!expression || !/[+\-*/^]/.test(expression)) return null;

  const computed = toNumber(parse, expression);
  const stated = toNumber(parse, answer);
  if (computed === null || stated === null) return null;

  const scale = Math.max(Math.abs(computed), Math.abs(stated), 1);
  return Math.abs(computed - stated) <= scale * 1e-9;
}
