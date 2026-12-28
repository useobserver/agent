// An agent that starts while Observer can't be reached goes on with the checks
// from its last run. The rules first, then the real agent process.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBuffer } from "../src/buffer.ts";
import { foreignAnswer } from "../src/cloud-link.ts";
import { createLastDefinitions } from "../src/last-definitions.ts";
import type { MetricDefinition } from "../src/types.ts";

const dir = mkdtempSync(join(tmpdir(), "last-definitions-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const list = [{ id: "m1", source_type: "http" }] as unknown as MetricDefinition[];
const open = (file: string, agentKey = "obs_live_a", cloudUrl = "https://use.observer") => {
  const buffer = createBuffer(join(dir, file), { maxRows: 10 });
  return { buffer, last: createLastDefinitions({ buffer, cloudUrl, agentKey }) };
};
const status = (s?: number) => Object.assign(new Error(s ? `HTTP ${s}` : "ConnectionRefused"), s ? { status: s } : {});

describe("the last list of checks", () => {
  it("is there after a restart", () => {
    const first = open("restart.db");
    expect(first.last.after(status())).toBeNull();
    first.last.save(list);
    first.last.save(list);
    first.buffer.close();
    const second = open("restart.db");
    for (const e of [status(), status(503), status(404)]) expect(second.last.after(e)).toEqual(list);
    // It takes no place among the unsent results.
    expect(second.buffer.size()).toBe(0);
    second.last.save([]);
    expect(second.last.after(status())).toBeNull();
    second.buffer.close();
  });

  it("is not used once Observer refused the key", () => {
    for (const s of [401, 403]) {
      const { buffer, last } = open(`refused-${s}.db`);
      last.save(list);
      expect(last.after(status(s))).toBeNull();
      expect(last.after(status())).toBeNull();
      buffer.close();
    }
  });

  it("is still used when a login page or a proxy says no in Observer's place", () => {
    const { buffer, last } = open("foreign.db");
    last.save(list);
    for (const s of [401, 403]) expect(last.after(foreignAnswer(s))).toEqual(list);
    buffer.close();
  });

  it("belongs to one key on one server", () => {
    const a = open("owner.db");
    a.last.save(list);
    a.buffer.close();
    for (const b of [open("owner.db", "obs_live_b"), open("owner.db", "obs_live_a", "https://elsewhere.example")]) {
      expect(b.last.after(status())).toBeNull();
      b.buffer.close();
    }
  });

  it("does not hold the key", () => {
    const { buffer, last } = open("nokey.db", "obs_live_secret_value");
    last.save(list);
    expect(buffer.kept("definitions")).not.toContain("obs_live_secret_value");
    buffer.close();
  });
});

describe("the agent, restarted without a connection", () => {
  it("measures at once, and queues what it cannot send", async () => {
    const hits: number[] = [];
    const target = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (hits.push(Date.now()), new Response("ok")) });
    const definition = {
      id: "7d0f3f0e-3b7e-4a51-9a3c-000000000001", source_type: "http", interval: 1, interval_agent_push: 15, query: null,
      source_config: { url: `http://127.0.0.1:${target.port}/` },
      healthy_operation: "under", healthy_value: 5000, unhealthy_operation: "over", unhealthy_value: 9000,
    };
    const cloud = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => Response.json(new URL(req.url).pathname === "/api/agent/metrics-definitions" ? [definition] : {}),
    });
    const cloudUrl = `http://127.0.0.1:${cloud.port}`;
    const bufferPath = join(dir, "agent.db");
    const start = () =>
      Bun.spawn(["bun", "run", join(import.meta.dir, "../src/index.ts")], {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, AGENT_KEY: "obs_live_test", CLOUD_SERVER_URL: cloudUrl, BUFFER_PATH: bufferPath, ENABLE_DEBUG_DASHBOARD: "false" },
        stdout: "pipe",
        stderr: "pipe",
      });
    const queued = () => {
      const buffer = createBuffer(bufferPath);
      const n = buffer.size();
      buffer.close();
      return n;
    };
    const until = async (done: () => boolean) => {
      for (const end = Date.now() + 15_000; !done() && Date.now() < end; ) await Bun.sleep(50);
      return done();
    };
    let agent = start();
    try {
      expect(await until(() => hits.length === 1)).toBe(true);
      agent.kill();
      await agent.exited;
      await cloud.stop(true);
      const before = queued();

      agent = start();
      expect(await until(() => hits.length === 2)).toBe(true);
      await Bun.sleep(300);
      agent.kill();
      await agent.exited;
      expect(await new Response(agent.stdout).text()).toContain("Starting with the last run's list of checks (1)");
      expect(queued()).toBe(before + 1);
    } finally {
      agent.kill();
      await cloud.stop(true);
      await target.stop(true);
    }
  }, 40_000);
});
