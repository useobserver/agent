// The connection to Observer, in words. What is wrong and what to do about it
// is said once, here: the log and the agent's dashboard use the same sentences.

import { agentReason } from "@observer/probe-config/reasons";
import { AGENT_SUSPENDED_CODE } from "./cloud-errors.ts";
import { classifyFetchError } from "./sources/net-errors.ts";

/** An HTTP failure of a call to the cloud. */
export interface CloudError extends Error {
  status?: number;
  /** The `error` code of the cloud's JSON body. */
  code?: string;
  /** The answer did not come from Observer: a proxy, a login page, a wrong address. */
  foreign?: boolean;
}

export interface CloudProblem {
  code: string;
  title: string;
  text: string;
  /** An answer that says so, where a second try gives the same. */
  certain: boolean;
}

/**
 * Whether an answer can be Observer's. All of its agent endpoints speak JSON,
 * also when they refuse something. A page from a proxy or a login portal does
 * not, and it often comes with status 200: taken at its word, it would count as
 * "delivered" and the results would be gone.
 */
export function speaksJson(res: Pick<Response, "headers">): boolean {
  return /\bjson\b/i.test(res.headers.get("content-type") ?? "");
}

export function foreignAnswer(status: number): CloudError {
  return Object.assign(new Error(`HTTP ${status}, but the answer is not from Observer`), { status, foreign: true });
}

/** What the batch receiver answers when it has taken the results. */
export function isReceipt(body: unknown): boolean {
  return Array.isArray(body) || typeof (body as { accepted?: unknown } | null)?.accepted === "number";
}

/** What keys for the public API begin with. An agent's begin with obs_live_. */
const API_KEY_PREFIX = "obs_pub_";
const WRONG_KEY_TEXT =
  "Keys that begin with obs_pub_ are for the API. Copy the key from the agent's page in Observer, set it as AGENT_KEY and restart the agent.";

export async function explainCloudError(error: unknown, cloudUrl: string, key?: string): Promise<CloudProblem> {
  const e = error as CloudError;
  const say = (code: string, title: string, text: string, certain = true): CloudProblem => ({ code, title, text, certain });
  if (e?.code === AGENT_SUSPENDED_CODE) {
    return say(
      e.code,
      "This agent is paused by Observer",
      "The organization has more agents than its plan allows, and this one is not among the active ones. Nothing was deleted. " +
        "Choose which agents stay active in Billing, or upgrade. The agent then goes on by itself.",
    );
  }
  const { status } = e ?? {};
  if (status !== undefined && status >= 500) {
    return say("cloud_error", `Observer answers with an error (HTTP ${status})`, "Usually this passes within minutes. The agent keeps trying.", false);
  }
  if (status === 429) {
    return say("slow_down", "Observer asks this agent to slow down", "Too many requests in a minute. The agent waits and tries again.", false);
  }
  if (e?.foreign || (status !== undefined && status >= 300 && status < 400) || status === 404) {
    return say(
      "not_observer",
      "Something else answers in Observer's place",
      `The answer (HTTP ${status}) is not from Observer. A proxy or a login page can sit in between, or CLOUD_SERVER_URL is wrong.`,
    );
  }
  switch (status) {
    case 401:
      if (key?.startsWith(API_KEY_PREFIX)) return say("key_refused", "AGENT_KEY holds an API key, not an agent's key", WRONG_KEY_TEXT);
      return say(
        "key_refused",
        "Observer does not accept this agent's key",
        "The key was replaced or the agent was deleted. Create a new key on the agent's page in Observer, set it as AGENT_KEY and restart the agent.",
      );
    case 403:
      return say("refused", "Observer refuses this agent", "The key is known, but it may not do this. Look at the agent's page in Observer.");
    case 409:
      return say(
        "key_in_use",
        "Another agent runs with the same key",
        "Observer takes results only from the one that started last, so this one's are dropped. Stop one of the two, or give this one its own key.",
      );
  }
  if (status !== undefined) return say("refused", `Observer refuses this agent (HTTP ${status})`, "Look at the agent's page in Observer.");
  const { reason } = await classifyFetchError(error, cloudUrl, "connect_failed");
  const why = agentReason(reason)?.label ?? reason;
  return say(
    reason,
    "Observer can't be reached",
    `${why}. Check that this host may connect to ${hostOf(cloudUrl)} on port ${portOf(cloudUrl)}, through the proxy if there is one.`,
    false,
  );
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function portOf(url: string): string {
  try {
    const u = new URL(url);
    return u.port || (u.protocol === "http:" ? "80" : "443");
  } catch {
    return "443";
  }
}

const plural = (n: number, one: string): string => `${n.toLocaleString("en")} ${one}${n === 1 ? "" : "s"}`;

/** "45 seconds", "12 minutes", "3 hours", "2 days". */
export function spell(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 120) return plural(s, "second");
  if (s < 7200) return plural(Math.round(s / 60), "minute");
  if (s < 172_800) return plural(Math.round(s / 3600), "hour");
  return plural(Math.round(s / 86_400), "day");
}

export interface CloudLinkState {
  problem: CloudProblem | null;
  /** The last answer before the outage; from the start when there was none yet. */
  down_since: string | null;
  last_ok_at: string | null;
}

export interface CloudLink {
  /** Observer answered. True when that ends an outage. */
  ok(): boolean;
  failed(problem: CloudProblem): void;
  state(): CloudLinkState;
}

/** While an outage lasts, the log says so again: after ten minutes, then every hour. */
const REMIND_AFTER_MS = 10 * 60_000;
const REMIND_EVERY_MS = 60 * 60_000;

/**
 * Follows the heartbeat, and says in the log when the connection is there, when
 * it is lost and when it is back. A single missed heartbeat of a connection
 * that worked is not worth a line.
 */
export function createCloudLink(opts: {
  log: (level: string, message: string) => void;
  host: string;
  /** Results waiting on this machine. */
  waiting?: () => number;
  now?: () => number;
  startedAt?: number;
}): CloudLink {
  const now = opts.now ?? (() => Date.now());
  const startedAt = opts.startedAt ?? now();
  let problem: CloudProblem | null = null;
  let downSince: number | null = null;
  let lastOk: number | null = null;
  let missed = 0;
  let said: string | null = null;
  let remindAt = 0;

  const waitingNow = (): string => {
    const n = opts.waiting?.() ?? 0;
    return n > 0 ? ` ${plural(n, "result")} ${n === 1 ? "waits" : "wait"} on this machine.` : "";
  };

  return {
    ok() {
      const ended = problem !== null;
      if (lastOk === null) opts.log("INFO", `Connected to Observer (${opts.host}).`);
      else if (said) {
        const n = opts.waiting?.() ?? 0;
        opts.log("INFO", `Connected to Observer again after ${spell(now() - (downSince ?? now()))}.${n > 0 ? ` Sending ${plural(n, "result")} that waited.` : ""}`);
      }
      lastOk = now();
      problem = null;
      downSince = null;
      missed = 0;
      said = null;
      return ended;
    },
    failed(p) {
      problem = p;
      downSince ??= lastOk ?? startedAt;
      missed += 1;
      if (!(p.certain || missed > 1 || lastOk === null)) return;
      // The pause for the plan has its own line, repeated every 15 minutes.
      const own = p.code === AGENT_SUSPENDED_CODE;
      if (said === p.code) {
        if (own || now() < remindAt) return;
        remindAt = now() + REMIND_EVERY_MS;
        opts.log("WARN", `Still not connected to Observer, for ${spell(now() - downSince)}: ${p.title}.${waitingNow()}`);
        return;
      }
      said = p.code;
      remindAt = now() + REMIND_AFTER_MS;
      if (!own) {
        opts.log("WARN", `${p.title}. ${p.text}${lastOk === null || p.code === "key_in_use" ? "" : " Results wait on this machine until the connection is back."}`);
      }
    },
    state: () => ({
      problem,
      down_since: downSince === null ? null : new Date(downSince).toISOString(),
      last_ok_at: lastOk === null ? null : new Date(lastOk).toISOString(),
    }),
  };
}
