// The agent's own dashboard: the server and who may read it. The page is in
// dashboard-page.ts, what it says in dashboard-view.ts.
//
// Single Bun.serve() listener on port 10101 that serves the page and a JSON
// state endpoint. Read-only; never mutates agent state.
//
// Default-on; opt-out via ENABLE_DEBUG_DASHBOARD=false. Bind address
// + port configurable via DEBUG_DASHBOARD_HOST / DEBUG_DASHBOARD_PORT.
//
// Env exposure (`config`): explicit allowlist of agent-relevant variables. Every
// variable on the list goes through maskValue() (always — even
// non-sensitive entries are partially masked so accidental sharing of
// the dashboard UI never reveals a full token). Anything off the list
// is invisible to the dashboard regardless of name, and
// DEBUG_DASHBOARD_TOKEN — the dashboard's own bearer token — is never
// rendered at all, not even masked.
//
// The page asks for the state every 5s, and only while somebody looks at it.

import type { DashboardSnapshot } from "./types.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { DASHBOARD_PAGE } from "./dashboard-page.ts";

interface StateProvider {
  getSnapshot(): DashboardSnapshot;
}

/** Host header of a request to the loopback-bound dashboard: loopback only. */
export function isLoopbackHostHeader(host: string | null): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase();
  const name = h.startsWith("[") ? h.slice(0, h.indexOf("]") + 1) : h.replace(/:\d+$/, "");
  return name === "127.0.0.1" || name === "localhost" || name === "[::1]";
}

function isLoopbackHost(h: string): boolean {
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

// Constant-time compare for the dashboard when bound non-loopback. A browser
// can't send a bearer token by itself: it asks for a password (Basic), which is
// the same token, with any user name.
export function mayRead(authHeader: string | null, token: string): boolean {
  if (!token) return false;
  const [, scheme = "", rest = ""] = /^(\S+)\s+(.*)$/.exec(authHeader ?? "") ?? [];
  let given = "";
  if (scheme === "Bearer") given = rest;
  else if (scheme.toLowerCase() === "basic") {
    const pair = Buffer.from(rest, "base64").toString("utf8");
    given = pair.slice(pair.indexOf(":") + 1);
  }
  const hash = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(hash(given), hash(token));
}

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  // Nothing from elsewhere, and no other page may show it in a frame.
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

// Allowlist. Names matching `*_*` glob (e.g. PROMETHEUS_*) accept any
// suffix. Operators wanting more vars visible should fork — the
// default ships the minimum viable surface.
const ENV_ALLOWLIST: ReadonlyArray<string | RegExp> = [
  "AGENT_KEY",
  "CLOUD_SERVER_URL",
  "BROADCAST_LOGS",
  "ENABLE_DEBUG_DASHBOARD",
  "NODE_ENV",
  /^PROMETHEUS_/,
  /^DEBUG_DASHBOARD_/,
  /^HEARTBEAT_RELAY_/,
];

function isAllowed(key: string): boolean {
  for (const m of ENV_ALLOWLIST) {
    if (typeof m === "string" ? m === key : m.test(key)) return true;
  }
  return false;
}

// Values under 20 chars are fully masked — first4+last4 on a 9-char
// password would reveal 8 of its 9 characters. Longer values keep a
// 4+2 hint (enough to tell two keys apart, never enough to recover).
function maskValue(value: string): string {
  if (!value) return "";
  if (value.length < 20) return "****";
  return `${value.slice(0, 4)}…${value.slice(-2)}`;
}

// Never rendered, not even masked: the dashboard's own bearer token.
// It matches the /^DEBUG_DASHBOARD_/ allowlist entry, but displaying
// any part of it would leak the credential that protects this page.
const HIDDEN_ENV_KEYS = new Set(["DEBUG_DASHBOARD_TOKEN"]);

export function maskEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  const keys = Object.keys(env).sort();
  for (const k of keys) {
    if (!isAllowed(k)) continue;
    const v = env[k];
    if (typeof v !== "string") continue;
    out[k] = HIDDEN_ENV_KEYS.has(k) ? "•hidden•" : maskValue(v);
  }
  return out;
}


export interface DashboardOptions {
  port?: number;
  hostname?: string;
  state: StateProvider;
}

export interface DashboardServer {
  stop(): void;
  port: number;
  hostname: string;
}

export function startDashboard(opts: DashboardOptions): DashboardServer {
  // `Number(undefined)` is NaN and ?? doesn't catch NaN, so the documented
  // 10101 default never applied — use || to fall through NaN.
  const port = opts.port ?? (Number(process.env.DEBUG_DASHBOARD_PORT) || 10101);
  // Default to loopback. The dashboard is unauthenticated read-only and
  // exposes (masked) env + cloud URL + recent logs — binding 0.0.0.0 made it
  // readable by any pod on the cluster. Remote exposure requires an explicit
  // token (constant-time-checked below); without one a non-loopback request
  // is downgraded to loopback.
  let hostname = opts.hostname ?? process.env.DEBUG_DASHBOARD_HOST ?? "127.0.0.1";
  const token = process.env.DEBUG_DASHBOARD_TOKEN ?? "";
  if (!isLoopbackHost(hostname) && !token) {
    console.warn(
      `[WARN] DEBUG_DASHBOARD_HOST=${hostname} is non-loopback but DEBUG_DASHBOARD_TOKEN is unset — binding 127.0.0.1 instead. Set a bearer token to expose the dashboard remotely.`,
    );
    hostname = "127.0.0.1";
  }
  const authRequired = !isLoopbackHost(hostname);

  const server = Bun.serve({
    port,
    hostname,
    // Never serve Bun's development error page — it renders stack
    // traces (paths, env hints) to whoever can reach the port.
    development: false,
    // With `development: false` Bun lets a second process listen on the same
    // port, and each request goes to one of the two at random.
    reusePort: false,
    error() {
      return new Response("Internal Server Error", { status: 500 });
    },
    fetch(req) {
      const url = new URL(req.url);
      // Health check stays open; everything else requires the bearer token
      // when bound non-loopback.
      if (authRequired && url.pathname !== "/healthz" && !mayRead(req.headers.get("authorization"), token)) {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="Observer Agent: DEBUG_DASHBOARD_TOKEN is the password", charset="UTF-8"' },
        });
      }
      // On loopback the dashboard has no token, so a web page that rebinds
      // its own DNS name to 127.0.0.1 could read it from the operator's
      // browser. Such a request carries the page's Host; refuse it.
      if (!authRequired && url.pathname !== "/healthz" && !isLoopbackHostHeader(req.headers.get("host"))) {
        return new Response("Forbidden", { status: 403 });
      }
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response(DASHBOARD_PAGE, { headers: PAGE_HEADERS });
      }
      if (url.pathname === "/api/state") {
        // A broken snapshot provider must not kill the state endpoint with a
        // stack trace: degrade to a minimal JSON error instead.
        try {
          return new Response(JSON.stringify(opts.state.getSnapshot()), { headers: JSON_HEADERS });
        } catch {
          return new Response(JSON.stringify({ error: "snapshot_failed" }), { status: 500, headers: JSON_HEADERS });
        }
      }
      if (url.pathname === "/healthz") {
        return new Response("ok", {
          headers: { "Content-Type": "text/plain" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  return {
    port: server.port ?? port,
    hostname: typeof server.hostname === "string" ? server.hostname : hostname,
    stop() {
      server.stop(true);
    },
  };
}
