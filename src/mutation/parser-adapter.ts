import { InputError } from "../errors.ts";
import { locate, type SourceText } from "./source-text.ts";

// The only module that touches the parser from @markw65/prettier-plugin-monkeyc. The raw AST does not leave this file.

// UTF-16 range to replace: the operator token or a whole expression.
export type OperatorSite = {
  readonly operator: string;
  readonly start: number;
  readonly end: number;
  readonly wholeExpression?: true;
};

export type BooleanSite = {
  readonly literal: "true" | "false";
  readonly start: number;
  readonly end: number;
};

// Range of an annotated declaration with its body: (:test) or a name from excludeAnnotations. Both are not mutated.
export type Span = {
  readonly start: number;
  readonly end: number;
};

export type ParsedSource = {
  readonly binaryOperators: readonly OperatorSite[];
  readonly booleans: readonly BooleanSite[];
  readonly testDeclarations: readonly Span[];
  // Declarations with an annotation listed in excludeAnnotations, with their bodies. The build skips them, so they are not mutated.
  readonly excludedDeclarations: readonly Span[];
};

// Comparison, arithmetic and logic operators. Other binary nodes (`as`, `instanceof`, bitwise) are not
// represented, so their unusual shape cannot stop the plan.
const BINARY_OPERATORS: ReadonlySet<string> = new Set([
  "<", "<=", ">", ">=", "==", "!=", "+", "-", "*", "/", "%", "&&", "||", "and", "or",
]);

type Dict = Readonly<Record<string, unknown>>;
type Parse = (text: string, options: { filepath: string }) => unknown;

export async function parseSource(source: SourceText, excludeAnnotations: readonly string[] = []): Promise<ParsedSource> {
  const program = await parseProgram(source);
  const comments = spans(program["comments"]);
  const commentsAndStrings = new Map(comments.map(({ start, end }) => [start, end]));
  const expressions: OperatorSite[] = [];
  const binaryOperators: OperatorSite[] = [];
  const booleans: BooleanSite[] = [];
  const testDeclarations: Span[] = [];
  const excludedDeclarations: Span[] = [];
  for (const node of nodes(program)) {
    const type = node["type"];
    if (type === "BinaryExpression" || type === "LogicalExpression") {
      const operator = node["operator"];
      const right = node["right"];
      if (type === "BinaryExpression" && operator === "has" && isRecord(right) &&
          right["type"] === "UnaryExpression" && right["operator"] === ":" &&
          isRecord(right["argument"]) && right["argument"]["type"] === "Identifier" &&
          typeof node["start"] === "number" && typeof node["end"] === "number") {
        expressions.push({ operator, start: node["start"], end: node["end"] });
      } else if (typeof operator === "string" && BINARY_OPERATORS.has(operator)) {
        binaryOperators.push(operatorToken(source, node, operator, comments));
      }
    } else if (type === "IfStatement") {
      expressions.push(...nullGuardComparisons(node["test"]));
    } else if (type === "Literal") {
      const value = node["value"];
      if (typeof value === "string" && typeof node["start"] === "number" && typeof node["end"] === "number") {
        commentsAndStrings.set(node["start"], node["end"]);
      }
      if (typeof value === "boolean") booleans.push(booleanToken(source, node, value));
    }
    const test = annotatedDeclarationSpan(source, node, (name) => name === "test");
    if (test !== null) testDeclarations.push(test);
    const excluded = annotatedDeclarationSpan(source, node, (name) => excludeAnnotations.includes(name));
    if (excluded !== null) excludedDeclarations.push(excluded);
  }
  const byStart = (a: { start: number }, b: { start: number }): number => a.start - b.start;
  return {
    binaryOperators: binaryOperators.concat(
      expressionSites(source.text, expressions, commentsAndStrings).filter((site) =>
        site.operator === "has" || !comments.some(({ start, end }) => start < site.end && end > site.start),
      ),
    ).sort(byStart),
    booleans: booleans.toSorted(byStart),
    testDeclarations: testDeclarations.toSorted(byStart),
    excludedDeclarations: excludedDeclarations.toSorted(byStart),
  };
}

function* nullGuardComparisons(node: unknown): Generator<OperatorSite> {
  if (!isRecord(node)) return;
  const type = node["type"];
  const operator = node["operator"];
  if (type === "LogicalExpression") {
    yield* nullGuardComparisons(node["left"]);
    yield* nullGuardComparisons(node["right"]);
  } else if (type === "UnaryExpression" && operator === "!") {
    yield* nullGuardComparisons(node["argument"]);
  } else if (type === "BinaryExpression" && (operator === "==" || operator === "!=")) {
    const left = node["left"];
    const right = node["right"];
    const start = node["start"];
    const end = node["end"];
    if (isRecord(left) && isRecord(right) && isNullLiteral(left) !== isNullLiteral(right) &&
        typeof start === "number" && typeof end === "number") {
      yield { operator: `${operator} null`, start, end };
    }
  }
}

function isNullLiteral(node: Dict): boolean {
  return node["type"] === "Literal" && node["value"] === null;
}

// The parser drops grouping nodes. Only pairs with one end inside the AST range
// extend an operand. Pairs around the entire expression stay in the source.
function expressionSites(text: string, expressions: readonly OperatorSite[], commentsAndStrings: ReadonlyMap<number, number>): OperatorSite[] {
  if (expressions.length === 0) return [];
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const end = commentsAndStrings.get(i);
    if (end !== undefined) {
      i = end - 1;
    } else if (text[i] === "(") {
      stack.push(i);
    } else if (text[i] === ")") {
      const open = stack.pop();
      if (open !== undefined) {
        pairs.set(open, i);
        pairs.set(i, open);
      }
    }
  }
  return expressions.map((expression) => {
    let { start, end } = expression;
    for (let i = expression.start; i < expression.end; i++) {
      const partner = pairs.get(i);
      if (partner === undefined) continue;
      start = Math.min(start, partner);
      end = Math.max(end, partner + 1);
    }
    return { operator: expression.operator, start, end, wholeExpression: true };
  });
}

async function parseProgram(source: SourceText): Promise<Dict> {
  const parse = await loadParser();
  let program: unknown;
  try {
    program = await parse(source.text, { filepath: source.path });
  } catch (error) {
    throw new InputError(`${source.path}${errorPosition(source, error)}: the parser does not support this syntax: ${errorMessage(error)}`);
  }
  if (!isRecord(program) || program["type"] !== "Program") {
    throw new InputError(`${source.path}: the parser returned no program`);
  }
  return program;
}

async function loadParser(): Promise<Parse> {
  const plugin = await import("@markw65/prettier-plugin-monkeyc");
  const parse = plugin.parsers["monkeyc"]?.parse;
  if (typeof parse !== "function") throw new Error("@markw65/prettier-plugin-monkeyc does not provide the monkeyc parser");
  return parse as Parse;
}

function* nodes(node: unknown): Generator<Dict> {
  if (Array.isArray(node)) {
    for (const child of node) yield* nodes(child);
    return;
  }
  if (!isRecord(node)) return;
  yield node;
  for (const [key, value] of Object.entries(node)) {
    if (key !== "loc" && key !== "comments") yield* nodes(value);
  }
}

// The AST has no range for the operator token. Only parentheses, whitespace, comments and the operator itself lie
// between the operands, so after masking comments exactly one token equal to the node's operator must remain.
function operatorToken(source: SourceText, node: Dict, operator: string, comments: readonly Span[]): OperatorSite {
  const from = isRecord(node["left"]) ? node["left"]["end"] : undefined;
  const to = isRecord(node["right"]) ? node["right"]["start"] : undefined;
  const nodeStart = typeof node["start"] === "number" ? node["start"] : 0;
  const unsafe = (reason: string): InputError => {
    const { line, column } = locate(source.text, nodeStart);
    return new InputError(
      `${source.path}:${line}:${column}: cannot safely identify the ${operator} operator token: ${reason}`,
    );
  };
  if (typeof from !== "number" || typeof to !== "number" || from > to) throw unsafe("operand ranges are missing");

  let gap = source.text.slice(from, to);
  for (const comment of comments) {
    if (comment.start >= from && comment.end <= to) {
      gap = gap.slice(0, comment.start - from) + " ".repeat(comment.end - comment.start) + gap.slice(comment.end - from);
    }
  }
  const lead = /^[\s)]*/.exec(gap)?.[0].length ?? 0;
  const rest = gap.slice(lead + operator.length);
  if (!gap.startsWith(operator, lead) || !/^[\s(]*$/.test(rest)) {
    throw unsafe(`between the operands is ${JSON.stringify(source.text.slice(from, to))}`);
  }
  return { operator, start: from + lead, end: from + lead + operator.length };
}

// A literal node's range is also the token's range, so checking the content under the range is enough.
function booleanToken(source: SourceText, node: Dict, value: boolean): BooleanSite {
  const literal = value ? "true" : "false";
  const start = node["start"];
  const end = node["end"];
  if (typeof start !== "number" || typeof end !== "number" || source.text.slice(start, end) !== literal) {
    const { line, column } = locate(source.text, typeof start === "number" ? start : 0);
    throw new InputError(`${source.path}:${line}:${column}: cannot safely identify the Boolean literal ${literal}`);
  }
  return { literal, start, end };
}

// A (:test) style annotation is an element of the declaration's attribute list: a unary ":" on an identifier.
// The declaration range covers the annotation and the body, so constructs inside can be rejected by position.
function annotatedDeclarationSpan(source: SourceText, node: Dict, isWanted: (name: string) => boolean): Span | null {
  const attrs = isRecord(node["attrs"]) ? node["attrs"] : undefined;
  const elements =
    attrs !== undefined && isRecord(attrs["attributes"]) && Array.isArray(attrs["attributes"]["elements"])
      ? (attrs["attributes"]["elements"] as unknown[])
      : undefined;
  if (elements === undefined) return null;
  const annotated = elements.some((element) => {
    const argument = isRecord(element) && element["operator"] === ":" && isRecord(element["argument"]) ? element["argument"]["name"] : null;
    return typeof argument === "string" && isWanted(argument);
  });
  if (!annotated) return null;
  const start = node["start"];
  const end = node["end"];
  if (typeof start !== "number" || typeof end !== "number" || start > end) {
    throw new InputError(`${source.path}: cannot safely identify the range of an annotated declaration (:test or from excludeAnnotations)`);
  }
  return { start, end };
}

function spans(value: unknown): readonly Span[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) =>
    isRecord(item) && typeof item["start"] === "number" && typeof item["end"] === "number"
      ? [{ start: item["start"], end: item["end"] }]
      : [],
  );
}

function errorPosition(source: SourceText, error: unknown): string {
  const location = isRecord(error) ? error["location"] : undefined;
  const start = isRecord(location) ? location["start"] : undefined;
  const offset = isRecord(start) ? start["offset"] : undefined;
  if (typeof offset !== "number") return "";
  const { line, column } = locate(source.text, offset);
  return `:${line}:${column}`;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isRecord = (value: unknown): value is Dict => typeof value === "object" && value !== null && !Array.isArray(value);
