import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execute, validateConfig } from "../src/sources/http";

// HTTP probe runtime.
//
// Spins up a tiny local http server with routes that mimic the failure
// modes a real probe sees (200 OK, 500, body that doesn't contain a
// match, slow response triggering timeout). All assertions go through
// the standard probe interface so any future refactor that preserves
// the contract keeps these tests green.

let server;
let baseUrl;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/healthy") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("OK");
      return;
    }
    if (req.url === "/error") {
      res.writeHead(500);
      res.end("kaboom");
      return;
    }
    if (req.url === "/body") {
      res.writeHead(200);
      res.end("hello world");
      return;
    }
    if (req.url === "/slow") {
      // Hang the response so the client times out.
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe("validateConfig", () => {
  it("rejects missing url", () => {
    expect(validateConfig({})).toMatch(/url/);
  });
  it("rejects malformed url", () => {
    expect(validateConfig({ url: "not-a-url" })).toMatch(/url/);
  });
  it("accepts a well-formed url", () => {
    expect(validateConfig({ url: "https://example.test/healthz" })).toBeNull();
  });
});

describe("execute — success and failure shapes", () => {
  it("200 returns a numeric value (response time ms) and no status_hint", async () => {
    const r = await execute({ url: `${baseUrl}/healthy` });
    expect(r.status_hint).toBeUndefined();
    expect(typeof r.value).toBe("number");
    expect(r.value).toBeGreaterThanOrEqual(0);
    expect(r.metadata?.status).toBe(200);
  });

  it("500 returns no_data with reason carrying the unexpected status code", async () => {
    const r = await execute({ url: `${baseUrl}/error` });
    expect(r.status_hint).toBe("no_data");
    expect(r.reason).toMatch(/unexpected_status:500/);
    expect(r.value).toBeNull();
  });

  it("body_match present in body returns success", async () => {
    const r = await execute({ url: `${baseUrl}/body`, body_match: "hello" });
    expect(r.status_hint).toBeUndefined();
    expect(typeof r.value).toBe("number");
  });

  it("body_match absent from body returns no_data with reason='body_mismatch'", async () => {
    const r = await execute({ url: `${baseUrl}/body`, body_match: "goodbye" });
    expect(r.status_hint).toBe("no_data");
    expect(r.reason).toBe("body_mismatch");
  });

  it("body_match does not depend on how the answer is cut into pieces", async () => {
    // The text sits 10 KB into the page: found when the page came as one
    // piece, missed when a proxy sent it in small ones.
    const page = `<head>${"x".repeat(10_000)}</head><body>All systems go</body>`;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/whole") return new Response(page);
        const size = Number(new URL(req.url).searchParams.get("size"));
        return new Response(
          new ReadableStream({
            async start(c) {
              for (let i = 0; i < page.length; i += size) {
                c.enqueue(new TextEncoder().encode(page.slice(i, i + size)));
                await Bun.sleep(1);
              }
              // Never closed: an answer that goes on for ever is still read.
              if (size !== 1_000) c.close();
            },
          }),
        );
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      for (const path of ["/whole", "/cut?size=1000", "/cut?size=1003"]) {
        const r = await execute({ url: `${url}${path}`, body_match: "All systems go", timeout_ms: 5_000 });
        expect(`${path} ${r.reason ?? "ok"}`).toBe(`${path} ok`);
      }
      const r = await execute({ url: `${url}/cut?size=1003`, body_match: "All systems down", timeout_ms: 5_000 });
      expect(r.reason).toBe("body_mismatch");
    } finally {
      server.stop(true);
    }
  });

  it("slow endpoint trips the timeout and returns no_data", async () => {
    const r = await execute({ url: `${baseUrl}/slow`, timeout_ms: 200 });
    expect(r.status_hint).toBe("no_data");
    // node-emitted 'timeout' message OR socket-level ETIMEDOUT — either is acceptable.
    expect(r.reason).toMatch(/timeout|ETIMEDOUT|ECONN/i);
  }, 5_000);

  it("network error (closed port) returns no_data with a code", async () => {
    const r = await execute({ url: "http://127.0.0.1:1/never-listens", timeout_ms: 500 });
    expect(r.status_hint).toBe("no_data");
    expect(r.reason).toBeTruthy();
  });

  it("expected_status accepts an array", async () => {
    const r = await execute({ url: `${baseUrl}/healthy`, expected_status: [200, 204] });
    expect(r.status_hint).toBeUndefined();
  });
});

describe("execute — ca_cert_ref without a client certificate", () => {
  const PEM = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n";

  it("a missing ca_cert_ref env var is no_data, not a silent system-trust fallback", async () => {
    delete process.env.OBS_TEST_CA_MISSING;
    const r = await execute({ url: `${baseUrl}/healthy`, ca_cert_ref: "OBS_TEST_CA_MISSING" });
    expect(r.status_hint).toBe("no_data");
    expect(r.reason).toBe("mtls_ref_missing");
    expect(r.metadata?.ca_cert_ref).toBe("OBS_TEST_CA_MISSING");
  });

  it("an unreadable CA file path is no_data", async () => {
    process.env.OBS_TEST_CA_PATH = "/nonexistent/ca.pem";
    const r = await execute({ url: `${baseUrl}/healthy`, ca_cert_ref: "OBS_TEST_CA_PATH" });
    expect(r.status_hint).toBe("no_data");
    expect(r.reason).toBe("mtls_file_unreadable");
    delete process.env.OBS_TEST_CA_PATH;
  });

  it("an inline PEM loads and the probe runs", async () => {
    process.env.OBS_TEST_CA_PEM = PEM;
    const r = await execute({ url: `${baseUrl}/healthy`, ca_cert_ref: "OBS_TEST_CA_PEM" });
    expect(r.status_hint).toBeUndefined();
    expect(r.metadata?.status).toBe(200);
    delete process.env.OBS_TEST_CA_PEM;
  });
});

describe("http source: metadata targets", () => {
  it("refuses cloud metadata addresses and names without opening a socket", async () => {
    const { execute: run } = await import("../src/sources/http.ts");
    for (const url of ["http://169.254.169.254/latest/meta-data/", "http://[fd00:ec2::254]/", "http://metadata.google.internal/x", "http://168.63.129.16/"]) {
      const r = await run({ url, method: "GET" } as Parameters<typeof run>[0]);
      expect(r.reason).toBe("target_not_allowed");
    }
  });
  it("lets the operator opt in", async () => {
    const { isMetadataTarget } = await import("../src/sources/http.ts");
    expect(isMetadataTarget("http://169.254.169.254/")).toBe(true);
    expect(isMetadataTarget("http://example.com/")).toBe(false);
    expect(isMetadataTarget("http://10.0.0.5/")).toBe(false);
  });
  it("catches other spellings of the same addresses", async () => {
    const { isMetadataTarget } = await import("../src/sources/http.ts");
    for (const url of [
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:a9fe:a9fe]/",
      "http://[::169.254.169.254]/",
      "http://[64:ff9b::169.254.169.254]/",
      "http://[2002:a9fe:a9fe::1]/",
      "http://[::ffff:168.63.129.16]/",
      "http://2852039166/",
      "http://0xa9fea9fe/",
      "http://0251.0376.0251.0376/",
      "http://169.254.169.254./",
      "http://METADATA.GOOGLE.INTERNAL./",
    ]) {
      expect(isMetadataTarget(url)).toBe(true);
    }
    expect(isMetadataTarget("http://[::ffff:10.0.0.5]/")).toBe(false);
    expect(isMetadataTarget("http://[2001:4860:4860::8888]/")).toBe(false);
  });
  it("refuses a name that resolves to a metadata address, and lets other names through", async () => {
    const { resolvesToMetadata } = await import("../src/sources/http.ts");
    expect(await resolvesToMetadata("http://meta.example.com/", async () => [{ address: "93.184.216.34" }, { address: "169.254.169.254" }])).toBe(true);
    expect(await resolvesToMetadata("http://meta6.example.com/", async () => [{ address: "::ffff:a9fe:a9fe" }])).toBe(true);
    expect(await resolvesToMetadata("http://ok.example.com/", async () => [{ address: "93.184.216.34" }])).toBe(false);
    expect(await resolvesToMetadata("http://internal.example.com/", async () => [{ address: "10.0.0.5" }])).toBe(false);
    expect(await resolvesToMetadata("http://gone.example.com/", async () => { throw new Error("ENOTFOUND"); })).toBe(false);
  });
  it("never follows a redirect to something other than http(s)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "obs-http-redirect-"));
    const file = join(dir, "local.json");
    writeFileSync(file, JSON.stringify({ v: 4242, note: "local only" }));
    let location = "";
    const redirecting = createServer((_req, res) => {
      res.writeHead(302, { location });
      res.end();
    });
    await new Promise((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${redirecting.address().port}/`;
    try {
      for (const [target, protocol] of [
        [pathToFileURL(file).href, "file:"],
        ['data:application/json,{"v":7}', "data:"],
        ["s3://bucket/key", "s3:"],
      ]) {
        location = target;
        for (const extra of [{ json_path: "$.v" }, { body_match: "local only" }, {}]) {
          const r = await execute({ url, method: "GET", expected_status: 200, ...extra });
          expect(r).toMatchObject({
            value: null,
            status_hint: "no_data",
            reason: "redirect_scheme_not_allowed",
            metadata: { protocol },
          });
        }
      }
    } finally {
      await new Promise((resolve) => redirecting.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a redirect hop to a mapped metadata address", async () => {
    const { execute: run } = await import("../src/sources/http.ts");
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 302, headers: { location: "http://[::ffff:a9fe:a9fe]/latest/meta-data/" } }) });
    try {
      const r = await run({ url: `http://127.0.0.1:${srv.port}/`, method: "GET" } as Parameters<typeof run>[0]);
      expect(r.reason).toBe("target_not_allowed");
    } finally {
      srv.stop(true);
    }
  });
  it("the opt-in still works", async () => {
    const { isMetadataTarget } = await import("../src/sources/http.ts");
    // opt-in is read at run time by execute(); the guard itself stays pure
    expect(isMetadataTarget("http://[::ffff:169.254.169.254]/")).toBe(true);
    process.env.OBSERVER_PROBE_ALLOW_METADATA_TARGETS = "true";
    try {
      const { execute: run } = await import("../src/sources/http.ts");
      const r = await run({ url: "http://[::ffff:169.254.169.254]:9/", method: "GET", timeout_ms: 1500 } as Parameters<typeof run>[0]);
      expect(r.reason).not.toBe("target_not_allowed");
    } finally {
      delete process.env.OBSERVER_PROBE_ALLOW_METADATA_TARGETS;
    }
  });
});
