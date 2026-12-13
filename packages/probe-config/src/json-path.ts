// JSON path extraction helper.
//
// The HTTP probe uses this to extract a numeric value from a JSON
// response body. It lives in the shared config package so the same
// extraction + coercion semantics are available wherever a JSON path
// needs evaluating.

import { JSONPath } from "jsonpath-plus";

export type ExtractError =
  | "json_parse_failed"
  | "json_path_no_match"
  | "json_path_multi_match"
  | "json_path_non_numeric"
  | "json_path_unsupported_type"
  | "json_path_invalid"
  | "json_path_too_complex";

export interface ExtractResult {
  ok: true;
  value: number;
}
export interface ExtractFailure {
  ok: false;
  reason: ExtractError;
  detail?: string;
}

/**
 * Bounds for one evaluation where the expression and the JSON both come from
 * a tenant but the work runs on Observer's own processes (the hosted-check
 * prober, the console's extraction tester). Without options an evaluation is
 * unbounded, as it always was on an agent.
 */
export interface ExtractOptions {
  /**
   * Work budget: each path-trace or filter step costs 1 plus the length of
   * the path built so far (jsonpath-plus copies it at every step). Past it
   * the result is json_path_too_complex.
   */
  maxWork?: number;
  /** Wall-clock cap in milliseconds, checked while the evaluation runs. */
  maxMs?: number;
  /** false refuses filter and script expressions; default is jsonpath-plus's "safe". */
  eval?: "safe" | false;
}

/** Budget used by the prober and the console tester: about a second at most. */
export const JSON_PATH_SAFE_WORK = 10_000_000;
export const JSON_PATH_SAFE_MS = 1_000;

class JsonPathBudgetError extends Error {}

type TraceHooks = { _trace?: (...a: unknown[]) => unknown; _eval?: (...a: unknown[]) => unknown };

function evaluateBounded(json: unknown, path: string, opts: ExtractOptions): unknown[] {
  const evalMode = opts.eval === false ? false : "safe";
  if (opts.maxWork === undefined && opts.maxMs === undefined) {
    return JSONPath({ path, json: json as object, wrap: true, eval: evalMode }) as unknown[];
  }
  const maxWork = opts.maxWork ?? Infinity;
  const deadline = opts.maxMs === undefined ? Infinity : performance.now() + opts.maxMs;
  // jsonpath-plus has no budget of its own. Every step of an evaluation goes
  // through the instance's _trace (and _eval for filters), so count there.
  const jp = JSONPath({ path, json: json as object, wrap: true, eval: evalMode, autostart: false }) as unknown as TraceHooks & {
    evaluate: (p: string, j: unknown) => unknown;
  };
  const trace = jp._trace;
  const evalFn = jp._eval;
  if (typeof trace !== "function" || typeof evalFn !== "function") {
    // A jsonpath-plus without these hooks cannot be bounded: refuse.
    throw new JsonPathBudgetError("jsonpath engine cannot be bounded");
  }
  let work = 0;
  let calls = 0;
  const charge = (pathArg: unknown) => {
    work += 1 + (Array.isArray(pathArg) ? pathArg.length : 0);
    if (work > maxWork) throw new JsonPathBudgetError("work budget");
    if ((++calls & 255) === 0 && performance.now() > deadline) throw new JsonPathBudgetError("time budget");
  };
  jp._trace = function (this: unknown, ...a: unknown[]) {
    charge(a[2]);
    return trace.apply(this, a);
  };
  jp._eval = function (this: unknown, ...a: unknown[]) {
    charge(a[3]);
    return evalFn.apply(this, a);
  };
  return jp.evaluate(path, json) as unknown[];
}

/**
 * Apply a JSONPath expression to a parsed JSON value and coerce the
 * single result to a number. Booleans → 0 / 1. Strings that parse
 * as finite numbers are accepted; everything else fails.
 */
export function extractByJsonPath(json: unknown, path: string, opts: ExtractOptions = {}): ExtractResult | ExtractFailure {
  let matches: unknown[];
  try {
    matches = evaluateBounded(json, path, opts);
  } catch (e) {
    if (e instanceof JsonPathBudgetError) {
      return { ok: false, reason: "json_path_too_complex", detail: "the path needs too much work on this response" };
    }
    return { ok: false, reason: "json_path_invalid", detail: (e as Error).message };
  }
  if (!Array.isArray(matches) || matches.length === 0) {
    return { ok: false, reason: "json_path_no_match" };
  }
  if (matches.length > 1) {
    return { ok: false, reason: "json_path_multi_match", detail: `matched ${matches.length} values` };
  }
  const raw = matches[0];
  return coerceNumeric(raw);
}

/**
 * Parse a response body string as JSON, apply the path, return the
 * extracted numeric value. Combines the two steps so callers don't
 * have to thread the parse error through two return shapes.
 */
export function parseAndExtract(body: string, path: string, opts: ExtractOptions = {}): ExtractResult | ExtractFailure {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, reason: "json_parse_failed" };
  }
  return extractByJsonPath(json, path, opts);
}

function coerceNumeric(raw: unknown): ExtractResult | ExtractFailure {
  if (raw === null || raw === undefined) {
    return { ok: false, reason: "json_path_unsupported_type", detail: String(raw) };
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      return { ok: false, reason: "json_path_non_numeric", detail: "non-finite number" };
    }
    return { ok: true, value: raw };
  }
  if (typeof raw === "boolean") {
    return { ok: true, value: raw ? 1 : 0 };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return { ok: false, reason: "json_path_non_numeric", detail: "empty string" };
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return { ok: true, value: parsed };
    }
    return { ok: false, reason: "json_path_non_numeric", detail: `string "${trimmed.slice(0, 32)}"` };
  }
  return { ok: false, reason: "json_path_unsupported_type", detail: Array.isArray(raw) ? "array" : typeof raw };
}
