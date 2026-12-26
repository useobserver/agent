// Repeating jobs for metric checks and forced pushes, spread over time.
//
// The definitions arrive as one list, so every job is created in the same
// instant. A plain setInterval per job would then fire all jobs that share an
// interval together, on every round: a spike on the monitored targets and a
// burst in the push queue. Instead each job gets its own random place in the
// interval, once, and keeps it:
//
//   created ── first run ──── second run ──── + interval ──── + interval ──▶
//              0.5 to 8 s     at most one
//              (immediate)    interval later
//
// The place is random, the pace is not: two runs are never further apart than
// the interval. The cloud reads a longer gap between forced pushes as a silent
// agent, so never add a random delay to each run instead.

export interface SchedulerHandle {
  stop(): void;
}

export interface ScheduleOptions {
  /** Run once within seconds instead of waiting for the job's place in the interval. */
  immediate?: boolean;
  /** Told about a rejected run. The schedule goes on either way. */
  onError?: (error: unknown) => void;
}

const FALLBACK_INTERVAL_MS = 60_000;
export const FIRST_RUN_MIN_MS = 500;
export const FIRST_RUN_MAX_MS = 8_000;

// Input validation: Math.max propagates NaN, and setInterval(fn, NaN) clamps
// to ~1ms: a null/garbage interval from a cloud regression would otherwise
// hot-loop the probe thousands of times per second.
function intervalMs(minutes: number): number {
  const m = Number(minutes);
  return Number.isFinite(m) && m > 0 ? Math.max(1_000, Math.floor(m * 60_000)) : FALLBACK_INTERVAL_MS;
}

export function scheduleEvery(minutes: number, fn: () => Promise<void>, opts: ScheduleOptions = {}): SchedulerHandle {
  const ms = intervalMs(minutes);
  const run = (): void => {
    fn().catch((e) => opts.onError?.(e));
  };

  let first: ReturnType<typeof setTimeout> | null = null;
  let repeat: ReturnType<typeof setInterval> | null = null;

  // Without an immediate first run, a job rebuilt more often than its interval
  // would never fire (the pre-2026-07 frozen-status bug).
  let firstDelay = 0;
  if (opts.immediate) {
    firstDelay = FIRST_RUN_MIN_MS + Math.random() * (FIRST_RUN_MAX_MS - FIRST_RUN_MIN_MS);
    first = setTimeout(run, firstDelay);
  }
  const start = setTimeout(
    () => {
      repeat = setInterval(run, ms);
      run();
    },
    firstDelay + Math.random() * ms,
  );

  return {
    stop: () => {
      if (first) clearTimeout(first);
      clearTimeout(start);
      if (repeat) clearInterval(repeat);
    },
  };
}
