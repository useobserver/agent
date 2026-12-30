// Tries the domain name check against the real registries and prints what each
// ending answers. Not part of the test run: it needs a network that reaches
// data.iana.org, the registries' RDAP servers and TCP port 43.
//
//   bun scripts/try-domain-expiry.ts [--raw <dir>] [name ...]
//
// Every name is asked twice: as the agent asks (RDAP, then WHOIS), and over
// WHOIS alone, so the two dates can be compared. --raw keeps every answer.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDomainExpiry, whoisQuery, type Deps } from "../src/sources/domain_expiry.ts";

const COMPANY = "google";
const ENDINGS =
  "com net org info biz io ai co me tv cc ws xyz app dev page cloud online store shop tech site club blog news agency " +
  "co.uk uk de fr nl eu be it es pt ch li at se no fi dk is ie lu pl cz sk hu ro bg gr si hr rs ee lv lt ru by ua com.ua kz tr com.tr " +
  "co.il ae com.sa com.qa com.eg co.za com.ng co.ke co.tz co.ug com.gh tn co.ma dz mu " +
  "in co.in com.pk lk com.bd sg com.sg com.my co.th com.vn id co.id com.ph com.hk com.tw cn com.cn jp co.jp kr co.kr mn " +
  "com.au co.nz ca us com.mx com.br com.ar cl com.co com.pe com.uy com.ec com.do cr " +
  "gg je sh so to ly fm am la im ac st ms vg gl fo ge az md al ba mk mt cy cat asia mobi name pro tel jobs travel museum aero coop";
const HOSTS = [
  "example.com", "nic.observer", "docs.python.org", "status.github.com", "www.bbc.co.uk", "octocat.github.io", "example.vercel.app",
  "amazon.co.il", "wix.co.il", "ynet.co.il", "amazon.com.hk", "hsbc.com.hk", "amazon.im", "amazon.pt", "amazon.cl", "amazon.es", "amazon.co.za",
  "bücher.de", "müller.com", "xn--bcher-kva.com", "gov.uk", "service.gov.uk", "www.service.gov.uk", "mit.edu", "nasa.gov", "who.int", "europa.eu", "admin.ch",
];
const NOBODY = ["com", "io", "de", "co.uk", "fr", "com.au", "co.za", "se", "ai", "it", "eu", "nl", "ch", "co", "com.br", "jp", "in", "ru", "pl", "dev"].map(
  (e) => `www.no-such-name-q7x2k.${e}`,
);

const args = process.argv.slice(2);
const rawAt = args.indexOf("--raw");
const rawDir = rawAt >= 0 ? args.splice(rawAt, 2)[1] : null;
if (rawDir) mkdirSync(rawDir, { recursive: true });
const names = args.length ? args : [...ENDINGS.split(/\s+/).map((e) => `${COMPANY}.${e}`), ...HOSTS, ...NOBODY];

function recorder(name: string, way: string, whoisOnly: boolean) {
  const log: string[] = [];
  const deps: Deps = {
    now: Date.now,
    fetch: async (url, init) => {
      if (url.startsWith("https://data.iana.org")) {
        if (whoisOnly) return new Response("{}", { status: 503 });
        return list();
      }
      try {
        const res = await fetch(url, init);
        const body = await res.text();
        log.push(`== GET ${url} -> ${res.status} ${res.url === url ? "" : res.url}\n${body}`);
        return new Response(body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "" } });
      } catch (err) {
        log.push(`== GET ${url} -> ${(err as { code?: string }).code ?? ""} ${(err as Error).message}`);
        throw err;
      }
    },
    whois: async (server, question, signal) => {
      try {
        const text = await whoisQuery(server, question, signal);
        log.push(`== WHOIS ${server} ${question}\n${text}`);
        return text;
      } catch (err) {
        log.push(`== WHOIS ${server} ${question} -> ${(err as { code?: string }).code ?? ""} ${(err as Error).message}`);
        throw err;
      }
    },
  };
  const save = () => rawDir && writeFileSync(join(rawDir, `${name}.${way}.txt`), log.join("\n\n"));
  return { run: createDomainExpiry(deps), save };
}

// The IANA list is the same for every name: fetch it once.
let kept: Promise<string> | null = null;
async function list(): Promise<Response> {
  kept ??= fetch("https://data.iana.org/rdap/dns.json").then((r) => r.text());
  return new Response(await kept);
}

async function one(name: string, way: "agent" | "whois") {
  const { run, save } = recorder(name, way, way === "whois");
  const t0 = performance.now();
  const r = await run({ domain: name, timeout_ms: 20_000 });
  save();
  const m = (r.metadata ?? {}) as { domain?: string; expires_at?: string; registrar?: string | null; via?: string };
  return { days: r.value, reason: r.reason ?? null, at: m.expires_at?.slice(0, 10) ?? null, asked: m.domain ?? null, via: m.via ?? null, registrar: m.registrar ?? null, ms: Math.round(performance.now() - t0) };
}

const rows: Record<string, unknown>[] = [];
const queue = [...names];
await Promise.all(
  Array.from({ length: 5 }, async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const agent = await one(name, "agent");
      const whois = await one(name, "whois");
      const differs = agent.at && whois.at && Math.abs(Date.parse(agent.at) - Date.parse(whois.at)) > 86_400_000;
      rows.push({ name, agent, whois, differs: !!differs });
      const show = (r: typeof agent) => (r.at ? `${r.at} ${r.days}d ${r.via} ${r.asked === name ? "" : r.asked} [${r.registrar ?? "-"}]` : `NONE ${r.reason}`) + ` ${r.ms}ms`;
      console.log(`${name.padEnd(30)} ${show(agent)} | whois: ${show(whois)}${differs ? " <<< DIFFERS" : ""}`);
    }
  }),
);
if (rawDir) writeFileSync(join(rawDir, "_summary.json"), JSON.stringify(rows, null, 1));
const got = rows.filter((r) => (r.agent as { at: string | null }).at).length;
console.log(`\n${got} of ${rows.length} names have a date.`);
