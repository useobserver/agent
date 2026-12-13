import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { extractByJsonPath, isSimpleJsonPath, validateOutsideInConfig } from "@observer/probe-config";
import { proberHttp, type ProberDeps } from "../src/prober/sources";

// A hosted check's json_path runs synchronously on the shared prober, on a
// response the tenant serves. Its grammar is limited to plain paths, and the
// evaluation itself is bounded, so neither can block the prober.

const TEN_DESCENTS = "$" + "..*".repeat(10);
const nested = (depth: number) => "[".repeat(depth) + "1" + "]".repeat(depth);

describe("hosted check json_path grammar", () => {
  it.each([
    "$",
    "$.value",
    "value",
    "data.value",
    "$.data.items[0].value",
    "$['a key'].v",
    '$["a.b"]["c-d"]',
    "$.metrics.http_requests_total",
    "$.data['p/q'][12]",
  ])("accepts %s", (p) => {
    expect(isSimpleJsonPath(p)).toBe(true);
    expect(validateOutsideInConfig("http", { url: "https://example.com/health", json_path: p }).ok).toBe(true);
  });

  it.each([
    "$..value",
    "$..*..*",
    TEN_DESCENTS,
    "$.*",
    "$.items[*].v",
    "$['..']",
    "$['...']",
    "$[0,0,0]",
    "$.items[0:2]",
    "$.items[?(@.v>1)].v",
    "$.items[(@.length-1)]",
    "$.a^",
    "$.a~",
    "$['@timestamp']",
    "$.items[-1]",
    "$." + "a.".repeat(32) + "a",
    "$ .a",
    ".a",
  ])("refuses %s", (p) => {
    expect(isSimpleJsonPath(p)).toBe(false);
    const v = validateOutsideInConfig("http", { url: "https://example.com/health", json_path: p });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.code).toBe("json_path_not_allowed");
      expect(v.field).toBe("json_path");
    }
  });
});

describe("stored json_path", () => {
  const url = "https://example.com/health";
  it("a stored non-plain path still validates for handing out and running", () => {
    expect(validateOutsideInConfig("http", { url, json_path: "$..value" }, { stored: true }).ok).toBe(true);
    expect(validateOutsideInConfig("http", { url, json_path: "$.items[?(@.v>1)].v" }, { stored: true }).ok).toBe(true);
  });
  it("an unchanged path passes on edit, a new non-plain path does not", () => {
    expect(validateOutsideInConfig("http", { url, json_path: "$..value" }, { currentJsonPath: "$..value" }).ok).toBe(true);
    const v = validateOutsideInConfig("http", { url, json_path: "$..other" }, { currentJsonPath: "$..value" });
    expect(v.ok).toBe(false);
  });
});

describe("bounded JSONPath evaluation", () => {
  it("gives up with json_path_too_complex instead of running for minutes", () => {
    const started = performance.now();
    const r = extractByJsonPath(JSON.parse(nested(60)), TEN_DESCENTS, { maxWork: 1_000_000, maxMs: 1_000 });
    expect(r).toMatchObject({ ok: false, reason: "json_path_too_complex" });
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("the work budget charges for path depth, so deep nesting cannot stretch it", () => {
    const started = performance.now();
    const r = extractByJsonPath(JSON.parse(nested(1500)), "$..*..*..*", { maxWork: 10_000_000 });
    expect(r).toMatchObject({ ok: false, reason: "json_path_too_complex" });
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("the time cap stops an evaluation the work budget alone would allow", () => {
    const r = extractByJsonPath(JSON.parse(nested(60)), TEN_DESCENTS, { maxMs: 50 });
    expect(r).toMatchObject({ ok: false, reason: "json_path_too_complex" });
  });

  it("eval: false refuses filter expressions; without options they still run", () => {
    const json = { items: [{ v: 1 }, { v: 2 }] };
    expect(extractByJsonPath(json, "$.items[?(@.v>1)].v", { eval: false })).toMatchObject({ ok: false, reason: "json_path_invalid" });
    expect(extractByJsonPath(json, "$.items[?(@.v>1)].v")).toEqual({ ok: true, value: 2 });
  });

  it("a normal path is unaffected by the budget", () => {
    expect(extractByJsonPath({ data: { items: [{ value: 7 }] } }, "$.data.items[0].value", { maxWork: 100, maxMs: 1_000, eval: false })).toEqual({
      ok: true,
      value: 7,
    });
  });

  it("returns on its own in a child process (a hang is killed by the timeout)", () => {
    const script = `
      import { parseAndExtract } from "@observer/probe-config";
      const body = "[".repeat(60) + "1" + "]".repeat(60);
      const r = parseAndExtract(body, ${JSON.stringify(TEN_DESCENTS)}, { maxWork: 10_000_000, maxMs: 1_000 });
      console.log(JSON.stringify(r));
    `;
    const child = spawnSync(process.execPath, ["-e", script], { cwd: import.meta.dir, timeout: 10_000, encoding: "utf8" });
    expect(child.signal).toBeNull();
    expect(JSON.parse(child.stdout.trim())).toMatchObject({ ok: false, reason: "json_path_too_complex" });
  });
});

describe("proberHttp json_path", () => {
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/nested") return void res.writeHead(200, { "content-type": "application/json" }).end(nested(60));
      if (req.url === "/ok") return void res.writeHead(200, { "content-type": "application/json" }).end('{"data":{"items":[{"value":7}]}}');
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as net.AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
  });
  const deps = (): ProberDeps => ({
    resolve: async () => ({ v4: ["93.184.216.34"], v6: [] }),
    dnsServers: ["1.1.1.1"],
    icmpEnabled: true,
    userAgent: "ObserverProber/test",
    dialTarget: () => ({ ip: "127.0.0.1", family: 4, port }),
  });

  it("bounds a stored recursive-descent path instead of refusing it", async () => {
    const started = performance.now();
    const r = await proberHttp({ url: "http://public.example.com/nested", json_path: TEN_DESCENTS, timeout_ms: 3000 } as never, deps());
    expect(r).toMatchObject({ status_hint: "no_data", reason: "json_path_too_complex" });
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("still evaluates a stored wildcard path that is cheap", async () => {
    const r = await proberHttp({ url: "http://public.example.com/ok", json_path: "$.data.items[*].value", timeout_ms: 3000 } as never, deps());
    expect(r.value).toBe(7);
  });

  it("still extracts a plain path", async () => {
    const r = await proberHttp({ url: "http://public.example.com/ok", json_path: "$.data.items[0].value", timeout_ms: 3000 } as never, deps());
    expect(r.value).toBe(7);
    expect(r.status_hint).toBeUndefined();
  });
});
