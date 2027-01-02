// Domain registration expiry probe source: days until a domain name runs out.
// Who is asked, and how the answers are read: @observer/probe-config/domain-lookup,
// which the cloud uses too.

import { DomainExpiryConfigSchema, type DomainExpiryConfig } from "@observer/probe-config";
import { createDomainLookup, whoisQuery, type LookupDeps } from "@observer/probe-config/domain-lookup";
import type { ProbeResult, ProbeSource } from "../types.ts";
import { withLimit } from "../retry.ts";
import { readCappedJson } from "./_capped-body.ts";
import { validateWithSchema } from "./_validate.ts";

export { dateIn, namesToAsk, readRdap, readWhois, whoisQuery } from "@observer/probe-config/domain-lookup";

/** What reaches the network; tests put their own in. */
export type Deps = Pick<LookupDeps, "fetch" | "whois" | "now">;

const real: Deps = { fetch: (u, i) => fetch(u, i), whois: whoisQuery, now: Date.now };

export function createDomainExpiry(deps: Deps = real) {
  const lookUp = createDomainLookup({ ...deps, withLimit, readJson: readCappedJson });
  return async function execute(config: DomainExpiryConfig): Promise<ProbeResult> {
    const timestamp = new Date(deps.now()).toISOString();
    const got = await lookUp(config.domain, config.timeout_ms ?? 15_000);
    if (!got.ok) return { value: null, timestamp, status_hint: "no_data", reason: got.reason };
    const { value, domain, expiresAt, registrar, via } = got;
    return { value, timestamp, metadata: { domain, expires_at: expiresAt, registrar, via } };
  };
}

export function validateConfig(config: unknown): null | string {
  return validateWithSchema(DomainExpiryConfigSchema, config);
}
export const execute = createDomainExpiry();

const source: ProbeSource<DomainExpiryConfig> = { execute, validateConfig };
export default source;
