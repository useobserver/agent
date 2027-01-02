// When a domain name runs out, asked of its registry. Shared by the agent's
// domain_expiry source and the cloud, which asks for the domain checks that no
// agent runs (apps/web/lib/domain-expiry). Node only (node:net): it has its own
// entry, so nothing that runs in a browser takes it along.
//
// Asks the registry, over RDAP (HTTPS, JSON) where IANA lists a server for the
// ending, else over WHOIS (TCP 43), which many country endings still only
// have. Registries limit how often they answer and a registration changes once
// a year, so an answer is kept for half a day and a failure for a quarter of
// an hour, whatever the check's interval.
//
// WHOIS has no format. What is read here was seen in the answers of about 170
// endings (scripts/try-domain-expiry.ts asks them all again).

import net from "node:net";
import { domainToASCII } from "node:url";

const MS_PER_DAY = 86_400_000;
const HOUR = 3_600_000;
const KEEP_MS = 12 * HOUR;
const KEEP_FAILED_MS = HOUR / 4;
const KEEP_FOUND_MS = 7 * 24 * HOUR;
const KEEP_LISTS_MS = 7 * 24 * HOUR;
const CACHE_MAX = 500;
const RDAP_MAX_BYTES = 1024 * 1024;
const WHOIS_MAX_BYTES = 64 * 1024;
const IANA_RDAP = "https://data.iana.org/rdap/dns.json";
const IANA_WHOIS = "whois.iana.org";
/** WHOIS servers that IANA does not list. */
const UNLISTED: Record<string, string> = { za: "whois.registry.net.za" };
/** Endings whose WHOIS answers only addresses the registry has approved, and there without the date. */
const CLOSED = new Set(["es"]);

export type Found = { expires: number; domain: string; registrar: string | null; via: "rdap" | "whois" };
export type Answer = { found: Found } | { reason: string };
/** One question to one server. "absent": it does not know the name. */
type Asked = { expires: number | null; registrar: string | null } | "absent" | { reason: string };

// Why a name has no number. No network code: "connection refused" would read
// as if the domain itself refused.
const FAILED = { reason: "domain_lookup_failed" };
const LIMITED = { reason: "domain_lookup_rate_limited" };
const NOT_FOUND = { reason: "domain_not_found" };
const UNPUBLISHED = { reason: "domain_expiry_unpublished" };

/** An answer, until when it is not asked for again, and when it came. */
export type Kept = { until: number; at: number; answer: Answer };

/** What the two sides bring: the network, the clock, and where answers are kept. */
export interface LookupDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  whois: (server: string, question: string, signal: AbortSignal) => Promise<string>;
  now: () => number;
  withLimit: <T>(limitMs: number, call: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  /** The body as JSON, refused when it is larger than that. */
  readJson: (res: Response, maxBytes: number) => Promise<unknown>;
  /** Left out, answers are kept in memory. */
  kept?: { get: (domain: string) => Promise<Kept | undefined>; set: (domain: string, k: Kept) => Promise<void> };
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

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const monthOf = (word: string | undefined) => MONTHS.indexOf((word ?? "").slice(0, 3).toLowerCase()) + 1;

/**
 * The dates registries write: 2027-03-01, 2027. 03. 01., 20270301, 2027-Mar-01,
 * 01-Mar-2027, Mar 1 2027, Mon Mar 1 05:54:20 2027 and 1.3.2027. 03/04/2027
 * can be read two ways: only with `dayFirst`, for a registry known to write the
 * day first, or when just one way makes a date.
 */
export function dateIn(raw: string, dayFirst = false): number | null {
  const s = raw.trim();
  const at = (y: unknown, m: number, d: unknown, h: unknown = 0, min: unknown = 0): number | null => {
    const [year, day] = [Number(y), Number(d)];
    if (!(year >= 1985 && year <= 2200 && m >= 1 && m <= 12 && day >= 1 && day <= 31)) return null;
    return Date.UTC(year, m - 1, day, Number(h ?? 0), Number(min ?? 0));
  };
  let x = /^(\d{4})(?:[-/]|\.\s*)?(\d{2})(?:[-/]|\.\s*)?(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(s);
  if (x) return at(x[1], Number(x[2]), x[3], x[4], x[5]);
  if ((x = /^(\d{4})-([a-z]{3})-(\d{1,2})\b/i.exec(s))) return at(x[1], monthOf(x[2]), x[3]);
  if ((x = /^(?:[a-z]{3},?\s+)?(\d{1,2})[-\s.]([a-z]{3})[a-z]*[-\s.,]+(\d{4})/i.exec(s))) return at(x[3], monthOf(x[2]), x[1]);
  if ((x = /^([a-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})/i.exec(s))) return at(x[3], monthOf(x[1]), x[2]);
  if ((x = /^[a-z]{3}\s+([a-z]{3})\s+(\d{1,2})\s+[\d:]+\s+(\d{4})/i.exec(s))) return at(x[3], monthOf(x[1]), x[2]);
  if ((x = /^(\d{1,2})\.(\d{1,2})\.(\d{4})\b/.exec(s))) return at(x[3], Number(x[2]), x[1]);
  if ((x = /^(\d{1,2})([-/])(\d{1,2})\2(\d{4})\b/.exec(s))) {
    const [a, b] = [Number(x[1]), Number(x[3])];
    if (dayFirst || a > 12) return at(x[4], b, a);
    if (b > 12 || a === b) return at(x[4], a, b);
  }
  return null;
}

/** Endings whose registry writes 16/08/2027 or 05-06-2027, day first. */
const DAY_FIRST = new Set(["bd", "hk", "il", "im", "pt"]);

const EXPIRES =
  /^[\s%*[]*(?:registry expiry date|registrar registration expiration date|exp(?:ir(?:y|e|es|ation))?(?:[ -]?(?:date|on|time))?|domain expir(?:es|ation date)|(?:record|domain|registration) expires(?: on)?|paid-till|renewal(?: date)?|valid until|validity)\]?[\s.:]+(\S.*)$/i;
/** .co.jp has no line for it: "[State]   Connected (2027/03/31)". */
const EXPIRES_JP = /^\[State\]\s+Connected \((\d{4}\/\d{2}\/\d{2})\)/;
/** It does not know the name, or does not take one with a host in front. */
const ABSENT =
  /^[^\w\n]*(?:-\d+: %)?(?:no match|not found|no (?:data|object|entries|information)(?: was)? (?:found|available)|no such domain|domain (?:name )?(?:["']?[\w.-]+["']? )?(?:is )?(?:not found|not registered|available)|available\s*$|[\w.-]+ is free\b|status:\s*(?:free|available|unassignable)|nothing found|the queried object does not exist|malformed request|invalid pattern|error: subdomains)/im;
const TOO_MANY = /(?:rate|query|quota|connection|request)s?\s*(?:limit|quota)?\s*(?:exceeded|reached)|too many (?:requests|queries|connections)|limit exceeded/i;

/** What a WHOIS server's text says about a name. */
export function readWhois(text: string, dayFirst = false): Asked {
  let expires: number | null = null;
  let registrar: string | null = null;
  // The long lines are terms of use, "if too many queries are received" among them.
  const lines = text.split(/\r?\n/).filter((l) => l.length <= 300);
  for (const line of lines) {
    const at = expires === null ? (EXPIRES.exec(line) ?? EXPIRES_JP.exec(line)) : null;
    if (at) expires = dateIn(at[1]!, dayFirst);
    registrar ??= /^\s*registrar(?: name)?:\s*(\S.*)$/i.exec(line)?.[1]?.trim().slice(0, 120) ?? null;
  }
  if (expires !== null) return { expires, registrar };
  const said = lines.join("\n").trim();
  if (ABSENT.test(said)) return "absent";
  if (TOO_MANY.test(said)) return LIMITED;
  // One word is a fault, such as the "CMM174" of .hk.
  return /\s/.test(said) ? { expires: null, registrar } : FAILED;
}

/** Second parts that are an ending themselves: co.uk is no one's name. */
const SHARED = /^(?:co|com|net|org|gov|edu|ac|or|ne)\.[a-z]{2}$/;

/**
 * "status.acme.co.uk" may be registered as acme.co.uk: the name itself, then
 * without its first parts. Nothing longer than four parts is registered.
 */
export function namesToAsk(domain: string): string[] {
  const parts = domain.split(".").slice(-4);
  const names = parts.slice(0, -1).map((_, i) => parts.slice(i).join("."));
  return names.filter((n) => n === domain || !SHARED.test(n));
}

/** What an RDAP server's JSON says about a name. */
export function readRdap(json: unknown): Asked {
  const o = (json ?? {}) as { events?: unknown; entities?: unknown };
  const events = Array.isArray(o.events) ? (o.events as { eventAction?: unknown; eventDate?: unknown }[]) : [];
  // .is calls it "soft expiration": the day it has to be renewed by.
  const at = (events.find((e) => e?.eventAction === "expiration") ?? events.find((e) => e?.eventAction === "soft expiration"))?.eventDate;
  const entities = Array.isArray(o.entities) ? (o.entities as { roles?: unknown; vcardArray?: unknown }[]) : [];
  const card = entities.find((e) => Array.isArray(e?.roles) && e.roles.includes("registrar"))?.vcardArray;
  const lines = Array.isArray(card) && Array.isArray(card[1]) ? (card[1] as unknown[]) : [];
  const name = lines.find((l): l is unknown[] => Array.isArray(l) && l[0] === "fn")?.[3];
  return {
    expires: typeof at === "string" ? dateIn(at) : null,
    registrar: typeof name === "string" && name.trim() ? name.trim().slice(0, 120) : null,
  };
}

function inMemory(): NonNullable<LookupDeps["kept"]> {
  const answers = new Map<string, Kept>();
  return {
    get: async (domain) => answers.get(domain),
    set: async (domain, k) => {
      if (answers.size >= CACHE_MAX) answers.delete(answers.keys().next().value!);
      answers.set(domain, k);
    },
  };
}

/** The name as registries know it, or null when it can't be one. */
export function askableDomain(raw: unknown): string | null {
  const domain = domainToASCII(String(raw ?? "").trim().replace(/\.$/, "")).toLowerCase();
  return domain.includes(".") ? domain : null;
}

export type Lookup =
  | { ok: true; value: number; domain: string; expiresAt: string; registrar: string | null; via: Found["via"] }
  | { ok: false; reason: string };

export function createDomainLookup(deps: LookupDeps) {
  const answers = deps.kept ?? inMemory();
  const whoisServers = new Map<string, { until: number; server: string | null }>();
  let rdapList: { until: number; servers: Map<string, string> } | null = null;

  async function rdapServer(name: string, signal: AbortSignal): Promise<string | null> {
    if (!rdapList || rdapList.until <= deps.now()) {
      const servers = new Map<string, string>();
      try {
        const res = await deps.fetch(IANA_RDAP, { signal });
        const { services } = (res.ok ? await deps.readJson(res, RDAP_MAX_BYTES) : {}) as { services?: unknown };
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
    const res = await deps.fetch(`${server}domain/${encodeURIComponent(name)}`, {
      signal,
      headers: { accept: "application/rdap+json, application/json" },
    });
    if (res.ok) return readRdap(await deps.readJson(res, RDAP_MAX_BYTES));
    await res.body?.cancel().catch(() => {});
    if (res.status === 429) return LIMITED;
    // A web page that says 404 is a server without RDAP, not an answer about the name.
    const page = /html/i.test(res.headers.get("content-type") ?? "");
    return (res.status === 404 && !page) || res.status === 400 ? "absent" : FAILED;
  }

  async function whoisServer(ending: string, signal: AbortSignal): Promise<string | null> {
    const kept = whoisServers.get(ending);
    if (kept && kept.until > deps.now()) return kept.server;
    const text = await deps.whois(IANA_WHOIS, ending, signal);
    const server = /^whois:[ \t]*([a-z0-9.-]+)[ \t]*\r?$/im.exec(text)?.[1]?.toLowerCase() ?? UNLISTED[ending] ?? null;
    whoisServers.set(ending, { until: deps.now() + (text.trim() ? KEEP_LISTS_MS : KEEP_FAILED_MS), server });
    return server;
  }

  /** One name after the other until one has a date. */
  async function ask(domain: string, via: Found["via"], one: (name: string) => Promise<Asked>): Promise<Answer> {
    let last: Answer = NOT_FOUND;
    for (const name of namesToAsk(domain)) {
      const r = await one(name);
      if (r === "absent") continue;
      // Some servers answer a host with an error; the name behind it may still have a date.
      if ("reason" in r) last = r;
      else if (r.expires !== null) return { found: { expires: r.expires, domain: name, registrar: r.registrar, via } };
      else last = UNPUBLISHED;
    }
    return last;
  }

  async function overWhois(domain: string, rdap: Answer | null, signal: AbortSignal): Promise<Answer> {
    const ending = domain.slice(domain.lastIndexOf(".") + 1);
    const server = CLOSED.has(ending) ? null : await whoisServer(ending, signal);
    // Many endings have closed their WHOIS: what RDAP said is then the last word.
    if (!server) return rdap ?? UNPUBLISHED;
    // Without "/e" .jp answers in Japanese.
    const question = (name: string) => (server === "whois.jprs.jp" ? `${name}/e` : name);
    return ask(domain, "whois", async (name) => readWhois(await deps.whois(server, question(name), signal), DAY_FIRST.has(ending)));
  }

  async function look(domain: string, limitMs: number): Promise<Answer> {
    const from = deps.now();
    // RDAP gets half the time, so a registry where it hangs is still asked over
    // WHOIS. null: IANA lists no RDAP for the ending.
    const rdap = await deps.withLimit(limitMs / 2, async (signal) => {
      const server = await rdapServer(domain, signal);
      if (server) return ask(domain, "rdap", (name) => askRdap(server, name, signal));
      return rdapList!.servers.size ? null : FAILED;
    }).catch(() => FAILED);
    if (rdap && ("found" in rdap || rdap === NOT_FOUND)) return rdap;
    const whois = await deps.withLimit(limitMs - (deps.now() - from), (signal) => overWhois(domain, rdap, signal)).catch(() => FAILED);
    // RDAP knows the name and has no date: a WHOIS without an answer changes nothing.
    return rdap === UNPUBLISHED && (whois === FAILED || whois === LIMITED) ? rdap : whois;
  }

  return async function lookUp(raw: unknown, limitMs = 15_000): Promise<Lookup> {
    const domain = askableDomain(raw);
    if (!domain) return { ok: false, reason: NOT_FOUND.reason };
    const now = deps.now();
    let answer = await answers.get(domain);
    // A day that has come is asked about again: it may have been renewed.
    if (!answer || answer.until <= now || ("found" in answer.answer && answer.answer.found.expires <= now && answer.until > now + KEEP_FAILED_MS)) {
      const got = await look(domain, limitMs);
      const over = "found" in got && got.found.expires <= now;
      const failed = "reason" in got && (got.reason === FAILED.reason || got.reason === LIMITED.reason);
      // A registry that is out of reach for a while does not change the date it gave.
      const holds = failed && answer && "found" in answer.answer && now - answer.at < KEEP_FOUND_MS;
      answer = holds
        ? { ...answer!, until: now + KEEP_FAILED_MS }
        : { until: now + ("found" in got && !over ? KEEP_MS : KEEP_FAILED_MS), at: now, answer: got };
      await answers.set(domain, answer);
    }
    if ("reason" in answer.answer) return { ok: false, reason: answer.answer.reason };
    const { expires, registrar, via, domain: registered } = answer.answer.found;
    return {
      ok: true,
      value: Math.max(0, Math.floor((expires - now) / MS_PER_DAY)),
      domain: registered,
      expiresAt: new Date(expires).toISOString(),
      registrar,
      via,
    };
  };
}
