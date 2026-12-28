// The one procedure for anything that can fail for a while: a call to another
// service, a message on a queue, a job. It answers three questions, and
// nothing else in the code base answers them on its own:
//
//   how long may one try take?      withLimit
//   is it worth trying again?       isTemporary
//   when, and when do we give up?   whatNext (waitBefore, triesIn)
//
// `attempt` puts the three together for work that is tried again on the spot.
// A queue worker, which has to let go of the message between tries, asks
// `whatNext` and puts the message back for that long.

/** How a kind of work is tried. `tries` or `forMs` says when to give up. */
export interface RetryPolicy {
  /** The time one try may take. */
  limitMs: number;
  /** The wait after the first failure; it doubles after each one. */
  waitMs: number;
  /** The longest wait. */
  maxWaitMs: number;
  /** Tries in all, the first one included. */
  tries?: number;
  /** Or: keep trying for about this long. */
  forMs?: number;
}

/** What is known about a failure. */
export interface Failure {
  /** The HTTP status, or null when no answer came. */
  status?: number | null;
  /** Said by whoever made the call; wins over the status. */
  retryable?: boolean;
  /** The other side asked for this much patience (Retry-After). */
  retryAfterMs?: number | null;
}

/** Raised when a try takes longer than its limit. */
export class TimeLimitError extends Error {
  readonly code = "ETIMEDOUT";
  constructor(readonly what: string, readonly limitMs: number) {
    super(`${what} did not finish within ${limitMs} ms`);
    this.name = "TimeoutError";
  }
}

/** The error means "took too long" (ours, or a fetch that was cut off). */
export function isTimeLimit(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name;
  return e instanceof TimeLimitError || name === "TimeoutError" || name === "AbortError";
}

/**
 * Worth trying again: no answer, "too many requests", "too slow", or a fault
 * on the other side. Any other 4xx is an answer, and asking again gets the same.
 */
export function isTemporary(f: Failure): boolean {
  if (typeof f.retryable === "boolean") return f.retryable;
  const s = f.status;
  return s == null || s === 0 || s === 408 || s === 425 || s === 429 || s >= 500;
}

/** The same question for something thrown: its `retryable`, or its HTTP status. */
export function failureOf(e: unknown): Failure {
  const x = (e ?? {}) as { retryable?: unknown; status?: unknown; statusCode?: unknown; $metadata?: { httpStatusCode?: unknown }; retryAfterMs?: unknown };
  const status = Number(x.status ?? x.statusCode ?? x.$metadata?.httpStatusCode);
  return {
    ...(typeof x.retryable === "boolean" ? { retryable: x.retryable } : {}),
    status: Number.isFinite(status) && status > 0 ? status : null,
    retryAfterMs: typeof x.retryAfterMs === "number" ? x.retryAfterMs : null,
  };
}

/** Retry-After (seconds or a date) as milliseconds, or null. */
export function retryAfter(header: string | null | undefined, nowMs = Date.now()): number | null {
  const v = header?.trim();
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - nowMs) : null;
}

/** The longest a Retry-After is honoured: a queued message must come back some day. */
const MOST_PATIENCE_MS = 60 * 60_000;

/** The wait after the `failed`-th failure in a row (1-based). */
export function waitBefore(p: Pick<RetryPolicy, "waitMs" | "maxWaitMs">, failed: number, retryAfterMs?: number | null): number {
  const n = Number.isFinite(failed) && failed > 1 ? Math.min(Math.floor(failed), 60) : 1;
  return Math.max(Math.min(p.waitMs * 2 ** (n - 1), p.maxWaitMs), Math.min(retryAfterMs ?? 0, MOST_PATIENCE_MS));
}

/** How many tries the policy allows, the first one included. */
export function triesIn(p: RetryPolicy): number {
  if (p.tries != null) return Math.max(1, p.tries);
  if (p.forMs == null) return 1;
  let tries = 1;
  for (let spent = 0; spent + waitBefore(p, tries) <= p.forMs && tries < 10_000; tries++) spent += waitBefore(p, tries);
  return tries;
}

export type Next =
  | { again: true; inMs: number; inSeconds: number; why?: undefined }
  | { again: false; inMs?: undefined; inSeconds?: undefined; why: "refused" | "gave_up" };

/**
 * What to do after a failed try. `failed` counts the failures so far, this one
 * included; a queue that cannot count them passes the message's age instead.
 */
export function whatNext(p: RetryPolicy, at: { failed: number } | { ageMs: number }, f: Failure = {}): Next {
  if (!isTemporary(f)) return { again: false, why: "refused" };
  let failed = "failed" in at ? at.failed : 1;
  if ("ageMs" in at) for (let spent = 0; (spent += waitBefore(p, failed)) <= at.ageMs && failed < triesIn(p); ) failed++;
  if (failed >= triesIn(p)) return { again: false, why: "gave_up" };
  const inMs = waitBefore(p, failed, f.retryAfterMs);
  return { again: true, inMs, inSeconds: Math.max(1, Math.ceil(inMs / 1000)) };
}

export interface LimitOptions {
  /** Named in the error. */
  what?: string;
  /** Raised instead of the usual TimeLimitError. */
  error?: Error;
  /** Ends the try early, with this signal's reason. */
  signal?: AbortSignal | null;
  /** Keep the limit running after the promise settles, for a response whose body is still to be read. */
  untilRead?: boolean;
}

/** A running limit, for a function that is one long body: hand on the signal, and call `done` at its end. */
export function startLimit(limitMs: number, what = "The call"): { signal: AbortSignal; done: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new TimeLimitError(what, limitMs)), limitMs);
  return { signal: ac.signal, done: () => clearTimeout(timer) };
}

/**
 * Run `work` for at most `limitMs`. Its signal ends whatever it started; work
 * that ignores the signal is left behind, and its late failure goes unheard.
 */
export function withLimit<T>(limitMs: number, work: (signal: AbortSignal) => Promise<T> | T, opts: LimitOptions = {}): Promise<T> {
  const { what = "The call", signal: outer, untilRead = false, error = new TimeLimitError(what, limitMs) } = opts;
  const ac = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const stop = (reason: unknown) => {
      done();
      ac.abort(reason);
      reject(reason);
    };
    const timer = setTimeout(() => stop(error), limitMs);
    const onOuter = () => stop(outer?.reason);
    const done = () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuter);
    };
    if (outer?.aborted) return onOuter();
    outer?.addEventListener("abort", onOuter, { once: true });
    if (untilRead) (timer as { unref?: () => void }).unref?.();
    Promise.resolve()
      .then(() => work(ac.signal))
      .then(
        (v) => {
          if (!untilRead) done();
          resolve(v);
        },
        (e) => {
          done();
          reject(e);
        },
      );
  });
}

/** One try with this limit: for a call someone waits for, or one a later run repeats anyway. */
export const once = (limitMs: number): RetryPolicy => ({ limitMs, waitMs: 0, maxWaitMs: 0, tries: 1 });

/** `work`'s answer, or `late` when it takes longer than `limitMs`. A failure is still thrown. */
export function within<T, L>(limitMs: number, work: Promise<T> | ((signal: AbortSignal) => Promise<T>), late: L): Promise<T | L> {
  const timedOut = new TimeLimitError("The work", limitMs);
  return withLimit(limitMs, typeof work === "function" ? work : () => work, { error: timedOut }).catch((e) => {
    if (e === timedOut) return late;
    throw e;
  });
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface AttemptOptions<T> extends LimitOptions {
  /** For work that answers with a failure instead of throwing: null when the answer is good. */
  failed?: (answer: T) => Failure | null;
  /** The longest the other side may ask us to wait (Retry-After); a longer wait ends the attempt. Default: maxWaitMs. */
  patienceMs?: number;
  /** Told about each failure that is tried again. */
  onRetry?: (failure: Failure, error: unknown, inMs: number) => void;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Do `work`, each try within the policy's limit, and again for as long as the
 * policy says while it fails for a passing reason. The last answer or error is
 * the caller's.
 */
export async function attempt<T>(p: RetryPolicy, work: (signal: AbortSignal, nth: number) => Promise<T> | T, opts: AttemptOptions<T> = {}): Promise<T> {
  for (let nth = 1; ; nth++) {
    let answer: { value: T } | null = null;
    let error: unknown;
    let failure: Failure | null;
    try {
      answer = { value: await withLimit(p.limitMs, (signal) => work(signal, nth), opts) };
      failure = opts.failed?.(answer.value) ?? null;
      if (!failure) return answer.value;
    } catch (e) {
      error = e;
      failure = failureOf(e);
    }
    const next = whatNext(p, { failed: nth }, failure);
    const tooLong = (failure.retryAfterMs ?? 0) > (opts.patienceMs ?? p.maxWaitMs);
    if (!next.again || tooLong || opts.signal?.aborted) {
      if (answer) return answer.value;
      throw error;
    }
    opts.onRetry?.(failure, error, next.inMs);
    await (opts.sleep ?? sleep)(next.inMs);
  }
}
