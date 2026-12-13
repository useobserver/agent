// Helper used by every source's validateConfig(). Parses against the
// canonical Zod schema from @observer/probe-config and returns either
// null (valid) or a single string with every issue concatenated, in
// the form "<field>: <message>". Test suites assert on regex matches
// against field names.

import type { ZodTypeAny } from "zod";

// The parsed value (schema defaults applied) of the last successful validation
// of each config object, so the dispatcher can run the parsed config.
const parsedConfigs = new WeakMap<object, unknown>();

/** The schema-parsed form of a config that validateWithSchema accepted, or the config itself. */
export function parsedConfigOf<T>(config: T): T {
  if (config != null && typeof config === "object" && parsedConfigs.has(config)) {
    return parsedConfigs.get(config) as T;
  }
  return config;
}

export function validateWithSchema(schema: ZodTypeAny, config: unknown): null | string {
  if (config == null || typeof config !== "object") return "config must be an object";
  const r = schema.safeParse(config);
  if (r.success) {
    parsedConfigs.set(config, r.data);
    return null;
  }
  return r.error.issues
    .map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message))
    .join("; ");
}
