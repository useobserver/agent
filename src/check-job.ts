// One check at work: when it runs, and what of it is sent. A changed status is
// sent at once; without a change, the push interval sends the current one, which
// is also how the cloud sees that the agent is alive.

import { evaluate, type EvaluatedResult } from "./evaluator.ts";
import { scheduleEvery } from "./schedule.ts";
import type { MetricDefinition, MetricSamplePayload, ProbeResult } from "./types.ts";

export interface CheckJobDeps {
  /** Read the source once. May throw; that counts as no data. */
  read: () => Promise<ProbeResult>;
  /** Put a result into the queue. May throw (full disk). */
  send: (sample: MetricSamplePayload) => void;
  /** Told about every finished run, before anything is sent. */
  onResult?: (ev: EvaluatedResult, elapsedMs: number) => void;
  onRun?: () => void;
  onError?: (what: "run" | "send" | "schedule", error: unknown) => void;
  /** The reason code for a source that threw. */
  reasonFor: (error: unknown) => string;
}

export interface CheckJob {
  /** Stop, and keep quiet: a run still on its way must not report. */
  retire(): void;
}

const wire = (id: string, ev: EvaluatedResult): MetricSamplePayload => ({
  metric_id: id,
  value: ev.status === "no_data" ? 0 : (ev.value ?? 0),
  timestamp: ev.timestamp,
  status: ev.status,
  ...(ev.status === "no_data" ? { reason: ev.reason ?? "no_data" } : {}),
});

export function createCheckRun(definition: MetricDefinition, deps: CheckJobDeps) {
  // What was last queued.
  let lastStatus: string | null = null;
  // The definition changed or went away. A run that was under way then has the
  // old definition's verdict. It can land after the new job's first result, and
  // with the new job seeing no change of its own it would stand until the next
  // push.
  let retired = false;
  let running: Promise<EvaluatedResult> | null = null;

  async function run(): Promise<EvaluatedResult> {
    deps.onRun?.();
    const startedAt = Date.now();
    let ev: EvaluatedResult;
    try {
      ev = evaluate(definition, await deps.read());
    } catch (error) {
      if (!retired) deps.onError?.("run", error);
      const reason = deps.reasonFor(error);
      ev = { status: "no_data", value: null, timestamp: new Date().toISOString(), reason };
    }
    if (!retired) deps.onResult?.(ev, Date.now() - startedAt);
    return ev;
  }

  // One run at a time. A check that takes longer than its interval, or a push
  // that falls into a run, waits for the one under way: two at once could end
  // in the wrong order and leave the older verdict standing.
  const measure = (): Promise<EvaluatedResult> => (running ??= run().finally(() => (running = null)));

  function send(ev: EvaluatedResult): void {
    try {
      deps.send(wire(definition.id, ev));
      // Only once it is queued: a status that never got there must be sent again.
      lastStatus = ev.status;
    } catch (error) {
      deps.onError?.("send", error);
    }
  }

  return {
    async poll(): Promise<void> {
      const ev = await measure();
      if (!retired && ev.status !== lastStatus) send(ev);
    },
    // Must send on every round, value or not: the cloud reads a silent round as
    // a dead agent.
    async push(): Promise<void> {
      const ev = await measure();
      if (!retired) send(ev);
    },
    retire(): void {
      retired = true;
    },
  };
}

export function startCheck(definition: MetricDefinition, deps: CheckJobDeps): CheckJob {
  const check = createCheckRun(definition, deps);
  const onError = (e: unknown) => deps.onError?.("schedule", e);
  // The first run comes within seconds, so a new or changed check, and every
  // check after a restart, reports at once instead of an interval later.
  const jobs = [
    scheduleEvery(definition.interval, check.poll, { immediate: true, onError }),
    scheduleEvery(definition.interval_agent_push, check.push, { onError }),
  ];
  return {
    retire() {
      check.retire();
      for (const j of jobs) j.stop();
    },
  };
}
