// HTTP probe source.
//
// Two modes:
//   * default — value is response time in ms; status_hint=no_data on
//     non-matching status or body_match failure.
//   * json_path — value is extracted from the JSON response via the
//     configured JSONPath expression. Booleans cast to 0/1; strings
//     coerced numerically; missing / multi-match / non-numeric leaves
//     surface as no_data with a specific reason code.

import dns from "node:dns";
import net from "node:net";
import { classifyIp, OUTSIDE_IN_MAX_BODY_BYTES, parseIPv4, parseIPv6 } from "@observer/probe-config";
import type { ProbeResult, ProbeSource } from "../types.ts";
import { HttpConfigSchema, type HttpConfig } from "@observer/probe-config";
import { validateWithSchema } from "./_validate.ts";
import { parseAndExtract } from "./_json-path.ts";
import { hasMtls, isCertExpiringSoon, loadMtlsMaterial, loadPemRef, type MtlsMaterial } from "./_mtls.ts";
import { resolveHeaderRefs } from "./_header-refs.ts";
import { classifyFetchError } from "./net-errors.ts";

// 10 MB cap on JSON bodies. Anything larger is almost certainly a
// configuration mistake — extracting a single number out of a 10MB
// payload defeats the purpose of a thresholded probe.
const JSON_BODY_MAX_BYTES = 10 * 1024 * 1024;

// How far into an answer body_match looks, here and on the managed probers.
const BODY_MATCH_MAX_BYTES = OUTSIDE_IN_MAX_BODY_BYTES;

/**
 * Whether the answer contains `text` in its first megabyte. Reads no further
 * than the text, so an answer that never ends is fine. It depends only on
 * what was sent, never on how the network cut it into pieces.
 */
export async function bodyContains(res: Response, text: string): Promise<boolean> {
  const reader = res.body?.getReader();
  if (!reader) return "".includes(text);
  const decoder = new TextDecoder();
  let seen = "";
  let bytes = 0;
  try {
    while (bytes < BODY_MATCH_MAX_BYTES) {
      const { done, value } = await reader.read();
      const from = Math.max(0, seen.length - text.length);
      seen += done ? decoder.decode() : decoder.decode(value.subarray(0, BODY_MATCH_MAX_BYTES - bytes), { stream: true });
      if (seen.includes(text, from)) return true;
      if (done) return false;
      bytes += value.byteLength;
    }
    return false;
  } finally {
    // Not awaited: a cancel that never settles must not hold the check.
    void Promise.resolve()
      .then(() => reader.cancel())
      .catch(() => {});
  }
}

const METADATA_HOSTNAMES = new Set(["metadata.google.internal", "metadata.goog"]);

/**
 * A cloud metadata service address (169.254.169.254, ECS, Azure WireServer,
 * ...) or its well-known name. These answer with short-lived credentials, and
 * a body or JSON-path match would let a config author read them piece by
 * piece, so http checks refuse them unless the operator opts in.
 */
export function isMetadataTarget(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  } catch {
    return false;
  }
  if (METADATA_HOSTNAMES.has(host)) return true;
  return isMetadataAddress(host);
}

/**
 * True when an IP literal is a metadata address, in any spelling: the plain
 * IPv4 form, an IPv6 form that embeds an IPv4 address (IPv4-mapped,
 * IPv4-compatible, NAT64, 6to4), or the IPv6 metadata addresses. URL parsing
 * has already normalised decimal, hex and octal IPv4 spellings.
 */
export function isMetadataAddress(ip: string): boolean {
  const c = classifyIp(ip);
  if (c.blocked && c.reason === "cloud_metadata") return true;
  const b = parseIPv6(ip);
  if (!b) return false;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  let embedded: number[] | null = null;
  if (zero(0, 12)) embedded = b.slice(12, 16); // ::a.b.c.d compatible
  else if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) embedded = b.slice(12, 16); // ::ffff:a.b.c.d
  else if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12)) embedded = b.slice(12, 16); // ::ffff:0:a.b.c.d
  else if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) embedded = b.slice(12, 16); // 64:ff9b::/96
  else if (b[0] === 0x20 && b[1] === 0x02) embedded = b.slice(2, 6); // 2002:aabb:ccdd::/16
  if (!embedded || !parseIPv4(embedded.join("."))) return false;
  const v4 = classifyIp(embedded.join("."));
  return v4.blocked && v4.reason === "cloud_metadata";
}

type LookupAll = (hostname: string) => Promise<Array<{ address: string }>>;

const defaultLookupAll: LookupAll = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });
const METADATA_LOOKUP_TIMEOUT_MS = 2_000;

/**
 * isMetadataTarget, plus: a host name that resolves to a metadata address is
 * refused too. A name that does not resolve (or resolves too slowly) is left
 * to the request itself to fail, so the existing no_data reasons stay as they
 * were. The name is resolved again by the connection; a name that answers
 * differently the second time is not covered.
 */
export async function resolvesToMetadata(url: string, lookup: LookupAll = defaultLookupAll): Promise<boolean> {
  if (isMetadataTarget(url)) return true;
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  if (!host || net.isIP(host) !== 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answers = await Promise.race([
      lookup(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("lookup timeout")), METADATA_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    return answers.some((a) => isMetadataAddress(a.address));
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function metadataTargetsAllowed(): boolean {
  return process.env.OBSERVER_PROBE_ALLOW_METADATA_TARGETS === "true";
}

export function validateConfig(config: unknown): null | string {
  return validateWithSchema(HttpConfigSchema, config);
}

export async function execute(config: HttpConfig): Promise<ProbeResult> {
  const ts = (): string => new Date().toISOString();
  const method = (config.method || "GET").toUpperCase();
  const timeoutMs = config.timeout_ms ?? 5_000;
  const expected = Array.isArray(config.expected_status)
    ? config.expected_status
    : [config.expected_status ?? 200];
  const verifyTls = config.verify_tls !== false;
  const followRedirects = config.follow_redirects !== false;

  // Defense-in-depth: the Zod schema restricts url to http/https, but re-check
  // at runtime so a stale/out-of-band config can't reach file:// (local file
  // read+exfil) or other schemes.
  try {
    const proto = new URL(config.url).protocol;
    if (proto !== "http:" && proto !== "https:") {
      return { value: null, timestamp: ts(), status_hint: "no_data", reason: "invalid_url_scheme", metadata: { protocol: proto } };
    }
  } catch {
    return { value: null, timestamp: ts(), status_hint: "no_data", reason: "invalid_url", metadata: {} };
  }

  if (!metadataTargetsAllowed() && (await resolvesToMetadata(config.url))) {
    return { value: null, timestamp: ts(), status_hint: "no_data", reason: "target_not_allowed", metadata: {} };
  }

  // Secret headers. header_refs names env vars on this host; their values
  // are merged over the inline (non-secret) headers. An unset ref is a
  // typed no_data, never a request sent without its auth header. Only the
  // header + env var NAMES reach metadata; values never leave this scope.
  const resolvedHeaders = resolveHeaderRefs(config.headers, config.header_refs);
  if (!resolvedHeaders.ok) {
    return {
      value: null,
      timestamp: ts(),
      status_hint: "no_data",
      reason: resolvedHeaders.reason,
      metadata: { header: resolvedHeaders.header, header_ref: resolvedHeaders.ref },
    };
  }
  const headers = resolvedHeaders.headers;

  // mTLS. When cert+key refs are present, load the
  // PEM material from the agent's env and pass it on the per-request
  // tls options. Loading is cheap (env read + parse) so we don't hold
  // a long-lived Agent; Bun's fetch reuses the connection pool keyed
  // on the tls config, which is stable across ticks for the same
  // metric def. A load failure short-circuits to no_data with a typed
  // mtls_* reason — never leaking cert/key bytes.
  let mtls: MtlsMaterial | null = null;
  let certExpiryWarning: { not_after: string; days_remaining: number } | undefined;
  if (hasMtls(config)) {
    const loaded = loadMtlsMaterial(config);
    if (!loaded.ok) {
      return {
        value: null,
        timestamp: ts(),
        status_hint: "no_data",
        reason: loaded.reason,
        metadata: loaded.detail ? { detail: loaded.detail } : {},
      };
    }
    mtls = loaded.material;
    if (isCertExpiringSoon(mtls)) {
      certExpiryWarning = { not_after: mtls.certNotAfter, days_remaining: mtls.certDaysRemaining };
    }
  }

  // Per-probe tls options. We rebuild this object each tick rather
  // than holding a long-lived Agent because the source is a stateless
  // ProbeSource (no place to cache per-metric state). The cost is one
  // extra TLS handshake per probe if Bun's fetch pools connections by
  // object identity rather than tls-content; at probe cadence (1-60
  // min) that sub-100ms handshake is negligible. Tracked as a perf
  // follow-up if a future high-frequency mTLS probe makes it matter.
  const tlsOptions: Record<string, unknown> = { rejectUnauthorized: verifyTls };
  if (mtls) {
    tlsOptions.cert = mtls.cert;
    tlsOptions.key = mtls.key;
    if (mtls.ca) tlsOptions.ca = mtls.ca;
  } else if (config.ca_cert_ref) {
    // A private CA for a plain HTTPS target (no client cert). Before
    // 1.6.1 ca_cert_ref was only read on the mTLS path, so a probe that
    // set it alone silently used the system trust store.
    const ca = loadPemRef(config.ca_cert_ref, process.env);
    if (!ca.ok) {
      return {
        value: null,
        timestamp: ts(),
        status_hint: "no_data",
        reason: ca.reason,
        metadata: { ca_cert_ref: config.ca_cert_ref },
      };
    }
    tlsOptions.ca = ca.pem;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();

  try {
    // Follow redirects manually so operator-supplied headers (inline AND the
    // resolved header_refs secrets) are DROPPED on a cross-origin hop — `redirect:"follow"` would
    // re-send them to the redirect target. Same-origin hops keep the headers.
    const MAX_REDIRECTS = 5;
    const origin0 = new URL(config.url).origin;
    let currentUrl = config.url;
    let reqHeaders: Record<string, string> = { ...headers };
    let res: Response;
    let tooManyRedirects = false;
    for (let hop = 0; ; hop++) {
      res = await fetch(currentUrl, {
        method,
        headers: reqHeaders,
        signal: controller.signal,
        redirect: "manual",
        // Bun-specific knob — node-fetch ignores.
        tls: tlsOptions,
      } as RequestInit & { tls?: Record<string, unknown> });
      if (!followRedirects || res.status < 300 || res.status >= 400) break;
      const loc = res.headers.get("location");
      if (!loc) break;
      if (hop >= MAX_REDIRECTS) {
        tooManyRedirects = true;
        break;
      }
      // We're about to follow — this intermediate response's body is
      // never read. Cancel it so the connection returns to the pool
      // instead of idling until GC.
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      const next = new URL(loc, currentUrl);
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        // fetch also opens file:, data: and s3: URLs, so a redirect could
        // otherwise read a file on this host.
        return {
          value: null,
          timestamp: ts(),
          status_hint: "no_data",
          reason: "redirect_scheme_not_allowed",
          metadata: { protocol: next.protocol },
        };
      }
      if (!metadataTargetsAllowed() && (await resolvesToMetadata(next.toString()))) {
        // A redirect into a metadata service is refused like a direct target.
        return { value: null, timestamp: ts(), status_hint: "no_data", reason: "target_not_allowed", metadata: {} };
      }
      if (next.origin !== origin0) reqHeaders = {}; // strip headers cross-origin
      currentUrl = next.toString();
    }
    const elapsed = Date.now() - start;

    if (tooManyRedirects && !expected.includes(res.status)) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      return {
        value: null,
        timestamp: ts(),
        status_hint: "no_data",
        reason: "too_many_redirects",
        metadata: { status: res.status, max_redirects: MAX_REDIRECTS },
      };
    }

    if (!expected.includes(res.status)) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      return {
        value: null,
        timestamp: ts(),
        status_hint: "no_data",
        reason: `unexpected_status:${res.status}`,
        metadata: { status: res.status },
      };
    }

    // JSON path mode — value is extracted from the body. body_match
    // still applies as a pre-check if both are configured.
    if (config.json_path) {
      const contentType = res.headers.get("content-type") ?? "";
      let body = "";
      const reader = res.body?.getReader();
      if (reader) {
        const decoder = new TextDecoder();
        let received = 0;
        // Effective cap. fetch-level AbortController with `timeout_ms`
        // is the ultimate wall: a connection that streams forever
        // without closing trips the timeout, not this loop. The cap
        // bounds memory growth on slow but valid responses.
        while (received < JSON_BODY_MAX_BYTES) {
          const { done, value } = await reader.read();
          if (done) break;
          body += decoder.decode(value, { stream: true });
          received += value.byteLength;
        }
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        if (received >= JSON_BODY_MAX_BYTES) {
          return {
            value: null,
            timestamp: ts(),
            status_hint: "no_data",
            reason: "json_body_too_large",
            metadata: { status: res.status, content_type: contentType, body_bytes: received },
          };
        }
      } else {
        body = await res.text();
        if (body.length > JSON_BODY_MAX_BYTES) {
          return {
            value: null,
            timestamp: ts(),
            status_hint: "no_data",
            reason: "json_body_too_large",
            metadata: { status: res.status, content_type: contentType, body_bytes: body.length },
          };
        }
      }
      if (config.body_match && !body.includes(config.body_match)) {
        return {
          value: null,
          timestamp: ts(),
          status_hint: "no_data",
          reason: "body_mismatch",
          metadata: { status: res.status },
        };
      }
      const extracted = parseAndExtract(body, config.json_path);
      if (!extracted.ok) {
        return {
          value: null,
          timestamp: ts(),
          status_hint: "no_data",
          reason: extracted.reason,
          metadata: {
            status: res.status,
            content_type: contentType,
            ...(extracted.detail ? { detail: extracted.detail } : {}),
          },
        };
      }
      return {
        value: extracted.value,
        timestamp: ts(),
        metadata: {
          status: res.status,
          content_type: contentType,
          response_time_ms: elapsed,
          ...(certExpiryWarning ? { cert_expiry_warning: certExpiryWarning } : {}),
        },
      };
    }

    if (config.body_match) {
      if (!(await bodyContains(res, config.body_match))) {
        return {
          value: null,
          timestamp: ts(),
          status_hint: "no_data",
          reason: "body_mismatch",
          metadata: { status: res.status },
        };
      }
    } else {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
    }

    return {
      value: elapsed,
      timestamp: ts(),
      metadata: {
        status: res.status,
        ...(certExpiryWarning ? { cert_expiry_warning: certExpiryWarning } : {}),
      },
    };
  } catch (err) {
    const e = err as { name?: string; cause?: { code?: string }; code?: string; message?: string };
    if (e?.name === "AbortError") {
      return { value: null, timestamp: ts(), status_hint: "no_data", reason: "ETIMEDOUT" };
    }
    // mTLS handshake failures surface as TLS error codes. Distinguish
    // the common ones so the operator can tell "my client cert was
    // rejected" from "I couldn't verify the server cert". We classify
    // by the error code only — never echo cert/key bytes.
    const rawCode = e?.cause?.code ?? e?.code;
    const code = typeof rawCode === "string" ? rawCode : "";
    if (mtls) {
      // Under Bun a server that refuses the client certificate resets the
      // connection instead of surfacing a TLS alert.
      const tlsReason = code === "ECONNRESET" ? "mtls_client_cert_rejected" : classifyTlsError(code, e?.message);
      if (tlsReason) {
        return {
          value: null,
          timestamp: ts(),
          status_hint: "no_data",
          reason: tlsReason,
          ...(certExpiryWarning ? { metadata: { cert_expiry_warning: certExpiryWarning } } : {}),
        };
      }
      // mTLS active but the error didn't match a known TLS code. Never
      // fall through to e.message here — a TLS / OpenSSL error string
      // can embed cert subject or chain detail. Use the normalised error
      // code if there is one, else a generic reason.
      const n = await classifyFetchError(err, config.url, "mtls_handshake_failed");
      return {
        value: null,
        timestamp: ts(),
        status_hint: "no_data",
        reason: n.reason,
        ...(n.raw ? { metadata: { error_code: n.raw } } : {}),
      };
    }
    // Typed codes only — never fall back to e.message. A fetch error
    // message can echo the request URL, which may carry userinfo
    // credentials (schema now rejects those, but stale/out-of-band
    // configs can still reach here). Mirrors the mTLS branch above.
    const n = await classifyFetchError(err, config.url, "http_error");
    return {
      value: null,
      timestamp: ts(),
      status_hint: "no_data",
      reason: n.reason,
      ...(n.raw ? { metadata: { error_code: n.raw } } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

// Map a TLS/handshake error code to a curated reason when mTLS is in
// play. Returns null when the code isn't TLS-related (caller falls
// back to the generic code). Never inspects cert/key material.
function classifyTlsError(code: string, message?: string): string | null {
  const m = (message ?? "").toUpperCase();
  if (code === "CERT_HAS_EXPIRED" || m.includes("CERTIFICATE HAS EXPIRED")) {
    return "mtls_server_cert_expired";
  }
  if (
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT"
  ) {
    return "mtls_server_verify_failed";
  }
  if (
    code === "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE" ||
    code === "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED" ||
    code === "ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE" ||
    m.includes("ALERT") ||
    m.includes("HANDSHAKE")
  ) {
    return "mtls_client_cert_rejected";
  }
  return null;
}

const source: ProbeSource<HttpConfig> = { execute, validateConfig };
export default source;
