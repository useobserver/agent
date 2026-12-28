// Local write-ahead buffer for unsent metric payloads.
//
// SQLite-backed (bun:sqlite) so it survives agent restarts. Every result is
// written here first; the drain controller sends them on. The same file keeps
// the last list of checks, to start from when the cloud can't be reached
// (last-definitions.ts). Capped at MAX_ROWS rows: oldest entries are evicted
// beyond the cap and the eviction is logged so operators notice persistent
// outages.
//
// When the file can't be written (a full disk, missing rights), the queue goes
// on in memory and moves back into the file once that works again. Every result
// passes through here, so without it a full disk would stop all of them, with
// Observer in reach.

import { Database } from "bun:sqlite";
import { renameSync } from "node:fs";
import type { BufferAccess, BufferEnqueueResult, BufferRow } from "./types.ts";

interface CreateBufferOptions {
  maxRows?: number;
}

// One row = one sample (~300 bytes). 200k rows is ~60 MB on disk and holds a
// 50-metric, 30s-interval agent's output for ~33 h of cloud outage (10k held
// ~100 min). The drain posts 100-row batches per 1 s tick, so a full buffer
// empties in ~35 min after the cloud returns.
const DEFAULT_BUFFER_MAX_ROWS = 200000;

// After this many damaged files since the start the disk itself is suspect:
// stay in memory instead of leaving one more file behind each time.
const MAX_RECOVERIES = 3;

// While the queue is only in memory: how often to look at the file again, and
// how much has to fit into it, so that the last free kilobyte doesn't count as
// "works again".
const TRY_FILE_EVERY_MS = 60_000;
const ROOM_BYTES = 256 * 1024;

// Resolve the eviction cap defensively: a non-numeric/empty BUFFER_MAX_ROWS
// (Number("foo")=NaN, Number("")=0) must NOT disable eviction — that would let
// the SQLite WAL grow until the disk fills. Prefer the explicit option, then
// the env, then the default. Same guard as the postgres timeout / dashboard
// port fixes.
export function resolveBufferCap(maxRows?: unknown, envRaw?: unknown): number {
  const optMax = Number(maxRows);
  if (Number.isFinite(optMax) && optMax > 0) return Math.trunc(optMax);
  const envMax = Number(envRaw);
  if (Number.isFinite(envMax) && envMax > 0) return Math.trunc(envMax);
  return DEFAULT_BUFFER_MAX_ROWS;
}

// SQLITE_CORRUPT / SQLITE_NOTADB mean the file on disk is not (or no
// longer) a usable database. Bun's SQLiteError carries `code`; match
// the message too as belt-and-suspenders across bun versions.
function isCorruptionError(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null | undefined;
  const code = typeof e?.code === "string" ? e.code : "";
  const message = typeof e?.message === "string" ? e.message : "";
  return (
    /SQLITE_CORRUPT|SQLITE_NOTADB/i.test(code) ||
    /database disk image is malformed|file is not a database/i.test(message)
  );
}

// The file is whole, but it can't be written: no space, no rights, a disk or a
// network share that fails.
function isWriteError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^SQLITE_(FULL|IOERR|READONLY|CANTOPEN)/.test(code);
}

function errText(error: unknown): string {
  const e = error as { code?: unknown; message?: unknown } | null | undefined;
  const code = typeof e?.code === "string" ? `${e.code}: ` : "";
  return `${code}${e instanceof Error ? e.message : String(error)}`;
}

// Move an unusable file (+ -wal/-shm siblings) aside, so the next open starts
// with an empty one.
function moveAside(bufferPath: string, error: unknown): void {
  const quarantine = `${bufferPath}.corrupt-${Date.now()}`;
  console.error(
    `[buffer] ERROR: SQLite buffer at ${bufferPath} is corrupt (${errText(error)}). ` +
      `Moving it aside to ${quarantine} and recreating an empty buffer. ` +
      `Any samples buffered in the old file are lost.`,
  );
  for (const ext of ["", "-wal", "-shm"]) {
    try {
      renameSync(`${bufferPath}${ext}`, `${quarantine}${ext}`);
    } catch {
      /* sibling may not exist */
    }
  }
}

// No explicit index on id: `id INTEGER PRIMARY KEY` IS the rowid, so
// the old idx_metric_buffer_id was redundant. Existing databases that
// still carry it keep working — we just stop creating it.
const CREATE_TABLES = `
  CREATE TABLE IF NOT EXISTS metric_buffer (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE TABLE IF NOT EXISTS kept (
    name TEXT PRIMARY KEY,
    text TEXT NOT NULL
  );
`;

interface Opened {
  db: Database;
  /** Why the rows are only in memory; null while they are in the file. */
  inMemory: string | null;
}

function openInMemory(why: unknown): Opened {
  const db = new Database(":memory:");
  db.exec(CREATE_TABLES);
  return { db, inMemory: errText(why) };
}

// Open the buffer database defensively. A garbage file often opens
// fine and only fails on the first real statement, so the pragmas plus
// a cheap post-open probe (SELECT count(*)) run inside the same guard.
//
// - Corrupt / not-a-database → rename the file (+ -wal/-shm siblings)
//   to `<name>.corrupt-<epoch>` and recreate empty. Old samples are
//   lost, but the buffer works again instead of throwing on every call.
// - Anything else unrecoverable (SQLITE_FULL, permissions, …) → fall
//   back to an IN-MEMORY database. Non-persistent, but delivering
//   recent samples beats delivering none.
function openFile(bufferPath: string): Opened {
  const db = new Database(bufferPath);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    // A backup or another program may hold the file for a moment.
    db.exec("PRAGMA busy_timeout = 2000");
    // Cheap corruption probe — touches page 1 so a bad file fails
    // here, at open time, not on the first enqueue mid-flight.
    db.prepare("SELECT count(*) AS n FROM sqlite_master").get();
    db.exec(CREATE_TABLES);
    return { db, inMemory: null };
  } catch (error) {
    try {
      db.close();
    } catch {
      /* already unusable */
    }
    throw error;
  }
}

function openDatabase(bufferPath: string): Opened {
  const attempt = (): Opened => openFile(bufferPath);

  try {
    return attempt();
  } catch (openError) {
    if (isCorruptionError(openError)) {
      moveAside(bufferPath, openError);
      try {
        return attempt();
      } catch (retryError) {
        console.error(
          `[buffer] ERROR: recreating the buffer at ${bufferPath} failed too (${errText(retryError)}). ` +
            `Falling back to a NON-PERSISTENT in-memory buffer — samples will not survive a restart.`,
        );
        return openInMemory(retryError);
      }
    }
    console.error(
      `[buffer] ERROR: cannot open SQLite buffer at ${bufferPath} (${errText(openError)}). ` +
        `Falling back to a NON-PERSISTENT in-memory buffer — samples will not survive a restart.`,
    );
    return openInMemory(openError);
  }
}

export function createBuffer(bufferPath: string, { maxRows }: CreateBufferOptions = {}): BufferAccess {
  const cap = resolveBufferCap(maxRows, process.env.BUFFER_MAX_ROWS);
  console.log(`[INFO] Queue ${bufferPath}: at most ${cap.toLocaleString("en")} entries.`);

  // INSERT → COUNT → DELETE-oldest as one atomic unit so a crash
  // between statements can't leave the buffer above cap or the count
  // observed by a concurrent reader mid-eviction.
  const connect = ({ db, inMemory }: Opened) => {
    const count = db.prepare("SELECT COUNT(*) AS n FROM metric_buffer");
    const insert = db.prepare("INSERT INTO metric_buffer (payload) VALUES (?)");
    const deleteOldest = db.prepare(
      "DELETE FROM metric_buffer WHERE id IN (SELECT id FROM metric_buffer ORDER BY id ASC LIMIT ?)"
    );
    return {
      db,
      inMemory,
      count,
      selectBatch: db.prepare("SELECT id, payload FROM metric_buffer ORDER BY id ASC LIMIT ?"),
      deleteById: db.prepare("DELETE FROM metric_buffer WHERE id = ?"),
      kept: db.prepare("SELECT text FROM kept WHERE name = ?"),
      keep: db.prepare("INSERT INTO kept (name, text) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET text = ?2 WHERE text <> ?2"),
      oldest: db.prepare("SELECT created_at FROM metric_buffer ORDER BY id ASC LIMIT 1"),
      enqueueTx: db.transaction((json: string): BufferEnqueueResult => {
        insert.run(json);
        const row = count.get() as { n: number };
        if (row.n > cap) {
          const overflow = row.n - cap;
          deleteOldest.run(overflow);
          return { dropped: overflow, size: cap };
        }
        return { dropped: 0, size: row.n };
      }),
    };
  };

  // Ids go on above the old ones: a batch read from the old database may still
  // be on its way, and acking it must not delete new rows.
  const openAbove = (opened: Opened) => {
    opened.db.prepare("DELETE FROM sqlite_sequence WHERE name = 'metric_buffer'").run();
    opened.db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('metric_buffer', ?)").run(Date.now());
    return connect(opened);
  };

  const first = openDatabase(bufferPath);
  let conn = first.inMemory === null ? connect(first) : openAbove(first);

  // Everything `from` holds, with the same ids, into `to`.
  const copyInto = (to: Database, from: Database): void => {
    const row = to.prepare("INSERT OR REPLACE INTO metric_buffer (id, payload, created_at) VALUES (?, ?, ?)");
    const text = to.prepare("INSERT OR REPLACE INTO kept (name, text) VALUES (?, ?)");
    for (const r of from.query("SELECT id, payload, created_at FROM metric_buffer ORDER BY id").iterate() as Iterable<{ id: number; payload: string; created_at: number }>) {
      row.run(r.id, r.payload, r.created_at);
    }
    for (const k of from.query("SELECT name, text FROM kept").all() as Array<{ name: string; text: string }>) text.run(k.name, k.text);
  };

  let triedFileAt = Date.now();
  // The rows in the file that the memory took over: they are not to be sent twice.
  let tookOver = 0;

  function goOnInMemory(why: unknown): void {
    const opened = openInMemory(why);
    try {
      opened.db.transaction(() => copyInto(opened.db, conn.db))();
      tookOver = (conn.db.query("SELECT max(id) AS id FROM metric_buffer").get() as { id: number | null }).id ?? 0;
    } catch {
      /* unreadable too: they stay in the file, and are sent once it works again */
    }
    try {
      conn.db.close();
    } catch {
      /* already unusable */
    }
    conn = openAbove(opened);
    triedFileAt = Date.now();
    console.error(
      `[buffer] ERROR: cannot write to ${bufferPath} (${errText(why)}). Going on in memory: results are still sent, ` +
        `but unsent ones will not survive a restart. Trying the file again every minute.`,
    );
  }

  function backToTheFile(): void {
    if (conn.inMemory === null || recoveries > MAX_RECOVERIES || Math.abs(Date.now() - triedFileAt) < TRY_FILE_EVERY_MS) return;
    triedFileAt = Date.now();
    let file: Opened | null = null;
    try {
      const opened = (file = openFile(bufferPath));
      opened.db.prepare("INSERT OR REPLACE INTO kept (name, text) VALUES ('room', zeroblob(?))").run(ROOM_BYTES);
      opened.db.prepare("DELETE FROM kept WHERE name = 'room'").run();
      const memory = conn.db;
      opened.db.transaction(() => {
        opened.db.prepare("DELETE FROM metric_buffer WHERE id <= ?").run(tookOver);
        copyInto(opened.db, memory);
      })();
      conn = openAbove(opened);
      memory.close();
      tookOver = 0;
      console.log(`[buffer] ${bufferPath} can be written again: unsent results are back on disk.`);
    } catch {
      try {
        file?.db.close();
      } catch {
        /* already unusable */
      }
    }
  }

  // Damage further into the file (a power cut, a failing disk) passes the
  // check at open and fails on every statement after it. Without this the
  // agent would send neither samples nor heartbeats until someone deletes
  // the file by hand, restarts included.
  let recoveries = 0;
  function run<T>(fn: (c: typeof conn) => T): T {
    try {
      return fn(conn);
    } catch (error) {
      if (closed) throw error;
      if (!isCorruptionError(error)) {
        if (conn.inMemory !== null || !isWriteError(error)) throw error;
        goOnInMemory(error);
        return fn(conn);
      }
      recoveries += 1;
      try {
        conn.db.close();
      } catch {
        /* already unusable */
      }
      moveAside(bufferPath, error);
      if (recoveries > MAX_RECOVERIES) {
        console.error(
          `[buffer] ERROR: the buffer at ${bufferPath} was damaged ${recoveries} times since the start. ` +
            `Falling back to a NON-PERSISTENT in-memory buffer — samples will not survive a restart.`,
        );
      }
      conn = openAbove(recoveries > MAX_RECOVERIES ? openInMemory(error) : openDatabase(bufferPath));
      return fn(conn);
    }
  }

  // Post-close guard: a closed buffer must never resurrect the DB or
  // throw on a late call — enqueue drops (warn once), reads report
  // empty, batches yields nothing, ack no-ops, close is idempotent.
  let closed = false;
  let warnedClosedEnqueue = false;

  function enqueue(payload: unknown): BufferEnqueueResult {
    if (closed) {
      if (!warnedClosedEnqueue) {
        warnedClosedEnqueue = true;
        console.warn("[buffer] enqueue after close(); dropping sample. (Logged once.)");
      }
      return { dropped: 1, size: 0 };
    }
    const json = JSON.stringify(payload);
    backToTheFile();
    return run((c) => c.enqueueTx(json));
  }

  function size(): number {
    if (closed) return 0;
    return run((c) => c.count.get() as { n: number }).n;
  }

  function oldestAgeSeconds(): number {
    if (closed) return 0;
    const row = run((c) => c.oldest.get() as { created_at: number } | null);
    if (!row) return 0;
    const nowSec = Math.floor(Date.now() / 1000);
    return Math.max(0, nowSec - row.created_at);
  }

  function* batches(batchSize: number = 50): Generator<BufferRow[], void, unknown> {
    while (!closed) {
      const rows = run((c) => c.selectBatch.all(batchSize) as BufferRow[]);
      if (rows.length === 0) return;
      yield rows;
    }
  }

  function ack(id: number): void {
    if (closed) return;
    run((c) => c.deleteById.run(id));
  }

  function keep(name: string, text: string): void {
    if (closed) return;
    run((c) => c.keep.run(name, text));
  }

  function kept(name: string): string | null {
    if (closed) return null;
    return run((c) => c.kept.get(name) as { text: string } | null)?.text ?? null;
  }

  function close(): void {
    if (closed) return;
    closed = true;
    conn.db.close();
  }

  return {
    enqueue,
    size,
    oldestAgeSeconds,
    batches,
    ack,
    keep,
    kept,
    close,
    MAX_ROWS: cap,
    path: bufferPath,
    get inMemory() {
      return conn.inMemory;
    },
  };
}

let singleton: BufferAccess | null = null;

function getSingleton(): BufferAccess {
  if (!singleton) {
    const defaultPath = process.env.BUFFER_PATH || "./observer-agent-buffer.db";
    singleton = createBuffer(defaultPath);
  }
  return singleton;
}

const bufferAccess: BufferAccess = {
  enqueue: (payload) => getSingleton().enqueue(payload),
  size: () => getSingleton().size(),
  oldestAgeSeconds: () => getSingleton().oldestAgeSeconds(),
  batches: (batchSize?: number) => getSingleton().batches(batchSize),
  ack: (id: number) => getSingleton().ack(id),
  keep: (name, text) => getSingleton().keep(name, text),
  kept: (name) => getSingleton().kept(name),
  close: () => {
    // Keep the (now closed) instance around instead of nulling it —
    // nulling let any later call resurrect a fresh DB after shutdown.
    // The closed instance no-ops every call instead.
    if (singleton) singleton.close();
  },
  get MAX_ROWS(): number {
    return getSingleton().MAX_ROWS;
  },
  get path(): string {
    return getSingleton().path;
  },
  get inMemory(): string | null {
    return getSingleton().inMemory;
  },
};

export default bufferAccess;
