import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BodyTooLargeError, readCappedJson, readCappedText } from "../src/sources/_capped-body.ts";
import { readSecretValue, SECRET_FILE_MAX_BYTES } from "../src/sources/_secret-value.ts";

describe("readCappedText", () => {
  it("reads a small body", async () => {
    expect(await readCappedJson(new Response('{"a":1}'))).toEqual({ a: 1 });
  });
  it("stops reading a streamed body past the cap", async () => {
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += 1024;
        c.enqueue(new Uint8Array(1024));
      },
    });
    await expect(readCappedText(new Response(stream), 10 * 1024)).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(sent).toBeLessThan(64 * 1024);
  });
  it("refuses on a declared length over the cap", async () => {
    const res = new Response("x", { headers: { "content-length": "999999999" } });
    await expect(readCappedText(res, 1024)).rejects.toBeInstanceOf(BodyTooLargeError);
  });
});

describe("readSecretValue file limits", () => {
  const dir = mkdtempSync(join(tmpdir(), "secret-"));
  const env = (path: string) => ({ OBS_X: path }) as NodeJS.ProcessEnv;
  it("reads a small regular file", () => {
    const f = join(dir, "small");
    writeFileSync(f, "hello");
    const r = readSecretValue("OBS_X", env(f), () => false);
    expect(r).toEqual({ ok: true, value: "hello", source: "file" });
  });
  it("refuses a file over the size cap and a directory", () => {
    const f = join(dir, "big");
    writeFileSync(f, Buffer.alloc(SECRET_FILE_MAX_BYTES + 1));
    expect(readSecretValue("OBS_X", env(f), () => false)).toEqual({ ok: false, failure: "unreadable" });
    expect(readSecretValue("OBS_X", env(dir), () => false)).toEqual({ ok: false, failure: "unreadable" });
  });
});
