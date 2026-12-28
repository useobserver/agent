import { describe, expect, test } from "bun:test";
import { clockOffsetS, createClockWatch } from "../src/clock-check.ts";

const CLOUD = "Sun, 27 Dec 2026 21:00:00 GMT";
const T = Date.parse(CLOUD);

describe("the host's clock against the cloud's", () => {
  test("reads the Date header", () => {
    expect(clockOffsetS(CLOUD, T + 300_000)).toBe(300);
    expect(clockOffsetS(CLOUD, T - 61_000)).toBe(-61);
    expect(clockOffsetS(null, T)).toBeNull();
    expect(clockOffsetS("soon", T)).toBeNull();
  });

  test("says it once, again when it moves, and when it is right", () => {
    const lines: string[] = [];
    const watch = createClockWatch((level, message) => void lines.push(`${level} ${message}`));
    watch(CLOUD, T + 30_000);
    watch(null, T + 900_000);
    expect(lines).toEqual([]);
    watch(CLOUD, T + 300_000);
    watch(CLOUD, T + 302_000);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("WARN This host's clock is 5 minutes ahead of Observer's. Observer refuses");
    watch(CLOUD, T - 100_000);
    expect(lines[1]).toContain("100 seconds behind Observer's. Its readings carry the wrong time.");
    watch(CLOUD, T - 70_000); // still off, and not by much more or less
    expect(lines).toHaveLength(2);
    watch(CLOUD, T);
    watch(CLOUD, T);
    expect(lines.slice(2)).toEqual(["INFO This host's clock is right again."]);
  });
});
