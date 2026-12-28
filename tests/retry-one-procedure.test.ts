// One procedure for time limits and retries (src/retry.ts, @observer/retry).
// This test reads the agent's code and fails when a file grows its own again.
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "../src");
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((p) => p.endsWith(".ts"))
  .map((p) => ({ path: relative(SRC, join(SRC, p)), code: withoutComments(readFileSync(join(SRC, p), "utf8")) }));

const RULES: { what: string; instead: string; found: RegExp; except?: string[] }[] = [
  { what: "its own time limit", instead: "withLimit, within or startLimit", found: /AbortSignal\.timeout\(|Promise\.race\(|new AbortController\(/, except: ["dashboard-page.ts"] }, // the page's own script, in the reader's browser
  { what: "its own backoff", instead: "waitBefore with a policy", found: /\*\s*2\s*\*\*|Math\.pow\(2,/, except: ["sources/otlp/decode.ts"] }, // a histogram's bucket bounds
  { what: "its own sleep", instead: "sleep from src/retry.ts", found: /new Promise(<[^>]*>)?\(\((\w+)\)\s*=>\s*setTimeout\(\2,/ },
  {
    what: "its own timer",
    instead: "withLimit, or scheduleEvery for a job that repeats",
    found: /(?<!\.)\bsetTimeout\(/,
    except: [
      "schedule.ts", // starts the checks
      "definitions-refresh.ts", // starts the next fetch; the wait comes from waitBefore
      "jobs/runner.ts", // starts the next poll; the same
      "index.ts", // starts the next drain; the same
      "dashboard-page.ts", // the page's own script, in the reader's browser
      "prober/main.ts", // ends the process when stopping takes too long
      // A socket's limit is part of what the check measures, and ends the socket itself.
      "sources/tcp.ts",
      "sources/tls_cert.ts",
      "sources/websocket.ts",
      "prober/sources.ts",
      "sources/icmp.ts", // the same for the ping program
    ],
  },
];

describe("one procedure for time limits and retries", () => {
  it("reads the agent's code", () => {
    expect(files.length).toBeGreaterThan(40);
  });

  for (const { what, instead, found, except = [] } of RULES) {
    it(`no file has ${what} (use ${instead})`, () => {
      const own = files.filter((f) => f.path !== "retry.ts" && found.test(f.code)).map((f) => f.path);
      expect(own.filter((p) => !except.includes(p))).toEqual([]);
      // An exception that is no longer needed goes.
      expect(except.filter((p) => !own.includes(p))).toEqual([]);
    });
  }
});
