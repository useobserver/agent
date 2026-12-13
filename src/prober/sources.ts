// Guarded probe execution for managed-prober mode.
//
// Every executor resolves its target through vetHost() first and then
// connects to the vetted IP, never to the name, so the address that was
// checked is the address that is used (no DNS-rebinding window). HTTP keeps
// the original Host header and TLS identity, re-vets every redirect hop,
// caps the body it reads, and runs under one deadline covering DNS, every
// hop and the body. Like every agent source these never throw: failures
// resolve to no_data with a typed reason.
//
// Only http, tcp, dns, tls_cert and icmp exist here. There is no fallback
// to the general source registry, so prober mode cannot run anything else.

import tls from "node:tls";
import type { ProbeResult } from "../types.ts";
import {
  JSON_PATH_SAFE_MS,
  JSON_PATH_SAFE_WORK,
  OUTSIDE_IN_MAX_BODY_BYTES,
  OUTSIDE_IN_MAX_REDIRECTS,
  checkResolverAddress,
  checkTargetHost,
  isForbiddenProberHeader,
  parseAndExtract,
  type DnsConfig,
  type HttpConfig,
  type IcmpConfig,
  type TcpConfig,
  type TlsCertConfig,
} from "@observer/probe-config";
import tcpSource from "../sources/tcp.ts";
import dnsSource from "../sources/dns.ts";
import icmpSource from "../sources/icmp.ts";
import { classifyNetError } from "../sources/net-errors.ts";
import { isDenied, vetHost, type ResolveFn, type Vetted } from "./guard.ts";

const BODY_PREVIEW_BYTES = 4096;
const MS_PER_DAY = 86_400_000;

export interface ProberDeps {
  resolve: ResolveFn;
  /** Public resolvers used for dns checks without an explicit resolver. */
  dnsServers: string[];
  /** ICMP is only run when the host allows unprivileged/cap_net_raw ping. */
  icmpEnabled: boolean;
  userAgent: string;
  /**
   * Test seam: where to actually connect for a vetted target. Production
   * leaves it unset (connect to the vetted IP). Tests map a vetted public
   * address onto a local server AFTER the guard ran, so the guard itself is
   * exercised unchanged.
   */
  dialTarget?: (v: Vetted, port: number) => { ip: string; family: 4 | 6; port: number };
}

const now = (): string => new Date().toISOString();

// An error that maps to no known reason reaches the cloud only as the generic
// "http_error", so the prober log is the one place its type shows. Logged
// with the error's name and raw code only (never its message, which can echo
// the target URL), at most once per distinct code every 10 minutes.
const UNCLASSIFIED_LOG_MS = 10 * 60_000;
const unclassifiedLogged = new Map<string, number>();
function logUnclassified(err: unknown, raw: string | undefined): void {
  const name = String((err as { name?: unknown } | null)?.name ?? "Error").slice(0, 40);
  const key = `${name}:${raw ?? "-"}`;
  const last = unclassifiedLogged.get(key) ?? 0;
  if (Date.now() - last < UNCLASSIFIED_LOG_MS) return;
  unclassifiedLogged.set(key, Date.now());
  console.warn(`[WARN] [prober] http check failed with an unclassified error: name=${name} code=${raw ?? "none"}`);
}
function noData(reason: string, metadata?: Record<string, unknown>): ProbeResult {
  return { value: null, timestamp: now(), status_hint: "no_data", reason: reason.slice(0, 64), ...(metadata ? { metadata } : {}) };
}

function dial(deps: ProberDeps, v: Vetted, port: number) {
  return deps.dialTarget ? deps.dialTarget(v, port) : { ip: v.ip, family: v.family, port };
}

// ── HTTP ──────────────────────────────────────────────────────────────────

/** Reason for a bot-challenge page (one of PROBER_ABSTAIN_REASONS in @observer/protocol). */
export const BOT_CHALLENGE_REASON = "bot_challenge";
const CHALLENGE_STATUSES = new Set([403, 429, 503]);
const CHALLENGE_BODY_BYTES = 16 * 1024;

// A bot-protection layer answering a datacenter IP with a challenge (or
// CAPTCHA) page instead of the site. That says nothing about whether the
// site is up, so it must not read as an outage. Known markers only:
// Cloudflare, AWS WAF and Vercel headers, and the challenge page bodies of
// Cloudflare (when its header is missing) and DataDome (its header alone is
// also sent on real origin errors, so it needs the captcha page too).
async function isBotChallenge(res: Response): Promise<boolean> {
  if (!CHALLENGE_STATUSES.has(res.status)) return false;
  const h = res.headers;
  if ((h.get("cf-mitigated") ?? "").toLowerCase() === "challenge") return true;
  if (/^(challenge|captcha)$/i.test(h.get("x-amzn-waf-action") ?? "")) return true;
  if ((h.get("x-vercel-mitigated") ?? "").toLowerCase() === "challenge") return true;
  const datadome = h.has("x-datadome");
  const cloudflare = /cloudflare/i.test(h.get("server") ?? "");
  if (!datadome && !cloudflare) return false;
  const body = await readCapped(res, CHALLENGE_BODY_BYTES);
  if (datadome && /captcha-delivery\.com/i.test(body.text)) return true;
  return cloudflare && /challenge-platform|cf-chl-|<title>Just a moment\.\.\.<\/title>/i.test(body.text);
}

async function readCapped(res: Response, cap: number): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: "", bytes: 0, truncated: false };
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (bytes + value.byteLength > cap) {
        // Keep the part of the chunk that fits: most pages arrive in chunks
        // larger than the preview cap, and dropping the whole chunk read
        // every body_match check on them as a mismatch.
        text += decoder.decode(value.subarray(0, cap - bytes), { stream: true });
        bytes = cap;
        truncated = true;
        break;
      }
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    // Not awaited: a cancel that never settles must not hold the check.
    void Promise.resolve()
      .then(() => reader.cancel())
      .catch(() => {});
  }
  return { text, bytes, truncated };
}

function discard(res: Response): void {
  // Not awaited, for the same reason as in readCapped.
  void Promise.resolve()
    .then(() => res.body?.cancel())
    .catch(() => {});
}

export async function proberHttp(config: HttpConfig, deps: ProberDeps): Promise<ProbeResult> {
  const method = (config.method || "GET").toUpperCase();
  const timeoutMs = config.timeout_ms ?? 5_000;
  const expected = Array.isArray(config.expected_status) ? config.expected_status : [config.expected_status ?? 200];
  const verifyTls = config.verify_tls !== false;
  const followRedirects = config.follow_redirects !== false;

  let url: URL;
  try {
    url = new URL(config.url);
  } catch {
    return noData("invalid_url");
  }
  const userHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(config.headers ?? {})) {
    // The User-Agent names the prober and links to the page that explains
    // its traffic; target owners rely on it, so a tenant cannot replace it.
    if (!isForbiddenProberHeader(k) && k.trim().toLowerCase() !== "user-agent") userHeaders[k] = String(v);
  }
  const origin0 = url.origin;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    let res: Response | null = null;
    let headers = { ...userHeaders };
    for (let hop = 0; ; hop++) {
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return noData("redirect_scheme_not_allowed", { hop });
      }
      if (url.username || url.password) return noData("url_credentials_not_allowed", { hop });
      const vetted = await vetHost(url.hostname.replace(/^\[|\]$/g, ""), deps.resolve);
      if (controller.signal.aborted) return noData("ETIMEDOUT");
      if (!vetted.ok) return noData(vetted.reason, { hop });

      const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
      const target = dial(deps, vetted, port);
      const pinned = new URL(url.toString());
      pinned.hostname = target.family === 6 ? `[${target.ip}]` : target.ip;
      pinned.port = String(target.port);
      const identity = vetted.hostname;
      // The URL holds the vetted IP, so the TLS server name (SNI) must be set
      // explicitly: Bun does not derive it from the Host header (1.4 sends no
      // SNI at all), and SNI-routed servers such as Cloudflare then fail the
      // handshake with EPROTO. No SNI for an IP-literal target (RFC 6066).
      const serverName = vetted.hostname === vetted.ip ? undefined : vetted.hostname;

      res = await fetch(pinned.toString(), {
        method,
        headers: { ...headers, "user-agent": deps.userAgent, host: url.host },
        signal: controller.signal,
        redirect: "manual",
        // A fresh connection per check: no TLS session or socket shared
        // between tenants' checks of the same IP, the same handshake cost
        // in every measurement, and no idle sockets held to every target.
        keepalive: false,
        tls: {
          ...(serverName ? { serverName } : {}),
          rejectUnauthorized: verifyTls,
          // Verify the certificate against the name the tenant configured,
          // not the IP we dialled.
          ...(verifyTls
            ? { checkServerIdentity: (_h: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(identity, cert) }
            : {}),
        },
      } as RequestInit & { tls?: Record<string, unknown> });

      if (!followRedirects || res.status < 300 || res.status >= 400 || hop >= OUTSIDE_IN_MAX_REDIRECTS) break;
      const loc = res.headers.get("location");
      if (!loc) break;
      discard(res);
      let next: URL;
      try {
        next = new URL(loc, url);
      } catch {
        return noData("redirect_invalid", { hop });
      }
      // Tenant headers go only to the origin they configured.
      if (next.origin !== origin0) headers = {};
      url = next;
    }
    const elapsed = Date.now() - start;
    if (!res) return noData("http_error");
    // The abort should have fired at timeoutMs. A longer time means this
    // process ran late (a starved event loop): the number measures the
    // prober, not the target, so it is never reported as a value.
    if (elapsed > timeoutMs) {
      discard(res);
      return noData("ETIMEDOUT");
    }

    // Before the status check: a challenge usually answers 403, which would
    // otherwise read as the target failing. The body is read once, directly
    // (no clone): either way only a reason is returned after this.
    if (CHALLENGE_STATUSES.has(res.status) && !expected.includes(res.status)) {
      const challenged = await isBotChallenge(res);
      discard(res);
      if (challenged) return noData(BOT_CHALLENGE_REASON, { status: res.status });
      return noData(`unexpected_status:${res.status}`, { status: res.status });
    }

    if (!expected.includes(res.status)) {
      discard(res);
      return noData(`unexpected_status:${res.status}`, { status: res.status });
    }

    if (config.json_path) {
      // A path saved before the plain-path rule may still be a full JSONPath.
      // It runs here under the work and time budget with scripts off, because
      // the evaluation is synchronous on this shared process.
      const body = await readCapped(res, OUTSIDE_IN_MAX_BODY_BYTES);
      if (body.truncated) return noData("json_body_too_large", { status: res.status });
      if (config.body_match && !body.text.slice(0, BODY_PREVIEW_BYTES).includes(config.body_match)) {
        return noData("body_mismatch", { status: res.status });
      }
      const extracted = parseAndExtract(body.text, config.json_path, {
        eval: false,
        maxWork: JSON_PATH_SAFE_WORK,
        maxMs: JSON_PATH_SAFE_MS,
      });
      if (!extracted.ok) return noData(extracted.reason, { status: res.status });
      return { value: extracted.value, timestamp: now(), metadata: { status: res.status, response_time_ms: elapsed } };
    }
    if (config.body_match) {
      const body = await readCapped(res, BODY_PREVIEW_BYTES);
      if (!body.text.includes(config.body_match)) return noData("body_mismatch", { status: res.status });
    } else {
      discard(res);
    }
    return { value: elapsed, timestamp: now(), metadata: { status: res.status } };
  } catch (err) {
    if (controller.signal.aborted) return noData("ETIMEDOUT");
    // Normalised codes only; an error message can echo the URL. The
    // request went to a vetted IP literal, so Bun's ambiguous
    // ConnectionRefused needs no DNS disambiguation here.
    const c = classifyNetError(err, "http_error");
    if (c.reason === "http_error") logUnclassified(err, c.raw);
    return noData(c.reason);
  } finally {
    clearTimeout(timer);
  }
}

// ── TCP ───────────────────────────────────────────────────────────────────

export async function proberTcp(config: TcpConfig, deps: ProberDeps): Promise<ProbeResult> {
  const vetted = await vetHost(config.host, deps.resolve);
  if (!vetted.ok) return noData(vetted.reason);
  const target = dial(deps, vetted, config.port);
  return tcpSource.execute({ ...config, host: target.ip, port: target.port });
}

// ── TLS certificate ───────────────────────────────────────────────────────

export async function proberTlsCert(config: TlsCertConfig, deps: ProberDeps): Promise<ProbeResult> {
  const vetted = await vetHost(config.host, deps.resolve);
  if (!vetted.ok) return noData(vetted.reason);
  const target = dial(deps, vetted, config.port ?? 443);
  const servername = vetted.hostname === vetted.ip ? undefined : vetted.hostname;
  return await new Promise((resolve) => {
    let settled = false;
    let socket: tls.TLSSocket | undefined;
    const finish = (r: ProbeResult): void => {
      if (settled) return;
      settled = true;
      try {
        socket?.destroy();
      } catch {
        /* torn down */
      }
      resolve(r);
    };
    const wall = setTimeout(() => finish(noData("ETIMEDOUT")), 10_000);
    try {
      socket = tls.connect(
        { host: target.ip, port: target.port, ...(servername ? { servername } : {}), rejectUnauthorized: false, timeout: 10_000 },
        () => {
          clearTimeout(wall);
          const cert = socket!.getPeerCertificate();
          if (!cert || !cert.valid_to) return finish(noData("no_cert"));
          const expiryMs = new Date(cert.valid_to).getTime();
          if (!Number.isFinite(expiryMs)) return finish(noData("bad_cert_date"));
          const days = Math.max(0, Math.floor((expiryMs - Date.now()) / MS_PER_DAY));
          finish({ value: days, timestamp: now(), metadata: { valid_to: cert.valid_to } });
        },
      );
      socket.once("timeout", () => {
        clearTimeout(wall);
        finish(noData("ETIMEDOUT"));
      });
      socket.once("error", (err: NodeJS.ErrnoException) => {
        clearTimeout(wall);
        finish(noData(classifyNetError(err, "tls_error").reason));
      });
    } catch (err) {
      clearTimeout(wall);
      finish(noData(classifyNetError(err, "tls_error").reason));
    }
  });
}

// ── DNS ───────────────────────────────────────────────────────────────────

export async function proberDns(config: DnsConfig, deps: ProberDeps): Promise<ProbeResult> {
  const domain = checkTargetHost(config.domain);
  if (!domain.ok || domain.kind !== "name") return noData(domain.ok ? "invalid_host" : domain.code);
  let resolver: string;
  if (config.resolver) {
    const r = checkResolverAddress(config.resolver);
    if (!r.ok) return noData(r.code);
    if (isDenied(r.ip)) return noData("target_not_public:denied");
    const host = r.ip.includes(":") ? `[${r.ip}]` : r.ip;
    resolver = r.port === 53 && !r.ip.includes(":") ? r.ip : `${host}:${r.port}`;
  } else {
    resolver = deps.dnsServers[0];
  }
  return dnsSource.execute({ ...config, domain: domain.name, resolver });
}

// ── ICMP ──────────────────────────────────────────────────────────────────

export async function proberIcmp(config: IcmpConfig, deps: ProberDeps): Promise<ProbeResult> {
  if (!deps.icmpEnabled) return noData("icmp_unavailable_on_prober");
  const vetted = await vetHost(config.host, deps.resolve);
  if (!vetted.ok) return noData(vetted.reason);
  return icmpSource.execute({ ...config, host: dial(deps, vetted, 0).ip });
}
