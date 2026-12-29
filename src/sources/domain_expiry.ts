// Domain registration expiry probe source: days until a domain name runs out.
//
// Asks the registry, over RDAP (HTTPS, JSON) where IANA lists a server for the
// ending, else over WHOIS (TCP 43), which many country endings still only
// have. Registries limit how often they answer and a registration changes once
// a year, so an answer is kept for half a day and a failure for a quarter of
// an hour, whatever the check's interval.

import net from "node:net";
import { domainToASCII } from "node:url";
import { DomainExpiryConfigSchema, type DomainExpiryConfig } from "@observer/probe-config";
import type { ProbeResult, ProbeSource } from "../types.ts";
import { withLimit } from "../retry.ts";
import { BodyTooLargeError, readCappedJson } from "./_capped-body.ts";
import { classifyFetchError, classifyNetError } from "./net-errors.ts";
import { validateWithSchema } from "./_validate.ts";

const MS_PER_DAY = 86_400_000;
const HOUR = 3_600_000;
const KEEP_MS = 12 * HOUR;
const KEEP_FAILED_MS = HOUR / 4;
const KEEP_LISTS_MS = 7 * 24 * HOUR;
const CACHE_MAX = 500;
const RDAP_MAX_BYTES = 1024 * 1024;
const WHOIS_MAX_BYTES = 64 * 1024;
const IANA_RDAP = "https://data.iana.org/rdap/dns.json";
const IANA_WHOIS = "whois.iana.org";

type Found = { expires: number; domain: string; registrar: string | null; via: "rdap" | "whois" };
type Answer = { found: Found } | { reason: string };
/** One question to one server. "absent": it does not know the name. */
type Asked = { expires: number | null; registrar: string | null } | "absent" | { reason: string };

/** What reaches the network; tests put their own in. */
export interface Deps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  whois: (server: string, question: string, signal: AbortSignal) => Promise<string>;
  now: () => number;
}

export function whoisQuery(server: string, question: string, signal: AbortSignal, port = 43): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: server, port });
    let out = "";
    const stop = () => {
      socket.destroy();
      reject(Object.assign(new Error("whois timed out"), { code: "ETIMEDOUT" }));
    };
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${question}\r\n`));
    socket.on("data", (d) => {
      out += d;
      if (out.length > WHOIS_MAX_BYTES) socket.end();
    });
    socket.once("error", (e) => {
      signal.removeEventListener("abort", stop);
      reject(e);
    });
    socket.once("close", () => {
      signal.removeEventListener("abort", stop);
      resolve(out);
    });
  });
}

const real: Deps = { fetch: (u, i) => fetch(u, i), whois: whoisQuery, now: Date.now };

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** The dates registries write: ISO, 2027.03.01, 20270301, 01-Mar-2027, 1 March 2027. Never 03/04/2027, which can be read two ways. */
export function dateIn(raw: string): number | null {
  const s = raw.trim();
  const iso = /^(\d{4})[-./]?(\d{2})[-./]?(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(s);
  const named = iso ? null : /^(?:[a-z]{3},?\s+)?(\d{1,2})[-\s.]([a-z]{3})[a-z]*[-\s.,]+(\d{4})/i.exec(s);
  const month = named ? MONTHS.indexOf(named[2]!.toLowerCase()) : -1;
  const [y, m, d] = iso
    ? [Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])]
    : [Number(named?.[3]), month, Number(named?.[1])];
  if (!Number.isInteger(y) || m < 0 || m > 11 || d < 1 || d > 31 || y < 1985 || y > 2200) return null;
  return Date.UTC(y, m, d, Number(iso?.[4] ?? 0), Number(iso?.[5] ?? 0));
}

const EXPIRES =
  /^[\s%*\[]*(?:registry expiry date|registrar registration expiration date|expir(?:y|es|ation)(?:[ -]?(?:date|on|time))?|domain expir(?:es|ation date)|(?:record|domain|registration) expires(?: on)?|paid-till|renewal(?: date)?|valid until|validity|free-date)\]?\s*[:.\s]\s*(.+)$/i;
const ABSENT = /^\W*(?:no match|not found|no (?:data|object|entries|information)(?: was)? found|no such domain|domain (?:name )?(?:is )?(?:not found|not registered|available)|status:\s*(?:free|available)|nothing found|the queried object does not exist)/im;
const TOO_MANY = /(?:rate|query|quota|connection|request)s?\s*(?:limit|quota)?\s*(?:exceeded|reached)|too many (?:requests|queries|connections)|limit exceeded/i;

/** What a WHOIS server's text says about a name. */
export function readWhois(text: string): Asked {
  let expires: number | null = null;
  let registrar: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.length > 300) continue;
    if (expires === null) {
      const at = EXPIRES.exec(line);
      if (at) expires = dateIn(at[1]!);
    }
    registrar ??= /^\s*registrar(?: name)?:\s*(\S.*)$/i.exec(line)?.[1]?.trim().slice(0, 120) ?? null;
  }
  if (expires !== null) return { expires, registrar };
  if (TOO_MANY.test(text)) return { reason: "domain_lookup_rate_limited" };
  if (ABSENT.test(text)) return "absent";
  return text.trim() ? { expires: null, registrar } : { reason: "domain_lookup_failed" };
}

/** What an RDAP server's JSON says about a name. */
export function readRdap(json: unknown): Asked {
  const o = (json ?? {}) as { events?: unknown; entities?: unknown };
  const events = Array.isArray(o.events) ? (o.events as { eventAction?: unknown; eventDate?: unknown }[]) : [];
  const at = events.find((e) => e?.eventAction === "expiration")?.eventDate;
  const entities = Array.isArray(o.entities) ? (o.entities as { roles?: unknown; vcardArray?: unknown }[]) : [];
  const card = entities.find((e) => Array.isArray(e?.roles) && e.roles.includes("registrar"))?.vcardArray;
  const lines = Array.isArray(card) && Array.isArray(card[1]) ? (card[1] as unknown[]) : [];
  const name = lines.find((l): l is unknown[] => Array.isArray(l) && l[0] === "fn")?.[3];
  return {
    expires: typeof at === "string" ? dateIn(at) : null,
    registrar: typeof name === "string" && name.trim() ? name.trim().slice(0, 120) : null,
  };
}

export function createDomainExpiry(deps: Deps = real) {
  const answers = new Map<string, { until: number; answer: Answer }>();
  const whoisServers = new Map<string, { until: number; server: string | null }>();
  let rdapList: { until: number; servers: Map<string, string> } | null = null;

  async function rdapServer(name: string, signal: AbortSignal): Promise<string | null> {
    if (!rdapList || rdapList.until <= deps.now()) {
      const servers = new Map<string, string>();
      try {
        const res = await deps.fetch(IANA_RDAP, { signal });
        const { services } = (res.ok ? await readCappedJson(res, RDAP_MAX_BYTES) : {}) as { services?: unknown };
        for (const s of Array.isArray(services) ? services : []) {
          const [endings, urls] = Array.isArray(s) ? s : [];
          const url = Array.isArray(urls) ? urls.find((u) => typeof u === "string" && u.startsWith("https://")) : null;
          if (url && Array.isArray(endings)) for (const e of endings) servers.set(String(e).toLowerCase(), url.replace(/\/*$/, "/"));
        }
      } catch (err) {
        if (signal.aborted) throw err;
        // Without the list the registry is asked over WHOIS.
      }
      rdapList = { until: deps.now() + (servers.size ? KEEP_LISTS_MS : KEEP_FAILED_MS), servers };
    }
    const labels = name.split(".");
    for (let i = 1; i < labels.length; i++) {
      const url = rdapList.servers.get(labels.slice(i).join("."));
      if (url) return url;
    }
    return null;
  }

  async function askRdap(server: string, name: string, signal: AbortSignal): Promise<Asked> {
    const url = `${server}domain/${encodeURIComponent(name)}`;
    try {
      const res = await deps.fetch(url, { signal, headers: { accept: "application/rdap+json, application/json" } });
      if (res.ok) return readRdap(await readCappedJson(res, RDAP_MAX_BYTES));
      await res.body?.cancel().catch(() => {});
      if (res.status === 404 || res.status === 400) return "absent";
      if (res.status === 429) return { reason: "domain_lookup_rate_limited" };
      return { reason: "domain_lookup_failed" };
    } catch (err) {
      if (err instanceof SyntaxError || err instanceof BodyTooLargeError) return { reason: "domain_lookup_failed" };
      const failed = await classifyFetchError(err, url, "domain_lookup_failed");
      return { reason: failed.reason };
    }
  }

  async function whoisServer(ending: string, signal: AbortSignal): Promise<string | null> {
    const kept = whoisServers.get(ending);
    if (kept && kept.until > deps.now()) return kept.server;
    const text = await deps.whois(IANA_WHOIS, ending, signal);
    const server = /^whois:\s*([a-z0-9.-]+)\s*$/im.exec(text)?.[1]?.toLowerCase() ?? null;
    whoisServers.set(ending, { until: deps.now() + (text.trim() ? KEEP_LISTS_MS : KEEP_FAILED_MS), server });
    return server;
  }

  async function askWhois(name: string, signal: AbortSignal): Promise<Asked> {
    try {
      const server = await whoisServer(name.slice(name.lastIndexOf(".") + 1), signal);
      if (!server) return { reason: "domain_expiry_unpublished" };
      return readWhois(await deps.whois(server, name, signal));
    } catch (err) {
      return { reason: classifyNetError(err, "domain_lookup_failed").reason };
    }
  }

  /** "status.acme.co.uk" is registered as acme.co.uk: a name nobody knows is asked for again without its first part. */
  async function look(domain: string, signal: AbortSignal): Promise<Answer> {
    const server = await rdapServer(domain, signal);
    let last: { reason: string } = { reason: "domain_not_found" };
    for (const way of server ? (["rdap", "whois"] as const) : (["whois"] as const)) {
      for (let name = domain; name.includes("."); name = name.slice(name.indexOf(".") + 1)) {
        const r = way === "rdap" ? await askRdap(server!, name, signal) : await askWhois(name, signal);
        if (r === "absent") continue;
        if ("reason" in r) {
          last = r;
          break;
        }
        if (r.expires !== null) return { found: { expires: r.expires, domain: name, registrar: r.registrar, via: way } };
        // It knows the name and keeps the date to itself; WHOIS may still say it.
        last = { reason: "domain_expiry_unpublished" };
        break;
      }
      // The registry has answered that there is no such name.
      if (last.reason === "domain_not_found") break;
    }
    return last;
  }

  return async function execute(config: DomainExpiryConfig): Promise<ProbeResult> {
    const timestamp = new Date(deps.now()).toISOString();
    const none = (reason: string): ProbeResult => ({ value: null, timestamp, status_hint: "no_data", reason });
    const domain = domainToASCII(String(config.domain ?? "").trim().replace(/\.$/, "")).toLowerCase();
    if (!domain.includes(".")) return none("domain_not_found");
    const now = deps.now();
    let answer = answers.get(domain);
    // A day that has come is asked about again: it may have been renewed.
    if (!answer || answer.until <= now || ("found" in answer.answer && answer.answer.found.expires <= now && answer.until > now + KEEP_FAILED_MS)) {
      let got: Answer;
      try {
        got = await withLimit(config.timeout_ms ?? 15_000, (signal) => look(domain, signal));
      } catch (err) {
        got = { reason: classifyNetError(err, "ETIMEDOUT").reason };
      }
      const over = "found" in got && got.found.expires <= now;
      answer = { until: now + ("found" in got && !over ? KEEP_MS : KEEP_FAILED_MS), answer: got };
      if (answers.size >= CACHE_MAX) answers.delete(answers.keys().next().value!);
      answers.set(domain, answer);
    }
    if ("reason" in answer.answer) return none(answer.answer.reason);
    const { expires, registrar, via, domain: registered } = answer.answer.found;
    return {
      value: Math.max(0, Math.floor((expires - now) / MS_PER_DAY)),
      timestamp,
      metadata: { domain: registered, expires_at: new Date(expires).toISOString(), registrar, via },
    };
  };
}

export function validateConfig(config: unknown): null | string {
  return validateWithSchema(DomainExpiryConfigSchema, config);
}
export const execute = createDomainExpiry();

const source: ProbeSource<DomainExpiryConfig> = { execute, validateConfig };
export default source;
