import { describe, expect, test } from "bun:test";
import { createCheckRun, type CheckJobDeps } from "../src/check-job.ts";
import type { MetricDefinition, MetricSamplePayload, ProbeResult } from "../src/types.ts";

const definition = {
  id: "m1",
  interval: 1,
  interval_agent_push: 10,
  healthy_operation: "under",
  healthy_value: 10,
  unhealthy_operation: "over",
  unhealthy_value: 20,
} as MetricDefinition;
const reading = (value: number | null, more: object = {}): ProbeResult => ({ value, timestamp: "2026-12-28T10:00:00.000Z", ...more }) as ProbeResult;

function setup(read: () => Promise<ProbeResult>, more: Partial<CheckJobDeps> = {}) {
  const sent: MetricSamplePayload[] = [];
  const seen: string[] = [];
  const errors: string[] = [];
  const check = createCheckRun(definition, {
    read,
    send: (s) => void sent.push(s),
    onResult: (ev) => void seen.push(ev.status),
    onError: (what) => void errors.push(what),
    reasonFor: () => "AgentInternal",
    ...more,
  });
  return { check, sent, seen, errors, statuses: () => sent.map((s) => s.status) };
}

describe("one check at work", () => {
  test("a poll sends a change, a push sends always", async () => {
    let value = 5;
    const { check, seen, statuses } = setup(async () => reading(value));
    await check.poll();
    await check.poll();
    value = 30;
    await check.poll();
    await check.push();
    expect(statuses()).toEqual(["healthy", "unhealthy", "unhealthy"]);
    expect(seen).toHaveLength(4); // every run counts, sent or not
  });

  test("no data goes out as 0 with its reason, also when the source threw", async () => {
    const a = setup(async () => reading(null, { status_hint: "no_data", reason: "ECONNREFUSED" }));
    await a.check.poll();
    expect(a.sent).toEqual([{ metric_id: "m1", value: 0, timestamp: "2026-12-28T10:00:00.000Z", status: "no_data", reason: "ECONNREFUSED" }]);
    const b = setup(async () => {
      throw new Error("bug");
    });
    await b.check.push();
    expect(b.errors).toEqual(["run"]);
    expect(b.sent[0]).toMatchObject({ value: 0, status: "no_data", reason: "AgentInternal" });
  });

  test("runs one at a time: a push that falls into a slow run waits for it", async () => {
    const answers: Array<(r: ProbeResult) => void> = [];
    const { check, statuses } = setup(() => new Promise((resolve) => answers.push(resolve)));
    const poll = check.poll();
    const push = check.push();
    expect(answers).toHaveLength(1);
    answers[0](reading(30));
    await Promise.all([poll, push]);
    expect(statuses()).toEqual(["unhealthy", "unhealthy"]);
    const next = check.poll();
    expect(answers).toHaveLength(2);
    answers[1](reading(5));
    await next;
    expect(statuses().at(-1)).toBe("healthy");
  });

  test("a retired check keeps quiet about the run still under way", async () => {
    let answer: (r: ProbeResult) => void = () => {};
    const { check, sent, seen } = setup(() => new Promise((resolve) => (answer = resolve)));
    const poll = check.poll();
    check.retire();
    answer(reading(30));
    await poll;
    expect([sent, seen]).toEqual([[], []]);
  });

  test("a status that could not be queued is sent by the next poll", async () => {
    let full = true;
    const sent: string[] = [];
    const { check, errors } = setup(async () => reading(5), {
      send: (s) => {
        if (full) throw new Error("disk full");
        sent.push(s.status);
      },
    });
    await check.poll();
    full = false;
    await check.poll();
    expect(errors).toEqual(["send"]);
    expect(sent).toEqual(["healthy"]);
  });
});
