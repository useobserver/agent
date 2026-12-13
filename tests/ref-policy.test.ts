// Secret refs from the cloud must never resolve the agent's own credentials,
// and OBSERVER_PROBE_SECRET_REFS (when set) restricts them to an allowlist.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { AGENT_ENV, isAgentInternalSecretEnv } from "@observer/protocol";
import { RESERVED_AGENT_SECRET_REFS, validateProbeWrite } from "@observer/probe-config";
import { isPrefixedProbeRef, isProbeRefAllowed, readProbeRef, resetRefPolicyWarnings } from "../src/sources/_ref-policy.ts";
import { resolveHeaderRefs, resolveMetadataRefs } from "../src/sources/_header-refs.ts";
import { readSecretValue } from "../src/sources/_secret-value.ts";

const ENV = {
  AGENT_KEY: "obs_live_secret",
  OBSERVER_PROBER_KEY: "obs_prb_secret",
  DEBUG_DASHBOARD_TOKEN: "dash",
  PROMETHEUS_PASSWORD: "prom",
  API_TOKEN: "probe-token",
  PROBE_DB: "postgres://x",
} as NodeJS.ProcessEnv;

describe("agent secret ref policy", () => {
  it("the cloud-side reserved list matches the runtime contract exactly", () => {
    const fromContract = AGENT_ENV.filter((e) => isAgentInternalSecretEnv(e.name)).map((e) => e.name).sort();
    expect([...RESERVED_AGENT_SECRET_REFS].sort()).toEqual(fromContract);
  });

  it("refuses every agent-internal secret, including aliases", () => {
    for (const e of AGENT_ENV.filter((x) => x.secret && (x.scope === "agent" || x.scope === "prober"))) {
      expect(isProbeRefAllowed(e.name, ENV)).toBe(false);
      for (const a of e.aliases ?? []) expect(isProbeRefAllowed(a, ENV)).toBe(false);
    }
  });

  it("keeps customer probe secrets resolvable", () => {
    expect(readProbeRef("API_TOKEN", ENV)).toBe("probe-token");
  });

  it("applies the OBSERVER_PROBE_SECRET_REFS allowlist (exact names and prefix*)", () => {
    const env = { ...ENV, OBSERVER_PROBE_SECRET_REFS: "API_TOKEN, PROBE_*" };
    expect(readProbeRef("API_TOKEN", env)).toBe("probe-token");
    expect(readProbeRef("PROBE_DB", env)).toBe("postgres://x");
    expect(readProbeRef("OTHER", { ...env, OTHER: "x" })).toBeUndefined();
    // The allowlist itself and agent secrets stay refused even if listed.
    expect(readProbeRef("AGENT_KEY", { ...env, OBSERVER_PROBE_SECRET_REFS: "AGENT_KEY" })).toBeUndefined();
    expect(readProbeRef("OBSERVER_PROBE_SECRET_REFS", { ...env, OBSERVER_PROBE_SECRET_REFS: "*" })).toBeUndefined();
  });

  it("header_refs naming AGENT_KEY never yield the key (reads as missing)", () => {
    const r = resolveHeaderRefs(undefined, { "X-A": "AGENT_KEY" }, ENV);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("header_ref_missing");
    const ok = resolveHeaderRefs(undefined, { Authorization: "API_TOKEN" }, ENV);
    expect(ok.ok && ok.headers.Authorization).toBe("probe-token");
  });

  it("metadata_refs and file/inline secret refs use the same gate", () => {
    expect(resolveMetadataRefs(undefined, { "x-k": "OBSERVER_PROBER_KEY" }, ENV).ok).toBe(false);
    const r = readSecretValue("AGENT_KEY", ENV, () => true);
    expect(r.ok).toBe(false);
  });

  it("the cloud write validator rejects a config naming an agent secret", () => {
    const bad = validateProbeWrite({
      source_type: "http",
      source_config: { url: "https://example.com/", method: "GET", expected_status: 200, header_refs: { "X-A": "AGENT_KEY" } },
    });
    expect(bad.ok).toBe(false);
    const good = validateProbeWrite({
      source_type: "http",
      source_config: { url: "https://example.com/", method: "GET", expected_status: 200, header_refs: { "X-A": "API_TOKEN" } },
    });
    expect(good.ok).toBe(true);
  });
});

// F16-1: secret refs move to OBSERVER_-prefixed names. Unprefixed names keep
// working for now with a one-time warning; the opt-in applies the coming
// default; the agent's credential-bearing settings never resolve.
describe("OBSERVER_ prefix for secret refs", () => {
  const env = {
    ...ENV,
    OBSERVER_DB_DSN: "postgres://prefixed",
    OBSERVER_CLOUD_TOKEN: "t",
    DATABASE_URL: "postgres://legacy",
    PROMETHEUS_SERVER_URL: "https://user:pass@prom",
    PROMETHEUS_TENANT_ID: "tenant",
    HTTPS_PROXY: "http://user:pass@proxy:3128",
    https_proxy: "http://user:pass@proxy:3128",
    HTTP_PROXY: "http://proxy:3128",
    AWS_ACCESS_KEY_ID: "AKIA",
    AWS_SECRET_ACCESS_KEY: "secret",
    AWS_SESSION_TOKEN: "session",
    OBSERVER_OTLP_LISTEN_ADDR: "127.0.0.1:4318",
  } as NodeJS.ProcessEnv;
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    resetRefPolicyWarnings();
    warn = spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("an OBSERVER_ name resolves without a warning", () => {
    expect(readProbeRef("OBSERVER_DB_DSN", env)).toBe("postgres://prefixed");
    expect(warn).not.toHaveBeenCalled();
  });

  it("the agent's own OBSERVER_ settings are not prefixed probe secrets", () => {
    expect(isPrefixedProbeRef("OBSERVER_DB_DSN")).toBe(true);
    expect(isPrefixedProbeRef("OBSERVER_")).toBe(false);
    for (const e of AGENT_ENV.filter((x) => x.name.startsWith("OBSERVER_"))) expect(isPrefixedProbeRef(e.name)).toBe(false);
    // Its secrets never resolve; its plain settings only on the deprecated path.
    expect(readProbeRef("OBSERVER_OTLP_BEARER_TOKEN", { ...env, OBSERVER_OTLP_BEARER_TOKEN: "x" })).toBeUndefined();
    expect(readProbeRef("OBSERVER_OTLP_LISTEN_ADDR", { ...env, OBSERVER_PROBE_REFS_PREFIX_ONLY: "true" })).toBeUndefined();
  });

  it("an unprefixed name still resolves, warning once per name with the rename", () => {
    expect(readProbeRef("DATABASE_URL", env)).toBe("postgres://legacy");
    expect(readProbeRef("DATABASE_URL", env)).toBe("postgres://legacy");
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = String(warn.mock.calls[0][0]);
    expect(msg).toContain("OBSERVER_DATABASE_URL");
    expect(msg).toContain("OBSERVER_PROBE_SECRET_REFS");
    expect(msg).not.toContain("postgres://legacy");
    readProbeRef("API_TOKEN", env);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("an unset unprefixed name reads as missing without a warning", () => {
    expect(readProbeRef("NOT_SET_ANYWHERE", env)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["true", "1", "on", "YES"])("OBSERVER_PROBE_REFS_PREFIX_ONLY=%s refuses unprefixed names", (on) => {
    const strict = { ...env, OBSERVER_PROBE_REFS_PREFIX_ONLY: on };
    expect(readProbeRef("DATABASE_URL", strict)).toBeUndefined();
    expect(readProbeRef("OBSERVER_DB_DSN", strict)).toBe("postgres://prefixed");
    expect(warn).not.toHaveBeenCalled();
  });

  it("OBSERVER_PROBE_REFS_PREFIX_ONLY off keeps the deprecated names", () => {
    expect(readProbeRef("DATABASE_URL", { ...env, OBSERVER_PROBE_REFS_PREFIX_ONLY: "false" })).toBe("postgres://legacy");
  });

  it.each([
    "PROMETHEUS_SERVER_URL",
    "PROMETHEUS_TENANT_ID",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
  ])("refuses the agent's credential-bearing setting %s", (name) => {
    expect(readProbeRef(name, env)).toBeUndefined();
    const r = resolveHeaderRefs(undefined, { "X-A": name }, env);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("header_ref_missing");
  });

  it("an explicit OBSERVER_PROBE_SECRET_REFS list behaves exactly as before", () => {
    const listed = { ...env, OBSERVER_PROBE_SECRET_REFS: "DATABASE_URL,AWS_SECRET_ACCESS_KEY", OBSERVER_PROBE_REFS_PREFIX_ONLY: "true" };
    expect(readProbeRef("DATABASE_URL", listed)).toBe("postgres://legacy");
    // Listed on purpose: the operator's choice wins.
    expect(readProbeRef("AWS_SECRET_ACCESS_KEY", listed)).toBe("secret");
    // Not listed: refused, prefixed or not.
    expect(readProbeRef("OBSERVER_DB_DSN", listed)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("the cloud does not start refusing configs over the prefix", () => {
    const r = validateProbeWrite({
      source_type: "http",
      source_config: { url: "https://example.com/", method: "GET", expected_status: 200, header_refs: { "X-A": "DATABASE_URL", "X-B": "AWS_SECRET_ACCESS_KEY" } },
    });
    expect(r.ok).toBe(true);
  });
});
