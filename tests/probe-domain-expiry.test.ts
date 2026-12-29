import { describe, expect, it } from "bun:test";
import net from "node:net";
import { createDomainExpiry, dateIn, readWhois, validateConfig, whoisQuery, type Deps } from "../src/sources/domain_expiry.ts";

const NOW = Date.UTC(2026, 11, 29, 12);
const iana = { services: [[["com", "uk"], ["https://rdap.example/v1"]]] };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const known = (date: string) => ({
  events: [{ eventAction: "registration", eventDate: "2001-01-01T00:00:00Z" }, { eventAction: "expiration", eventDate: date }],
  entities: [{ roles: ["registrar"], vcardArray: ["vcard", [["fn", {}, "text", "Some Registrar"]]] }],
});

function probe(over: { rdap?: (name: string) => Response; whois?: (server: string, q: string) => string; now?: () => number }) {
  const asked: string[] = [];
  const deps: Deps = {
    now: over.now ?? (() => NOW),
    fetch: async (url) => {
      asked.push(url);
      if (url.startsWith("https://data.iana.org")) return reply(iana);
      return over.rdap!(decodeURIComponent(url.split("/domain/")[1]!));
    },
    whois: async (server, q) => {
      asked.push(`${server} ${q}`);
      return over.whois?.(server, q) ?? "";
    },
  };
  return { run: createDomainExpiry(deps), asked };
}
const cfg = (domain: string) => ({ domain, timeout_ms: 5000 });

describe("domain_expiry", () => {
  it("counts the days from the registry's date", async () => {
    const { run } = probe({ rdap: () => reply(known("2027-01-28T13:00:00Z")) });
    const r = await run(cfg("Acme.com."));
    expect(r.value).toBe(30);
    expect(r.metadata).toEqual({ domain: "acme.com", expires_at: "2027-01-28T13:00:00.000Z", registrar: "Some Registrar", via: "rdap" });
  });
  it("finds the registered name behind a host", async () => {
    const { run, asked } = probe({ rdap: (n) => (n === "acme.co.uk" ? reply(known("2027-12-29T12:00:00Z")) : reply({}, 404)) });
    expect((await run(cfg("status.acme.co.uk"))).value).toBe(365);
    expect(asked.slice(1)).toEqual(["https://rdap.example/v1/domain/status.acme.co.uk", "https://rdap.example/v1/domain/acme.co.uk"]);
  });
  it("asks the registry twice a day at most, and counts down in between", async () => {
    let now = NOW;
    const { run, asked } = probe({ rdap: () => reply(known("2027-01-28T13:00:00Z")), now: () => now });
    await run(cfg("acme.com"));
    now += 11 * 3_600_000;
    await run(cfg("acme.com"));
    expect(asked).toHaveLength(2);
    now += 2 * 3_600_000;
    expect((await run(cfg("acme.com"))).value).toBe(29);
    expect(asked).toHaveLength(3);
  });
  it("sees a renewal soon after the last day", async () => {
    let now = NOW;
    let date = "2026-12-29T13:00:00Z";
    const { run } = probe({ rdap: () => reply(known(date)), now: () => now });
    expect((await run(cfg("acme.com"))).value).toBe(0);
    date = "2027-12-29T13:00:00Z";
    now += 2 * 3_600_000;
    expect((await run(cfg("acme.com"))).value).toBe(364);
  });
  it("uses WHOIS where there is no RDAP", async () => {
    const { run } = probe({
      whois: (server) => (server === "whois.iana.org" ? "domain: IO\nwhois:        whois.nic.io\n" : "Domain Name: acme.io\nRegistry Expiry Date: 2027-01-08T12:00:00Z\nRegistrar: Gandi\n"),
    });
    const r = await run(cfg("acme.io"));
    expect(r.value).toBe(10);
    expect(r.metadata).toMatchObject({ via: "whois", registrar: "Gandi" });
  });
  it("says why there is no number", async () => {
    const reason = async (over: Parameters<typeof probe>[0], d = "acme.com") => {
      const r = await probe(over).run(cfg(d));
      expect(r).toMatchObject({ value: null, status_hint: "no_data" });
      return r.reason;
    };
    expect(await reason({ rdap: () => reply({}, 404) })).toBe("domain_not_found");
    expect(await reason({ rdap: () => reply({}, 429) })).toBe("domain_expiry_unpublished"); // then WHOIS names no server
    expect(await reason({ rdap: () => reply({ events: [] }), whois: (s) => (s === "whois.iana.org" ? "whois: whois.x" : "limit exceeded") })).toBe("domain_lookup_rate_limited");
    expect(await reason({ whois: () => "whois: whois.denic.de\nDomain: acme.de\nStatus: connect" }, "acme.de")).toBe("domain_expiry_unpublished");
    expect(await reason({ rdap: () => { throw Object.assign(new Error("x"), { code: "ECONNRESET" }); }, whois: () => { throw Object.assign(new Error("x"), { code: "ECONNREFUSED" }); } })).toBe("ECONNREFUSED");
  });
  it("gives up in time", async () => {
    const run = createDomainExpiry({ now: () => NOW, whois: async () => "", fetch: (_, init) => new Promise((_r, no) => init.signal!.addEventListener("abort", () => no(init.signal!.reason))) });
    expect((await run({ domain: "acme.com", timeout_ms: 1000 })).reason).toBe("ETIMEDOUT");
  });
  it("reads the dates registries write, and none that can be read two ways", () => {
    const day = Date.UTC(2027, 2, 1);
    for (const s of ["2027-03-01", "2027.03.01", "2027/03/01", "20270301", "01-Mar-2027", "1 March 2027", "Mon, 1 Mar 2027"]) expect([s, dateIn(s)]).toEqual([s, day]);
    for (const s of ["01/03/2027", "never", "2027-13-01"]) expect([s, dateIn(s)]).toEqual([s, null]);
  });
  it("reads WHOIS as different registries write it", () => {
    const at = (t: string) => (readWhois(t) as { expires: number }).expires;
    const day = Date.UTC(2027, 2, 1);
    for (const t of ["paid-till:     2027-03-01T00:00:00Z", "Expiry date:  01-Mar-2027", "expires:      2027-03-01", "[Expires on]                    2027/03/01", "Expiration Date: 2027.03.01", "Renewal date: 2027-03-01"]) expect([t, at(t)]).toEqual([t, day]);
    expect(readWhois('No match for "ACME.IO".')).toBe("absent");
  });
  it("talks to a WHOIS server", async () => {
    const s = net.createServer((c) => c.once("data", (d) => c.end(`you asked ${String(d).trim()}`)));
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    expect(await whoisQuery("127.0.0.1", "acme.io", new AbortController().signal, (s.address() as net.AddressInfo).port)).toBe("you asked acme.io");
    s.close();
  });
  it("takes a name, not an address", () => {
    expect(validateConfig({ domain: "acme.com" })).toBeNull();
    for (const domain of ["https://acme.com", "acme", "acme.com/x", ""]) expect(validateConfig({ domain })).not.toBeNull();
  });
});
