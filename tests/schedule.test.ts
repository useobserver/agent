// When metric checks and forced pushes run (src/schedule.ts): spread over the
// interval, and never further apart than the interval.
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { FIRST_RUN_MAX_MS, FIRST_RUN_MIN_MS, scheduleEvery, type SchedulerHandle } from "../src/schedule";

const MINUTE = 60_000;
const START = Date.parse("2026-01-01T00:00:00Z");

let handles: SchedulerHandle[] = [];
beforeEach(() => {
  jest.useFakeTimers({ now: START });
});
afterEach(() => {
  for (const h of handles) h.stop();
  handles = [];
  jest.useRealTimers();
});

/** Schedules `count` jobs at once, as one definitions fetch does; returns each job's run times in ms. */
function jobs(count: number, minutes: number, opts?: { immediate?: boolean }): number[][] {
  return Array.from({ length: count }, () => {
    const times: number[] = [];
    handles.push(
      scheduleEvery(
        minutes,
        async () => {
          times.push(Date.now() - START);
        },
        opts,
      ),
    );
    return times;
  });
}

const gaps = (times: number[]) => times.slice(1).map((t, i) => t - times[i]);

/** The most runs that share one second, in the given window. */
function busiestSecond(all: number[][], from: number, to: number): number {
  const perSecond = new Map<number, number>();
  for (const t of all.flat()) {
    if (t < from || t >= to) continue;
    const s = Math.floor(t / 1_000);
    perSecond.set(s, (perSecond.get(s) ?? 0) + 1);
  }
  return Math.max(0, ...perSecond.values());
}

describe("scheduleEvery", () => {
  it("spreads jobs that share an interval, on every round", () => {
    const all = jobs(300, 1, { immediate: true });
    jest.advanceTimersByTime(10 * MINUTE);
    for (let round = 1; round < 10; round++) {
      const from = round * MINUTE;
      // 300 jobs over 60 seconds is 5 a second; all in one second is the bug.
      expect(busiestSecond(all, from, from + MINUTE), `round ${round}`).toBeLessThan(30);
    }
  });

  it("spreads forced pushes from the first round on", () => {
    const all = jobs(300, 15);
    jest.advanceTimersByTime(45 * MINUTE);
    expect(busiestSecond(all, 0, 45 * MINUTE)).toBeLessThan(15);
    for (const times of all) expect(times).toHaveLength(3);
  });

  it("never leaves more than one interval between runs", () => {
    for (const all of [jobs(200, 5, { immediate: true }), jobs(200, 5)]) {
      jest.advanceTimersByTime(60 * MINUTE);
      for (const times of all) {
        expect(Math.max(...gaps(times))).toBeLessThanOrEqual(5 * MINUTE);
        // Its place in the interval is random once, then fixed.
        expect(new Set(gaps(times).slice(1))).toEqual(new Set([5 * MINUTE]));
      }
    }
  });

  it("runs an immediate job within seconds", () => {
    const all = jobs(200, 60, { immediate: true });
    jest.advanceTimersByTime(FIRST_RUN_MAX_MS);
    for (const [first] of all) {
      expect(first).toBeGreaterThanOrEqual(FIRST_RUN_MIN_MS);
      expect(first).toBeLessThanOrEqual(FIRST_RUN_MAX_MS);
    }
  });

  it("falls back to one minute for an interval that is not a positive number", () => {
    for (const bad of [Number.NaN, 0, -5, null, undefined, "x"]) {
      const [times] = jobs(1, bad as number);
      jest.advanceTimersByTime(10 * MINUTE);
      expect(times, String(bad)).toHaveLength(10);
    }
  });

  it("stops at any point: before the first run, between the first two, and later", () => {
    for (const stopAfter of [0, FIRST_RUN_MAX_MS, 12 * MINUTE]) {
      const [times] = jobs(1, 5, { immediate: true });
      jest.advanceTimersByTime(stopAfter);
      handles.at(-1)!.stop();
      const before = times.length;
      jest.advanceTimersByTime(60 * MINUTE);
      expect(times, `stopped after ${stopAfter} ms`).toHaveLength(before);
    }
  });

  it("keeps going after a run that fails, and reports it", async () => {
    const errors: unknown[] = [];
    let runs = 0;
    handles.push(
      scheduleEvery(
        1,
        async () => {
          runs++;
          throw new Error("boom");
        },
        { onError: (e) => errors.push(e) },
      ),
    );
    jest.advanceTimersByTime(3 * MINUTE);
    await Promise.resolve();
    await Promise.resolve();
    expect(runs).toBe(3);
    expect(errors).toHaveLength(3);
  });
});
