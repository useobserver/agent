// OTLP Source class (push-mode) integration with
// the singleton receiver. Verifies init→read→dispose around live
// receiver state.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import sources from "../src/sources/index.ts";
import otlpSource from "../src/sources/otlp.ts";
import type { MetricDefinition } from "../src/types.ts";
import {
  configureOtlpReceiverFromEnv,
  resetOtlpReceiverForTests,
  startOtlpReceiverOnce,
  getOtlpReceiver,
} from "../src/sources/otlp/receiver.ts";

function sampleGauge(value: number, attrs: Record<string, string> = {}, name = "queue.depth", ts = Date.now()) {
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: Object.entries(attrs).map(([k, v]) => ({ key: k, value: { stringValue: v } })),
        },
        scopeMetrics: [
          {
            scope: { attributes: [] },
            metrics: [
              {
                name,
                gauge: {
                  dataPoints: [
                    {
                      attributes: [],
                      timeUnixNano: String(BigInt(ts) * 1_000_000n),
                      asDouble: value,
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

let receiverAddr: string;

beforeEach(async () => {
  resetOtlpReceiverForTests();
  // configureOtlpReceiverFromEnv reads OBSERVER_OTLP_LISTEN_ADDR; set
  // it to an ephemeral port on loopback so each test gets a fresh
  // receiver.
  process.env.OBSERVER_OTLP_LISTEN_ADDR = "127.0.0.1:0";
  delete process.env.OBSERVER_OTLP_BEARER_TOKEN;
  delete process.env.OBSERVER_OTLP_DISABLE;
  configureOtlpReceiverFromEnv();
  await startOtlpReceiverOnce();
  const r = getOtlpReceiver();
  if (!r) throw new Error("receiver did not start");
  const a = r.stats().listen_addr;
  if (!a) throw new Error("receiver has no listen address");
  receiverAddr = a;
});

afterEach(() => {
  resetOtlpReceiverForTests();
});

describe("OTLP source class lifecycle", () => {
  it("validateConfig rejects unknown keys (strict)", () => {
    const err = otlpSource.validateConfig({
      metric_name: "queue.depth",
      aggregation: "latest",
      staleness_ms: 60_000,
      not_a_real_key: "x",
    });
    expect(err).not.toBeNull();
  });

  it("init() returns an instance whose read() surfaces no_data when no samples", async () => {
    const inst = await otlpSource.init({
      metric_name: "never.seen",
      aggregation: "latest",
      staleness_ms: 60_000,
    });
    const r = await inst.read();
    expect(r.status_hint).toBe("no_data");
    expect(r.reason).toBe("otlp_no_samples");
    await inst.dispose();
  });

  it("init() reads the most recent matching sample after ingest", async () => {
    const inst = await otlpSource.init({
      metric_name: "queue.depth",
      aggregation: "latest",
      staleness_ms: 60_000,
    });
    await fetch(`http://${receiverAddr}/v1/metrics`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sampleGauge(123)),
    });
    const r = await inst.read();
    expect(r.value).toBe(123);
    expect(r.status_hint).toBeUndefined();
    await inst.dispose();
  });

  it("dates a value by the reading and keeps the data point's own time beside it", async () => {
    const pointAt = Date.now() - 50_000;
    const inst = await otlpSource.init({ metric_name: "queue.depth", aggregation: "latest", staleness_ms: 60_000 });
    await fetch(`http://${receiverAddr}/v1/metrics`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sampleGauge(7, {}, "queue.depth", pointAt)),
    });
    const before = Date.now();
    const r = await inst.read();
    expect(r.value).toBe(7);
    expect(Date.parse(r.timestamp)).toBeGreaterThanOrEqual(before);
    expect(r.metadata?.data_point_at).toBe(new Date(pointAt).toISOString());
    await inst.dispose();
  });

  it("filters by attribute_filters", async () => {
    const inst = await otlpSource.init({
      metric_name: "queue.depth",
      attribute_filters: { "service.name": "checkout" },
      aggregation: "latest",
      staleness_ms: 60_000,
    });
    await fetch(`http://${receiverAddr}/v1/metrics`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sampleGauge(5, { "service.name": "billing" })),
    });
    await fetch(`http://${receiverAddr}/v1/metrics`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sampleGauge(50, { "service.name": "checkout" })),
    });
    const r = await inst.read();
    expect(r.value).toBe(50);
    await inst.dispose();
  });

  it("surfaces otlp_stale once the latest sample is older than staleness_ms", async () => {
    const tenMinAgo = Date.now() - 10 * 60 * 1000;
    await fetch(`http://${receiverAddr}/v1/metrics`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sampleGauge(99, {}, "stale.metric", tenMinAgo)),
    });
    const inst = await otlpSource.init({
      metric_name: "stale.metric",
      aggregation: "latest",
      staleness_ms: 60_000, // 60s; sample is 10min old
    });
    const r = await inst.read();
    expect(r.status_hint).toBe("no_data");
    expect(r.reason).toBe("otlp_stale");
    await inst.dispose();
  });

  it("applies the default age limit to a stored config that has none", async () => {
    const tenMinAgo = Date.now() - 10 * 60 * 1000;
    await fetch(`http://${receiverAddr}/v1/metrics`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sampleGauge(99, {}, "stale.default", tenMinAgo)),
    });
    const def = { id: "otlp-defaults", source_type: "otlp", source_config: { metric_name: "stale.default" } };
    const r = await sources.execute(def as unknown as MetricDefinition, {});
    expect(r).toMatchObject({ value: null, status_hint: "no_data", reason: "otlp_stale" });
    await sources.disposeForMetric("otlp-defaults");
  });

  it("dispose unsubscribes — subsequent reads from a new sub see fresh data", async () => {
    const a = await otlpSource.init({
      metric_name: "queue.depth",
      aggregation: "latest",
      staleness_ms: 60_000,
    });
    await fetch(`http://${receiverAddr}/v1/metrics`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sampleGauge(7)),
    });
    expect((await a.read()).value).toBe(7);
    await a.dispose();

    // Subscriptions are independent. A new init reads from the same
    // shared receiver buffer, which still has the latest sample.
    const b = await otlpSource.init({
      metric_name: "queue.depth",
      aggregation: "latest",
      staleness_ms: 60_000,
    });
    expect((await b.read()).value).toBe(7);
    await b.dispose();
  });

  it("returns otlp_receiver_disabled when OBSERVER_OTLP_DISABLE=true", async () => {
    resetOtlpReceiverForTests();
    process.env.OBSERVER_OTLP_DISABLE = "true";
    const inst = await otlpSource.init({
      metric_name: "x",
      aggregation: "latest",
      staleness_ms: 60_000,
    });
    const r = await inst.read();
    expect(r.status_hint).toBe("no_data");
    expect(r.reason).toBe("otlp_receiver_disabled");
    await inst.dispose();
    delete process.env.OBSERVER_OTLP_DISABLE;
  });
});

describe("OTLP source right after the agent started", () => {
  function counts(count: number, at: number) {
    return {
      resourceMetrics: [
        {
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "http.requests",
                  histogram: {
                    aggregationTemporality: 2, // cumulative
                    dataPoints: [
                      {
                        startTimeUnixNano: "1000000000",
                        timeUnixNano: String(BigInt(at) * 1_000_000n),
                        count: String(count),
                        sum: count,
                        bucketCounts: [String(count), "0"],
                        explicitBounds: [1],
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    };
  }

  async function restart(warmUpMs: number): Promise<(body: unknown) => Promise<Response>> {
    resetOtlpReceiverForTests(warmUpMs);
    await startOtlpReceiverOnce();
    const addr = getOtlpReceiver()!.stats().listen_addr;
    return (body) =>
      fetch(`http://${addr}/v1/metrics`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
  }

  it("waits for a service to send again before it says there is no data", async () => {
    const send = await restart(5_000);
    const inst = await otlpSource.init({ metric_name: "queue.depth", aggregation: "latest", staleness_ms: 60_000 });
    const reading = inst.read();
    await Bun.sleep(50);
    await send(sampleGauge(12));
    expect((await reading).value).toBe(12);
    await inst.dispose();
  });

  it("does not take the lifetime count of a service for its last minute", async () => {
    const send = await restart(5_000);
    const inst = await otlpSource.init({ metric_name: "http.requests", aggregation: "count", staleness_ms: 60_000 });
    const at = Date.now();
    await send(counts(1_000_000, at - 1_000));
    const reading = inst.read();
    await Bun.sleep(50);
    await send(counts(1_000_040, at));
    expect((await reading).value).toBe(40);
    await inst.dispose();
  });

  it("says no data once the wait is over", async () => {
    await restart(300);
    const inst = await otlpSource.init({ metric_name: "never.seen", aggregation: "latest", staleness_ms: 60_000 });
    expect((await inst.read()).reason).toBe("otlp_no_samples");
    await inst.dispose();
  });

  it("ignores a cumulative point that was sent twice", async () => {
    const send = await restart(0);
    const inst = await otlpSource.init({ metric_name: "http.requests", aggregation: "count", staleness_ms: 60_000 });
    const at = Date.now();
    await send(counts(100, at - 1_000));
    await send(counts(140, at));
    await send(counts(140, at)); // the exporter tried again: its first try had arrived
    expect((await inst.read()).value).toBe(40);
    await inst.dispose();
  });
});
