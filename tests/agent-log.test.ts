// What the log says when Observer can't be reached, from the agent as its users
// run it: one sentence that explains it, and no second, raw line beside it.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "../src/retry.ts";

const dir = mkdtempSync(join(tmpdir(), "agent-log-"));
const stops: Array<() => unknown> = [() => rmSync(dir, { recursive: true, force: true })];
afterAll(async () => {
  for (const stop of stops.reverse()) await stop();
});

/** Starts an agent, and gives its warnings and errors once `line` is in the log. */
async function troubles(name: string, cloudUrl: string, line: string): Promise<string[]> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/proxy/i.test(k)));
  const agent = Bun.spawn(["bun", join(import.meta.dir, "../src/index.ts")], {
    env: { ...env, AGENT_KEY: "obs_live_test", CLOUD_SERVER_URL: cloudUrl, BUFFER_PATH: join(dir, `${name}.db`), ENABLE_DEBUG_DASHBOARD: "false" },
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  const read = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
  };
  const reading = Promise.all([read(agent.stdout), read(agent.stderr)]);
  stops.push(async () => {
    agent.kill();
    await agent.exited;
    await reading;
  });
  for (let i = 0; i < 200 && !output.includes(line); i += 1) await sleep(100);
  await sleep(1000); // a second line would come right after it
  return output.split("\n").flatMap((l) => /\[(?:WARN|ERROR)\].*/.exec(l)?.[0] ?? []);
}

test("no way to Observer is one sentence", async () => {
  const port = (() => {
    const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    s.stop(true);
    return s.port;
  })();
  expect(await troubles("down", `http://127.0.0.1:${port}`, "can't be reached")).toEqual([
    `[WARN] Observer can't be reached. Connection refused. Check that this host may connect to 127.0.0.1 on port ${port}, through the proxy if there is one.`,
  ]);
}, 30_000);

test("a list of checks that can't be read has its own", async () => {
  const cloud = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/metrics-definitions")) return Response.json({ ok: true, jobs: [] });
      await sleep(500);
      return Response.json({ error: "internal" }, { status: 500 });
    },
  });
  stops.push(() => cloud.stop(true));
  expect(await troubles("list", `http://127.0.0.1:${cloud.port}`, "could not be read")).toEqual([
    "[WARN] The list of checks could not be read. Observer answers with an error (HTTP 500). Usually this passes within minutes. The agent keeps trying.",
  ]);
}, 30_000);
