// agent/index.ts — Bun runtime entry point.

// Must stay the first import: it answers `--version` and exits before any other
// module opens a file or a port.
import "./version-flag.ts";
import crypto from "node:crypto";
import os from "node:os";
import pkg from "../package.json" with { type: "json" };
import buffer, { createBuffer } from "./buffer.ts";
import { createDrainController } from "./drain.ts";
import { startDashboard, maskEnv, redactUrl } from "./dashboard.ts";
import { getOtlpReceiver } from "./sources/otlp/receiver.ts";
import sources from "./sources/index.ts";
import { buildPrometheusHeaders, describePrometheusAuth } from "./sources/prometheus-auth.ts";
import { describeCustomProbes } from "./sources/custom/registry.ts";
import { getBuildInfo } from "./build-info.ts";
import { createClockWatch } from "./clock-check.ts";
import { evaluate } from "./evaluator.ts";
import { createDefinitionsRefresher } from "./definitions-refresh.ts";
import { createLastDefinitions } from "./last-definitions.ts";
import { RETRY, waitBefore, within, withLimit } from "./retry.ts";
import { scheduleEvery, type ScheduleOptions, type SchedulerHandle } from "./schedule.ts";
import { DEFINITIONS_VERSION_HEADER, HEARTBEAT_RELAY_CLOUD_PATH, type HeartbeatRelayBatch } from "@observer/protocol";
import {
  createRelayForwarder,
  createRelayHandler,
  describeRelayBind,
  resolveRelayConfig,
  startRelayServer,
  type RelayServer,
} from "./heartbeat-relay.ts";
import { AGENT_SUSPENDED_CODE, cloudErrorCode, createSuspendedNotice } from "./cloud-errors.ts";
import { createJobRunner } from "./jobs/runner.ts";
import { createProbeTestHandler } from "./jobs/probe-test.ts";
import { createCloudwatchListMetricsHandler } from "./jobs/cloudwatch-list-metrics.ts";
import { classifyNetError } from "./sources/net-errors.ts";
import type {
  BufferAccess,
  DashboardSnapshot,
  DrainController,
  HeartbeatPayload,
  HeartbeatResponse,
  MetricDefinition,
  MetricSamplePayload,
} from "./types.ts";

// Defaults.
const DEFAULT_CLOUD_SERVER_URL = "https://use.observer";
const DEFAULT_PROMETHEUS_BASIC_AUTH_ENABLED = "true";
const DEFAULT_PROMETHEUS_USERNAME = "admin";
const DEFAULT_PROMETHEUS_PASSWORD = "";
const DEFAULT_VERBOSE = "false";
const DEFAULT_BROADCAST_LOGS = "false";
const DEFAULT_LOG_BROADCAST_LEVEL = "WARN";
// Secure by default: TLS cert verification is ON for the cloud channel.
// Operators may opt out only by explicitly setting SKIP_SSL_VERIFICATION=true
// (local/self-signed dev), and the agent warns loudly at boot when they do.
const DEFAULT_SKIP_SSL_VERIFICATION = "false";
const DEFAULT_ENABLE_DEBUG_DASHBOARD = "true";

const LEVEL_RANK: Record<string, number> = {
  DEBUG: 10,
  INFO: 20,
  WARN: 30,
  WARNING: 30,
  ERROR: 40,
};

const {
  CLOUD_SERVER_URL = DEFAULT_CLOUD_SERVER_URL,
  PROMETHEUS_SERVER_URL,
  AGENT_KEY,
  PROMETHEUS_BASIC_AUTH_ENABLED = DEFAULT_PROMETHEUS_BASIC_AUTH_ENABLED,
  PROMETHEUS_USERNAME = DEFAULT_PROMETHEUS_USERNAME,
  PROMETHEUS_PASSWORD = DEFAULT_PROMETHEUS_PASSWORD,
  PROMETHEUS_BEARER_TOKEN,
  PROMETHEUS_TENANT_ID,
  PROMETHEUS_HEADERS,
  VERBOSE = DEFAULT_VERBOSE,
  BROADCAST_LOGS = DEFAULT_BROADCAST_LOGS,
  LOG_BROADCAST_LEVEL = DEFAULT_LOG_BROADCAST_LEVEL,
  SKIP_SSL_VERIFICATION = DEFAULT_SKIP_SSL_VERIFICATION,
  ENABLE_DEBUG_DASHBOARD = DEFAULT_ENABLE_DEBUG_DASHBOARD,
} = process.env;

const broadcastThreshold = LEVEL_RANK[String(LOG_BROADCAST_LEVEL).toUpperCase()] ?? LEVEL_RANK.WARN;
const isVerbose = VERBOSE === "true";
const skipSslVerification = SKIP_SSL_VERIFICATION === "true";
if (skipSslVerification) {
  console.warn(
    "[WARN] SKIP_SSL_VERIFICATION=true — TLS certificate verification is DISABLED on the cloud channel. " +
      "The AGENT_KEY is exposed to man-in-the-middle interception. Use only for local/self-signed dev.",
  );
}

// Plain http to a non-loopback cloud: anyone on the path can read AGENT_KEY
// and serve the agent its own metric definitions (which choose what it
// probes and where). Prober mode refuses http outright; the org agent keeps
// allowing it for local development, but says so loudly.
try {
  const cloud = new URL(CLOUD_SERVER_URL);
  const host = cloud.hostname.replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || host === "::1" || /^127\./.test(host);
  if (cloud.protocol === "http:" && !loopback) {
    console.warn(
      "[WARN] CLOUD_SERVER_URL uses plain http:// to a non-local host. The AGENT_KEY and the metric " +
        "definitions travel unencrypted and can be read or replaced in transit. Use https://.",
    );
  }
} catch {
  /* invalid URL: the first cloud call fails and logs it */
}

if (!PROMETHEUS_SERVER_URL) {
  console.warn(
    "[WARN] PROMETHEUS_SERVER_URL not set — prometheus-type metrics will report no_data; " +
      "active probes (http, tcp, dns, ...) work normally.",
  );
}
// Prometheus auth: explain a misconfiguration once, at boot, by variable
// name only (values are credentials). Probes report the matching no_data
// reason (prometheus_auth_conflict / prometheus_headers_invalid) until fixed.
if (PROMETHEUS_SERVER_URL) {
  const promAuth = {
    prometheusBasicAuthEnabled: PROMETHEUS_BASIC_AUTH_ENABLED === "true",
    prometheusUsername: PROMETHEUS_USERNAME,
    prometheusPassword: PROMETHEUS_PASSWORD,
    prometheusBearerToken: PROMETHEUS_BEARER_TOKEN,
    prometheusTenantId: PROMETHEUS_TENANT_ID,
    prometheusHeaders: PROMETHEUS_HEADERS,
  };
  const built = buildPrometheusHeaders(promAuth);
  if (!built.ok) console.error(`[ERROR] Prometheus auth: ${built.error}`);
  else console.log(`[INFO] Prometheus auth: ${describePrometheusAuth(promAuth)}`);
}
if (!AGENT_KEY) {
  console.error("[ERROR] AGENT_KEY is mandatory.");
  process.exit(1);
}

// Single source of truth: the agent's package.json. Bumping the package
// version + pushing an `agent-v<semver>` tag both stamps the GHCR image
// AND propagates the new version to every heartbeat, which is what the
// dashboard renders next to the agent.
const AGENT_VERSION = (pkg as { version: string }).version;
const HEARTBEAT_INTERVAL_MS = 30_000;
const AGENT_STARTED_AT = new Date().toISOString();
const activeSourceTypes = new Set<string>();

// ───────────────────────── Dashboard state mirror ────────────────────
//
// Updated by the heartbeat loop, drain loop, and probe scheduler. The
// dashboard reads via getSnapshot(); never mutates.

interface DefinitionState {
  source_type: string;
  interval_minutes: number;
  push_interval_minutes: number;
  last_status: string | null;
  last_value: number | null;
  last_at: string | null;
  last_reason: string | null;
  healthy_operation: string | null;
  healthy_value: number | null;
  unhealthy_operation: string | null;
  unhealthy_value: number | null;
}

const definitionState = new Map<string, DefinitionState>();
let lastHeartbeatAt: string | null = null;
let lastHeartbeatOk: boolean | null = null;
let lastHeartbeatError: string | null = null;
let lastPostAt: string | null = null;
let lastPostOk: boolean | null = null;
let lastPostError: string | null = null;
let lastPromProbeAt: string | null = null;
let lastPromProbeOutcome: "success" | "no_data" | "error" | null = null;

// Counters — cumulative since process start. Dashboard renders the
// snapshot; long-window aggregation (24h "errors") is the cloud's job.
const counters = {
  evaluations: 0,
  pushes: 0,
  errors: 0,
  dropped: 0,
};

// Ring buffer of recent log lines for the dashboard's log pane.
// Capped to keep memory bounded and stay aligned with the dashboard's
// "last N" pane size.
const RECENT_LOGS_CAP = 50;
const recentLogs: Array<{ timestamp: string; level: string; message: string }> = [];

function pushRecentLog(level: string, message: string): void {
  recentLogs.push({ timestamp: new Date().toISOString(), level, message });
  if (recentLogs.length > RECENT_LOGS_CAP) {
    recentLogs.splice(0, recentLogs.length - RECENT_LOGS_CAP);
  }
}

function getSnapshot(): DashboardSnapshot {
  return {
    process: {
      agent_started_at: AGENT_STARTED_AT,
      uptime_seconds: Math.floor(process.uptime()),
      memory_rss_mb: process.memoryUsage().rss / 1_048_576,
      version: AGENT_VERSION,
      bun_version: typeof Bun !== "undefined" ? Bun.version : "unknown",
      pid: process.pid,
      hostname: os.hostname(),
    },
    counters: { ...counters },
    config: maskEnv(process.env),
    queue: {
      depth: buffer.size(),
      oldest_age_seconds: buffer.oldestAgeSeconds(),
      capacity: buffer.MAX_ROWS,
      drain_backoff_ms: drainController.currentBackoffMs(),
    },
    cloud: {
      cloud_server_url: redactUrl(CLOUD_SERVER_URL),
      last_heartbeat_at: lastHeartbeatAt,
      last_heartbeat_ok: lastHeartbeatOk,
      last_heartbeat_error: lastHeartbeatError,
      last_post_at: lastPostAt,
      last_post_ok: lastPostOk,
      last_post_error: lastPostError,
    },
    prometheus: {
      server_url: redactUrl(PROMETHEUS_SERVER_URL),
      last_probe_outcome: lastPromProbeOutcome,
      last_probe_at: lastPromProbeAt,
    },
    definitions: Array.from(definitionState.entries()).map(([id, s]) => ({ id, ...s })),
    active_source_types: [...activeSourceTypes],
    recent_logs: recentLogs.slice(-20),
    heartbeat_relay: relaySnapshot(),
  };
}

// ───────────────────────── Logging ───────────────────────────────────

function formatLogMessage(level: string, message: string): string {
  return `[${new Date().toISOString()}] [${level}] ${message}`;
}

const log = async (level: string, message: string): Promise<void> => {
  pushRecentLog(level, message);
  if (level === "ERROR") {
    console.error(formatLogMessage(level, message));
  } else {
    console.log(formatLogMessage(level, message));
  }
  if (BROADCAST_LOGS !== "true") return;
  const rank = LEVEL_RANK[String(level).toUpperCase()];
  if (rank === undefined || rank >= broadcastThreshold) {
    await sendLog(level, message);
  }
};

async function sendLog(level: string, message: string): Promise<void> {
  try {
    const res = await cloudFetch("/api/agent/log", {
      method: "POST",
      body: JSON.stringify({ level, message, timestamp: new Date().toISOString() }),
    });
    res.body?.cancel().catch(() => {});
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(formatLogMessage("ERROR", `Failed to send log: ${msg}`));
  }
}

function handleError(message: string, error: unknown): void {
  counters.errors += 1;
  log("ERROR", message);
  if (isVerbose && error instanceof Error && error.stack) console.error(error.stack);
}

function redactQuery(query: unknown): string {
  if (typeof query !== "string") return "#<invalid>";
  const hash = crypto.createHash("sha256").update(query).digest("hex").slice(0, 12);
  return `#${hash}(len=${query.length})`;
}

function classifyNoDataReason(error: unknown): string {
  if (!error) return "unknown";
  const e = error as { status?: number };
  if (e?.status === 401 || e?.status === 403) return "Unauthorized";
  // Normalised network code (Bun and Node agree after this), else a
  // stable catch-all. Never a raw error name or message.
  return classifyNetError(error, "AgentInternal").reason;
}

// ───────────────────────── Cloud HTTP ────────────────────────────────

// Throttled, explicit log line for 403 agent_suspended_plan (see cloud-errors.ts).
const suspendedNotice = createSuspendedNotice((level, message) => {
  void log(level, message);
});

async function cloudFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = `${CLOUD_SERVER_URL.replace(/\/$/, "")}${path}`;
  const headers: HeadersInit = {
    "Content-Type": "application/json",
    "Agent-Key": AGENT_KEY!,
    // Duplicate-key fencing: the cloud compares this against the stored
    // agent_started_at and 409s receiver pushes from any process older than
    // the most recently started one sharing this key.
    "Agent-Started-At": AGENT_STARTED_AT,
    ...((init.headers as Record<string, string>) ?? {}),
  };
  // A limit on every cloud call, reading the body included. Without it a
  // silently-dropped connection (NAT/LB packet blackhole) pends indefinitely:
  // the drain loop's setTimeout chain never reschedules (queue grows to cap →
  // drop-oldest data loss), and the heartbeat/poller intervals pile up
  // unbounded in-flight requests. Callers may end it earlier with a signal.
  const res = await withLimit(
    RETRY.results.limitMs,
    (signal) =>
      fetch(url, {
        ...init,
        headers,
        // Do NOT follow redirects — the cloud doesn't legitimately redirect agents,
        // and `redirect:"follow"` would re-send the Agent-Key to a (cross-origin)
        // redirect target. Abort on any 3xx instead.
        redirect: "manual",
        signal,
        // Bun-specific knob.
        tls: { rejectUnauthorized: !skipSslVerification },
      } as RequestInit & { tls?: { rejectUnauthorized: boolean } }),
    { what: "The call to Observer", signal: init.signal, untilRead: true },
  );
  if (res.status >= 300 && res.status < 400) {
    console.warn(`[WARN] cloud responded ${res.status} redirect for ${path} — not followed (Agent-Key not re-sent).`);
    // Discard the unread body so the connection can be reused promptly.
    res.body?.cancel().catch(() => {});
    const err = new Error(`HTTP ${res.status} redirect (not followed)`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    let code: string | null = null;
    if (res.status === 403) {
      // Small JSON body; read it to tell a plan suspension from a scope 403.
      code = cloudErrorCode(await res.text().catch(() => null));
    } else {
      res.body?.cancel().catch(() => {});
    }
    const err = new Error(code ? `HTTP ${res.status} ${code}` : `HTTP ${res.status}`) as Error & { status?: number; code?: string };
    err.status = res.status;
    if (code) err.code = code;
    if (code === AGENT_SUSPENDED_CODE) suspendedNotice.note();
    throw err;
  }
  suspendedNotice.reset();
  return res;
}

// ───────────────────────── Metric definitions ────────────────────────

// Errors propagate to the definitions refresher, which reports them via
// handleError and backs off (see definitions-refresh.ts).
async function fetchMetricDefinitions(): Promise<{ definitions: MetricDefinition[]; version: string | null }> {
  const res = await cloudFetch("/api/agent/metrics-definitions", { method: "GET" });
  const data = (await res.json()) as unknown;
  if (!Array.isArray(data)) throw new Error("metric definitions response is not an array");
  // Clouds that predate the change signal omit the header; the refresher
  // then falls back to the heartbeat version / periodic poll.
  const version = res.headers.get(DEFINITIONS_VERSION_HEADER);
  log("INFO", `Successfully fetched metric definitions (${data.length})`);
  return { definitions: data as MetricDefinition[], version: version && version.length > 0 ? version : null };
}

// ───────────────────────── Cloud post + drain ─────────────────────────

const postBatchToCloud = async (payloads: unknown[]): Promise<unknown> => {
  try {
    const res = await cloudFetch("/api/agent/receiver/batch", {
      method: "POST",
      body: JSON.stringify(payloads),
    });
    // Parse the per-row contract ({accepted, rejected:[{index,field,code}]})
    // so the drain can log server-side rejects. Older clouds return an array
    // of inserted rows — json() still succeeds and the drain ignores it.
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // 200 with an unparseable body is still a successful post.
    }
    counters.pushes += payloads.length;
    lastPostAt = new Date().toISOString();
    lastPostOk = true;
    lastPostError = null;
    return body;
  } catch (error) {
    lastPostAt = new Date().toISOString();
    lastPostOk = false;
    lastPostError = error instanceof Error ? error.message : String(error);
    throw error;
  }
};

const sendMetricsToCloudServer = (metricData: MetricSamplePayload): void => {
  const { size, dropped } = buffer.enqueue(metricData);
  if (dropped > 0) {
    counters.dropped += dropped;
    log("ERROR", `Queue cap reached: dropped ${dropped} oldest rows. Cap=${buffer.MAX_ROWS}. Depth=${size}.`);
  }
};

const drainController = createDrainController({
  buffer,
  post: (payloads) => postBatchToCloud(payloads),
  log: (level, msg) => log(level, msg),
});

const runDrainLoop = (controller: DrainController, label: string): void => {
  // Ticks in a row that THREW (corrupt buffer, closed DB). drainOnce's own
  // backoff only grows on the transient-post path, so a persistently-throwing
  // tick would otherwise hot-loop at 1s, spamming an error (and, with
  // BROADCAST_LOGS, a cloud POST) every second.
  let thrown = 0;
  const tick = async (): Promise<void> => {
    try {
      await controller.drainOnce();
      thrown = 0;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      handleError(`${label} drain error: ` + msg, error);
      thrown += 1;
    }
    const jitter = Math.random() * 500;
    setTimeout(tick, controller.currentBackoffMs() + (thrown ? waitBefore(RETRY.results, thrown) : 0) + jitter);
  };
  tick();
};

const startDrainLoop = (): void => runDrainLoop(drainController, "Buffer");

// ───────────────────────── Heartbeat ─────────────────────────────────

const watchClock = createClockWatch((level, message) => void log(level, message));

const sendHeartbeat = async (): Promise<void> => {
  try {
    // Payload construction sits INSIDE the try: buffer.size()/
    // oldestAgeSeconds() throw when the SQLite buffer is corrupt or
    // closed, and heartbeats must keep flowing exactly then — the
    // queue-lag/uptime signal is what tells the operator something is
    // wrong.
    //
    // OTLP receiver is lazy-started; getOtlpReceiver() returns null
    // before the first OTLP source has been dispatched. We omit
    // otlp_stats entirely in that case so the cloud row stays null
    // and the dashboard doesn't render a misleading "0 dropped" cell
    // for agents that never run the receiver.
    const otlpReceiver = getOtlpReceiver();
    const otlpStats = otlpReceiver ? otlpReceiver.stats() : undefined;
    // Custom probes registered at boot. Always send the field (even when
    // empty) so that removing a probe + redeploying CLEARS the stale list
    // on the cloud. Older agents omit the field
    // entirely, so the cloud leaves their column untouched.
    const customProbes = describeCustomProbes();
    const payload: HeartbeatPayload = {
      version: AGENT_VERSION,
      uptime_seconds: Math.floor(process.uptime()),
      buffer_size: buffer.size(),
      buffer_oldest_age_seconds: buffer.oldestAgeSeconds(),
      queue_depth: buffer.size(),
      queue_oldest_age_seconds: buffer.oldestAgeSeconds(),
      queue_capacity: buffer.MAX_ROWS,
      agent_started_at: AGENT_STARTED_AT,
      sent_at: new Date().toISOString(),
      source_types_active: [...activeSourceTypes],
      ...(otlpStats ? { otlp_stats: otlpStats } : {}),
      custom_probes: customProbes,
      build: getBuildInfo(),
      hostname: os.hostname(),
    };
    const res = await cloudFetch("/api/agent/heartbeat", { method: "POST", body: JSON.stringify(payload) });
    watchClock(res.headers.get("date"));
    lastHeartbeatAt = new Date().toISOString();
    lastHeartbeatOk = true;
    lastHeartbeatError = null;
    // Change signal: newer clouds return the assigned definitions' version;
    // a mismatch with the last fetch triggers an immediate re-fetch. The
    // body is best-effort: an unparseable or field-less response (older
    // cloud) just leaves the periodic poll in charge.
    let body: HeartbeatResponse | null = null;
    try {
      body = (await res.json()) as HeartbeatResponse;
    } catch {
      body = null;
    }
    definitionsRefresher.noteRemoteVersion(body?.definitions_version);
  } catch (error) {
    lastHeartbeatAt = new Date().toISOString();
    lastHeartbeatOk = false;
    lastHeartbeatError = error instanceof Error ? error.message : String(error);
    if (isVerbose) log("WARN", "Heartbeat failed: " + lastHeartbeatError);
  }
};

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
const startHeartbeatLoop = (): void => {
  // sendHeartbeat is total (try/catch spans the whole body), but belt +
  // suspenders: an unhandled rejection here must never surface.
  const fire = (): void => {
    sendHeartbeat().catch(() => {});
  };
  fire();
  heartbeatTimer = setInterval(fire, HEARTBEAT_INTERVAL_MS);
};

// ───────────────────── CloudWatch ListMetrics poller ────────
//
// The cloud queues operator-initiated `cloudwatch:ListMetrics`
// requests (from the metric edit form) into `cloudwatch_list_requests`.
// The cloud has no AWS creds; the agent does. This poller fetches
// pending work via Agent-Key, runs ListMetrics against the same
// CloudWatch client cache used at probe time, and posts the result
// back. Disabled when there are no OTLP / CloudWatch sources active —
// no point polling if nothing's pending.

const CLOUDWATCH_WORK_POLL_INTERVAL_MS = 5_000;
let cloudwatchWorkPollerStarted = false;

interface CloudwatchWorkItem {
  correlation_id: string;
  region: string;
  namespace: string | null;
  role_arn: string | null;
  external_id: string | null;
}

async function processCloudwatchWorkItem(item: CloudwatchWorkItem): Promise<void> {
  const cloudwatch = await import("./sources/cloudwatch.ts");
  const result = await cloudwatch.listMetrics({
    region: item.region,
    namespace: item.namespace ?? undefined,
    role_arn: item.role_arn ?? undefined,
    external_id: item.external_id ?? undefined,
  });
  const body = result.ok
    ? { ok: true, metrics: result.metrics.map((m) => ({ metric_name: m.metric_name, dimensions: m.dimensions })) }
    : { ok: false, reason: result.reason, detail: result.detail };
  const res = await cloudFetch(`/api/agent/work/cloudwatch-list-metrics/${item.correlation_id}/result`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  res.body?.cancel().catch(() => {});
}

async function pollCloudwatchWork(): Promise<void> {
  try {
    const res = await cloudFetch("/api/agent/work/cloudwatch-list-metrics", { method: "GET" });
    const data = (await res.json()) as { work?: CloudwatchWorkItem[] };
    const work = data?.work ?? [];
    if (work.length === 0) return;
    // Run items in parallel; each item already has its own CloudWatch
    // client from the cache, and the cap-of-5 batch size limits
    // simultaneous AWS calls.
    await Promise.allSettled(
      work.map(async (item) => {
        try {
          await processCloudwatchWorkItem(item);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          log("WARN", `CloudWatch list work ${item.correlation_id} failed: ${msg}`);
          // Best-effort error post so the form doesn't hang.
          try {
            await cloudFetch(`/api/agent/work/cloudwatch-list-metrics/${item.correlation_id}/result`, {
              method: "POST",
              body: JSON.stringify({ ok: false, reason: "agent_error", detail: msg.slice(0, 256) }),
            });
          } catch {
            /* swallow — work item will be reclaimed via stale-claim cleanup */
          }
        }
      }),
    );
  } catch (error) {
    // Don't loud-log if the cloud is briefly unreachable; the next
    // tick retries. Verbose-mode users see the warning.
    if (isVerbose) {
      const msg = error instanceof Error ? error.message : String(error);
      log("WARN", `CloudWatch work poll failed: ${msg}`);
    }
  }
}

const startCloudwatchWorkPoller = (): void => {
  if (cloudwatchWorkPollerStarted) return;
  cloudwatchWorkPollerStarted = true;
  setInterval(pollCloudwatchWork, CLOUDWATCH_WORK_POLL_INTERVAL_MS);
};

// ───────────────────────── Agent job queue ───────────────────────────
//
// Typed console → agent jobs (probe tests, CloudWatch ListMetrics), see
// jobs/runner.ts. Clouds that predate the queue answer 404; the runner then
// reports unsupported and the legacy CloudWatch poller above takes over.
const jobRunner = createJobRunner({
  cloudFetch,
  handlers: {
    probe_test: createProbeTestHandler({ execute: (def, env) => sources.execute(def, env), env: () => sourceEnv() }),
    cloudwatch_list_metrics: createCloudwatchListMetricsHandler(),
  },
  log: (level, message) => void log(level, message),
  verbose: isVerbose,
  onSupportChange: (supported) => {
    if (!supported && activeSourceTypes.has("cloudwatch")) startCloudwatchWorkPoller();
  },
});

// ───────────────────────── Probe scheduling ──────────────────────────

const sourceEnv = (): {
  prometheusUrl?: string;
  prometheusBasicAuthEnabled: boolean;
  prometheusUsername?: string;
  prometheusPassword?: string;
  prometheusBearerToken?: string;
  prometheusTenantId?: string;
  prometheusHeaders?: string;
} => ({
  prometheusUrl: PROMETHEUS_SERVER_URL,
  prometheusBasicAuthEnabled: PROMETHEUS_BASIC_AUTH_ENABLED === "true",
  prometheusUsername: PROMETHEUS_USERNAME,
  prometheusPassword: PROMETHEUS_PASSWORD,
  prometheusBearerToken: PROMETHEUS_BEARER_TOKEN,
  prometheusTenantId: PROMETHEUS_TENANT_ID,
  prometheusHeaders: PROMETHEUS_HEADERS,
});

function probeLabel(definition: MetricDefinition): string {
  if (definition.source_type === "prometheus" || !definition.source_type) {
    const q = definition.source_config?.query ?? definition.query ?? "";
    return `prometheus ${redactQuery(q)}`;
  }
  return `${definition.source_type} metric=${definition.id}`;
}

const schedule = (minutes: number, fn: () => Promise<void>, opts: ScheduleOptions = {}): SchedulerHandle =>
  scheduleEvery(minutes, fn, {
    ...opts,
    onError: (e) => {
      const msg = e instanceof Error ? e.message : String(e);
      log("ERROR", `scheduled task error: ${msg}`);
    },
  });

// Per-metric scheduled jobs + dedup state. Entries survive definition
// refreshes when the probe-relevant fields are unchanged (see
// definitionHash) — tearing timers down every refresh resets their
// phase, and any interval longer than the refresh period would never
// fire at all (interval_agent_push is 10-60 min vs the 5-min refresh:
// forced push never ran; broken queries stayed frozen at their last
// pushed status).
interface MetricJobEntry {
  defHash: string;
  pollingJob: SchedulerHandle;
  pushJob: SchedulerHandle;
  /**
   * lastStatus: what was last queued (dedup). retired: the definition changed
   * or went away. A probe still running at that moment must not report: its
   * verdict belongs to the old definition, it can land after the new job's
   * first result, and with the new job seeing no change of its own it would
   * stand until the next forced push.
   */
  state: { lastStatus: string | null; retired: boolean };
}
const metricJobs = new Map<string, MetricJobEntry>();

function retireJobs(entry: MetricJobEntry): void {
  entry.state.retired = true;
  entry.pollingJob.stop();
  entry.pushJob.stop();
}

// Fingerprint of every field that affects probing or evaluation. Title
// or description edits don't churn jobs; interval, config, threshold,
// or source-type changes rebuild them (fresh dedup state included —
// new thresholds legitimately re-emit the current status).
function definitionHash(d: MetricDefinition): string {
  return JSON.stringify([
    d.interval,
    d.interval_agent_push,
    d.source_type ?? "prometheus",
    d.source_config ?? null,
    d.query ?? null,
    d.healthy_operation ?? null,
    d.healthy_value ?? null,
    d.unhealthy_operation ?? null,
    d.unhealthy_value ?? null,
  ]);
}

// Reconcile running probe jobs with the definitions the cloud returned.
// Throws only on unexpected internal errors; the refresher reports those
// and retries with backoff.
const applyDefinitions = async (metricDefinitions: MetricDefinition[]): Promise<void> => {
  activeSourceTypes.clear();
  for (const def of metricDefinitions) {
    activeSourceTypes.add(def.source_type || "prometheus");
  }

  // Lazy-start the CloudWatch work poller only when a cloudwatch
  // source actually exists — polling /api/agent/work every 5s from
  // every agent in the fleet is pure overhead otherwise. Idempotent
  // via the started flag; never stopped once running (a metric-type
  // flip away and back shouldn't churn the poller).
  // Since 1.7.0 the job queue carries ListMetrics; the legacy poller runs
  // only against a cloud that predates the queue (see jobRunner).
  if (activeSourceTypes.has("cloudwatch") && jobRunner.supported() === false) {
    startCloudwatchWorkPoller();
  }

  const seenIds = new Set<string>();
  for (const definition of metricDefinitions) {
    const {
      id,
      interval,
      interval_agent_push,
      healthy_operation,
      healthy_value,
      unhealthy_operation,
      unhealthy_value,
    } = definition;

    seenIds.add(id);

    // Diff-based rebuild: identical probe-relevant fields → keep the
    // running jobs (timer phase + dedup state intact). Only changed
    // definitions get torn down and recreated.
    const hash = definitionHash(definition);
    const existing = metricJobs.get(id);
    if (existing && existing.defHash === hash) {
      continue;
    }
    if (existing) {
      retireJobs(existing);
      metricJobs.delete(id);
    }
    const thresholdFields = {
      healthy_operation: (healthy_operation as string) ?? null,
      healthy_value: healthy_value != null ? Number(healthy_value) : null,
      unhealthy_operation: (unhealthy_operation as string) ?? null,
      unhealthy_value: unhealthy_value != null ? Number(unhealthy_value) : null,
    };
    if (!definitionState.has(id)) {
      definitionState.set(id, {
        source_type: definition.source_type ?? "prometheus",
        interval_minutes: interval,
        push_interval_minutes: interval_agent_push,
        last_status: null,
        last_value: null,
        last_at: null,
        last_reason: null,
        ...thresholdFields,
      });
    } else {
      const s = definitionState.get(id)!;
      s.source_type = definition.source_type ?? "prometheus";
      s.interval_minutes = interval;
      s.push_interval_minutes = interval_agent_push;
      s.healthy_operation = thresholdFields.healthy_operation;
      s.healthy_value = thresholdFields.healthy_value;
      s.unhealthy_operation = thresholdFields.unhealthy_operation;
      s.unhealthy_value = thresholdFields.unhealthy_value;
    }

    const state: MetricJobEntry["state"] = { lastStatus: null, retired: false };
    const label = probeLabel(definition);
    const runProbe = () => sources.execute(definition, sourceEnv());

    const recordOutcome = (status: string, value: number | null, ts: string, reason: string | null): void => {
      const s = definitionState.get(id);
      if (!s) return;
      s.last_status = status;
      s.last_value = value;
      s.last_at = ts;
      s.last_reason = reason;
      if (definition.source_type === "prometheus" || !definition.source_type) {
        lastPromProbeAt = ts;
        lastPromProbeOutcome = status === "no_data" ? "no_data" : "success";
      }
    };

    // Evaluates immediately (jittered) so a new/changed metric — and
    // every metric after an agent restart — reports within seconds
    // instead of one full interval later. Later runs are spread over the
    // interval (see schedule.ts).
    const pollingJob = schedule(
      interval,
      async () => {
        counters.evaluations += 1;
        log("INFO", `Fetching metric: ${label}`);
        try {
          const probeStartedAt = Date.now();
          const result = await runProbe();
          if (state.retired) return;
          // Single evaluation entry point: handles no_data, null, and
          // non-finite values uniformly (non-finite → no_data, never a
          // spurious "degraded"). Replaces the inline evaluateStatus + casts.
          const ev = evaluate(definition, result);
          if (ev.status === "no_data") {
            // Only the latest reason is stored cloud-side; the log is the
            // history needed to diagnose transient failures.
            log("WARN", `no_data: ${label} reason=${ev.reason ?? "no_data"} elapsed_ms=${Date.now() - probeStartedAt}`);
            recordOutcome("no_data", ev.value, ev.timestamp, ev.reason ?? null);
            if (state.lastStatus !== "no_data") {
              // Enqueue BEFORE updating dedup state — if the buffer
              // throws (full disk, corrupt db), lastStatus must not
              // claim a row that was never queued.
              sendMetricsToCloudServer({
                metric_id: id,
                value: 0,
                timestamp: ev.timestamp,
                status: "no_data",
                reason: ev.reason ?? "no_data",
              });
              state.lastStatus = "no_data";
            }
            return;
          }
          recordOutcome(ev.status, ev.value, ev.timestamp, null);
          if (ev.status !== state.lastStatus || state.lastStatus === null) {
            sendMetricsToCloudServer({
              metric_id: id,
              value: ev.value ?? 0,
              timestamp: ev.timestamp,
              status: ev.status,
            });
            state.lastStatus = ev.status;
          }
        } catch (error) {
          if (state.retired) return;
          const msg = error instanceof Error ? error.message : String(error);
          handleError(`Unexpected throw from probe ${label}: ${msg}`, error);
          if (state.lastStatus !== "no_data") {
            // Guarded: a second throw here (enqueue on a broken
            // buffer) must not escape to scheduleEvery's catch and
            // must not corrupt dedup state.
            try {
              sendMetricsToCloudServer({
                metric_id: id,
                value: 0,
                timestamp: new Date().toISOString(),
                status: "no_data",
                reason: classifyNoDataReason(error),
              });
              state.lastStatus = "no_data";
            } catch (enqueueError) {
              const m2 = enqueueError instanceof Error ? enqueueError.message : String(enqueueError);
              handleError(`Failed to enqueue no_data verdict for ${label}: ${m2}`, enqueueError);
            }
          }
        }
      },
      { immediate: true },
    );

    // Forced push: the cloud-staleness keepalive. MUST emit a row on
    // every tick — value or not, throw or not — because the cloud's
    // freshness window (classifyMetricFreshness) is keyed off this
    // cadence; a silent tick reads as a dead agent.
    const pushJob = schedule(interval_agent_push, async () => {
      try {
        const probeStartedAt = Date.now();
        const result = await runProbe();
        if (state.retired) return;
        const ev = evaluate(definition, result);
        if (ev.status === "no_data") {
          log("WARN", `no_data: ${label} reason=${ev.reason ?? "no_data"} elapsed_ms=${Date.now() - probeStartedAt}`);
          recordOutcome("no_data", ev.value, ev.timestamp, ev.reason ?? null);
          sendMetricsToCloudServer({
            metric_id: id,
            value: 0,
            timestamp: ev.timestamp,
            status: "no_data",
            reason: ev.reason ?? "no_data",
          });
          state.lastStatus = "no_data";
          return;
        }
        recordOutcome(ev.status, ev.value, ev.timestamp, null);
        sendMetricsToCloudServer({
          metric_id: id,
          value: ev.value ?? 0,
          timestamp: ev.timestamp,
          status: ev.status,
        });
        state.lastStatus = ev.status;
      } catch (error) {
        if (state.retired) return;
        const msg = error instanceof Error ? error.message : String(error);
        handleError(`Unexpected throw from probe ${label}: ${msg}`, error);
        // Still emit — forced push refreshes even without a value.
        // Guarded so a broken buffer can't double-fault out of the job.
        try {
          sendMetricsToCloudServer({
            metric_id: id,
            value: 0,
            timestamp: new Date().toISOString(),
            status: "no_data",
            reason: classifyNoDataReason(error),
          });
          state.lastStatus = "no_data";
        } catch (enqueueError) {
          const m2 = enqueueError instanceof Error ? enqueueError.message : String(enqueueError);
          handleError(`Failed to enqueue forced-push verdict for ${label}: ${m2}`, enqueueError);
        }
      }
    });

    metricJobs.set(id, { defHash: hash, pollingJob, pushJob, state });
  }

  // Drop definitions that disappeared from the cloud: stop their
  // jobs and dispose any push-mode SourceInstance they held (OTLP
  // subscription, future receivers). Best-effort: dispose failures
  // are logged but never block the polling tick.
  for (const [id, entry] of [...metricJobs.entries()]) {
    if (!seenIds.has(id)) {
      retireJobs(entry);
      metricJobs.delete(id);
      definitionState.delete(id);
      sources.disposeForMetric(id).catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        log("WARN", `dispose push source for ${id} failed: ${msg}`);
      });
    }
  }
};

// When to fetch: change signal from the heartbeat, warm-up polling after
// start, and the 5-minute backstop (see definitions-refresh.ts). A fetch
// failure never exits: the cloud may be transiently unreachable, heartbeat
// and dashboard stay up, and the operator sees the error on the dashboard.
const lastDefinitions = createLastDefinitions({ buffer, cloudUrl: CLOUD_SERVER_URL, agentKey: AGENT_KEY });
let haveDefinitions = false;

const definitionsRefresher = createDefinitionsRefresher({
  fetchAndApply: async () => {
    const { definitions, version } = await fetchMetricDefinitions();
    await applyDefinitions(definitions);
    haveDefinitions = true;
    try {
      lastDefinitions.save(definitions);
    } catch (error) {
      log("WARN", `The list of checks could not be kept for the next start: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { count: definitions.length, version };
  },
  onError: (error) => {
    const msg = error instanceof Error ? error.message : String(error);
    handleError("Error fetching metric definitions: " + msg, error);
    if (haveDefinitions) return;
    const kept = lastDefinitions.after(error);
    if (!kept) return;
    haveDefinitions = true;
    log("WARN", `Starting with the last run's list of checks (${kept.length}) until Observer sends the current one.`);
    applyDefinitions(kept).catch((e: unknown) => handleError("Could not start the kept checks: " + (e instanceof Error ? e.message : String(e)), e));
  },
  log: (level, message) => {
    log(level, message);
  },
});

// ───────────────────────── Heartbeat relay (opt-in) ───────────────────
//
// Jobs without internet egress ping this agent at
// http://<host>:10102/heartbeat/<token>[/start|/fail|/<exit>]; pings are
// queued in their own durable SQLite file and forwarded in order to the
// cloud over the Agent-Key channel. See heartbeat-relay.ts.

const relayConfig = resolveRelayConfig(process.env);
let relayServer: RelayServer | null = null;
let relayBuffer: BufferAccess | null = null;
let relayDrain: DrainController | null = null;
let relayHandler: ReturnType<typeof createRelayHandler> | null = null;

function relayLog(level: string, message: string): void {
  if (level === "DEBUG" && !isVerbose) return;
  log(level, message);
}

function relaySnapshot(): DashboardSnapshot["heartbeat_relay"] {
  if (!relayConfig.enabled) return { enabled: false };
  let depth = 0;
  try {
    depth = relayBuffer?.size() ?? 0;
  } catch {
    depth = 0;
  }
  return {
    enabled: true,
    listening: relayServer ? `${relayServer.hostname}:${relayServer.port}` : null,
    queue_depth: depth,
    forward_backoff_ms: relayDrain?.currentBackoffMs() ?? 0,
    ...(relayHandler ? relayHandler.stats() : {}),
  };
}

const postRelayBatch = async (batch: HeartbeatRelayBatch): Promise<unknown> => {
  const res = await cloudFetch(HEARTBEAT_RELAY_CLOUD_PATH, { method: "POST", body: JSON.stringify(batch) });
  try {
    return await res.json();
  } catch {
    return null;
  }
};

function startHeartbeatRelay(): void {
  if (!relayConfig.enabled) return;
  try {
    const queue = createBuffer(relayConfig.queuePath, { maxRows: relayConfig.queueMaxRows });
    relayBuffer = queue;
    relayDrain = createRelayForwarder({ buffer: queue, send: postRelayBatch, log: relayLog });
    relayHandler = createRelayHandler({
      enqueue: (ping) => {
        const { dropped } = queue.enqueue(ping);
        if (dropped > 0) {
          relayLog("ERROR", `Heartbeat relay queue full: dropped ${dropped} oldest pings. Cap=${queue.MAX_ROWS}.`);
        }
      },
      log: relayLog,
    });
    relayServer = startRelayServer(relayConfig, relayHandler.handle);
    runDrainLoop(relayDrain, "Heartbeat relay");
    log(
      "INFO",
      `Heartbeat relay listening on http://${relayServer.hostname}:${relayServer.port}/heartbeat/<token> ` +
        `(${describeRelayBind(relayServer.hostname)})`,
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    handleError("Failed to start heartbeat relay: " + msg, error);
  }
}

// ───────────────────────── Boot ──────────────────────────────────────

startDrainLoop();
startHeartbeatLoop();
jobRunner.start();
// CloudWatch work poller starts lazily from applyDefinitions when a
// cloudwatch source is present (F8) — not here.

if (ENABLE_DEBUG_DASHBOARD !== "false") {
  try {
    const dash = startDashboard({ state: { getSnapshot } });
    log("INFO", `Debug dashboard listening on http://${dash.hostname}:${dash.port}`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    handleError("Failed to start debug dashboard: " + msg, error);
  }
} else {
  log("INFO", "Debug dashboard disabled (ENABLE_DEBUG_DASHBOARD=false).");
}

startHeartbeatRelay();

definitionsRefresher.start().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  handleError("Error initializing metric polling: " + msg, error);
});

async function shutdown(signal: string): Promise<void> {
  log("INFO", `Received ${signal}; disposing push sources, closing buffer, exiting.`);
  // Stop producers first so nothing enqueues into (or resurrects) the
  // buffer between close() and exit.
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  jobRunner.stop();
  definitionsRefresher.stop();
  // Stop accepting relay pings; queued ones stay on disk for the next start.
  try {
    relayServer?.stop();
  } catch {
    /* already stopped */
  }
  for (const entry of metricJobs.values()) {
    retireJobs(entry);
  }
  metricJobs.clear();
  try {
    // Bounded: a hung dispose (wedged OTLP listener close) must not
    // block exit until the orchestrator SIGKILLs.
    await within(5_000, sources.disposeAllPushInstances(), undefined);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log("WARN", `dispose push instances on shutdown failed: ${msg}`);
  }
  try {
    buffer.close();
  } catch {
    /* already closed */
  }
  try {
    relayBuffer?.close();
  } catch {
    /* already closed */
  }
  process.exit(0);
}
process.on("SIGINT", () => {
  shutdown("SIGINT").catch(() => process.exit(1));
});
process.on("SIGTERM", () => {
  shutdown("SIGTERM").catch(() => process.exit(1));
});
