import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBuffer } from "../src/buffer";

let tmpDir;
let bufferPath;
let buf;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "obs-buffer-test-"));
  bufferPath = join(tmpDir, "buffer.db");
});

afterEach(() => {
  try {
    if (buf) buf.close();
  } catch {
    /* already closed */
  }
  buf = null;
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("agent buffer", () => {
  it("enqueue grows size; size() reflects pending count", () => {
    buf = createBuffer(bufferPath);
    expect(buf.size()).toBe(0);
    buf.enqueue({ metric_id: "m1", value: 1 });
    buf.enqueue({ metric_id: "m1", value: 2 });
    expect(buf.size()).toBe(2);
  });

  it("cloud-down scenario: 100 unsent enqueues persist; oldestAgeSeconds non-negative", () => {
    buf = createBuffer(bufferPath);
    for (let i = 0; i < 100; i++) {
      buf.enqueue({ metric_id: "m1", value: i });
    }
    expect(buf.size()).toBe(100);
    expect(buf.oldestAgeSeconds()).toBeGreaterThanOrEqual(0);

    // Pull a batch but don't ack — simulating cloud unreachable.
    let drained = 0;
    for (const batch of buf.batches(20)) {
      drained += batch.length;
      break;
    }
    expect(drained).toBe(20);
    expect(buf.size()).toBe(100);
  });

  it("ack removes rows; full drain empties the buffer", () => {
    buf = createBuffer(bufferPath);
    for (let i = 0; i < 30; i++) {
      buf.enqueue({ metric_id: "m1", value: i });
    }
    for (const batch of buf.batches(10)) {
      for (const row of batch) buf.ack(row.id);
    }
    expect(buf.size()).toBe(0);
    expect(buf.oldestAgeSeconds()).toBe(0);
  });

  it("evicts oldest when above MAX_ROWS cap", () => {
    buf = createBuffer(bufferPath, { maxRows: 5 });
    expect(buf.MAX_ROWS).toBe(5);

    let lastResult;
    for (let i = 0; i < 8; i++) {
      lastResult = buf.enqueue({ seq: i });
    }
    expect(buf.size()).toBe(5);
    expect(lastResult.dropped).toBeGreaterThan(0);

    // Read one batch only — the generator loops until ack drains it.
    const { value: rows } = buf.batches(10).next();
    const seqs = rows.map((r) => JSON.parse(r.payload).seq);
    expect(seqs).toEqual([3, 4, 5, 6, 7]);
  });

  it("payloads survive a close + reopen with the same path", () => {
    buf = createBuffer(bufferPath);
    buf.enqueue({ metric_id: "m1", value: 42 });
    buf.close();
    buf = null;

    const buf2 = createBuffer(bufferPath);
    expect(buf2.size()).toBe(1);
    const { value: rows } = buf2.batches(10).next();
    expect(JSON.parse(rows[0].payload)).toEqual({ metric_id: "m1", value: 42 });
    buf2.close();
  });

  it("size returns 0 and oldestAgeSeconds returns 0 on empty buffer", () => {
    buf = createBuffer(bufferPath);
    expect(buf.size()).toBe(0);
    expect(buf.oldestAgeSeconds()).toBe(0);
  });
});

describe("corrupt buffer file recovery", () => {
  it("quarantines a garbage (non-SQLite) file and recreates an empty working buffer", () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      writeFileSync(bufferPath, "this is not a sqlite database, just garbage bytes ".repeat(4));
      buf = createBuffer(bufferPath);

      // Recovered: empty buffer, fully functional.
      expect(buf.size()).toBe(0);
      expect(buf.enqueue({ metric_id: "m1", value: 1 })).toEqual({ dropped: 0, size: 1 });
      const { value: rows } = buf.batches(10).next();
      expect(JSON.parse(rows[0].payload)).toEqual({ metric_id: "m1", value: 1 });

      // The corrupt original was moved aside, not deleted.
      const quarantined = readdirSync(tmpDir).filter((f) => /^buffer\.db\.corrupt-\d+$/.test(f));
      expect(quarantined.length).toBe(1);

      // Loud error was logged.
      expect(errSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(String(errSpy.mock.calls[0][0])).toContain("corrupt");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("recovered buffer persists across close + reopen", () => {
    writeFileSync(bufferPath, "garbage garbage garbage garbage garbage garbage!");
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      buf = createBuffer(bufferPath);
    } finally {
      errSpy.mockRestore();
    }
    buf.enqueue({ metric_id: "m1", value: 7 });
    buf.close();
    buf = createBuffer(bufferPath);
    expect(buf.size()).toBe(1);
  });
});

describe("a buffer file damaged after its first pages", () => {
  // Passes the check at open, fails on every statement after it.
  function damage() {
    buf = createBuffer(bufferPath);
    for (let i = 0; i < 2000; i++) buf.enqueue({ metric_id: `m${i}`, pad: "x".repeat(100) });
    buf.close();
    const pages = Math.floor(statSync(bufferPath).size / 4096);
    const fd = openSync(bufferPath, "r+");
    for (let p = 3; p < pages; p += 2) writeSync(fd, Buffer.alloc(4096, 0xab), 0, 4096, p * 4096);
    closeSync(fd);
  }

  for (const [name, first] of [
    ["size", (b) => b.size()],
    ["enqueue", (b) => b.enqueue({ metric_id: "new" })],
    ["oldestAgeSeconds", (b) => b.oldestAgeSeconds()],
    ["batches", (b) => [...b.batches(5000)]],
  ]) {
    it(`starts an empty one when ${name}() hits the damage`, () => {
      damage();
      const errSpy = spyOn(console, "error").mockImplementation(() => {});
      try {
        buf = createBuffer(bufferPath);
        first(buf);
        const before = buf.size();
        expect(before).toBeLessThanOrEqual(1);
        buf.enqueue({ metric_id: "after" });
        expect(buf.size()).toBe(before + 1);
        expect(errSpy.mock.calls.length).toBe(1);
      } finally {
        errSpy.mockRestore();
      }
      expect(readdirSync(tmpDir).filter((f) => /^buffer\.db\.corrupt-\d+$/.test(f))).toHaveLength(1);
      // And it is a real file again: a restart keeps what is in it.
      const left = buf.size();
      buf.close();
      buf = createBuffer(bufferPath);
      expect(buf.size()).toBe(left);
    });
  }

  it("does not let the ack of an old batch delete a new row", () => {
    damage();
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      buf = createBuffer(bufferPath);
      buf.enqueue({ metric_id: "new" });
    } finally {
      errSpy.mockRestore();
    }
    for (let id = 1; id <= 100; id++) buf.ack(id);
    expect(buf.size()).toBe(1);
  });
});

describe("post-close behavior", () => {
  // Every result passes through the queue, so a full disk must not stop it.
  describe("a file that can't be written", () => {
    const realPrepare = Database.prototype.prepare;
    let full = false;
    const drain = () => {
      const seen = [];
      for (const batch of buf.batches(2)) for (const r of batch) seen.push(JSON.parse(r.payload).n), buf.ack(r.id);
      return seen;
    };
    beforeEach(() => {
      full = false;
      Database.prototype.prepare = function (...args) {
        const statement = realPrepare.apply(this, args);
        if (this.filename === ":memory:") return statement;
        const run = statement.run.bind(statement);
        statement.run = (...values) => {
          if (full) throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
          return run(...values);
        };
        return statement;
      };
    });
    afterEach(() => {
      Database.prototype.prepare = realPrepare;
      setSystemTime();
    });

    it("goes on in memory with everything that waited, and back into the file when it works again", () => {
      buf = createBuffer(bufferPath);
      buf.keep("definitions", "the list");
      for (const n of [1, 2, 3]) buf.enqueue({ n });
      const [inFlight] = buf.batches(1);
      full = true;
      buf.enqueue({ n: 4 });
      expect(buf.inMemory).toContain("SQLITE_FULL");
      expect(buf.size()).toBe(4);
      expect(buf.kept("definitions")).toBe("the list");
      buf.ack(inFlight[0].id); // read from the file, sent by now
      buf.enqueue({ n: 5 });

      setSystemTime(new Date(Date.now() + 61_000));
      buf.enqueue({ n: 6 }); // still full
      expect(buf.inMemory).not.toBeNull();
      full = false;
      buf.enqueue({ n: 7 }); // not a minute later yet
      expect(buf.inMemory).not.toBeNull();
      setSystemTime(new Date(Date.now() + 61_000));
      buf.enqueue({ n: 8 });
      expect(buf.inMemory).toBeNull();

      buf.close();
      buf = createBuffer(bufferPath); // it is in the file: a restart keeps it
      expect(buf.kept("definitions")).toBe("the list");
      expect(drain()).toEqual([2, 3, 4, 5, 6, 7, 8]);
    });

    it("sends what the memory took over once only", () => {
      buf = createBuffer(bufferPath);
      for (const n of [1, 2, 3]) buf.enqueue({ n });
      full = true;
      buf.enqueue({ n: 4 });
      expect(drain()).toEqual([1, 2, 3, 4]);
      full = false;
      setSystemTime(new Date(Date.now() + 61_000));
      buf.enqueue({ n: 5 });
      expect(buf.inMemory).toBeNull();
      expect(drain()).toEqual([5]);
    });

    it("keeps the rows of a file that could not even be opened", () => {
      buf = createBuffer(bufferPath);
      for (const n of [1, 2]) buf.enqueue({ n });
      buf.close();
      renameSync(bufferPath, `${bufferPath}.away`);
      mkdirSync(bufferPath); // can't be opened
      buf = createBuffer(bufferPath);
      buf.enqueue({ n: 3 });
      expect(buf.inMemory).toContain("SQLITE_CANTOPEN");
      rmdirSync(bufferPath);
      renameSync(`${bufferPath}.away`, bufferPath);
      setSystemTime(new Date(Date.now() + 61_000));
      buf.enqueue({ n: 4 });
      expect(buf.inMemory).toBeNull();
      expect(drain()).toEqual([1, 2, 3, 4]);
    });
  });

  it("close() is idempotent; post-close calls no-op instead of resurrecting the DB", () => {
    buf = createBuffer(bufferPath);
    buf.enqueue({ metric_id: "m1" });
    buf.close();
    buf.close(); // idempotent — must not throw

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // enqueue drops instead of reopening; warns once only.
      expect(buf.enqueue({ metric_id: "m2" })).toEqual({ dropped: 1, size: 0 });
      expect(buf.enqueue({ metric_id: "m3" })).toEqual({ dropped: 1, size: 0 });
      expect(warnSpy.mock.calls.length).toBe(1);
    } finally {
      warnSpy.mockRestore();
    }

    expect(buf.size()).toBe(0);
    expect(buf.oldestAgeSeconds()).toBe(0);
    expect(buf.batches(10).next().done).toBe(true);
    buf.ack(1); // no-op, must not throw
  });
});
