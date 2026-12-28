// How the agent tries, waits and gives up when it talks to Observer. The rules
// themselves (@observer/retry) are shared with the cloud; this file names a
// policy for each kind of call. tests/retry-one-procedure.test.ts keeps every
// other file from growing its own.

import { failureOf, type RetryPolicy } from "@observer/retry";

export * from "@observer/retry";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

export const RETRY = {
  /** Unsent results and relayed pings: they wait on disk, so there is no giving up. */
  results: { limitMs: 30 * SECOND, waitMs: 2 * SECOND, maxWaitMs: 5 * MINUTE },
  /** The list of what to check. */
  definitions: { limitMs: 30 * SECOND, waitMs: 30 * SECOND, maxWaitMs: 5 * MINUTE },
  /** Work asked for in the console, such as a test of a check. */
  jobs: { limitMs: 30 * SECOND, waitMs: 10 * SECOND, maxWaitMs: MINUTE },
  /** A prober's results: they wait in memory. */
  proberResults: { limitMs: 20 * SECOND, waitMs: 2 * SECOND, maxWaitMs: MINUTE },
} satisfies Record<string, RetryPolicy>;

// The answers that mean "never, whatever you do": a malformed or too large
// batch, and the fence against a second agent with the same key. Everything
// else passes: a 401 or 403 while a key is replaced, a 404 from a proxy that
// has no route to Observer for a moment (the receiver itself never answers
// 404), and of course 429 and every 5xx.
const REFUSED = new Set([400, 409, 413, 422]);

/**
 * Observer refused these results for good: drop them, and don't send them again.
 * The same status from something in between (a proxy's own "bad request" page)
 * says nothing about the results.
 */
export function refusedForGood(error: unknown): boolean {
  const { status } = failureOf(error);
  return status != null && REFUSED.has(status) && (error as { foreign?: unknown }).foreign !== true;
}
