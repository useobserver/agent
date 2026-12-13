import { describe, expect, it } from "bun:test";
import { DatabaseConfigSchema } from "@observer/probe-config";
import { parsedConfigOf, validateWithSchema } from "../src/sources/_validate.ts";

describe("parsed config reaches execute", () => {
  it("applies schema defaults to a config that omits them", () => {
    const raw = { kind: "postgres", connection_string_ref: "X", query: "SELECT 1" };
    expect(validateWithSchema(DatabaseConfigSchema, raw)).toBeNull();
    const parsed = parsedConfigOf(raw) as { statement_timeout_ms?: number };
    expect(parsed.statement_timeout_ms).toBe(5000);
  });
  it("returns an unvalidated config unchanged", () => {
    const raw = { a: 1 };
    expect(parsedConfigOf(raw)).toBe(raw);
  });
});
