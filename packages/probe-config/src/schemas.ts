// Per-source Zod schemas.
//
// Each metric definition carries source_type + source_config. These
// schemas are the single contract between the cloud UI, the cloud
// API, and the agent runtime in src/sources/.
//
// Schemas marked "runtime: shipped" have a working executor. Schemas
// marked "runtime: stubbed" are defined so the UI / API can accept
// definitions before the runtime lands.

import { z } from "zod";
import { checkDatabaseQuery } from "./database";

// Status-flip dwell bounds (dwell_seconds_to_breach / _to_degraded /
// _to_recover on a metric definition). Single source of truth for every surface that
// writes these values, so out-of-range input is rejected identically
// everywhere.
export const DWELL_SECONDS_MIN = 0; // 0 = flip on the next confirming sample
// Two hours: a check that runs once an hour can wait for a second reading.
export const DWELL_SECONDS_MAX = 7200;
export const DWELL_BREACH_DEFAULT = 180;
export const DWELL_RECOVER_DEFAULT = 300;
export const dwellSecondsSchema = z.coerce
  .number()
  .int()
  .min(DWELL_SECONDS_MIN)
  .max(DWELL_SECONDS_MAX);

const port = z.number().int().min(1).max(65535);
const timeoutMs = z.number().int().min(1).max(60_000);
const nonEmptyString = z.string().min(1);
// Name of an env var on the agent host that holds a secret (DSN, PEM
// material, or a path to it). Same shape as connection_string_ref.
const envVarRef = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Z][A-Z0-9_]*$/, "must be an UPPER_SNAKE_CASE env var name");

// ── Request headers (http + websocket) ──────────────────────────────
//
// `headers` values are stored verbatim in source_config, which the cloud
// persists, so they must never carry a secret. Secret headers go in
// `header_refs`: header NAME -> NAME of an env var on the agent host. The
// agent reads the value from process.env at probe time; the cloud only
// ever sees the env var name (same model as connection_string_ref,
// client_cert_ref, token_ref, ...).
export const HEADER_NAME_MAX_LENGTH = 128;
export const HEADER_REFS_MAX_ENTRIES = 32;
// RFC 7230 section 3.2.6 token: the only characters legal in a field name.
const HEADER_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export function isValidHeaderName(name: string): boolean {
  return name.length > 0 && name.length <= HEADER_NAME_MAX_LENGTH && HEADER_NAME_TOKEN.test(name);
}
const CREDENTIAL_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "apikey",
]);
const CREDENTIAL_HEADER_FRAGMENTS = ["token", "secret", "password", "passwd", "auth", "session"];
// True when an inline header NAME looks like it carries a credential.
// Case-insensitive. Shared with the console form so the client-side
// nudge and the server rule never drift.
export function isCredentialHeaderName(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n) return false;
  if (CREDENTIAL_HEADER_NAMES.has(n)) return true;
  if (CREDENTIAL_HEADER_FRAGMENTS.some((f) => n.includes(f))) return true;
  // Covers "-key", "_key" and bare "...key" (x-goog-api-key, apikey, ...).
  return n.endsWith("key");
}
export function credentialHeaderMessage(name: string): string {
  return `Header "${name}" looks like a credential. Put it in header_refs as an env var name on the agent host.`;
}
const headerName = z
  .string()
  .min(1, "header name must not be empty")
  .max(HEADER_NAME_MAX_LENGTH, `header name must be at most ${HEADER_NAME_MAX_LENGTH} characters`)
  .regex(HEADER_NAME_TOKEN, "header name must be a valid HTTP token (letters, digits, and !#$%&'*+-.^_`|~)");
const headerRefs = z
  .record(headerName, envVarRef)
  .refine((o) => Object.keys(o).length <= HEADER_REFS_MAX_ENTRIES, {
    message: `header_refs allows at most ${HEADER_REFS_MAX_ENTRIES} entries`,
  });

// Cross-field rules shared by every "inline map + secret refs map" pair
// (http / mtls_http / websocket headers + header_refs, grpc metadata +
// metadata_refs):
//   1. an inline entry whose NAME looks like a credential is rejected
//      (it would be persisted by the cloud);
//   2. a name may not be set in both the inline map and the refs map
//      (case-insensitive, as HTTP field names and gRPC metadata keys are);
//   3. the refs map may not repeat a name case-insensitively.
// Messages name the field, never a value.
function secretRefFieldRefinement(opts: {
  inlineKey: string;
  refsKey: string;
  noun: string;
  credentialMessage: (name: string) => string;
}) {
  return (v: Record<string, unknown>, ctx: z.RefinementCtx): void => {
    const inline = (v[opts.inlineKey] ?? {}) as Record<string, string>;
    const refs = (v[opts.refsKey] ?? {}) as Record<string, string>;
    for (const name of Object.keys(inline)) {
      if (isCredentialHeaderName(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [opts.inlineKey, name],
          message: opts.credentialMessage(name),
        });
      }
    }
    const inlineLower = new Set(Object.keys(inline).map((k) => k.toLowerCase()));
    const seenRefs = new Set<string>();
    for (const name of Object.keys(refs)) {
      const lower = name.toLowerCase();
      if (inlineLower.has(lower)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [opts.refsKey, name],
          message: `${opts.noun} "${name}" is set in both ${opts.inlineKey} and ${opts.refsKey}. Keep it in ${opts.refsKey} only.`,
        });
      }
      if (seenRefs.has(lower)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [opts.refsKey, name],
          message: `${opts.noun} "${name}" appears more than once in ${opts.refsKey} (names are case-insensitive).`,
        });
      }
      seenRefs.add(lower);
    }
  };
}

const refineHeaderFields = secretRefFieldRefinement({
  inlineKey: "headers",
  refsKey: "header_refs",
  noun: "Header",
  credentialMessage: credentialHeaderMessage,
});

// ── gRPC call metadata (grpc) ───────────────────────────────────────
//
// Same model as headers: `metadata` is stored verbatim (non-secret only),
// `metadata_refs` maps a metadata KEY to the NAME of an env var on the
// agent host, resolved at probe time.
//
// Keys follow the gRPC wire rules (PROTOCOL-HTTP2.md "Custom-Metadata"):
// digits, letters, "-", "_", ".". Keys are case-insensitive and sent
// lowercase (grpc-js normalises), so uppercase input is accepted. The
// reserved "grpc-" prefix is rejected, and so are binary "-bin" keys:
// their values must be raw bytes, which a string config cannot express.
export const GRPC_METADATA_KEY_MAX_LENGTH = 128;
export const METADATA_REFS_MAX_ENTRIES = 32;
const GRPC_METADATA_KEY = /^[0-9A-Za-z_.-]+$/;
// Null when `key` is a legal, non-reserved, non-binary metadata key;
// otherwise a message naming the problem (never a value).
export function grpcMetadataKeyProblem(key: string): string | null {
  if (key.length === 0) return "metadata key must not be empty";
  if (key.length > GRPC_METADATA_KEY_MAX_LENGTH) {
    return `metadata key must be at most ${GRPC_METADATA_KEY_MAX_LENGTH} characters`;
  }
  if (!GRPC_METADATA_KEY.test(key)) {
    return "metadata key may only contain letters, digits, '-', '_' and '.'";
  }
  const lower = key.toLowerCase();
  if (lower.startsWith("grpc-")) return 'metadata keys starting with "grpc-" are reserved by gRPC';
  if (lower.endsWith("-bin")) return 'binary metadata keys (ending in "-bin") are not supported';
  return null;
}
export function isValidGrpcMetadataKey(key: string): boolean {
  return grpcMetadataKeyProblem(key) === null;
}
export function credentialMetadataMessage(key: string): string {
  return `Metadata key "${key}" looks like a credential. Put it in metadata_refs as an env var name on the agent host.`;
}
const grpcMetadataKey = z.string().superRefine((key, ctx) => {
  const problem = grpcMetadataKeyProblem(key);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});
const metadataRefs = z
  .record(grpcMetadataKey, envVarRef)
  .refine((o) => Object.keys(o).length <= METADATA_REFS_MAX_ENTRIES, {
    message: `metadata_refs allows at most ${METADATA_REFS_MAX_ENTRIES} entries`,
  });
const refineMetadataFields = secretRefFieldRefinement({
  inlineKey: "metadata",
  refsKey: "metadata_refs",
  noun: "Metadata key",
  credentialMessage: credentialMetadataMessage,
});

// http/https only. z.string().url() alone admits file:// (and other schemes),
// which on the agent host can become a local-file read/exfil oracle via the
// metric-value extraction path. Used by every metric-source base URL.
const httpUrl = () =>
  z
    .string()
    .url()
    .refine(
      (v) => {
        try {
          return ["http:", "https:"].includes(new URL(v).protocol);
        } catch {
          return false;
        }
      },
      { message: "url must use http:// or https://" },
    );

const httpFields = {
  // Restrict to http/https. z.string().url() alone admits file://, which on the
  // agent host turns body_match / json_path into a local-file read+exfil oracle
  // (e.g. reading the agent's own PEM keys). Mirrors the WebSocket scheme guard.
  url: z
    .string()
    .url()
    .refine(
      (v) => {
        try {
          return ["http:", "https:"].includes(new URL(v).protocol);
        } catch {
          return false;
        }
      },
      { message: "url must use http:// or https://" },
    )
    // No userinfo credentials in the URL. A https://user:pass@host URL
    // embeds a secret in source_config (which the cloud persists) AND
    // can leak via error messages that echo the URL. Put auth in
    // header_refs (env var names resolved on the agent host) instead.
    .refine(
      (v) => {
        try {
          const u = new URL(v);
          return u.username === "" && u.password === "";
        } catch {
          return false;
        }
      },
      {
        message:
          "url must not contain credentials (user:pass@); put auth in header_refs as an env var name on the agent host",
      },
    ),
  method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]).default("GET"),
  expected_status: z.union([z.number().int().min(100).max(599), z.array(z.number().int().min(100).max(599)).min(1)]).default(200),
  timeout_ms: timeoutMs.default(5_000),
  // Non-secret request headers, stored verbatim. Credential-looking
  // names are rejected (refineHeaderFields); those go in header_refs.
  headers: z.record(z.string(), z.string()).optional(),
  // Secret request headers: header name -> env var NAME on the agent
  // host. Resolved by the agent at probe time and merged over `headers`.
  header_refs: headerRefs.optional(),
  body_match: z.string().optional(),
  follow_redirects: z.boolean().default(true),
  verify_tls: z.boolean().default(true),
  // Optional JSONPath expression. When present, the probe value is
  // the numeric value extracted from the JSON response body instead
  // of the response time in milliseconds. Booleans cast to 0/1.
  // Multi-value matches, missing paths, and non-numeric leaves are
  // surfaced as no_data with a specific reason code.
  json_path: z.string().min(1).max(256).optional(),
  // mTLS. Each *_ref names an env var on the AGENT
  // host whose value is either the PEM material directly or a path to
  // a PEM file. The cloud stores only the env-var NAME — never the
  // cert or key — matching the connection_string_ref pattern. The
  // private key never leaves the agent host.
  //   client_cert_ref — client certificate (required for mTLS)
  //   client_key_ref  — client private key (required for mTLS)
  //   ca_cert_ref     — CA cert for verifying the server (optional;
  //                     falls back to the system trust store)
  // cert + key are both-or-neither (refine below).
  client_cert_ref: envVarRef.optional(),
  client_key_ref: envVarRef.optional(),
  ca_cert_ref: envVarRef.optional(),
};

// Refinement shared by HttpConfigSchema: client cert and key must be
// supplied together. Typed loosely so Zod doesn't infer a type guard.
const mtlsRefRefinement = (v: Record<string, unknown>): boolean =>
  Boolean(v.client_cert_ref) === Boolean(v.client_key_ref);
const mtlsRefMessage: { message: string; path: (string | number)[] } = {
  message: "client_cert_ref and client_key_ref must be provided together",
  path: ["client_cert_ref"],
};

// runtime: shipped
export const PrometheusConfigSchema = z
  .object({
    query: nonEmptyString,
    prometheus_url: httpUrl().optional(),
  })
  .strict();

// runtime: shipped
export const HttpConfigSchema = z
  .object(httpFields)
  .strict()
  .refine(mtlsRefRefinement, mtlsRefMessage)
  .superRefine(refineHeaderFields);

// runtime: shipped
export const TcpConfigSchema = z
  .object({
    host: nonEmptyString,
    port,
    timeout_ms: timeoutMs.default(2_000),
  })
  .strict();

// runtime: shipped
export const DnsConfigSchema = z
  .object({
    domain: nonEmptyString,
    record_type: z.enum(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA", "PTR"]).default("A"),
    expected_value: z.string().optional(),
    resolver: z.string().optional(),
    // Hard deadline per DNS transaction (c-ares Resolver timeout). Without
    // it a blackholed resolver leaves the probe hanging on the OS default.
    timeout_ms: timeoutMs.default(5_000),
  })
  .strict();

// runtime: shipped
export const TlsCertConfigSchema = z
  .object({
    host: nonEmptyString,
    port: port.default(443),
    warn_days: z.number().int().min(1).max(365).default(30),
    critical_days: z.number().int().min(1).max(365).default(7),
  })
  .strict()
  .refine((v) => v.warn_days >= v.critical_days, {
    message: "warn_days must be >= critical_days",
    path: ["warn_days"],
  });

// runtime: shipped (agent 1.11.0)
//
// Days until a domain name's registration runs out, asked at its registry
// (RDAP, else WHOIS). `domain` may be a host under it. The agent keeps an
// answer for half a day, so a short interval asks the registry no more often.
export const DomainExpiryConfigSchema = z
  .object({
    domain: z
      .string()
      .max(253)
      .regex(/^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}\p{N}-]{2,63}\.?$/u, "a domain name, like example.com"),
    timeout_ms: timeoutMs.default(15_000),
  })
  .strict();

// runtime: shipped (shells out to the system ping)
//
// host MUST NOT start with "-" (would be read as a ping flag when
// passed as argv) and must look like a hostname or IPv4 literal. The
// agent passes it as an argv element (no shell), so this regex is the
// flag-injection guard, not shell-escaping.
const hostnameOrIp = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^(?!-)[A-Za-z0-9._-]+$/,
    "host must be a hostname or IPv4 address and may not start with '-'",
  );
export const IcmpConfigSchema = z
  .object({
    host: hostnameOrIp,
    count: z.number().int().min(1).max(10).default(3),
    // per-ping timeout; ICMP probes are short so cap at 5s per the spec.
    timeout_ms: z.number().int().min(100).max(5_000).default(1_000),
    // What the metric value represents:
    //   latency       — average RTT in ms across successful pings
    //   packet_loss   — percentage of pings that didn't return (0..100)
    //   reachability  — 1 if any ping succeeded, else 0
    interpretation: z.enum(["latency", "packet_loss", "reachability"]).default("latency"),
  })
  .strict();

// runtime: shipped (@grpc/grpc-js Health/Check)
//
// gRPC Health Checking Protocol (grpc.health.v1.Health/Check) only.
// Arbitrary method invocation is out of scope.
//
// service — empty / omitted checks overall server health; a name
//   checks one registered service.
// tls_mode:
//   plaintext — h2c, no TLS.
//   tls       — server-auth TLS. ca_cert_ref optional (private CA);
//               falls back to the system trust store.
//   mtls      — mutual TLS. client_cert_ref + client_key_ref required;
//               reuses the agent's mTLS material loader.
// metadata — non-secret gRPC call metadata, stored verbatim. Keys that
//   look like credentials are rejected; those go in metadata_refs.
// metadata_refs — secret call metadata: key -> env var NAME on the agent
//   host, resolved at probe time and merged over `metadata`. Values are
//   never logged and never surfaced in results.
// interpretation:
//   health_state — SERVING=1, NOT_SERVING=0, UNKNOWN=no_data,
//                  SERVICE_UNKNOWN=no_data(error).
//   latency      — Check round-trip in ms.
export const GrpcConfigSchema = z
  .object({
    host: nonEmptyString,
    port,
    service: z.string().max(256).optional(),
    tls_mode: z.enum(["plaintext", "tls", "mtls"]).default("plaintext"),
    client_cert_ref: envVarRef.optional(),
    client_key_ref: envVarRef.optional(),
    ca_cert_ref: envVarRef.optional(),
    // Values restricted to printable ASCII (no CR/LF/control chars):
    // grpc-js throws on illegal characters with an error message that
    // embeds the full value. The agent also guards at runtime
    // (grpc_metadata_invalid); this is the save-time belt.
    metadata: z
      .record(
        grpcMetadataKey,
        z
          .string()
          .regex(/^[\x20-\x7E]*$/, "metadata values must be printable ASCII without newlines or control characters"),
      )
      .optional(),
    metadata_refs: metadataRefs.optional(),
    timeout_ms: z.number().int().min(100).max(30_000).default(5_000),
    interpretation: z.enum(["health_state", "latency"]).default("health_state"),
  })
  .strict()
  .refine(mtlsRefRefinement, mtlsRefMessage)
  .refine((v) => v.tls_mode !== "mtls" || (Boolean(v.client_cert_ref) && Boolean(v.client_key_ref)), {
    message: "mTLS mode requires client_cert_ref and client_key_ref.",
    path: ["client_cert_ref"],
  })
  .superRefine(refineMetadataFields);

// runtime: shipped (Bun native WebSocket)
//
// ping_mode:
//   none    — open the connection, measure handshake, close.
//   message — after open, send `send_message`, await a reply; if
//             `expect_message` is set the reply must contain it.
// Protocol-level ping/pong frames are not exposed by the
// browser-compatible WebSocket API Bun implements, so round-trip is
// measured via an application message rather than a control frame.
// interpretation:
//   handshake_latency   — ms from connect to open
//   round_trip_latency  — ms from send to matching reply (needs ping_mode=message)
//   connection_success  — 1 if the socket opened, else 0
export const WebsocketConfigSchema = z
  .object({
    url: z.string().url().refine((v) => v.startsWith("ws://") || v.startsWith("wss://"), {
      message: "url must use ws:// or wss://",
    }),
    protocols: z.array(z.string().min(1).max(128)).max(16).optional(),
    // Non-secret handshake headers, stored verbatim. Secrets go in
    // header_refs (env var names resolved on the agent), same as http.
    headers: z.record(z.string(), z.string()).optional(),
    header_refs: headerRefs.optional(),
    ping_mode: z.enum(["none", "message"]).default("none"),
    send_message: z.string().max(8192).optional(),
    expect_message: z.string().max(8192).optional(),
    timeout_ms: z.number().int().min(100).max(30_000).default(10_000),
    interpretation: z
      .enum(["handshake_latency", "round_trip_latency", "connection_success"])
      .default("handshake_latency"),
  })
  .strict()
  // Split into separately-pathed rules so the validateProbeWrite error
  // toast names the field the operator actually has to fix (the form's
  // ping_mode is derived from interpretation at submit time, so the
  // first rule always holds for form writes; it guards direct API
  // writes that set round-trip without ping_mode=message).
  .refine((v) => v.interpretation !== "round_trip_latency" || v.ping_mode === "message", {
    message: "Round-trip latency requires ping_mode=message.",
    path: ["ping_mode"],
  })
  .refine((v) => v.interpretation !== "round_trip_latency" || Boolean(v.send_message), {
    message: "Round-trip latency needs a message to send.",
    path: ["send_message"],
  })
  .refine((v) => v.ping_mode !== "message" || Boolean(v.send_message), {
    message: "ping_mode=message requires a send_message.",
    path: ["send_message"],
  })
  .superRefine(refineHeaderFields);

// DEPRECATED. mTLS now lives on the `http` source
// via the optional client_cert_ref / client_key_ref / ca_cert_ref
// fields in httpFields. This stub type stays registered for the
// SourceType union + DB constraint backward-compat (no metric uses
// it — it always returned not_implemented) and is no longer offered
// in the picker. Here it requires cert + key so a stray config still
// validates; the agent routes it through the http runtime.
export const MtlsHttpConfigSchema = z
  .object({
    ...httpFields,
    client_cert_ref: envVarRef,
    client_key_ref: envVarRef,
  })
  .strict()
  .superRefine(refineHeaderFields);

// runtime: shipped (postgres, mysql, redis, mongodb)
//
// Database probe. The agent runs one read-only query per cron tick
// against a customer database and reports the scalar return value.
//
// kind — postgres | mysql (SQL), redis (read-only command), mongodb
//   (count spec as JSON).
// connection_string_ref — name of an env var on the agent host
//   holding the full database URL (e.g. "OBSERVER_PG_PROD_DSN"). The
//   agent reads the value at execute() time and never persists it,
//   logs it, or surfaces it in ProbeResult.metadata. Operators
//   provision read-only credentials at the agent level and reference
//   them here; the cloud never sees a secret.
// query — SQL: single SELECT (or WITH ... SELECT) statement returning
//   exactly one row with one column; redis: allowlisted read-only
//   command; mongodb: countDocuments / estimatedDocumentCount spec.
//   Checked by checkDatabaseQuery (./database) here at save time and
//   again by the agent before the query reaches the database.
// statement_timeout_ms — per-query hard timeout (default 5s, max 30s).
//   Applied at the DB connection level (statement_timeout for
//   postgres; MAX_EXECUTION_TIME for mysql) so the database itself
//   aborts long-runners.
export const DatabaseConfigSchema = z
  .object({
    kind: z.enum(["postgres", "mysql", "redis", "mongodb"]),
    connection_string_ref: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Z][A-Z0-9_]*$/, "connection_string_ref must be an UPPER_SNAKE_CASE env var name"),
    query: z.string().min(1).max(8192),
    statement_timeout_ms: z.number().int().min(100).max(30_000).default(5_000),
  })
  .strict()
  .superRefine((v, ctx) => {
    const check = checkDatabaseQuery(v.kind, v.query);
    if (!check.ok) {
      ctx.addIssue({ code: "custom", path: ["query"], message: check.reason ?? "query is not allowed" });
    }
  });

// runtime: shipped
//
// Loki log-derived metric source. Pull-mode. The agent runs one LogQL
// instant query per cron tick and reports the single numeric result.
// Observer never stores log lines: the query MUST be a metric
// aggregation (count_over_time / rate / sum(...) etc.), not a raw log
// stream. The agent confirms this at run time too (a "streams"
// resultType is rejected); this refine is the save-time guard.
//
// Auth secrets follow the env-var-reference pattern: the cloud
// stores only the NAME of an env var on the agent host; the agent reads
// the value at query time so the token never leaves the agent.
// Leading \b so a label value / identifier that merely contains a
// function name as a substring (mysum(...), sunny_rate(...)) doesn't
// false-positive as an aggregation. The runtime streams-rejection is
// the final guard; this keeps the save-time check honest.
const LOKI_METRIC_FN =
  /\b(?:rate|bytes_rate|count_over_time|bytes_over_time|absent_over_time|sum_over_time|avg_over_time|min_over_time|max_over_time|stdvar_over_time|stddev_over_time|quantile_over_time|first_over_time|last_over_time|sum|avg|min|max|count|topk|bottomk|stddev|stdvar|quantile)\s*(?:\(|by\b|without\b)/;
export function isLogQLAggregation(query: string): boolean {
  return LOKI_METRIC_FN.test(query);
}
export const LokiConfigSchema = z
  .object({
    base_url: httpUrl(),
    query: z
      .string()
      .min(1)
      .max(8192)
      .refine(isLogQLAggregation, {
        message:
          "LogQL query must be a metric aggregation (count_over_time, rate, sum(...), …), not a raw log stream",
      }),
    auth_mode: z.enum(["none", "bearer", "basic"]).default("none"),
    token_ref: envVarRef.optional(),
    username: z.string().min(1).max(256).optional(),
    password_ref: envVarRef.optional(),
    tenant_id: z.string().min(1).max(256).optional(),
    timeout_ms: z.number().int().min(100).max(60_000).default(10_000),
  })
  .strict()
  .refine((v) => v.auth_mode !== "bearer" || Boolean(v.token_ref), {
    message: "bearer auth requires token_ref",
    path: ["token_ref"],
  })
  .refine((v) => v.auth_mode !== "basic" || (Boolean(v.username) && Boolean(v.password_ref)), {
    message: "basic auth requires username and password_ref",
    path: ["password_ref"],
  });
export type LokiConfig = z.infer<typeof LokiConfigSchema>;

// runtime: shipped
//
// Elasticsearch / OpenSearch log-derived metric source. Pull-mode. The
// agent POSTs one search (size:0) with the customer's query + aggs to
// /{index}/_search and reads a named aggregation's numeric value.
// Observer never stores log lines. OpenSearch uses the same search API;
// `flavor` only changes UI copy, not the request.
//
// Auth secrets follow the env-var-reference pattern: the cloud
// stores only the NAME of an env var on the agent host.
//   bearer  → token_ref
//   basic   → username + password_ref
//   api_key → api_key_ref (the base64 id:key; sent as `Authorization: ApiKey <value>`)
export const EsConfigSchema = z
  .object({
    base_url: httpUrl(),
    index: z.string().min(1).max(256),
    // Full search body: { query?, aggs|aggregations: {...} }. Free-form
    // jsonb; ES parses it. Must contain an aggregation block.
    query: z
      .record(z.string(), z.unknown())
      .refine((q) => Boolean((q as Record<string, unknown>).aggs ?? (q as Record<string, unknown>).aggregations), {
        message: "query must contain an `aggs` (or `aggregations`) block that produces the metric value",
      }),
    // Name of the aggregation in the response to read the value from.
    agg_name: z.string().min(1).max(256),
    // For a percentiles aggregation, which percentile key to read
    // (e.g. "95.0"). Ignored for single-value aggregations.
    percentile: z
      .string()
      .regex(/^\d{1,3}(?:\.\d+)?$/, "percentile must look like 95 or 99.9")
      .optional(),
    flavor: z.enum(["elasticsearch", "opensearch"]).default("elasticsearch"),
    auth_mode: z.enum(["none", "bearer", "basic", "api_key"]).default("none"),
    token_ref: envVarRef.optional(),
    username: z.string().min(1).max(256).optional(),
    password_ref: envVarRef.optional(),
    api_key_ref: envVarRef.optional(),
    timeout_ms: z.number().int().min(100).max(60_000).default(10_000),
  })
  .strict()
  .refine((v) => v.auth_mode !== "bearer" || Boolean(v.token_ref), {
    message: "bearer auth requires token_ref",
    path: ["token_ref"],
  })
  .refine((v) => v.auth_mode !== "basic" || (Boolean(v.username) && Boolean(v.password_ref)), {
    message: "basic auth requires username and password_ref",
    path: ["password_ref"],
  })
  .refine((v) => v.auth_mode !== "api_key" || Boolean(v.api_key_ref), {
    message: "api_key auth requires api_key_ref",
    path: ["api_key_ref"],
  });
export type EsConfig = z.infer<typeof EsConfigSchema>;

// runtime: placeholder until agent 1.8.0 ships the readers.
//
// Cloud metric sources. Each reads one value per tick from a metrics backend
// the customer already runs, with plain HTTPS from the agent. Secrets are
// env-var references resolved on the agent host (like Loki / Elasticsearch);
// GCP and Azure can also use the host's ambient cloud identity.
const cloudTimeoutMs = z.number().int().min(1_000).max(30_000).default(10_000);

// Datadog: POST /api/v2/query/scalar on the account's site. The application
// key needs the timeseries_query permission.
export const DATADOG_SITES = [
  "datadoghq.com",
  "us3.datadoghq.com",
  "us5.datadoghq.com",
  "datadoghq.eu",
  "ap1.datadoghq.com",
  "ap2.datadoghq.com",
  "uk1.datadoghq.com",
  "ddog-gov.com",
  "us2.ddog-gov.com",
] as const;
export const DATADOG_AGGREGATORS = ["avg", "min", "max", "sum", "last"] as const;
export const DATADOG_WINDOW_SECONDS = [60, 300, 900, 3600] as const;
export const DatadogConfigSchema = z
  .object({
    site: z.enum(DATADOG_SITES).default("datadoghq.com"),
    query: z.string().min(1).max(2000),
    aggregator: z.enum(DATADOG_AGGREGATORS).default("avg"),
    window_seconds: z.literal(DATADOG_WINDOW_SECONDS).default(300),
    api_key_ref: envVarRef.default("DD_API_KEY"),
    app_key_ref: envVarRef.default("DD_APP_KEY"),
    timeout_ms: cloudTimeoutMs,
  })
  .strict();
export type DatadogConfig = z.infer<typeof DatadogConfigSchema>;

// Google Cloud Monitoring: PromQL through the Prometheus-compatible query
// API. `metadata` takes a token from the GCE / GKE / Cloud Run metadata
// server; `service_account_key` reads a key (JSON, or a path to it) from the
// env var named by credentials_ref.
export const GCP_AUTH_MODES = ["metadata", "service_account_key"] as const;
export const GcpMonitoringConfigSchema = z
  .object({
    project_id: z
      .string()
      .regex(
        /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/,
        "project_id must be a Google Cloud project ID (6-30 lowercase letters, digits and dashes)",
      ),
    query: z.string().min(1).max(4000),
    auth_mode: z.enum(GCP_AUTH_MODES).default("metadata"),
    credentials_ref: envVarRef.optional(),
    timeout_ms: cloudTimeoutMs,
  })
  .strict()
  .refine((v) => v.auth_mode !== "service_account_key" || Boolean(v.credentials_ref), {
    message: "service_account_key auth requires credentials_ref",
    path: ["credentials_ref"],
  });
export type GcpMonitoringConfig = z.infer<typeof GcpMonitoringConfigSchema>;

// Azure Monitor: ARM metrics for one resource. `client_secret` is a service
// principal (tenant_id + client_id + client_secret_ref); managed and workload
// identity use the host's identity (client_id picks a user-assigned one).
export const AZURE_AGGREGATIONS = ["Average", "Minimum", "Maximum", "Total", "Count"] as const;
export const AZURE_INTERVALS = ["PT1M", "PT5M", "PT15M", "PT30M", "PT1H"] as const;
export const AZURE_AUTH_MODES = ["client_secret", "managed_identity", "workload_identity"] as const;
export const AZURE_CLOUDS = ["public", "usgov", "china"] as const;
export const AzureMonitorConfigSchema = z
  .object({
    resource_id: z
      .string()
      .max(1024)
      .regex(
        /^\/subscriptions\/[0-9a-fA-F-]{36}\/resourceGroups\/[^/]+\/providers\/[^/]+\/.+$/,
        "resource_id must be a full Azure resource ID (/subscriptions/<id>/resourceGroups/<group>/providers/<namespace>/...)",
      ),
    metric_name: z.string().min(1).max(255),
    metric_namespace: z.string().min(1).max(255).optional(),
    aggregation: z.enum(AZURE_AGGREGATIONS).default("Average"),
    interval: z.enum(AZURE_INTERVALS).default("PT1M"),
    filter: z.string().max(1000).optional(),
    auth_mode: z.enum(AZURE_AUTH_MODES).default("client_secret"),
    tenant_id: z.guid().optional(),
    client_id: z.guid().optional(),
    client_secret_ref: envVarRef.optional(),
    cloud: z.enum(AZURE_CLOUDS).default("public"),
    timeout_ms: cloudTimeoutMs,
  })
  .strict()
  .refine(
    (v) =>
      v.auth_mode !== "client_secret" ||
      (Boolean(v.tenant_id) && Boolean(v.client_id) && Boolean(v.client_secret_ref)),
    {
      message: "client_secret auth requires tenant_id, client_id and client_secret_ref",
      path: ["client_secret_ref"],
    },
  );
export type AzureMonitorConfig = z.infer<typeof AzureMonitorConfigSchema>;

// z.infer<>'d types — public so callers can replace `Record<string, unknown>`
// with the right shape per probe.
export type PrometheusConfig = z.infer<typeof PrometheusConfigSchema>;
export type HttpConfig = z.infer<typeof HttpConfigSchema>;
export type TcpConfig = z.infer<typeof TcpConfigSchema>;
export type DnsConfig = z.infer<typeof DnsConfigSchema>;
export type TlsCertConfig = z.infer<typeof TlsCertConfigSchema>;
export type DomainExpiryConfig = z.infer<typeof DomainExpiryConfigSchema>;
export type IcmpConfig = z.infer<typeof IcmpConfigSchema>;
export type GrpcConfig = z.infer<typeof GrpcConfigSchema>;
export type WebsocketConfig = z.infer<typeof WebsocketConfigSchema>;
export type MtlsHttpConfig = z.infer<typeof MtlsHttpConfigSchema>;
export type DatabaseConfig = z.infer<typeof DatabaseConfigSchema>;

// runtime: shipped — agent-produced host metrics.
//
// The agent reads these from the host it runs on (no external source),
// so deploying the agent gives instant signal. `metric` selects what
// the value represents:
//   cpu         — CPU utilization %, 0..100 (busy across all cores)
//   memory      — used memory %, 0..100
//   filesystem  — used space % for `mountpoint`, 0..100
//   network     — throughput on `iface` (or all non-loopback) in bytes/sec
//   load        — 1-minute load average per core (loadavg[0] / ncpu)
// host source_config carries NO endpoint/credentials — it always reads
// the local host. execution_mode is forced to "agent" for this type.
export const HostConfigSchema = z
  .object({
    metric: z.enum(["cpu", "memory", "filesystem", "network", "load"]),
    mountpoint: z.string().min(1).max(256).default("/"),
    iface: z.string().min(1).max(64).optional(),
  })
  .strict();
export type HostConfig = z.infer<typeof HostConfigSchema>;

// runtime: not applicable — manual metrics carry no probe runtime.
// Status is set explicitly via UI / API or implicitly by an open
// incident. The agent filters these out at metrics-definitions time.
export const ManualConfigSchema = z.object({}).strict();
export type ManualConfig = z.infer<typeof ManualConfigSchema>;

// runtime: cloud-evaluated (no agent).
//
// Heartbeat / dead-man's-switch monitoring. A cron job, backup or worker
// pings a per-check URL (/api/heartbeat/<token>); the cloud flags the check
// when the next success ping is late or a run reports failure. The ping
// token is NOT part of source_config (it lives in heartbeat_checks, never
// exported) so config-as-code documents carry no capability.
//
// period_seconds       expected interval between successful runs.
// grace_seconds        extra slack after the period before the check is late.
// max_runtime_seconds  optional: a run that pinged /start and has not
//                      finished within this many seconds is unhealthy.
//
// Cron expressions are not accepted yet: the cloud ships no cron parser,
// so a schedule is expressed as its period (a daily 02:00 job = 86400).
export const HEARTBEAT_PERIOD_MIN_SECONDS = 60;
export const HEARTBEAT_PERIOD_MAX_SECONDS = 31 * 24 * 3600; // a monthly job
export const HEARTBEAT_GRACE_MAX_SECONDS = 7 * 24 * 3600;
export const HEARTBEAT_RUNTIME_MAX_SECONDS = 7 * 24 * 3600;
export const HEARTBEAT_GRACE_DEFAULT_SECONDS = 300;
export const HeartbeatConfigSchema = z
  .object({
    period_seconds: z
      .number()
      .int()
      .min(HEARTBEAT_PERIOD_MIN_SECONDS, `period_seconds must be at least ${HEARTBEAT_PERIOD_MIN_SECONDS}`)
      .max(HEARTBEAT_PERIOD_MAX_SECONDS, `period_seconds must be at most ${HEARTBEAT_PERIOD_MAX_SECONDS} (31 days)`),
    grace_seconds: z
      .number()
      .int()
      .min(0)
      .max(HEARTBEAT_GRACE_MAX_SECONDS, `grace_seconds must be at most ${HEARTBEAT_GRACE_MAX_SECONDS} (7 days)`)
      .default(HEARTBEAT_GRACE_DEFAULT_SECONDS),
    max_runtime_seconds: z
      .number()
      .int()
      .min(1)
      .max(HEARTBEAT_RUNTIME_MAX_SECONDS, `max_runtime_seconds must be at most ${HEARTBEAT_RUNTIME_MAX_SECONDS} (7 days)`)
      .optional(),
  })
  .strict();
export type HeartbeatConfig = z.infer<typeof HeartbeatConfigSchema>;

// runtime: cloud-evaluated (no agent).
//
// Alert-backed metric: its status is derived from the alerts the cloud's
// intake mapping rules route to it (firing -> unhealthy or degraded,
// none firing -> healthy). The routing lives in the cloud's intake rules,
// not here, so source_config carries nothing.
export const AlertConfigSchema = z.object({}).strict();
export type AlertConfig = z.infer<typeof AlertConfigSchema>;

// runtime: cloud-evaluated (no agent).
//
// Third-party check: the status a provider reports for itself on its public
// status page (Stripe, AWS, Cloudflare, ...), read by the cloud from the
// page's official machine-readable feed (apps/web lib/third-party). One fetch
// per feed serves every org; a feed is polled only while a check uses it.
//
// provider    catalog slug when the page came from the built-in catalog;
//             absent for a page the operator pasted.
// platform    which reader parses the feed (Statuspage, incident.io, ...,
//             or "feed": a plain RSS / Atom feed that only says whether an
//             incident is open).
// page_url    the human status page, linked from the console and, when the
//             check is on a status page, from its Third-party section.
// feed_url    platform "feed" only: the RSS / Atom URL read.
// page_id     platform "status_io": the Status.io page id; "statuspal": the
//             page's Statuspal subdomain; "uptime_kuma": the status page
//             slug; "cachet": "v2" for a Cachet 2.x API (absent = Cachet 3);
//             "incident_io": "widget" for a page read through incident.io's
//             public widget API (/api/v1/summary) instead of its proxy (any
//             other value is ignored, as before: no new refine, so no break).
// Platforms added 2026-11-30: "hetzner" (the systems and incidents
// status.hetzner.com embeds in its page), "heroku" (its v4 status API),
// "datadog" (Datadog Status Pages' config.json) and "oci" (Oracle Cloud's
// region x service health feed; components are "<region>/<service>").
// components  what the operator picked (id as the provider publishes it,
//             name kept for display). Empty = the provider's overall status.
// regions     platform "gcp" only: locations an incident must touch to count.
export const THIRD_PARTY_PLATFORMS = Object.freeze([
  "statuspage",
  "incident_io",
  "instatus",
  "better_stack",
  "status_io",
  "gcp",
  "aws",
  "slack",
  "feed",
  "sorry",
  "statuspal",
  "cachet",
  "uptime_kuma",
  "openstatus",
  "cstate",
  "observer",
  "hetzner",
  "heroku",
  "datadog",
  "oci",
] as const);
export type ThirdPartyPlatform = (typeof THIRD_PARTY_PLATFORMS)[number];
export const THIRD_PARTY_MAX_COMPONENTS = 50;
export const ThirdPartyComponentSchema = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    group: z.string().max(200).nullable().optional(),
  })
  .strict();
export const ThirdPartyConfigSchema = z
  .object({
    provider: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "provider must be a catalog slug (lowercase letters, digits, dashes)")
      .optional(),
    platform: z.enum(THIRD_PARTY_PLATFORMS),
    page_url: httpUrl().max(2048),
    feed_url: httpUrl().max(2048).optional(),
    page_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/, "page_id must be the provider's page id")
      .optional(),
    components: z.array(ThirdPartyComponentSchema).max(THIRD_PARTY_MAX_COMPONENTS).default([]),
    regions: z.array(z.string().min(1).max(100)).max(THIRD_PARTY_MAX_COMPONENTS).default([]),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.platform === "feed" && !c.feed_url) {
      ctx.addIssue({ code: "custom", path: ["feed_url"], message: "feed_url is required for platform feed" });
    }
    if (c.platform === "status_io" && !c.page_id) {
      ctx.addIssue({ code: "custom", path: ["page_id"], message: "page_id is required for platform status_io" });
    }
    if (c.platform === "statuspal" && !c.page_id) {
      ctx.addIssue({ code: "custom", path: ["page_id"], message: "page_id (the Statuspal subdomain) is required for platform statuspal" });
    }
    if (c.platform === "uptime_kuma" && !c.page_id) {
      ctx.addIssue({ code: "custom", path: ["page_id"], message: "page_id (the status page slug) is required for platform uptime_kuma" });
    }
    if (c.platform === "cachet" && c.page_id && c.page_id !== "v2") {
      ctx.addIssue({ code: "custom", path: ["page_id"], message: "page_id for platform cachet is \"v2\" (Cachet 2.x) or absent (Cachet 3)" });
    }
    if (c.platform === "aws" && c.components.length === 0) {
      ctx.addIssue({ code: "custom", path: ["components"], message: "pick at least one AWS service and region" });
    }
    if (c.platform === "oci" && c.components.length === 0) {
      ctx.addIssue({ code: "custom", path: ["components"], message: "pick at least one Oracle Cloud region and service" });
    }
  });
export type ThirdPartyConfig = z.infer<typeof ThirdPartyConfigSchema>;

// runtime: shipped
//
// Custom probe source. The probe FUNCTION lives in the customer's agent
// codebase, registered by name via registerCustomProbe(). The cloud
// stores only a reference: which registered probe to run + an opaque
// config object passed to it at runtime. No code is ever stored in the
// cloud, so there is nothing to sandbox.
//
// probe_name — name the probe was registered under on the agent.
// probe_config — opaque per-probe config object. The cloud does not
//   know the per-probe shape (that's the agent's configSchema), so this
//   is a free-form record validated agent-side at run time.
export const CustomConfigSchema = z
  .object({
    probe_name: z.string().min(1).max(128),
    probe_config: z.record(z.string(), z.unknown()).optional(),
    // Per-probe hard timeout. The agent aborts (via AbortSignal) and
    // reports custom_probe_timeout if run() doesn't resolve in time.
    timeout_ms: z.number().int().min(100).max(30_000).optional(),
  })
  .strict();
export type CustomConfig = z.infer<typeof CustomConfigSchema>;

// runtime: shipped
//
// CloudWatch metric reader. Pull-mode source. The agent runs a single
// CloudWatch GetMetricData query per cron tick scoped to one
// (region, namespace, metric_name, dimensions, statistic, period).
//
// region — AWS region the metric lives in. Each region is a separate
//   source (cross-region requires a metric def per region).
// namespace — CloudWatch namespace, e.g. "AWS/RDS".
// metric_name — the metric name within the namespace, e.g. "CPUUtilization".
// dimensions — key→value exact match. AWS dimensions are ordered in
//   the wire model but match semantics are unordered; we store them
//   as a map and pass to the SDK in deterministic key-sorted order.
// statistic — Average / Sum / Minimum / Maximum / SampleCount, or a
//   percentile token like p50 / p95 / p99.9.
// period_seconds — granularity. Multiple of 60 in v1 (60 / 300 / 900 /
//   3600). Affects CloudWatch billing — every read is one DataPoint
//   over `period_seconds * 5` lookback to absorb collection lag.
// role_arn — optional STS AssumeRole target. When set, the agent
//   assumes this role using its ambient credentials (env / IRSA / EC2
//   role / ECS task role) and uses the resulting session for the
//   query. Cross-account access pattern.
// external_id — optional STS ExternalId for the assume call.
const CLOUDWATCH_STATISTICS = [
  "Average",
  "Sum",
  "Minimum",
  "Maximum",
  "SampleCount",
] as const;
const PERCENTILE_PATTERN = /^p(?:[0-9]|[1-9][0-9](?:\.[0-9])?)$/;
const cloudwatchStatistic = z
  .string()
  .min(1)
  .max(16)
  .refine(
    (s) => (CLOUDWATCH_STATISTICS as readonly string[]).includes(s) || PERCENTILE_PATTERN.test(s),
    {
      message: "statistic must be Average, Sum, Minimum, Maximum, SampleCount, or a percentile (p50, p95, p99.9)",
    },
  );
const CLOUDWATCH_PERIOD_SECONDS = [60, 300, 900, 3600] as const;
export const CloudwatchConfigSchema = z
  .object({
    region: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/, "region must be an AWS region code"),
    namespace: z.string().min(1).max(255),
    metric_name: z.string().min(1).max(255),
    dimensions: z.record(z.string().min(1).max(255), z.string().max(255)).optional(),
    statistic: cloudwatchStatistic.default("Average"),
    period_seconds: z
      .number()
      .int()
      .refine((n) => (CLOUDWATCH_PERIOD_SECONDS as readonly number[]).includes(n), {
        message: "period_seconds must be 60, 300, 900, or 3600",
      })
      .default(60),
    role_arn: z
      .string()
      .min(20)
      .max(2048)
      .regex(/^arn:aws[a-zA-Z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/, "role_arn must be a valid IAM role ARN")
      .optional(),
    external_id: z.string().min(2).max(1224).optional(),
  })
  .strict();
export type CloudwatchConfig = z.infer<typeof CloudwatchConfigSchema>;
export const CLOUDWATCH_STATISTIC_VALUES = CLOUDWATCH_STATISTICS;
export const CLOUDWATCH_PERIOD_VALUES = CLOUDWATCH_PERIOD_SECONDS;

// runtime: shipped
//
// OTLP receiver source. The agent runs an OTLP/HTTP listener (JSON
// encoding, default port 4318); every metric_def with source_type=otlp
// subscribes to a filtered view of the latest data point.
//
// metric_name — the OTLP metric name to read (e.g. "http.server.duration").
// attribute_filters — key→value exact match. Empty means "any data point
//   carrying the metric name regardless of attributes". Multi-match
//   returns the most recently received sample.
// aggregation — for histograms; ignored for gauge and sum data point types.
// staleness_ms — read() surfaces no_data when the latest sample is older
//   than this. Bounds liveness so a sender that stops pushing surfaces
//   on the dashboard rather than serving stale values forever.
const OTLP_AGGREGATIONS = ["latest", "count", "sum", "mean", "p50", "p95", "p99"] as const;
export const OtlpConfigSchema = z
  .object({
    metric_name: nonEmptyString.max(256),
    attribute_filters: z.record(z.string().min(1).max(128), z.string().max(512)).optional(),
    aggregation: z.enum(OTLP_AGGREGATIONS).default("latest"),
    staleness_ms: z.number().int().min(1_000).max(86_400_000).default(120_000),
  })
  .strict();
export type OtlpConfig = z.infer<typeof OtlpConfigSchema>;
export const OTLP_AGGREGATION_VALUES = OTLP_AGGREGATIONS;
