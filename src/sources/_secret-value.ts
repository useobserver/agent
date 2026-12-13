// "The env value is inline content or a file path."
//
// Secrets reach the agent as env-var references: the metric config names an
// env var, and the var's value is either the secret itself (PEM text, a
// service-account JSON key, ...) or a path to a file holding it (typical for
// Kubernetes secret mounts). The caller says what inline content looks like.
//
// Never logs or returns the value in an error; failures are a typed
// `failure` the caller maps to its own reason code.

import { readFileSync, statSync } from "node:fs";
import { readProbeRef } from "./_ref-policy.ts";

export type SecretValueFailure =
  | "missing" // the env var named by the ref is unset or empty
  | "unreadable"; // the value is a path that can't be read

export type SecretValueResult =
  | { ok: true; value: string; source: "inline" | "file" }
  | { ok: false; failure: SecretValueFailure };

export type ReadFileText = (path: string) => string;

/** Largest secret file read; certs, keys and service-account JSON are a few KB. */
export const SECRET_FILE_MAX_BYTES = 1024 * 1024;

// A ref value that names a huge file or a device/FIFO must not block or fill
// the agent: only a regular file of sane size is read.
const readUtf8: ReadFileText = (path) => {
  const st = statSync(path);
  if (!st.isFile() || st.size > SECRET_FILE_MAX_BYTES) throw new Error("not a readable secret file");
  return readFileSync(path, "utf8");
};

/**
 * Resolve `refName` from `env`. When `isContent(raw)` the raw value is the
 * secret; otherwise it is read as a file path. `readFile` is a test seam.
 */
export function readSecretValue(
  refName: string,
  env: NodeJS.ProcessEnv,
  isContent: (raw: string) => boolean,
  readFile: ReadFileText = readUtf8,
): SecretValueResult {
  const raw = readProbeRef(refName, env);
  if (!raw || raw.length === 0) return { ok: false, failure: "missing" };
  if (isContent(raw)) return { ok: true, value: raw, source: "inline" };
  try {
    return { ok: true, value: readFile(raw), source: "file" };
  } catch {
    return { ok: false, failure: "unreadable" };
  }
}
