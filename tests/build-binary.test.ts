// The standalone binary carries its own build facts (scripts/build-binary.mjs):
// `--version` prints them and the heartbeat reports them. A binary has no
// package.json, build-info.json or src/ beside it, so nothing here may depend
// on reading files at run time.
//
// Regression: up to 1.9.0 every released binary reported channel "source" with
// source_hash "unavailable", and `--version` started the agent instead.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_ENV } from "@observer/protocol";
import { buildInfo } from "../scripts/build-binary.mjs";
import { computeSourceHash } from "../src/build-info";

const ROOT = join(import.meta.dir, "..");
const { version } = await Bun.file(join(ROOT, "package.json")).json();
const sourceHash = computeSourceHash(join(ROOT, "src"));
const OFFICIAL_CI = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "useobserver/agent" };

describe("build facts", () => {
  it("are official only in the public repo's CI", () => {
    const official = buildInfo(OFFICIAL_CI);
    expect(official.channel).toBe("official");
    expect(official.source_hash).toBe(sourceHash);
    for (const env of [{}, { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "someone/agent" }, { GITHUB_REPOSITORY: "useobserver/agent" }]) {
      expect(buildInfo(env)).toEqual({ channel: "source", commit: null, source_hash: sourceHash });
    }
  });
});

it("a checkout answers --version too", () => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-version-"));
  const run = Bun.spawnSync([process.execPath, join(ROOT, "src/index.ts"), "--version"], { cwd, env: { PATH: process.env.PATH } });
  expect(run.stdout.toString()).toStartWith(`observer-agent ${version} (`);
  expect(run.exitCode).toBe(0);
  expect(readdirSync(cwd)).toEqual([]);
  rmSync(cwd, { recursive: true });
});

it("answers --help without a key", () => {
  for (const flag of ["--help", "-h"]) {
    const run = Bun.spawnSync([process.execPath, join(ROOT, "src/index.ts"), flag], { env: { PATH: process.env.PATH } });
    const text = run.stdout.toString();
    expect(text).toContain("AGENT_KEY=obs_live_... observer-agent");
    for (const [name] of text.matchAll(/^ {2}[A-Z_]{5,}(?= )/gm)) expect(AGENT_ENV.map((e) => e.name)).toContain(name.trim());
    expect(run.exitCode).toBe(0);
  }
});

describe("compiled binary", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-binary-"));
  let bin = "";

  beforeAll(() => {
    const build = Bun.spawnSync([process.execPath, "run", join(ROOT, "scripts/build-binary.mjs"), "--outdir", dir], {
      env: { ...process.env, ...OFFICIAL_CI },
    });
    if (build.exitCode !== 0) throw new Error(build.stderr.toString());
    bin = join(dir, readdirSync(dir)[0]);
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("prints its version without a key, and leaves nothing behind", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agent-version-"));
    for (const flag of ["--version", "-v"]) {
      const run = Bun.spawnSync([bin, flag], { cwd, env: {} });
      expect(run.stdout.toString()).toMatch(new RegExp(`^observer-agent ${version.replaceAll(".", "\\.")} \\(official build(, commit [0-9a-f]{7})?\\)\\n$`));
      expect(run.stderr.toString()).toBe("");
      expect(run.exitCode).toBe(0);
    }
    expect(readdirSync(cwd)).toEqual([]);
    rmSync(cwd, { recursive: true });
  });

  it("reports itself as an official build in its heartbeat", async () => {
    const heartbeat = Promise.withResolvers<{ version: string; build: unknown }>();
    const cloud = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/api/agent/heartbeat") heartbeat.resolve(await req.json());
        return Response.json(path === "/api/agent/metrics-definitions" ? [] : {});
      },
    });
    const cwd = mkdtempSync(join(tmpdir(), "agent-run-"));
    const agent = Bun.spawn([bin], {
      cwd,
      env: { AGENT_KEY: "obs_live_test", CLOUD_SERVER_URL: `http://127.0.0.1:${cloud.port}`, ENABLE_DEBUG_DASHBOARD: "false" },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const sent = await heartbeat.promise;
      expect(sent.version).toBe(version);
      expect(sent.build).toMatchObject({ channel: "official", source_hash: sourceHash });
    } finally {
      agent.kill();
      await agent.exited;
      cloud.stop(true);
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 20_000);
});
