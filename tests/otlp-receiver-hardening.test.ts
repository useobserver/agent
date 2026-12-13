import { afterEach, describe, expect, it } from "bun:test";
import { createOtlpReceiver } from "../src/sources/otlp/receiver.ts";
import { decodeOtlpHttpJson } from "../src/sources/otlp/decode.ts";

type Receiver = ReturnType<typeof createOtlpReceiver>;
let receiver: Receiver | null = null;
afterEach(async () => {
  await receiver?.stop();
  receiver = null;
});

async function start(): Promise<string> {
  receiver = createOtlpReceiver({ listenAddr: "127.0.0.1:0", bearerToken: null, maxBufferPoints: 1000 });
  await receiver.start();
  return receiver.stats().listen_addr!;
}

function body(timeNano: string, value: number, attrs: Array<{ key: string; value: { stringValue: string } }> = []) {
  return {
    resourceMetrics: [
      {
        resource: { attributes: attrs },
        scopeMetrics: [
          { metrics: [{ name: "m", gauge: { dataPoints: [{ timeUnixNano: timeNano, asDouble: value }] } }] },
        ],
      },
    ],
  };
}
const nowNano = () => String(BigInt(Date.now()) * 1_000_000n);

describe("OTLP receiver browser and malformed input", () => {
  it("refuses cross-origin and simple-content-type posts without a token", async () => {
    const addr = await start();
    const url = `http://${addr}/v1/metrics`;
    const payload = JSON.stringify(body(nowNano(), 1));
    const a = await fetch(url, { method: "POST", headers: { "content-type": "text/plain", origin: "https://evil.example" }, body: payload });
    expect(a.status).toBe(403);
    const b = await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: payload });
    expect(b.status).toBe(415);
    const ok = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
    expect(ok.status).toBe(200);
    expect(receiver!.stats().data_points_received).toBe(1);
  });

  it("accepts a request that reaches loopback under another Host name", async () => {
    const addr = await start();
    const res = await fetch(`http://${addr}/v1/metrics`, {
      method: "POST",
      headers: { "content-type": "application/json", host: "otel.internal:4318" },
      body: JSON.stringify(body(nowNano(), 1)),
    });
    expect(res.status).toBe(200);
  });

  it("answers 200 and skips wrong-typed fields", async () => {
    const addr = await start();
    for (const dp of [5, [null], "x"]) {
      const res = await fetch(`http://${addr}/v1/metrics`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name: "m", gauge: { dataPoints: dp } }] }] }] }),
      });
      expect(res.status).toBe(200);
    }
  });
});

describe("OTLP decode limits", () => {
  it("does not throw on wrong-typed fields", () => {
    for (const m of [
      { name: "m", gauge: { dataPoints: 5 } },
      { name: "m", gauge: { dataPoints: [null] } },
      { name: "m", histogram: { dataPoints: [{ count: 1, bucketCounts: "x", explicitBounds: 3 }] } },
    ]) {
      const r = decodeOtlpHttpJson(JSON.stringify({ resourceMetrics: [{ scopeMetrics: [{ metrics: [m] }] }] }));
      expect(r.ok).toBe(true);
    }
  });

  it("stamps a far-future or out-of-range point with the agent clock", () => {
    const year = String(BigInt(Date.now() + 365 * 86_400_000) * 1_000_000n);
    for (const t of [year, "9".repeat(40)]) {
      const r = decodeOtlpHttpJson(JSON.stringify(body(t, 1)));
      if (!r.ok) throw new Error("decode failed");
      expect(Math.abs(r.data_points[0]!.time_ms - Date.now())).toBeLessThan(5000);
    }
  });

  it("a future point does not freeze the stream", async () => {
    const addr = await start();
    const year = String(BigInt(Date.now() + 365 * 86_400_000) * 1_000_000n);
    for (const [t, v] of [[() => year, 1], [nowNano, 2]] as const) {
      await new Promise((r) => setTimeout(r, 5));
      await fetch(`http://${addr}/v1/metrics`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body(t(), v)) });
    }
    const sub = receiver!.subscribe({ metric_name: "m" });
    expect(sub.latest()?.value).toBe(2);
  });

  it("truncates oversized attributes", () => {
    const big = "x".repeat(1_000_000);
    const r = decodeOtlpHttpJson(JSON.stringify(body(nowNano(), 1, [{ key: "k", value: { stringValue: big } }])));
    if (!r.ok) throw new Error("decode failed");
    expect(r.data_points[0]!.attributes.k!.length).toBeLessThanOrEqual(1024);
  });
});
