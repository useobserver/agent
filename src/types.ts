// Local agent types + re-exports of the cloud↔agent wire contract.
//
// Wire shapes (HeartbeatPayload, MetricSamplePayload, ProbeStatus,
// Operation, ProbeResult, ProbeSource, MetricDefinition, SourceType)
// live in @observer/protocol so the agent and cloud share one
// source of truth. Local-only types (BufferRow, BufferAccess,
// DrainController, DashboardSnapshot, AgentEnv) stay here — they do
// not cross the wire.

export type {
  ProbeStatus,
  Operation,
  ProbeResult,
  ProbeSource,
  Source,
  SourceInstance,
  SourceMode,
  SourceType,
  MetricDefinition,
  HeartbeatPayload,
  HeartbeatResponse,
  MetricSamplePayload,
} from "@observer/protocol";

export interface AgentEnv {
  prometheusUrl?: string;
  prometheusBasicAuthEnabled?: boolean;
  prometheusUsername?: string;
  prometheusPassword?: string;
  /** PROMETHEUS_BEARER_TOKEN: Authorization: Bearer (exclusive with basic auth). */
  prometheusBearerToken?: string;
  /** PROMETHEUS_TENANT_ID: X-Scope-OrgID (Grafana Mimir / Cortex). */
  prometheusTenantId?: string;
  /** PROMETHEUS_HEADERS raw: JSON object or "Name: value; Name2: value". */
  prometheusHeaders?: string;
  prometheusTimeoutMs?: number;
}

export interface BufferRow {
  id: number;
  payload: string;
}

export interface BufferEnqueueResult {
  dropped: number;
  size: number;
}

export interface BufferAccess {
  enqueue(payload: unknown): BufferEnqueueResult;
  size(): number;
  oldestAgeSeconds(): number;
  batches(batchSize?: number): Generator<BufferRow[], void, unknown>;
  ack(id: number): void;
  /** Keep one small text under a name, next to the unsent rows; it survives a restart. */
  keep(name: string, text: string): void;
  /** What was kept under the name, or null. */
  kept(name: string): string | null;
  close(): void;
  readonly MAX_ROWS: number;
  readonly path: string;
  /** Why the rows are only in memory; null while they are in the file. */
  readonly inMemory: string | null;
}

export interface DrainTickResult {
  acked: number;
  dropped: number;
  paused: boolean;
}

export interface DrainController {
  drainOnce(): Promise<DrainTickResult>;
  currentBackoffMs(): number;
  resetBackoff(): void;
}

/** Something about the agent itself that a person should look at. */
export interface DashboardNotice {
  level: "error" | "warn";
  code: string;
  title: string;
  text: string;
}

// What /api/state answers, and all the agent's own dashboard draws. Read-only.
// People script against it (docs: agent/reference/dashboard-panels), so fields
// are added, never renamed or removed.
export interface DashboardSnapshot {
  /** This host's time: ages are counted from it, not from the reader's clock. */
  now: string;
  notices: DashboardNotice[];
  process: {
    agent_started_at: string;
    uptime_seconds: number;
    memory_rss_mb: number;
    version: string;
    /** "official", or "source" for a build of one's own. */
    build: string;
    commit: string | null;
    bun_version: string;
    platform: string;
    pid: number;
    hostname: string;
  };
  counters: {
    evaluations: number;
    /** Results Observer took. */
    pushes: number;
    errors: number;
    /** Results lost because the queue was full. */
    dropped: number;
    /** Results Observer refused. */
    refused: number;
  };
  config: Record<string, string>;
  /** Settings that are set on this host; value null where it could be secret. */
  settings: Array<{ name: string; value: string | null }>;
  /** Null fields: the queue can't be read. */
  queue: {
    depth: number | null;
    oldest_age_seconds: number | null;
    capacity: number;
    drain_backoff_ms: number;
    path: string;
    /** False: only in memory, gone after a restart. */
    on_disk: boolean;
  };
  cloud: {
    cloud_server_url: string;
    last_heartbeat_at: string | null;
    last_heartbeat_ok: boolean | null;
    last_heartbeat_error: string | null;
    /** The last heartbeat Observer answered. */
    last_ok_at: string | null;
    down_since: string | null;
    last_post_at: string | null;
    last_post_ok: boolean | null;
    last_post_error: string | null;
    /** Where the list of checks is from: Observer, or this agent's last run. */
    definitions_from: "observer" | "last_run" | null;
    definitions_at: string | null;
    /** Seconds this host's clock is ahead (below 0 behind); null when it is right. */
    clock_offset_seconds: number | null;
  };
  prometheus: {
    server_url: string;
    last_probe_outcome: "success" | "no_data" | "error" | null;
    last_probe_at: string | null;
  };
  definitions: Array<{
    id: string;
    /** The check's name in Observer; null from a cloud that doesn't send it. */
    title: string | null;
    source_type: string;
    /** What it looks at. Never a secret. */
    target: string;
    unit: string | null;
    interval_minutes: number;
    push_interval_minutes: number;
    last_status: string | null;
    last_value: number | null;
    last_at: string | null;
    last_reason: string | null;
    /** last_reason in words. */
    last_reason_label: string | null;
    last_reason_hint: string | null;
    /** The last runs, one letter each: h, d, u, or n for no data. Oldest first. */
    recent: string;
    healthy_operation: string | null;
    healthy_value: number | null;
    unhealthy_operation: string | null;
    unhealthy_value: number | null;
  }>;
  active_source_types: string[];
  recent_logs: Array<{
    timestamp: string;
    level: string;
    message: string;
  }>;
  /** The OTLP receiver, or null while no check uses it. */
  otlp: {
    listening: string | null;
    bearer_required: boolean;
    data_points_received: number;
    data_points_dropped: number;
    rejected_auth: number;
    rejected_payload: number;
    streams: number;
  } | null;
  /** Custom probes registered in this build. */
  custom_probes: string[];
  /** Heartbeat relay state (HEARTBEAT_RELAY_ENABLED); counters since start. */
  heartbeat_relay?: {
    enabled: boolean;
    listening?: string | null;
    queue_depth?: number;
    forward_backoff_ms?: number;
    queued?: number;
    rejected_rate_limited?: number;
    rejected_invalid?: number;
    enqueue_failures?: number;
  };
}
