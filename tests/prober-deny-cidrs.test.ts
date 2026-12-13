import { afterEach, describe, expect, it } from "bun:test";
import { proberDns } from "../src/prober/sources.ts";
import { parseDenyCidrs, setProberDenyList, vetHost, type ResolveFn } from "../src/prober/guard.ts";

const resolve: ResolveFn = async (name) => (name === "own.example.com" ? { v4: ["9.9.9.9"], v6: [] } : { v4: ["93.184.216.34"], v6: [] });

afterEach(() => setProberDenyList([]));

describe("PROBER_DENY_CIDRS", () => {
  it("refuses a denied address literal and a name that resolves to one", async () => {
    setProberDenyList(parseDenyCidrs("9.9.9.9/32, 2001:db8::/32"));
    expect(await vetHost("9.9.9.9", resolve)).toEqual({ ok: false, reason: "target_not_public:denied" });
    expect(await vetHost("own.example.com", resolve)).toEqual({ ok: false, reason: "target_not_public:denied" });
    expect((await vetHost("example.com", resolve)).ok).toBe(true);
  });
  it("matches a prefix", async () => {
    setProberDenyList(parseDenyCidrs("94.130.0.0/16"));
    expect((await vetHost("94.130.200.1", resolve)).ok).toBe(false);
    expect((await vetHost("94.131.0.1", resolve)).ok).toBe(true);
  });
  it("refuses a DNS check whose resolver is denied", async () => {
    setProberDenyList(parseDenyCidrs("9.9.9.9/32"));
    const deps = { resolve, dnsServers: ["1.1.1.1"], icmpEnabled: false, userAgent: "t", dialTarget: () => ({ ip: "127.0.0.1", family: 4 as const, port: 1 }) };
    const r = await proberDns({ domain: "example.com", resolver: "9.9.9.9" } as never, deps as never);
    expect(r).toMatchObject({ status_hint: "no_data", reason: "target_not_public:denied" });
  });
  it("allows everything when unset and rejects a bad entry", async () => {
    expect((await vetHost("9.9.9.9", resolve)).ok).toBe(true);
    expect(() => parseDenyCidrs("nope")).toThrow();
    expect(() => parseDenyCidrs("1.2.3.4/40")).toThrow();
  });
});
