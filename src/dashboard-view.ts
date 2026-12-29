// What the agent's dashboard says, worked out on the agent: the page only draws
// it. Pure, so tests can read every sentence.

import { probeValueUnit } from "@observer/probe-config";
import { agentReason } from "@observer/probe-config/reasons";
import { AGENT_ENV } from "@observer/protocol";
import { spell, type CloudLinkState } from "./cloud-link.ts";
import type { DashboardNotice, DashboardSnapshot, MetricDefinition } from "./types.ts";

/**
 * A URL for display: no userinfo (http://user:pass@host), query or
 * fragment, which can carry credentials. Unparseable input shows as "".
 */
export function redactUrl(u: string | null | undefined): string {
  if (!u) return "";
  try {
    const p = new URL(u);
    p.username = "";
    p.password = "";
    p.search = "";
    p.hash = "";
    return p.toString();
  } catch {
    return "";
  }
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

/**
 * What a check looks at, short enough for one line. Nothing that can be secret:
 * no query part of a URL, no headers, and for a database only the name of the
 * variable that holds its address.
 */
export function describeTarget(d: Pick<MetricDefinition, "source_type" | "source_config" | "query">): string {
  const c = (d.source_config ?? {}) as Record<string, unknown>;
  const at = (host: unknown, port: unknown): string => [text(host), text(port)].filter(Boolean).join(":");
  switch (d.source_type ?? "prometheus") {
    case "prometheus":
    case "gcp_monitoring":
    case "datadog":
      return text(c.query) || text(d.query);
    case "http":
    case "mtls_http":
    case "websocket":
      return redactUrl(text(c.url));
    case "tcp":
      return at(c.host, c.port);
    case "tls_cert":
      return at(c.host, c.port ?? 443);
    case "dns":
      return `${text(c.record_type) || "A"} ${text(c.domain)}`.trim();
    case "domain_expiry":
      return text(c.domain);
    case "icmp":
      return text(c.host);
    case "grpc":
      return [at(c.host, c.port), text(c.service)].filter(Boolean).join(" ");
    case "database":
      return [text(c.kind), text(c.connection_string_ref)].filter(Boolean).join(" ");
    case "loki":
      return text(c.query) || redactUrl(text(c.base_url));
    case "elasticsearch":
      return [redactUrl(text(c.base_url)), text(c.index)].filter(Boolean).join(" ");
    case "azure_monitor":
      return [text(c.metric_name), text(c.resource_id).split("/").pop()].filter(Boolean).join(" ");
    case "cloudwatch":
      return [text(c.namespace), text(c.metric_name), text(c.region)].filter(Boolean).join(" ");
    case "otlp":
      return text(c.metric_name);
    case "custom":
      return text(c.probe_name) || text(c.name);
    case "host":
      return [`this host, ${text(c.metric) || "cpu"}`, text(c.mountpoint)].filter(Boolean).join(" ");
    default:
      return "";
  }
}

export const describeUnit = (d: Pick<MetricDefinition, "source_type" | "source_config">): string | null =>
  probeValueUnit(d.source_type ?? "prometheus", d.source_config);

/** The words for a reason code: what it means, and what to do. */
export function describeReason(code: string | null): { label: string; hint: string | null } | null {
  if (!code) return null;
  const r = agentReason(code);
  return { label: r?.label ?? code, hint: r?.hint ?? null };
}

const LETTER: Record<string, string> = { healthy: "h", degraded: "d", unhealthy: "u" };
export const RECENT_RUNS = 30;
/** The last runs of a check, one letter each (h, d, u, n for no data), oldest first. */
export const addRun = (recent: string, status: string): string => (recent + (LETTER[status] ?? "n")).slice(-RECENT_RUNS);

// ───────────────────────── Settings ──────────────────────────────────

// Settings whose value says nothing secret: switches, numbers, paths and
// addresses. Any other one that is set shows as "set", without its value.
const SHOWN = new Set([
  "PROMETHEUS_BASIC_AUTH_ENABLED",
  "VERBOSE",
  "BROADCAST_LOGS",
  "LOG_BROADCAST_LEVEL",
  "SKIP_SSL_VERIFICATION",
  "DEBUG_DASHBOARD_PORT",
  "DEBUG_DASHBOARD_HOST",
  "BUFFER_PATH",
  "BUFFER_MAX_ROWS",
  "HEARTBEAT_RELAY_ENABLED",
  "HEARTBEAT_RELAY_HOST",
  "HEARTBEAT_RELAY_PORT",
  "OBSERVER_OTLP_DISABLE",
  "OBSERVER_OTLP_LISTEN_ADDR",
  "OBSERVER_OTLP_MAX_BUFFER_POINTS",
  "OBSERVER_OTLP_MAX_BODY_BYTES",
  "OBSERVER_PROBE_SECRET_REFS",
  "OBSERVER_PROBE_REFS_PREFIX_ONLY",
  "OBSERVER_PROBE_ALLOW_METADATA_TARGETS",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
]);
const URLS = new Set(["CLOUD_SERVER_URL", "PROMETHEUS_SERVER_URL", "HTTPS_PROXY", "HTTP_PROXY"]);

/** Every setting that is set on this host, by name. Values only where they can't be secret. */
export function describeSettings(env: Record<string, string | undefined>): DashboardSnapshot["settings"] {
  return AGENT_ENV.filter((v) => (v.scope === "agent" || URLS.has(v.name) || SHOWN.has(v.name)) && env[v.name])
    .map((v) => {
      const value = env[v.name] as string;
      const shown = v.secret ? null : URLS.has(v.name) ? redactUrl(value) || null : SHOWN.has(v.name) ? value : null;
      return { name: v.name, value: shown };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ───────────────────────── What needs a look ─────────────────────────

const plural = (n: number, one: string): string => `${n.toLocaleString("en")} ${one}${n === 1 ? "" : "s"}`;

export interface NoticeInput {
  now: number;
  link: CloudLinkState;
  /** The last send of results failed while the heartbeat works. */
  sendProblem: string | null;
  waiting: number | null;
  dropped: number;
  refused: number;
  /** Why the queue is only in memory, or null when it is on disk. */
  queueInMemory: string | null;
  queuePath: string;
  clockOffsetS: number | null;
  /** Running on the list of the last run. */
  keptList: boolean;
  definitionsProblem: string | null;
  tlsVerificationOff: boolean;
  plainHttp: boolean;
}

/** What is wrong with the agent itself, the most important first. Checks speak for themselves in the list. */
export function noticesFor(s: NoticeInput): DashboardNotice[] {
  const out: DashboardNotice[] = [];
  const add = (level: DashboardNotice["level"], code: string, title: string, body: string) => out.push({ level, code, title, text: body });
  const waits = s.waiting ? ` ${plural(s.waiting, "result")} ${s.waiting === 1 ? "waits" : "wait"} on this machine` : "";

  const { problem, down_since } = s.link;
  if (problem) {
    const since = down_since ? ` It has been like this for ${spell(s.now - Date.parse(down_since))}.` : "";
    const then = waits && problem.code !== "key_in_use" ? `${waits} until the connection is back.` : "";
    add("error", problem.code, problem.title, `${problem.text}${since}${then}`);
  } else if (s.sendProblem) {
    add("error", "results_not_sent", "Results are not getting through", `Observer answers the heartbeat, but the last results were not taken. ${s.sendProblem}.${waits && `${waits}.`}`);
  } else if (s.definitionsProblem) {
    add("warn", "list_not_read", "The list of checks can't be read", `${s.definitionsProblem}. The agent goes on with the list it has, and tries again.`);
  }
  if (s.keptList) {
    add("warn", "kept_list", "Running the checks of the last run", "The current list has not arrived yet. Changes made in Observer since then come with it.");
  }
  if (s.clockOffsetS !== null) {
    const by = spell(Math.abs(s.clockOffsetS) * 1000);
    add(
      "warn",
      "clock",
      `This host's clock is ${by} ${s.clockOffsetS > 0 ? "ahead" : "behind"}`,
      `${s.clockOffsetS > 120 ? "Observer refuses results dated more than two minutes ahead." : "Results carry the wrong time."} Set the clock, best with a time service such as NTP.`,
    );
  }
  if (s.queueInMemory !== null) {
    add(
      "warn",
      "queue_in_memory",
      "Unsent results are kept in memory only",
      `The file at ${s.queuePath} can't be used (${s.queueInMemory}), so a restart during an outage loses them. Check the folder's rights and free space, or set BUFFER_PATH.`,
    );
  }
  if (s.dropped > 0) {
    add("warn", "dropped", `${plural(s.dropped, "result")} ${s.dropped === 1 ? "was" : "were"} dropped`, "The queue was full, so the oldest made room. BUFFER_MAX_ROWS sets how many it holds.");
  }
  if (s.refused > 0) {
    add("warn", "refused_results", `Observer refused ${plural(s.refused, "result")}`, "The log says which and why. A wrong clock is the usual reason.");
  }
  if (s.tlsVerificationOff) {
    add("warn", "tls_off", "Observer's certificate is not checked", "SKIP_SSL_VERIFICATION is on, so somebody on the way could read the agent's key. Use it for development only.");
  }
  if (s.plainHttp) {
    add("warn", "plain_http", "The connection to Observer is not encrypted", "CLOUD_SERVER_URL starts with http://. The agent's key can be read on the way. Use https://.");
  }
  return out;
}
