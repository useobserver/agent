// The whole agent, run as its users run it, against a stand-in for Observer
// that a proxy's login page hides for a while. The page answers 200: until
// 1.10.0 that counted as "delivered", and the results were gone.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "../src/retry.ts";
import type { DashboardSnapshot, MetricSamplePayload } from "../src/types.ts";

const dir = mkdtempSync(join(tmpdir(), "agent-whole-"));
let hidden = true;
const taken: MetricSamplePayload[] = [];
const cloud = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/shop") return new Response("ok");
    if (pathname.endsWith("/receiver/batch")) {
      const rows = (await req.json()) as MetricSamplePayload[];
      if (hidden) return new Response("<h1>Please sign in</h1>", { headers: { "content-type": "text/html" } });
      taken.push(...rows);
      return Response.json({ accepted: rows.length, rejected: [] });
    }
    if (pathname.endsWith("/metrics-definitions")) {
      return Response.json([
        {
          id: "m1",
          title: "Shop answers",
          source_type: "http",
          source_config: { url: `http://127.0.0.1:${cloud.port}/shop?key=secret`, method: "GET", timeout_ms: 2000 },
          interval: 1,
          // A week: the first push has a random place in its interval, and one within
          // the seconds of this test would be a second result.
          interval_agent_push: 10_080,
          healthy_operation: "under",
          healthy_value: 5000,
          unhealthy_operation: "over",
          unhealthy_value: 9000,
        },
      ]);
    }
    return Response.json({ ok: true, jobs: [] });
  },
});
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/proxy/i.test(k)));
const agent = Bun.spawn(["bun", join(import.meta.dir, "../src/index.ts")], {
  env: {
    ...env,
    AGENT_KEY: "obs_live_test",
    CLOUD_SERVER_URL: `http://127.0.0.1:${cloud.port}`,
    BUFFER_PATH: join(dir, "buffer.db"),
    DEBUG_DASHBOARD_PORT: String(20_000 + Math.floor(Math.random() * 20_000)),
  },
  stdout: "pipe",
  stderr: "inherit",
});
let output = "";
const reading = (async () => {
  const decoder = new TextDecoder();
  for await (const chunk of agent.stdout) output += decoder.decode(chunk);
})();

afterAll(async () => {
  agent.kill();
  await agent.exited;
  await reading;
  cloud.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function until<T>(what: string, look: () => Promise<T | null | undefined | false> | T | null | undefined | false): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const found = await look();
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`waited 20 s for: ${what}\n${output}`);
}

test("results survive a login page in between, and the dashboard says what is wrong", async () => {
  const url = await until("the dashboard", () => /dashboard listening on (\S+)/.exec(output)?.[1]);
  const state = async () => (await (await fetch(`${url}/api/state`)).json()) as DashboardSnapshot;

  const s = await until("a result that was not taken", async () => {
    const now = await state();
    return now.cloud.last_post_ok === false && now;
  });
  expect(s.queue).toMatchObject({ depth: 1, on_disk: true });
  expect(s.counters).toMatchObject({ pushes: 0, refused: 0 });
  expect(s.notices.map((n) => n.code)).toEqual(["results_not_sent"]);
  expect(s.definitions[0]).toMatchObject({
    title: "Shop answers",
    target: `http://127.0.0.1:${cloud.port}/shop`,
    unit: "ms",
    last_status: "healthy",
    recent: "h",
  });
  expect(JSON.stringify(s)).not.toContain("secret");

  hidden = false;
  await until("the result that waited", () => taken.length > 0);
  expect(taken[0]).toMatchObject({ metric_id: "m1", status: "healthy" });
  const after = await until("an empty queue", async () => {
    const now = await state();
    return now.queue.depth === 0 && now;
  });
  expect(after.counters.pushes).toBe(1);
  expect(after.notices).toEqual([]);
}, 45_000);
