// Which env vars a cloud-supplied secret ref may resolve.
//
// A metric config names an env var (header_refs, metadata_refs, token_ref,
// password_ref, api_key_ref, *_cert_ref, connection_string_ref) and the probe
// sends its value to a target the same config chooses. The limits, in order:
//
// 1. The agent's own credentials are never resolvable (AGENT_KEY,
//    OBSERVER_PROBER_KEY, DEBUG_DASHBOARD_TOKEN, OBSERVER_OTLP_BEARER_TOKEN,
//    PROMETHEUS_* secrets): see isAgentInternalSecretEnv in
//    @observer/protocol. Otherwise anyone who can write a metric could read
//    them by pointing a probe at their own URL.
// 2. Optional allowlist: when OBSERVER_PROBE_SECRET_REFS is set (comma-separated
//    names, a trailing * matches a prefix, e.g. "DB_DSN,PROBE_*"), only those
//    names resolve, exactly as before.
// 3. Without an allowlist, values the agent itself owns that can carry
//    credentials (the Prometheus URL and tenant, proxy settings, the AWS
//    runtime keys) never resolve (F16-1).
// 4. Without an allowlist, a name starting with OBSERVER_ resolves, unless it
//    is one of the agent's own settings (AGENT_ENV). This is the default to
//    come: probe secrets live in OBSERVER_-prefixed variables, so a config
//    can never name the host's other variables.
// 5. Any other name still resolves for now (deprecated), with a one-time
//    warning per name, unless OBSERVER_PROBE_REFS_PREFIX_ONLY turns the
//    future default on. Unprefixed names stop resolving by default no earlier
//    than agent 1.11.0 and not before 2027-04-01 (docs/plans/deprecations.md).
//
// A refused name reads as unset, so every source reports its existing
// *_ref_missing reason and nothing new crosses the wire.
import { isAgentOwnedCredentialRef } from "@observer/probe-config";
import { agentEnvVar, isAgentInternalSecretEnv } from "@observer/protocol";

export const PROBE_REF_PREFIX = "OBSERVER_";

// Agent-owned values that can carry credentials (URL userinfo, tenant ids,
// proxy auth, cloud keys) are refused unless an operator lists them in
// OBSERVER_PROBE_SECRET_REFS on purpose. The list lives in
// @observer/probe-config (AGENT_OWNED_CREDENTIAL_REFS) so the console warns
// about the same names.

function allowlist(env: NodeJS.ProcessEnv): string[] | null {
  const raw = env.OBSERVER_PROBE_SECRET_REFS;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function prefixOnly(env: NodeJS.ProcessEnv): boolean {
  const raw = env.OBSERVER_PROBE_REFS_PREFIX_ONLY;
  return typeof raw === "string" && ["true", "1", "on", "yes"].includes(raw.trim().toLowerCase());
}

/** A name the coming default resolves: OBSERVER_-prefixed and not one of the agent's own settings. */
export function isPrefixedProbeRef(name: string): boolean {
  return name.startsWith(PROBE_REF_PREFIX) && name.length > PROBE_REF_PREFIX.length && !agentEnvVar(name);
}

type Decision = "allowed" | "refused" | "deprecated";

function decide(name: string, env: NodeJS.ProcessEnv): Decision {
  if (typeof name !== "string" || name.length === 0) return "refused";
  if (name === "OBSERVER_PROBE_SECRET_REFS") return "refused";
  if (isAgentInternalSecretEnv(name)) return "refused";
  const list = allowlist(env);
  if (list) return list.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p)) ? "allowed" : "refused";
  if (isAgentOwnedCredentialRef(name)) return "refused";
  if (isPrefixedProbeRef(name)) return "allowed";
  return prefixOnly(env) ? "refused" : "deprecated";
}

export function isProbeRefAllowed(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return decide(name, env) !== "refused";
}

const warned = new Set<string>();

function warnDeprecated(name: string): void {
  if (warned.has(name)) return;
  warned.add(name);
  const advice = name.startsWith(PROBE_REF_PREFIX)
    ? `it names one of the agent's own settings; put the secret in its own ${PROBE_REF_PREFIX} variable`
    : `rename it to ${PROBE_REF_PREFIX}${name} on this host and in the check`;
  console.warn(
    `[WARN] secret ref ${name}: ${advice}, or list it in OBSERVER_PROBE_SECRET_REFS. ` +
      `Names without the ${PROBE_REF_PREFIX} prefix are deprecated and will stop resolving by default in a future release ` +
      `(set OBSERVER_PROBE_REFS_PREFIX_ONLY=true to apply that now).`,
  );
}

/** Test seam: forget which deprecated names were already warned about. */
export function resetRefPolicyWarnings(): void {
  warned.clear();
}

/** The value of a cloud-named env ref, or undefined when unset or refused. */
export function readProbeRef(name: string | undefined | null, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!name) return undefined;
  const d = decide(name, env);
  if (d === "refused") return undefined;
  const value = env[name];
  // Warn only when a deprecated name actually supplies a value.
  if (d === "deprecated" && typeof value === "string" && value.length > 0) warnDeprecated(name);
  return value;
}
