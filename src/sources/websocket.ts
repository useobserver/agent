// WebSocket probe source.
//
// Uses Bun's native (browser-compatible) WebSocket — no `ws` dep.
// Bun's constructor accepts an options bag with `headers` and
// `protocols`, which the browser API lacks, so auth headers + custom
// subprotocols work.
//
// Per evaluation: open the socket (handshake latency), optionally send
// an application message and await a matching reply (round-trip
// latency), then close cleanly. Protocol-level ping/pong control
// frames aren't exposed by the browser WebSocket API, so round-trip is
// measured with an application message.
//
// The connection is always closed and the timeout always cleared, on
// every path. One case is out of close()'s reach: see handshakeAnswers.

import { randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import type { ProbeResult, ProbeSource } from "../types.ts";
import { WebsocketConfigSchema, type WebsocketConfig } from "@observer/probe-config";
import { validateWithSchema } from "./_validate.ts";
import { redactSecrets, resolveHeaderRefs } from "./_header-refs.ts";

export function validateConfig(config: unknown): null | string {
  return validateWithSchema(WebsocketConfigSchema, config);
}

interface WsOutcome {
  status: "open_failed" | "opened" | "round_trip" | "reply_mismatch" | "timeout" | "closed_early";
  handshakeMs?: number;
  roundTripMs?: number;
  closeCode?: number;
  errorCode?: string;
}

type BunWebSocketOptions = { headers?: Record<string, string>; protocols?: string[] };

// `headers` is the merged set (inline + resolved header_refs);
// `secretValues` are the resolved secrets, scrubbed from any error text
// that rides back in metadata.error.
function openProbe(
  config: WebsocketConfig,
  headers: Record<string, string>,
  secretValues: readonly string[],
): Promise<WsOutcome> {
  const timeoutMs = config.timeout_ms ?? 10_000;
  const pingMode = config.ping_mode ?? "none";
  return new Promise<WsOutcome>((resolve) => {
    const start = Date.now();
    let settled = false;
    let openedAt = 0;
    let sentAt = 0;
    let ws: WebSocket;

    const finish = (outcome: WsOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        /* already closed / never opened */
      }
      resolve(outcome);
    };

    // A frame that doesn't match (a banner, a presence event from a
    // Socket.IO / Phoenix-style server) is not the reply: keep waiting, and
    // report a mismatch only if the deadline passes after one was seen.
    let sawMismatch = false;
    const timer = setTimeout(() => {
      if (sawMismatch) {
        finish({ status: "reply_mismatch", handshakeMs: openedAt - start, roundTripMs: Date.now() - sentAt });
        return;
      }
      finish({ status: "timeout", handshakeMs: openedAt ? openedAt - start : undefined });
    }, timeoutMs);

    try {
      ws = new WebSocket(
        config.url,
        // Bun-specific options bag; cast through unknown so lib.dom's
        // (url, protocols) signature doesn't reject it.
        ({ headers, protocols: config.protocols } as BunWebSocketOptions) as unknown as string[],
      );
    } catch (e) {
      finish({ status: "open_failed", errorCode: redactSecrets(String((e as Error)?.message ?? ""), secretValues) });
      return;
    }

    // Binary replies arrive as ArrayBuffer and are matched as UTF-8 text.
    try {
      ws.binaryType = "arraybuffer";
    } catch {
      /* not settable: binary frames stay unmatched */
    }

    ws.addEventListener("open", () => {
      openedAt = Date.now();
      if (pingMode === "message" && config.send_message) {
        sentAt = Date.now();
        try {
          ws.send(config.send_message);
        } catch (e) {
          finish({
            status: "open_failed",
            handshakeMs: openedAt - start,
            errorCode: redactSecrets(String((e as Error)?.message ?? ""), secretValues),
          });
        }
        return;
      }
      finish({ status: "opened", handshakeMs: openedAt - start });
    });

    ws.addEventListener("message", (ev: MessageEvent) => {
      if (pingMode !== "message") return; // ignore unsolicited frames
      const data =
        typeof ev.data === "string"
          ? ev.data
          : ev.data instanceof ArrayBuffer
            ? new TextDecoder().decode(ev.data)
            : ArrayBuffer.isView(ev.data)
              ? new TextDecoder().decode(ev.data as ArrayBufferView)
              : "";
      if (config.expect_message && !data.includes(config.expect_message)) {
        sawMismatch = true;
        return;
      }
      finish({ status: "round_trip", handshakeMs: openedAt - start, roundTripMs: Date.now() - sentAt });
    });

    ws.addEventListener("error", () => {
      // The browser WebSocket error event carries no detail (by spec).
      // We surface a generic open failure; the close event often
      // carries a code.
      if (!openedAt) finish({ status: "open_failed" });
    });

    ws.addEventListener("close", (ev: CloseEvent) => {
      if (settled) return;
      if (!openedAt) {
        finish({ status: "open_failed", closeCode: ev.code });
      } else {
        finish({ status: "closed_early", handshakeMs: openedAt - start, closeCode: ev.code });
      }
    });
  });
}

// Bun (1.4) cannot give up a WebSocket whose handshake is still open: close()
// and terminate() return, the connection stays until the server drops it. A
// server that accepts and never answers would collect one more from this
// agent on every run. So once a URL has timed out that way, the next runs
// first ask for the handshake on a plain socket, which can be destroyed, and
// open the WebSocket only when something comes back.
const unanswered = new Set<string>();
const MAX_UNANSWERED = 1_000;

/** false only when the server took the connection and sent nothing in time. */
function handshakeAnswers(config: WebsocketConfig, headers: Record<string, string>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const url = new URL(config.url);
    const secure = url.protocol === "wss:";
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = Number(url.port) || (secure ? 443 : 80);
    const lines = [
      `GET ${url.pathname}${url.search} HTTP/1.1`,
      `Host: ${url.host}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
      ...(config.protocols?.length ? [`Sec-WebSocket-Protocol: ${config.protocols.join(", ")}`] : []),
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    ];
    if (lines.some((l) => /[\r\n]/.test(l))) return resolve(true); // the real attempt refuses it
    const request = () => socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    const done = (answers: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answers);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    const socket: net.Socket = secure
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host }, request)
      : net.connect({ host, port }, request);
    socket.once("data", () => done(true));
    // Refused, reset, bad certificate: the real attempt reports it.
    socket.once("error", () => done(true));
    socket.once("close", () => done(true));
  });
}

export async function execute(config: WebsocketConfig): Promise<ProbeResult> {
  const ts = (): string => new Date().toISOString();
  const interpretation = config.interpretation ?? "handshake_latency";

  // Secret handshake headers: header_refs names env vars on this host,
  // merged over the inline headers. Unset ref -> typed no_data (even for
  // connection_success: a probe that can't authenticate isn't measuring
  // the endpoint). Only names reach metadata, never values.
  const resolved = resolveHeaderRefs(config.headers, config.header_refs);
  if (!resolved.ok) {
    return {
      value: null,
      timestamp: ts(),
      status_hint: "no_data",
      reason: resolved.reason,
      metadata: { interpretation, header: resolved.header, header_ref: resolved.ref },
    };
  }

  const outcome: WsOutcome =
    unanswered.has(config.url) && !(await handshakeAnswers(config, resolved.headers, config.timeout_ms ?? 10_000))
      ? { status: "timeout" }
      : await openProbe(config, resolved.headers, resolved.secretValues);
  if (outcome.status !== "timeout" || outcome.handshakeMs !== undefined) unanswered.delete(config.url);
  else if (unanswered.size < MAX_UNANSWERED) unanswered.add(config.url);

  const metadata: Record<string, unknown> = {
    interpretation,
    status: outcome.status,
    ...(outcome.closeCode !== undefined ? { close_code: outcome.closeCode } : {}),
    ...(outcome.errorCode ? { error: outcome.errorCode } : {}),
    ...(outcome.handshakeMs !== undefined ? { handshake_ms: outcome.handshakeMs } : {}),
    ...(outcome.roundTripMs !== undefined ? { round_trip_ms: outcome.roundTripMs } : {}),
  };

  // connection_success: 1 if the socket opened, else 0 — never no_data.
  if (interpretation === "connection_success") {
    const opened = outcome.handshakeMs !== undefined;
    return { value: opened ? 1 : 0, timestamp: ts(), metadata };
  }

  // Reason is always a typed code; any raw error detail rides in
  // metadata.error so the humanisation map stays exhaustive.
  if (outcome.status === "open_failed") {
    return { value: null, timestamp: ts(), status_hint: "no_data", reason: "ws_open_failed", metadata };
  }
  if (outcome.status === "timeout") {
    return { value: null, timestamp: ts(), status_hint: "no_data", reason: openedReason(outcome), metadata };
  }
  if (outcome.status === "closed_early") {
    return { value: null, timestamp: ts(), status_hint: "no_data", reason: "ws_closed_early", metadata };
  }
  if (outcome.status === "reply_mismatch") {
    return { value: null, timestamp: ts(), status_hint: "no_data", reason: "ws_reply_mismatch", metadata };
  }

  if (interpretation === "handshake_latency") {
    return { value: outcome.handshakeMs ?? null, timestamp: ts(), metadata };
  }
  // round_trip_latency
  return { value: outcome.roundTripMs ?? null, timestamp: ts(), metadata };
}

// On timeout, distinguish "handshake never completed" from "opened but
// the awaited reply never arrived".
function openedReason(outcome: WsOutcome): string {
  return outcome.handshakeMs !== undefined ? "ws_reply_timeout" : "ws_handshake_timeout";
}

const source: ProbeSource<WebsocketConfig> = { execute, validateConfig };
export default source;
