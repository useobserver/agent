import { describe, expect, it } from "bun:test";
import net from "node:net";
import { createDomainExpiry, dateIn, namesToAsk, readWhois, validateConfig, whoisQuery, type Deps } from "../src/sources/domain_expiry.ts";

const NOW = Date.UTC(2026, 11, 29, 12);
const iana = { services: [[["com", "uk"], ["https://rdap.example/v1"]]] };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const known = (date: string) => ({
  events: [{ eventAction: "registration", eventDate: "2001-01-01T00:00:00Z" }, { eventAction: "expiration", eventDate: date }],
  entities: [{ roles: ["registrar"], vcardArray: ["vcard", [["fn", {}, "text", "Some Registrar"]]] }],
});

function probe(over: { iana?: () => Response; rdap?: (name: string) => Response | Promise<Response>; whois?: (server: string, q: string) => string; now?: () => number }) {
  const asked: string[] = [];
  const deps: Deps = {
    now: over.now ?? (() => NOW),
    fetch: async (url) => {
      asked.push(url);
      if (url.startsWith("https://data.iana.org")) return over.iana?.() ?? reply(iana);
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
  it("holds on to the date while the registry is out of reach, for a week", async () => {
    let now = NOW;
    let status = 200;
    const { run } = probe({ rdap: () => reply(known("2027-01-28T13:00:00Z"), status), whois: () => "whois:\n", now: () => now });
    await run(cfg("acme.com"));
    status = 429;
    now += 24 * 3_600_000;
    expect((await run(cfg("acme.com"))).value).toBe(29);
    now += 7 * 24 * 3_600_000;
    expect((await run(cfg("acme.com"))).reason).toBe("domain_lookup_rate_limited");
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
    expect(await reason({ whois: (s) => (s === "whois.iana.org" ? "whois: whois.x" : "ratelimit exceeded") }, "acme.io")).toBe("domain_lookup_rate_limited");
    expect(await reason({ whois: () => "whois: whois.denic.de\nDomain: acme.de\nStatus: connect" }, "acme.de")).toBe("domain_expiry_unpublished");
  });
  it("blames the registry only for what it did", async () => {
    const reset = () => { throw Object.assign(new Error("x"), { code: "ECONNRESET" }); };
    const reason = async (over: Parameters<typeof probe>[0], d = "acme.com") => (await probe(over).run(cfg(d))).reason;
    const none = () => "whois:        \n\nstatus:       ACTIVE\n"; // .app, .uk: WHOIS is closed
    expect(await reason({ rdap: () => reply({}, 429), whois: none })).toBe("domain_lookup_rate_limited");
    expect(await reason({ rdap: reset, whois: none })).toBe("domain_lookup_failed");
    expect(await reason({ iana: reset, whois: none })).toBe("domain_lookup_failed");
    expect(await reason({ whois: none }, "acme.gr")).toBe("domain_expiry_unpublished");
    expect(await reason({ rdap: reset, whois: reset })).toBe("domain_lookup_failed");
    // .nl over RDAP, from a network without port 43.
    expect(await reason({ rdap: () => reply({ events: [] }), whois: reset })).toBe("domain_expiry_unpublished");
    expect(await reason({ rdap: () => reply({ events: [] }), whois: (s) => (s === "whois.iana.org" ? "whois: whois.x" : "ratelimit exceeded") })).toBe("domain_expiry_unpublished");
  });
  it("still asks over WHOIS when RDAP hangs or is a web page", async () => {
    const whois = (s: string) => (s === "whois.iana.org" ? "whois: whois.x" : "expire:       27.07.2027");
    for (const rdap of [() => new Promise<Response>(() => {}), () => new Response("<!doctype html>", { status: 404, headers: { "content-type": "text/html;charset=utf-8" } })]) {
      expect((await probe({ rdap, whois }).run({ domain: "acme.com", timeout_ms: 1000 })).metadata).toMatchObject({ via: "whois", expires_at: "2027-07-27T00:00:00.000Z" });
    }
  });
  it("finds the registered name where WHOIS refuses a host", async () => {
    const refusals = [
      "Malformed request.\n>>> Last update of WHOIS database: 2026-12-30T14:01:22Z <<<\n" + "Terms of Use: ".padEnd(400, "x") + " If too many queries are received",
      "Domain:             status.acme.io\nStatus:             UNASSIGNABLE",
      "% terms\n\n-7: %Invalid pattern",
      'domain "status.acme.io" not found.',
    ];
    const hk = (s: string, q: string) => (s === "whois.iana.org" ? "whois: whois.hkirc.hk" : q === "acme.com.hk" ? "Expiry Date: 08-01-2027" : "CMM174");
    expect((await probe({ whois: hk }).run(cfg("www.acme.com.hk"))).value).toBe(9);
    for (const no of refusals) {
      const whois = (s: string, q: string) => (s === "whois.iana.org" ? "whois: whois.nic.io" : q === "acme.io" ? "Registry Expiry Date: 2027-01-08T12:00:00Z" : no);
      expect((await probe({ whois }).run(cfg("status.acme.io"))).value).toBe(10);
      expect((await probe({ whois: (s) => (s === "whois.iana.org" ? "whois: whois.nic.io" : no) }).run(cfg("status.acme.io"))).reason).toBe("domain_not_found");
    }
  });
  it("does not take a shared ending for somebody's name", async () => {
    expect(namesToAsk("www.acme.co.uk")).toEqual(["www.acme.co.uk", "acme.co.uk"]);
    expect(namesToAsk("com.au")).toEqual(["com.au"]);
    expect(namesToAsk("a.b.c.d.acme.io")).toEqual(["c.d.acme.io", "d.acme.io", "acme.io"]);
    const { run } = probe({ rdap: (n) => (n === "co.uk" ? reply({ events: [] }) : reply({}, 404)) });
    expect((await run(cfg("www.nobody.co.uk"))).reason).toBe("domain_not_found");
  });
  it("knows the server of .za, which IANA does not list", async () => {
    const { run, asked } = probe({ whois: (s) => (s === "whois.iana.org" ? "whois: \n" : "Registry Expiry Date: 2027-06-25T20:37:59Z") });
    expect((await run(cfg("acme.co.za"))).value).toBe(178);
    expect(asked.at(-1)).toBe("whois.registry.net.za acme.co.za");
  });
  it("does not wait for .es, which answers only approved addresses", async () => {
    const { run, asked } = probe({});
    expect((await run(cfg("acme.es"))).reason).toBe("domain_expiry_unpublished");
    expect(asked).toEqual(["https://data.iana.org/rdap/dns.json"]);
  });
  it("asks .jp in English", async () => {
    const { run, asked } = probe({ whois: (s) => (s === "whois.iana.org" ? "whois: whois.jprs.jp" : "[State]                         Connected (2027/03/31)\n[Last Update]                   2026/04/01 01:02:00 (JST)") });
    expect((await run(cfg("acme.co.jp"))).metadata).toMatchObject({ expires_at: "2027-03-31T00:00:00.000Z" });
    expect(asked.at(-1)).toBe("whois.jprs.jp acme.co.jp/e");
  });
  it("gives up in time", async () => {
    const run = createDomainExpiry({ now: () => NOW, whois: async () => "", fetch: (_, init) => new Promise((_r, no) => init.signal!.addEventListener("abort", () => no(init.signal!.reason))) });
    expect((await run({ domain: "acme.com", timeout_ms: 1000 })).reason).toBe("domain_lookup_failed");
  });
  it("reads the dates registries write, and none that can be read two ways", () => {
    const day = Date.UTC(2027, 2, 1);
    for (const s of ["2027-03-01", "2027.03.01", "2027/03/01", "20270301", "01-Mar-2027", "1 March 2027", "Mon, 1 Mar 2027", "2027-Mar-01.", "2027. 03. 01.", "March 1 2027", "Mon Mar 1 05:54:20 2027", "1.3.2027 10:15:55", "20270301235959"]) expect([s, dateIn(s)]).toEqual([s, day]);
    for (const s of ["01/03/2027", "never", "2027-13-01"]) expect([s, dateIn(s)]).toEqual([s, null]);
    expect(dateIn("25/03/2027")).toBe(dateIn("2027-03-25"));
    expect(dateIn("03/25/2027")).toBe(dateIn("2027-03-25"));
    expect(dateIn("01-03-2027", true)).toBe(day);
  });
  it("reads WHOIS as different registries write it", () => {
    const at = (t: string) => (readWhois(t) as { expires: number }).expires;
    const day = Date.UTC(2027, 2, 1);
    const seen = [
      "paid-till:     2027-03-01T00:00:00Z", // .ru
      "Expiry date:  01-Mar-2027",
      "expires:      2027-03-01",
      "[Expires on]                    2027/03/01", // .jp
      "Expiration Date: 2027.03.01",
      "Renewal date: 2027-03-01",
      "Expire Date:        2027-03-01", // .it
      "expire:     2027-03-01", // .ee
      "expire:\t\t2027-03-01 00:00:00", // .ar
      "expire:       01.03.2027", // .cz, .cr, .mk, .tz
      "expires............: 1.3.2027 10:15:55", // .fi
      "Expiration date........: 2027-03-01 19:00:00 (GMT+0:00)", // .kz
      "Expires on..............: 2027-Mar-01.", // .tr
      "expires:      March  1 2027", // .is
      "Expiration Date             : 2027. 03. 01.", // .kr
      "Exp date:                   01 Mar 2027", // .th
      "   Record expires on 2027-03-01 00:00:00 (UTC+8)", // .tw
      "Registrar Registration Expiration Date: 2027-03-01T00:00:26Z", // .ws
    ];
    for (const t of seen) expect([t, new Date(at(t)).toISOString().slice(0, 10)]).toEqual([t, new Date(day).toISOString().slice(0, 10)]);
    expect(readWhois("Expiry Date: 05/06/2027 23:59:39")).toMatchObject({ expires: null });
    expect(readWhois("Expiry Date: 05/06/2027 23:59:39", true)).toMatchObject({ expires: Date.UTC(2027, 5, 5) });
    expect(readWhois("Expiry Date:    N/A")).toMatchObject({ expires: null }); // .dz
    for (const t of ['No match for "ACME.IO".', "Available\n\n\n\nNo information was found matching that query.", "acme.nl is free", ">>> Domain acme.coop is available for registration"]) expect([t, readWhois(t)]).toEqual([t, "absent"]);
    expect(readWhois("CMM174")).toEqual({ reason: "domain_lookup_failed" }); // .hk, now and then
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
