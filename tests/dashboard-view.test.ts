import { describe, expect, test } from "bun:test";
import { AGENT_ENV, AGENT_SOURCE_TYPES } from "@observer/protocol";
import { DASHBOARD_PAGE } from "../src/dashboard-page.ts";
import { addRun, describeReason, describeSettings, describeTarget, noticesFor, RECENT_RUNS, type NoticeInput } from "../src/dashboard-view.ts";
import type { SourceType } from "@observer/protocol";

describe("what a check looks at", () => {
  const cases: Array<[SourceType, Record<string, unknown>, string]> = [
    ["http", { url: "https://user:pw@shop.example/health?token=abc", headers: { authorization: "abc" } }, "https://shop.example/health"],
    ["mtls_http", { url: "https://api.example/" }, "https://api.example/"],
    ["websocket", { url: "wss://ws.example/live?key=abc" }, "wss://ws.example/live"],
    ["tcp", { host: "db.internal", port: 5432 }, "db.internal:5432"],
    ["tls_cert", { host: "shop.example" }, "shop.example:443"],
    ["dns", { domain: "shop.example", record_type: "MX" }, "MX shop.example"],
    ["domain_expiry", { domain: "shop.example" }, "shop.example"],
    ["icmp", { host: "10.0.0.1" }, "10.0.0.1"],
    ["grpc", { host: "api.internal", port: 50051, service: "orders" }, "api.internal:50051 orders"],
    ["database", { kind: "postgres", connection_string_ref: "OBSERVER_DB", query: "select 1" }, "postgres OBSERVER_DB"],
    ["prometheus", { query: "up{job='x'}" }, "up{job='x'}"],
    ["loki", { base_url: "http://u:p@loki:3100", query: "rate({app='x'}[5m])" }, "rate({app='x'}[5m])"],
    ["elasticsearch", { base_url: "http://u:p@es:9200", index: "logs-*" }, "http://es:9200/ logs-*"],
    ["cloudwatch", { namespace: "AWS/RDS", metric_name: "CPUUtilization", region: "eu-west-1" }, "AWS/RDS CPUUtilization eu-west-1"],
    ["azure_monitor", { resource_id: "/subscriptions/1/vm/web-1", metric_name: "Percentage CPU" }, "Percentage CPU web-1"],
    ["datadog", { query: "avg:system.cpu.user{*}" }, "avg:system.cpu.user{*}"],
    ["gcp_monitoring", { query: "fetch gce_instance" }, "fetch gce_instance"],
    ["otlp", { metric_name: "http.server.duration" }, "http.server.duration"],
    ["custom", { probe_name: "queue-age", probe_config: { password: "abc" } }, "queue-age"],
    ["host", { metric: "filesystem", mountpoint: "/data" }, "this host, filesystem /data"],
  ];
  for (const [source_type, source_config, target] of cases) {
    test(source_type, () => expect(describeTarget({ source_type, source_config })).toBe(target));
  }
  test("covers every kind of check", () => {
    expect(AGENT_SOURCE_TYPES.filter((t) => !cases.some(([c]) => c === t))).toEqual([]);
    // and the page has a name for each
    expect(AGENT_SOURCE_TYPES.filter((t) => !new RegExp(`\\b${t}: "`).test(DASHBOARD_PAGE))).toEqual([]);
  });
  test("a config it can't read shows nothing instead of failing", () => {
    expect(describeTarget({ source_type: "http", source_config: { url: 5 } })).toBe("");
    expect(describeTarget({ source_type: "tcp" })).toBe("");
    expect(describeTarget({ query: "up" })).toBe("up"); // before source_type existed
  });
});

test("reasons in words, unknown ones as they are", () => {
  expect(describeReason("ECONNREFUSED")?.label).toBe("Connection refused");
  expect(describeReason("made_up_code")).toEqual({ label: "made_up_code", hint: null });
  expect(describeReason(null)).toBeNull();
});

test("keeps the last runs of a check", () => {
  let recent = "";
  for (const s of ["no_data", ...Array(RECENT_RUNS - 3).fill("healthy"), "degraded", "unhealthy", "no_data"]) recent = addRun(recent, s);
  expect(recent).toHaveLength(RECENT_RUNS);
  expect(recent.startsWith("h")).toBe(true);
  expect(recent.endsWith("dun")).toBe(true);
});

describe("settings", () => {
  test("a secret is only ever 'set'", () => {
    const env = Object.fromEntries(AGENT_ENV.map((v) => [v.name, "s3cret-value"]));
    const shown = describeSettings(env);
    for (const v of AGENT_ENV.filter((e) => e.secret)) {
      const row = shown.find((s) => s.name === v.name);
      if (row) expect(row).toEqual({ name: v.name, value: null });
    }
    // PROMETHEUS_HEADERS and the like can hold a token without being marked secret.
    expect(shown.find((s) => s.name === "PROMETHEUS_HEADERS")?.value ?? null).toBeNull();
  });
  test("addresses lose their password, and what is not set is left out", () => {
    expect(describeSettings({ HTTPS_PROXY: "http://me:pw@proxy:3128", VERBOSE: "true", HOME: "/root", BUFFER_PATH: "" })).toEqual([
      { name: "HTTPS_PROXY", value: "http://proxy:3128/" },
      { name: "VERBOSE", value: "true" },
    ]);
  });
});

describe("what needs a look", () => {
  const fine: NoticeInput = {
    now: Date.parse("2026-12-28T12:00:00Z"),
    link: { problem: null, down_since: null, last_ok_at: "2026-12-28T11:59:50Z" },
    sendProblem: null,
    waiting: 0,
    dropped: 0,
    refused: 0,
    queueInMemory: null,
    queuePath: "/data/buffer.db",
    clockOffsetS: null,
    keptList: false,
    definitionsProblem: null,
    tlsVerificationOff: false,
    plainHttp: false,
  };
  const problem = { code: "ETIMEDOUT", title: "Observer can't be reached", text: "Timed out.", certain: false };
  const down = { problem, down_since: "2026-12-28T11:48:00Z", last_ok_at: null };
  const codes = (more: Partial<NoticeInput>) => noticesFor({ ...fine, ...more }).map((n) => `${n.level} ${n.code}`);

  test("nothing, when all is well", () => expect(noticesFor(fine)).toEqual([]));

  test("an outage says since when, and that nothing is lost", () => {
    expect(noticesFor({ ...fine, link: down, waiting: 340 })[0]).toEqual({
      level: "error",
      code: "ETIMEDOUT",
      title: "Observer can't be reached",
      text: "Timed out. It has been like this for 12 minutes. 340 results wait on this machine until the connection is back.",
    });
    expect(noticesFor({ ...fine, link: down, waiting: 1 })[0].text).toEndWith("1 result waits on this machine until the connection is back.");
    // Those of a second agent with the same key are dropped, so they don't wait.
    expect(noticesFor({ ...fine, link: { ...down, problem: { ...problem, code: "key_in_use" } }, waiting: 3 })[0].text).not.toContain("wait");
  });

  test("one line for one trouble", () => {
    expect(codes({ link: down, sendProblem: "x", definitionsProblem: "x" })).toEqual(["error ETIMEDOUT"]);
    expect(codes({ sendProblem: "x", definitionsProblem: "x" })).toEqual(["error results_not_sent"]);
    expect(codes({ definitionsProblem: "x" })).toEqual(["warn list_not_read"]);
  });

  test("everything else that is worth a look", () => {
    expect(
      codes({ keptList: true, clockOffsetS: 600, queueInMemory: "SQLITE_CANTOPEN", dropped: 2, refused: 1, tlsVerificationOff: true, plainHttp: true }),
    ).toEqual(["warn kept_list", "warn clock", "warn queue_in_memory", "warn dropped", "warn refused_results", "warn tls_off", "warn plain_http"]);
    const [ahead] = noticesFor({ ...fine, clockOffsetS: 600 });
    expect(`${ahead.title}. ${ahead.text}`).toStartWith("This host's clock is 10 minutes ahead. Observer refuses results dated more than two minutes ahead.");
    expect(noticesFor({ ...fine, clockOffsetS: -7200 })[0].title).toBe("This host's clock is 2 hours behind");
  });
});

describe("the page", () => {
  test("loads nothing from elsewhere", () => {
    const urls = DASHBOARD_PAGE.match(/https?:\/\/[^\s"'<)%]+/g) ?? [];
    expect([...new Set(urls)].filter((u) => !u.startsWith("https://docs.use.observer/"))).toEqual([]);
    expect(DASHBOARD_PAGE).not.toMatch(/@import|url\(|<link rel="stylesheet"|<script src/);
  });
  test("puts nothing into the page as HTML, and its script is whole", () => {
    expect(DASHBOARD_PAGE).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    const script = /<script>([\s\S]*)<\/script>/.exec(DASHBOARD_PAGE)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
    // Every part the script asks for is there.
    const asked = [...script.matchAll(/\$\("([\w-]+)"\)/g)].map((m) => m[1]);
    expect(asked.length).toBeGreaterThan(20);
    expect([...new Set(asked)].filter((id) => !DASHBOARD_PAGE.includes(`id="${id}"`))).toEqual([]);
  });
});
