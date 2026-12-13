// Env var names a metric config may never use as a secret ref.
//
// A probe sends a ref's value to the target the same config chooses, so a ref
// that named one of the agent's own credentials would let anyone who can write
// a metric read it. The agent refuses these at runtime (apps/agent
// src/sources/_ref-policy.ts); this list makes the cloud refuse them at save
// time too, with a clear message.
//
// Kept in sync with the agent runtime contract (@observer/protocol
// isAgentInternalSecretEnv: secret vars owned by the agent or the prober) by
// apps/agent/tests/ref-policy.test.ts. This package has no dependency on
// @observer/protocol, hence the copy.
export const RESERVED_AGENT_SECRET_REFS: readonly string[] = Object.freeze([
  "AGENT_KEY",
  "PROMETHEUS_PASSWORD",
  "PROMETHEUS_BEARER_TOKEN",
  "PROMETHEUS_HEADERS",
  "DEBUG_DASHBOARD_TOKEN",
  "OBSERVER_OTLP_BEARER_TOKEN",
  "OBSERVER_PROBER_KEY",
]);

const RESERVED = new Set(RESERVED_AGENT_SECRET_REFS);

// Values the agent itself owns that can carry credentials (URL userinfo,
// tenant ids, proxy auth, the AWS runtime keys). From agent 1.9.0 a secret ref
// naming one reads as unset unless the operator lists it in
// OBSERVER_PROBE_SECRET_REFS (apps/agent src/sources/_ref-policy.ts, F16-1).
// The cloud cannot see that list, so it does not refuse them at save time;
// the console warns instead. One list for both.
export const AGENT_OWNED_CREDENTIAL_REFS: readonly string[] = Object.freeze([
  "PROMETHEUS_SERVER_URL",
  "PROMETHEUS_TENANT_ID",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
]);

const OWNED = new Set(AGENT_OWNED_CREDENTIAL_REFS);

/** Proxy variables are honoured in lower case too, so the match ignores case. */
export function isAgentOwnedCredentialRef(name: unknown): boolean {
  return typeof name === "string" && (OWNED.has(name) || OWNED.has(name.toUpperCase()));
}

export function isReservedAgentSecretRef(name: unknown): boolean {
  return typeof name === "string" && RESERVED.has(name);
}

const REF_FIELD = /_ref$/;
const REF_MAP_FIELDS = new Set(["header_refs", "metadata_refs"]);

/** Every env var name a source_config references (top-level *_ref fields and
 *  header_refs / metadata_refs values). */
export function configRefNames(config: unknown): string[] {
  if (!config || typeof config !== "object") return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(config as Record<string, unknown>)) {
    if (REF_FIELD.test(k) && typeof v === "string") out.push(v);
    else if (REF_MAP_FIELDS.has(k) && v && typeof v === "object") {
      for (const r of Object.values(v as Record<string, unknown>)) if (typeof r === "string") out.push(r);
    }
  }
  return out;
}
