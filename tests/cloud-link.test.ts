import { describe, expect, test } from "bun:test";
import { createCloudLink, explainCloudError, foreignAnswer, isReceipt, speaksJson, spell, type CloudProblem } from "../src/cloud-link.ts";

const URL_ = "https://use.observer";
const http = (status: number, more: object = {}) => Object.assign(new Error(`HTTP ${status}`), { status, ...more });

describe("whose answer it is", () => {
  test("Observer speaks JSON, a login page does not", () => {
    expect(speaksJson(Response.json({ ok: true }))).toBe(true);
    expect(speaksJson(new Response("{}", { headers: { "content-type": "application/problem+json; charset=utf-8" } }))).toBe(true);
    expect(speaksJson(new Response("<html>", { headers: { "content-type": "text/html" } }))).toBe(false);
    expect(speaksJson(new Response(null))).toBe(false);
  });

  test("a receipt says what was taken", () => {
    expect(isReceipt({ accepted: 3, rejected: [] })).toBe(true);
    expect(isReceipt([{ id: 1 }])).toBe(true); // clouds before the per-row contract
    for (const body of [{}, { ok: true }, null, "ok", 200]) expect(isReceipt(body)).toBe(false);
  });
});

describe("what is wrong, in words", () => {
  const cases: Array<[string, unknown, string, boolean]> = [
    ["a bad key", http(401), "key_refused", true],
    ["a second agent with the same key", http(409), "key_in_use", true],
    ["a paused agent", http(403, { code: "agent_suspended_plan" }), "agent_suspended_plan", true],
    ["another refusal", http(403), "refused", true],
    ["a login page", foreignAnswer(200), "not_observer", true],
    ["a proxy's own refusal", http(403, { foreign: true }), "not_observer", true],
    ["a redirect", http(302), "not_observer", true],
    ["a wrong address", http(404), "not_observer", true],
    ["a short failure", http(503, { foreign: true }), "cloud_error", false],
    ["too many requests", http(429, { foreign: true }), "slow_down", false],
    ["a timeout", Object.assign(new Error("x"), { name: "TimeoutError" }), "ETIMEDOUT", false],
    ["an untrusted certificate", Object.assign(new Error("x"), { code: "SELF_SIGNED_CERT_IN_CHAIN" }), "SELF_SIGNED_CERT_IN_CHAIN", false],
  ];
  for (const [what, error, code, certain] of cases) {
    test(what, async () => {
      const p = await explainCloudError(error, URL_);
      expect({ code: p.code, certain: p.certain }).toEqual({ code, certain });
      expect(p.title).toMatch(/^[A-Z].*[^.]$/);
      expect(p.text).toMatch(/\.$/);
    });
  }

  test("an API key in place of the agent's own is named", async () => {
    const wrong = await explainCloudError(http(401), URL_, "obs_pub_abc");
    expect(wrong).toMatchObject({ code: "key_refused", certain: true, title: "AGENT_KEY holds an API key, not an agent's key" });
    expect(wrong.text).not.toContain("abc");
    expect((await explainCloudError(http(401), URL_, "obs_live_abc")).title).toBe("Observer does not accept this agent's key");
  });

  test("a lost connection names the host and port to open", async () => {
    const p = await explainCloudError(Object.assign(new Error("x"), { code: "ECONNRESET" }), "http://observer.local:8080");
    expect(p.text).toContain("observer.local on port 8080");
  });
});

test("lengths of time", () => {
  expect([0, 1_000, 45_000, 150_000, 3 * 3_600_000, 50 * 3_600_000].map(spell)).toEqual(["0 seconds", "1 second", "45 seconds", "3 minutes", "3 hours", "2 days"]);
});

describe("the log about the connection", () => {
  const passing: CloudProblem = { code: "ETIMEDOUT", title: "Observer can't be reached", text: "Timed out.", certain: false };
  const sure: CloudProblem = { code: "key_refused", title: "No", text: "Why.", certain: true };
  const setup = () => {
    const lines: string[] = [];
    let t = 0;
    let waiting = 0;
    const link = createCloudLink({ log: (level, m) => void lines.push(`${level} ${m}`), host: "use.observer", now: () => t, waiting: () => waiting });
    return { link, lines, at: (ms: number) => (t = ms), wait: (n: number) => (waiting = n) };
  };

  test("says it is connected once, and stays quiet about one missed heartbeat", () => {
    const { link, lines, at } = setup();
    expect(link.ok()).toBe(false);
    link.ok();
    at(30_000);
    link.failed(passing);
    expect(link.state()).toMatchObject({ problem: passing, down_since: new Date(0).toISOString() });
    at(60_000);
    expect(link.ok()).toBe(true); // still a reason to send what waits
    expect(lines).toEqual(["INFO Connected to Observer (use.observer)."]);
  });

  test("says once that it is lost, and that it is back, with what waited", () => {
    const { link, lines, at, wait } = setup();
    link.ok();
    for (let i = 1; i <= 16; i += 1) {
      at(i * 30_000);
      link.failed(passing);
    }
    at(510_000);
    wait(340);
    link.ok();
    expect(lines.slice(1)).toEqual([
      "WARN Observer can't be reached. Timed out. Results wait on this machine until the connection is back.",
      "INFO Connected to Observer again after 9 minutes. Sending 340 results that waited.",
    ]);
    expect(link.state()).toEqual({ problem: null, down_since: null, last_ok_at: new Date(510_000).toISOString() });
  });

  test("a long outage is said again after ten minutes, then every hour", () => {
    const { link, lines, at, wait } = setup();
    link.ok();
    wait(1);
    for (let i = 1; i <= 260; i += 1) {
      at(i * 30_000);
      link.failed(passing);
      if (i === 100) wait(1200);
    }
    expect(lines.slice(2)).toEqual([
      "WARN Still not connected to Observer, for 11 minutes: Observer can't be reached. 1 result waits on this machine.",
      "WARN Still not connected to Observer, for 71 minutes: Observer can't be reached. 1,200 results wait on this machine.",
    ]);
  });

  test("a refusal, and a start without a connection, are said at once", () => {
    const a = setup();
    a.link.ok();
    a.link.failed(sure);
    expect(a.lines).toHaveLength(2);
    const b = setup();
    b.link.failed(passing);
    b.link.failed(passing);
    expect(b.lines).toEqual(["WARN Observer can't be reached. Timed out."]);
    b.link.failed(sure); // another reason is news
    expect(b.lines).toHaveLength(2);
  });
});
